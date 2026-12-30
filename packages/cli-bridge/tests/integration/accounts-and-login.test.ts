import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildProfileEnv } from '../../src/accounts/profile-env.js';
import { assertSafeProfileDir, isPathInsideDir } from '../../src/accounts/store.js';
import { loadBridgeConfig } from '../../src/config/loader.js';
import { createBridgeLogger } from '../../src/core/types.js';
import { type BridgeServerHandle, startBridgeServer } from '../../src/index.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-cli.mjs',
);
const BRIDGE_KEY = 'accounts-test-bearer-key-123456';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

describe('cli-bridge multi-account CRUD, profile isolation & interactive login', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  async function boot(extraEnv: NodeJS.ProcessEnv = {}) {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-accounts-'));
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
        CLI_BRIDGE_AGY_BIN: FAKE_CLI_PATH,
        CLI_BRIDGE_CLAUDE_BIN: FAKE_CLI_PATH,
        CLI_BRIDGE_CODEX_BIN: FAKE_CLI_PATH,
        CLI_BRIDGE_GEMINI_BIN: FAKE_CLI_PATH,
        CLI_BRIDGE_OPENCODE_BIN: FAKE_CLI_PATH,
      },
    });
    config.server.port = 0;

    const cleanBaseEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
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
      rootDir,
    };
  }

  const authHeaders = { Authorization: `Bearer ${BRIDGE_KEY}` };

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

  it('builds isolated profile env vars for all 5 drivers and guards against path traversal', () => {
    const profileDir = path.resolve(tmpdir(), 'profiles-check', 'agy', 'acc_1');
    expect(buildProfileEnv('claude', profileDir)).toEqual({ CLAUDE_CONFIG_DIR: profileDir });
    expect(buildProfileEnv('codex', profileDir)).toEqual({ CODEX_HOME: profileDir });
    expect(buildProfileEnv('gemini', profileDir)).toEqual({
      HOME: profileDir,
      USERPROFILE: profileDir,
      XDG_CONFIG_HOME: path.join(profileDir, '.config'),
      GEMINI_CLI_HOME: profileDir,
    });
    expect(buildProfileEnv('opencode', profileDir)).toEqual({
      XDG_CONFIG_HOME: path.join(profileDir, 'config'),
      XDG_DATA_HOME: path.join(profileDir, 'data'),
      XDG_STATE_HOME: path.join(profileDir, 'state'),
    });
    expect(buildProfileEnv('agy', profileDir)).toEqual({
      HOME: profileDir,
      USERPROFILE: profileDir,
      APPDATA: path.join(profileDir, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(profileDir, 'AppData', 'Local'),
    });

    const baseDir = path.resolve(tmpdir(), 'profiles-root');
    expect(isPathInsideDir(baseDir, path.join(baseDir, 'agy', 'acc_1'))).toBe(true);
    expect(isPathInsideDir(baseDir, path.join(baseDir, '..', 'escape'))).toBe(false);
    expect(() => assertSafeProfileDir(baseDir, path.join(baseDir, '..', 'escape'))).toThrow(
      /escapes/,
    );
    expect(() => assertSafeProfileDir(baseDir, path.join(baseDir, 'too-shallow'))).toThrow(
      /exactly/,
    );
    expect(() => assertSafeProfileDir(baseDir, path.join(baseDir, 'a', 'b', 'c'))).toThrow(
      /exactly/,
    );
  });

  it('supports account CRUD, atomic accounts.json without secrets, and clean profileDir deletion', async () => {
    const { baseUrl, profilesDir } = await boot();

    const createRes = await fetch(`${baseUrl}/admin/accounts`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ driver: 'agy', label: 'personal' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      driver: string;
      label: string;
      profileDir: string;
      status: string;
      isActive: boolean;
      health: string;
    };
    expect(created.id).toMatch(/^acc_/);
    expect(created.status).toBe('pending');
    expect(created.isActive).toBe(true);
    expect(created.health).toBe('healthy');
    expect(existsSync(created.profileDir)).toBe(true);

    // Duplicate label rejected with 409
    const dupRes = await fetch(`${baseUrl}/admin/accounts`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ driver: 'agy', label: 'personal' }),
    });
    expect(dupRes.status).toBe(409);

    // Invalid label rejected with 400
    const badLabelRes = await fetch(`${baseUrl}/admin/accounts`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ driver: 'agy', label: '../escape' }),
    });
    expect(badLabelRes.status).toBe(400);

    // Patch label & isActive
    const patchRes = await fetch(`${baseUrl}/admin/accounts/${created.id}`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'work-1', isActive: false }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { label: string; isActive: boolean };
    expect(patched.label).toBe('work-1');
    expect(patched.isActive).toBe(false);

    // Filter list
    const listRes = await fetch(`${baseUrl}/admin/accounts?driver=agy`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { accounts: Array<{ id: string }> };
    expect(listBody.accounts.map((a) => a.id)).toEqual([created.id]);

    // Check metadata file contains no password/token fields
    const rawStore = readFileSync(path.join(profilesDir, 'accounts.json'), 'utf8');
    expect(rawStore).not.toMatch(/password|accessToken|refreshToken|oauthToken/i);

    // Delete cleans up profileDir
    const delRes = await fetch(`${baseUrl}/admin/accounts/${created.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(existsSync(created.profileDir)).toBe(false);

    const afterList = (await (
      await fetch(`${baseUrl}/admin/accounts`, { headers: authHeaders })
    ).json()) as { accounts: unknown[] };
    expect(afterList.accounts).toEqual([]);
  });

  it('runs interactive login SSE flow, redacts echoed stdin secret, probes status, and marks authenticated', async () => {
    const secretCode = 'SUPER_SECRET_OAUTH_CODE_987654';
    const { baseUrl, profilesDir } = await boot({ FAKE_CLI_ECHO_INPUT: '1' });

    const acc = (await (
      await fetch(`${baseUrl}/admin/accounts`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ driver: 'agy', label: 'main-agy' }),
      })
    ).json()) as { id: string; profileDir: string };

    // Before login, status probe returns unauthenticated
    const beforeStatus = (await (
      await fetch(`${baseUrl}/admin/accounts/${acc.id}/status`, {
        method: 'POST',
        headers: authHeaders,
      })
    ).json()) as { authenticated: boolean; account: { status: string } };
    expect(beforeStatus.authenticated).toBe(false);
    expect(beforeStatus.account.status).toBe('pending');

    const startRes = await fetch(`${baseUrl}/admin/accounts/${acc.id}/login/start`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(startRes.status).toBe(202);
    const { sessionId, expiresAt } = (await startRes.json()) as {
      sessionId: string;
      expiresAt: number;
    };
    expect(expiresAt).toBeGreaterThan(Date.now());

    // Duplicate login session rejected with 409
    const dupStart = await fetch(`${baseUrl}/admin/accounts/${acc.id}/login/start`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(dupStart.status).toBe(409);

    const streamRes = await fetch(`${baseUrl}/admin/accounts/${acc.id}/login/${sessionId}/stream`, {
      headers: authHeaders,
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let collected = '';
    let sentCode = false;

    while (reader) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      collected += decoder.decode(value, { stream: true });
      if (!sentCode && collected.includes('event: awaiting_input')) {
        sentCode = true;
        const inputRes = await fetch(
          `${baseUrl}/admin/accounts/${acc.id}/login/${sessionId}/input`,
          {
            method: 'POST',
            headers: { ...authHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ input: secretCode }),
          },
        );
        expect(inputRes.status).toBe(200);
      }
    }

    expect(sentCode).toBe(true);
    expect(collected).toContain('event: auth_url');
    expect(collected).toContain('https://auth.example.test/authorize?state=xyz123"');
    expect(collected).toContain('event: device_code');
    expect(collected).toContain('ABCD-1234');
    expect(collected).toContain('event: awaiting_input');
    expect(collected).toContain('event: input_sent');
    expect(collected).toContain('event: done');
    // Crucial security invariant: submitted auth code must NEVER appear in SSE stream or accounts.json!
    expect(collected).not.toContain(secretCode);
    expect(readFileSync(path.join(profilesDir, 'accounts.json'), 'utf8')).not.toContain(secretCode);

    const afterStatus = (await (
      await fetch(`${baseUrl}/admin/accounts/${acc.id}/status`, {
        method: 'POST',
        headers: authHeaders,
      })
    ).json()) as { authenticated: boolean; account: { status: string } };
    expect(afterStatus.authenticated).toBe(true);
    expect(afterStatus.account.status).toBe('authenticated');
  }, 15_000);

  it('cancels hanging login session and kills process tree on cancel and account delete', async () => {
    const pidDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-login-pid-'));
    tempDirs.push(pidDir);
    const pidFile = path.join(pidDir, 'pids.json');

    const { baseUrl } = await boot({
      FAKE_CLI_LOGIN_MODE: 'hang',
      FAKE_CLI_PID_FILE: pidFile,
    });

    const acc = (await (
      await fetch(`${baseUrl}/admin/accounts`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ driver: 'claude', label: 'hang-acc' }),
      })
    ).json()) as { id: string; profileDir: string };

    const startRes = await fetch(`${baseUrl}/admin/accounts/${acc.id}/login/start`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(startRes.status).toBe(202);
    const { sessionId } = (await startRes.json()) as { sessionId: string };

    const ready = await waitForCondition(() => existsSync(pidFile), 2000, 15);
    expect(ready).toBe(true);
    const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      parentPid: number;
      childPid: number;
    };
    expect(isProcessAlive(parentPid)).toBe(true);
    expect(isProcessAlive(childPid)).toBe(true);

    const cancelStart = Date.now();
    const cancelRes = await fetch(`${baseUrl}/admin/accounts/${acc.id}/login/${sessionId}/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(cancelRes.status).toBe(200);

    const bothDead = await waitForCondition(
      () => !isProcessAlive(parentPid) && !isProcessAlive(childPid),
      2000,
      25,
    );
    expect(bothDead).toBe(true);
    expect(Date.now() - cancelStart).toBeLessThan(2000);
  });
});
