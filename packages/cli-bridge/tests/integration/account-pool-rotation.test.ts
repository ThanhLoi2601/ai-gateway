import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBridgeConfig } from '../../src/config/loader.js';
import { createBridgeLogger } from '../../src/core/types.js';
import { type BridgeServerHandle, startBridgeServer } from '../../src/index.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-cli.mjs',
);
const BRIDGE_KEY = 'pool-test-bearer-key-123456';

function setProfileBehavior(profileDir: string, behavior: Record<string, unknown>): void {
  writeFileSync(path.join(profileDir, '.fake-behavior.json'), JSON.stringify(behavior), 'utf8');
}

describe('cli-bridge account pool, round-robin & first-byte rotation', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  async function boot(extraEnv: NodeJS.ProcessEnv = {}) {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-pool-'));
    tempDirs.push(rootDir);
    const profilesDir = path.join(rootDir, 'profiles');
    const toolsDir = path.join(rootDir, 'tools');

    const config = loadBridgeConfig({
      env: {
        CLI_BRIDGE_HOST: '127.0.0.1',
        CLI_BRIDGE_PORT: '8790',
        CLI_BRIDGE_API_KEY: BRIDGE_KEY,
        CLI_BRIDGE_LOG_LEVEL: 'error',
        CLI_BRIDGE_PROFILES_DIR: profilesDir,
        CLI_BRIDGE_TOOLS_DIR: toolsDir,
        CLI_BRIDGE_CLAUDE_BIN: FAKE_CLI_PATH,
        CLI_BRIDGE_AGY_BIN: FAKE_CLI_PATH,
      },
    });
    config.server.port = 0;

    const cleanBaseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      FAKE_CLI_MODE: 'agy-ndjson',
      ...extraEnv,
    };
    for (const key of [
      'CLAUDE_CONFIG_DIR',
      'CODEX_HOME',
      'GEMINI_CLI_HOME',
      'XDG_DATA_HOME',
      'XDG_CONFIG_HOME',
      'XDG_STATE_HOME',
    ]) {
      delete cleanBaseEnv[key];
    }

    const handle = await startBridgeServer({
      config,
      baseEnv: cleanBaseEnv,
      registerSignalHandlers: false,
      logger: createBridgeLogger('error', [], () => {}),
      tempRootDir: rootDir,
    });
    handles.push(handle);
    const info = await handle.ready;
    return {
      handle,
      baseUrl: `http://127.0.0.1:${info.port}`,
      profilesDir,
    };
  }

  const headers = {
    Authorization: `Bearer ${BRIDGE_KEY}`,
    'Content-Type': 'application/json',
  };

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()?.shutdown('manual');
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  });

  it('falls back to system-default when driver has 0 configured accounts', async () => {
    const { baseUrl } = await boot();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'agy', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cli-Bridge-Driver')).toBe('agy');
    expect(res.headers.get('X-Cli-Bridge-Account')).toBe('system-default');
    expect(res.headers.get('X-Cli-Bridge-Rotations')).toBe('0');
  });

  it('returns 503 when accounts exist but none are authenticated, never falling back to system default', async () => {
    const { baseUrl, handle } = await boot();
    handle.accountStore.create({ driver: 'claude', label: 'pending-1' });

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'claude/sonnet', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('no_authenticated_accounts');
  });

  it('round-robins across healthy authenticated accounts', async () => {
    const { baseUrl, handle } = await boot();
    const acc1 = handle.accountStore.create({ driver: 'claude', label: 'acc1' });
    const acc2 = handle.accountStore.create({ driver: 'claude', label: 'acc2' });
    handle.accountStore.updateRuntimeState(acc1.id, { status: 'authenticated' });
    handle.accountStore.updateRuntimeState(acc2.id, { status: 'authenticated' });
    setProfileBehavior(acc1.profileDir, { action: 'ok', text: 'reply-from-acc1' });
    setProfileBehavior(acc2.profileDir, { action: 'ok', text: 'reply-from-acc2' });

    const seen: Array<{ account: string | null; text: string }> = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'claude/sonnet',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Cli-Bridge-Driver')).toBe('claude');
      expect(res.headers.get('X-Cli-Bridge-Rotations')).toBe('0');
      const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
      seen.push({
        account: res.headers.get('X-Cli-Bridge-Account'),
        text: body.choices[0]?.message.content ?? '',
      });
    }

    expect(seen).toEqual([
      { account: 'acc1', text: 'reply-from-acc1' },
      { account: 'acc2', text: 'reply-from-acc2' },
      { account: 'acc1', text: 'reply-from-acc1' },
    ]);
  }, 15_000);

  it('rotates on pre-first-byte 429 with cooldown and exponential backoff, and returns 429 when all in cooldown', async () => {
    const { baseUrl, handle } = await boot();
    const acc1 = handle.accountStore.create({ driver: 'claude', label: 'acc1' });
    const acc2 = handle.accountStore.create({ driver: 'claude', label: 'acc2' });
    handle.accountStore.updateRuntimeState(acc1.id, { status: 'authenticated' });
    handle.accountStore.updateRuntimeState(acc2.id, { status: 'authenticated' });
    setProfileBehavior(acc1.profileDir, { action: '429' });
    setProfileBehavior(acc2.profileDir, { action: 'ok', text: 'saved-by-acc2' });

    // Non-stream rotation from acc1 -> acc2
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'claude/sonnet', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cli-Bridge-Account')).toBe('acc2');
    expect(res.headers.get('X-Cli-Bridge-Rotations')).toBe('1');
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]?.message.content).toBe('saved-by-acc2');

    const acc1After = handle.accountStore.getById(acc1.id);
    expect(acc1After?.cooldownUntil).toBeGreaterThan(Date.now() + 50_000);
    expect(acc1After?.consecutiveErrors).toBe(1);
    expect(acc1After?.lastErrorCode).toBe('429');

    // Exponential backoff check: second 429 doubles 60s -> 120s
    const secondRl = handle.accountPool.recordRateLimit(acc1.id);
    expect(secondRl.cooldownMs).toBe(120_000);

    // Put acc2 in cooldown too -> 429 all_accounts_in_cooldown
    handle.accountPool.recordRateLimit(acc2.id);
    const allCoolRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'claude/sonnet', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(allCoolRes.status).toBe(429);
    expect(allCoolRes.headers.get('Retry-After')).toBeTruthy();
    const errBody = (await allCoolRes.json()) as { error: { code: string } };
    expect(errBody.error.code).toBe('all_accounts_in_cooldown');
  });

  it('rotates on pre-first-byte 401 in streaming mode and marks expired account', async () => {
    const { baseUrl, handle } = await boot();
    const acc1 = handle.accountStore.create({ driver: 'claude', label: 'acc1' });
    const acc2 = handle.accountStore.create({ driver: 'claude', label: 'acc2' });
    handle.accountStore.updateRuntimeState(acc1.id, { status: 'authenticated' });
    handle.accountStore.updateRuntimeState(acc2.id, { status: 'authenticated' });
    setProfileBehavior(acc1.profileDir, { action: '401' });
    setProfileBehavior(acc2.profileDir, { action: 'ok', text: 'stream-from-acc2' });

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'claude/sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cli-Bridge-Account')).toBe('acc2');
    expect(res.headers.get('X-Cli-Bridge-Rotations')).toBe('1');
    const sse = await res.text();
    expect(sse).toContain('stream-from-acc2');
    expect(sse).toContain('data: [DONE]');

    const acc1After = handle.accountStore.getById(acc1.id);
    expect(acc1After?.status).toBe('expired');
    expect(acc1After?.lastErrorCode).toBe('401');
  });

  it('supports pinned <driver>@<label>[/<model>] without rotation', async () => {
    const { baseUrl, handle } = await boot();
    const acc1 = handle.accountStore.create({ driver: 'claude', label: 'work' });
    const acc2 = handle.accountStore.create({ driver: 'claude', label: 'personal' });
    handle.accountStore.updateRuntimeState(acc1.id, { status: 'authenticated' });
    handle.accountStore.updateRuntimeState(acc2.id, { status: 'authenticated' });
    setProfileBehavior(acc1.profileDir, { action: '429' });
    setProfileBehavior(acc2.profileDir, { action: 'ok', text: 'personal-reply' });

    // Pinned work hits 429 and MUST NOT rotate to personal
    const pinnedFail = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'claude@work/sonnet',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(pinnedFail.status).toBe(429);

    // Pinned personal succeeds directly
    const pinnedOk = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'claude@personal/sonnet',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(pinnedOk.status).toBe(200);
    expect(pinnedOk.headers.get('X-Cli-Bridge-Account')).toBe('personal');
    expect(pinnedOk.headers.get('X-Cli-Bridge-Rotations')).toBe('0');
    const body = (await pinnedOk.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(body.model).toBe('claude@personal/sonnet');
    expect(body.choices[0]?.message.content).toBe('personal-reply');

    // Unknown pinned account returns 404
    const unknown = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'claude@missing/sonnet',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(unknown.status).toBe(404);
  });

  it('does NOT rotate when an error happens after the first SSE byte', async () => {
    const { baseUrl, handle } = await boot();
    const acc1 = handle.accountStore.create({ driver: 'claude', label: 'acc1' });
    const acc2 = handle.accountStore.create({ driver: 'claude', label: 'acc2' });
    handle.accountStore.updateRuntimeState(acc1.id, { status: 'authenticated' });
    handle.accountStore.updateRuntimeState(acc2.id, { status: 'authenticated' });
    setProfileBehavior(acc1.profileDir, { action: 'post-first-byte-429', text: 'first-' });
    setProfileBehavior(acc2.profileDir, { action: 'ok', text: 'should-not-run' });

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'claude/sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cli-Bridge-Account')).toBe('acc1');
    expect(res.headers.get('X-Cli-Bridge-Rotations')).toBe('0');
    const sse = await res.text();
    expect(sse).toContain('first-');
    expect(sse).toContain('"error"');
    expect(sse).toContain('data: [DONE]');
    expect(sse).not.toContain('should-not-run');
  });

  it('combines streamError and stderr so 429/401 signals in stderr still trigger rotation', async () => {
    const nonStreamBoot = await boot();
    const nsAcc1 = nonStreamBoot.handle.accountStore.create({ driver: 'claude', label: 'acc1' });
    const nsAcc2 = nonStreamBoot.handle.accountStore.create({ driver: 'claude', label: 'acc2' });
    nonStreamBoot.handle.accountStore.updateRuntimeState(nsAcc1.id, { status: 'authenticated' });
    nonStreamBoot.handle.accountStore.updateRuntimeState(nsAcc2.id, { status: 'authenticated' });
    setProfileBehavior(nsAcc1.profileDir, { action: 'stream-err-with-stderr-429' });
    setProfileBehavior(nsAcc2.profileDir, { action: 'ok', text: 'rotated-after-combined-429' });

    const nonStreamRes = await fetch(`${nonStreamBoot.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'claude/sonnet', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(nonStreamRes.status).toBe(200);
    expect(nonStreamRes.headers.get('X-Cli-Bridge-Account')).toBe('acc2');
    expect(nonStreamRes.headers.get('X-Cli-Bridge-Rotations')).toBe('1');
    const nonStreamBody = (await nonStreamRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(nonStreamBody.choices[0]?.message.content).toBe('rotated-after-combined-429');
    expect(nonStreamBoot.handle.accountStore.getById(nsAcc1.id)?.lastErrorCode).toBe('429');

    const streamBoot = await boot();
    const sAcc1 = streamBoot.handle.accountStore.create({ driver: 'claude', label: 'acc1' });
    const sAcc2 = streamBoot.handle.accountStore.create({ driver: 'claude', label: 'acc2' });
    streamBoot.handle.accountStore.updateRuntimeState(sAcc1.id, { status: 'authenticated' });
    streamBoot.handle.accountStore.updateRuntimeState(sAcc2.id, { status: 'authenticated' });
    setProfileBehavior(sAcc1.profileDir, { action: 'stream-err-with-stderr-401' });
    setProfileBehavior(sAcc2.profileDir, { action: 'ok', text: 'rotated-after-combined-401' });

    const streamRes = await fetch(`${streamBoot.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'claude/sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('X-Cli-Bridge-Account')).toBe('acc2');
    expect(streamRes.headers.get('X-Cli-Bridge-Rotations')).toBe('1');
    const sse = await streamRes.text();
    expect(sse).toContain('rotated-after-combined-401');
    expect(streamBoot.handle.accountStore.getById(sAcc1.id)?.status).toBe('expired');
    expect(streamBoot.handle.accountStore.getById(sAcc1.id)?.lastErrorCode).toBe('401');
  }, 15_000);
});
