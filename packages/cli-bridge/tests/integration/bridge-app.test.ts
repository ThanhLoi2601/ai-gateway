import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBridgeConfig } from '../../src/config/loader.js';
import type { BridgeConfig } from '../../src/config/schema.js';
import { createBridgeLogger } from '../../src/core/types.js';
import { type BridgeServerHandle, startBridgeServer } from '../../src/index.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-cli.mjs',
);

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

function makeConfig(
  overrides: Partial<{
    apiKey: string;
    maxConcurrency: number;
    maxQueueSize: number;
    queueTimeoutMs: number;
    healthRefreshMinIntervalMs: number;
    modelCacheTtlMs: number;
    agyBin: string;
    claudeBin: string;
    geminiBin: string;
    codexBin: string;
    opencodeBin: string;
    outputMode: 'auto' | 'ndjson' | 'text';
    toolCallingEnabled: boolean;
    agyToolCallingEnabled: boolean;
  }> = {},
): BridgeConfig {
  const missing = path.join(tmpdir(), 'definitely-missing-cli-binary-xyz');
  const env: NodeJS.ProcessEnv = {
    CLI_BRIDGE_HOST: '127.0.0.1',
    CLI_BRIDGE_PORT: '8790',
    CLI_BRIDGE_LOG_LEVEL: 'error',
    CLI_BRIDGE_MAX_CONCURRENCY: String(overrides.maxConcurrency ?? 3),
    CLI_BRIDGE_MAX_QUEUE_SIZE: String(overrides.maxQueueSize ?? 10),
    CLI_BRIDGE_QUEUE_TIMEOUT_MS: String(overrides.queueTimeoutMs ?? 15000),
    CLI_BRIDGE_AGY_BIN: overrides.agyBin ?? FAKE_CLI_PATH,
    CLI_BRIDGE_CLAUDE_BIN: overrides.claudeBin ?? missing,
    CLI_BRIDGE_GEMINI_BIN: overrides.geminiBin ?? missing,
    CLI_BRIDGE_CODEX_BIN: overrides.codexBin ?? missing,
    CLI_BRIDGE_OPENCODE_BIN: overrides.opencodeBin ?? missing,
  };
  if (overrides.apiKey) {
    env.CLI_BRIDGE_API_KEY = overrides.apiKey;
  }
  if (overrides.outputMode) {
    env.CLI_BRIDGE_AGY_OUTPUT_MODE = overrides.outputMode;
  }
  if (overrides.toolCallingEnabled !== undefined) {
    env.CLI_BRIDGE_TOOL_CALLING_ENABLED = String(overrides.toolCallingEnabled);
  }
  const config = loadBridgeConfig({ env });
  config.server.port = 0;
  if (overrides.agyToolCallingEnabled !== undefined) {
    config.toolCalling.perDriver.agy = overrides.agyToolCallingEnabled;
  }
  if (overrides.healthRefreshMinIntervalMs !== undefined) {
    config.server.healthRefreshMinIntervalMs = overrides.healthRefreshMinIntervalMs;
  }
  if (overrides.modelCacheTtlMs !== undefined) {
    config.server.modelCacheTtlMs = overrides.modelCacheTtlMs;
  }
  return config;
}

describe('cli-bridge HTTP integration', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  async function boot(
    config: BridgeConfig,
    baseEnv: NodeJS.ProcessEnv = process.env,
  ): Promise<{ handle: BridgeServerHandle; baseUrl: string; tempRoot: string }> {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cli-bridge-int-'));
    tempDirs.push(tempRoot);
    config.server.profilesDir = path.join(tempRoot, 'profiles');
    const handle = await startBridgeServer({
      config,
      baseEnv,
      registerSignalHandlers: false,
      logger: createBridgeLogger('error', [], () => {}),
      tempRootDir: tempRoot,
    });
    handles.push(handle);
    const info = await handle.ready;
    return { handle, baseUrl: `http://127.0.0.1:${info.port}`, tempRoot };
  }

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop();
      if (handle) {
        await handle.shutdown('manual');
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    }
  });

  it('boots cleanly with 1 detected / 4 missing drivers, serves /healthz + /v1/models, and returns 503 for missing drivers', async () => {
    const { baseUrl } = await boot(makeConfig({ healthRefreshMinIntervalMs: 60000 }), {
      ...process.env,
      FAKE_CLI_VERSION: '1.5.99',
    });

    const healthRes = await fetch(`${baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      drivers: Record<
        string,
        { status: string; binaryPath: string | null; version: string | null }
      >;
    };
    expect(health.status).toBe('ok');
    expect(health.drivers.agy?.status).toBe('detected');
    expect(health.drivers.agy?.binaryPath).toBe(FAKE_CLI_PATH);
    expect(health.drivers.agy?.version).toBe('1.5.99');
    expect(health.drivers.claude?.status).toBe('missing');
    expect(health.drivers.gemini?.status).toBe('missing');
    expect(health.drivers.codex?.status).toBe('missing');
    expect(health.drivers.opencode?.status).toBe('missing');

    // Rate-limited refresh does not crash or flip status.
    const refreshRes = await fetch(`${baseUrl}/healthz?refresh=1`);
    expect(refreshRes.status).toBe(200);

    const modelsRes = await fetch(`${baseUrl}/v1/models`);
    expect(modelsRes.status).toBe(200);
    const models = (await modelsRes.json()) as {
      object: string;
      data: Array<{ id: string; owned_by: string }>;
    };
    expect(models.object).toBe('list');
    expect(models.data.map((m) => m.id)).toEqual([
      'agy',
      'agy/gemini-2.5-pro',
      'agy/claude-sonnet-4-5',
    ]);
    expect(models.data.every((m) => m.owned_by === 'cli-bridge:agy')).toBe(true);

    const missingRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude/sonnet',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(missingRes.status).toBe(503);
    const missingBody = (await missingRes.json()) as { error: { code: string } };
    expect(missingBody.error.code).toBe('cli_driver_unavailable');
  });

  it('enforces Bearer auth on /v1/* while keeping /healthz public', async () => {
    const apiKey = 'bridge-test-api-key-123456';
    const { baseUrl } = await boot(makeConfig({ apiKey }));

    expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/v1/models`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/v1/models`, {
          headers: { Authorization: 'Bearer wrong-key' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/v1/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        })
      ).status,
    ).toBe(200);
  });

  it('rejects tools/tool_calls when toolCalling.enabled=false or perDriver=false, and always rejects legacy functions and multimodal parts with 400', async () => {
    // 1. Global toolCalling.enabled = false -> 400 tools_not_supported for all tool features
    const disabled = await boot(makeConfig({ toolCallingEnabled: false }));

    const toolCases = [
      {
        model: 'agy',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }],
      },
      {
        model: 'agy',
        messages: [{ role: 'user', content: 'hi' }],
        functions: [{ name: 'legacy_fn' }],
      },
      {
        model: 'agy',
        messages: [{ role: 'tool', tool_call_id: 'call_1', content: 'sunny' }],
      },
      {
        model: 'agy',
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } },
            ],
          },
        ],
      },
    ];

    for (const payload of toolCases) {
      const res = await fetch(`${disabled.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { type: string; code: string } };
      expect(body.error.type).toBe('invalid_request_error');
      expect(body.error.code).toBe('tools_not_supported');
    }

    // 2. toolCalling.enabled = true, but perDriver.agy = false -> 400 tools_not_supported
    const perDriverDisabled = await boot(
      makeConfig({ toolCallingEnabled: true, agyToolCallingEnabled: false }),
    );
    const pdRes = await fetch(`${perDriverDisabled.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }],
      }),
    });
    expect(pdRes.status).toBe(400);
    const pdBody = (await pdRes.json()) as { error: { code: string } };
    expect(pdBody.error.code).toBe('tools_not_supported');

    // 3. toolCalling.enabled = true -> still rejects legacy functions & multimodal parts with 400
    const enabled = await boot(makeConfig({ toolCallingEnabled: true }));
    const legacyFnRes = await fetch(`${enabled.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        messages: [{ role: 'user', content: 'hi' }],
        functions: [{ name: 'legacy_fn' }],
      }),
    });
    expect(legacyFnRes.status).toBe(400);
    const legacyFnBody = (await legacyFnRes.json()) as { error: { code: string } };
    expect(legacyFnBody.error.code).toBe('tools_not_supported');

    const mmRes = await fetch(`${enabled.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
          },
        ],
      }),
    });
    expect(mmRes.status).toBe(400);
    const mmBody = (await mmRes.json()) as { error: { code: string } };
    expect(mmBody.error.code).toBe('multimodal_not_supported');
  });

  it('supports non-stream and SSE streaming for all 5 drivers plus include_usage and [DONE]', async () => {
    const cases = [
      {
        driver: 'agy',
        mode: 'agy-ndjson',
        model: 'agy/gemini-2.5-pro',
        expected: 'Xin chào từ agy!',
      },
      {
        driver: 'claude',
        mode: 'claude-ndjson',
        model: 'claude/sonnet',
        expected: 'Hello Claude!',
      },
      {
        driver: 'gemini',
        mode: 'gemini-ndjson',
        model: 'gemini/gemini-2.5-flash',
        expected: 'Chào Gemini!',
      },
      { driver: 'codex', mode: 'codex-ndjson', model: 'codex/gpt-5', expected: 'Codex reply' },
      {
        driver: 'opencode',
        mode: 'opencode-ndjson',
        model: 'opencode/anthropic/claude-sonnet-4-5',
        expected: 'OpenCode OK',
      },
    ];

    for (const tc of cases) {
      const { baseUrl } = await boot(
        makeConfig({
          agyBin: FAKE_CLI_PATH,
          claudeBin: FAKE_CLI_PATH,
          geminiBin: FAKE_CLI_PATH,
          codexBin: FAKE_CLI_PATH,
          opencodeBin: FAKE_CLI_PATH,
        }),
        { ...process.env, FAKE_CLI_MODE: tc.mode, FAKE_CLI_SPLIT_UTF8: '1' },
      );

      // Non-stream
      const nsRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: tc.model,
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });
      expect(nsRes.status).toBe(200);
      const nsBody = (await nsRes.json()) as {
        model: string;
        choices: Array<{ message: { content: string }; finish_reason: string }>;
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      };
      expect(nsBody.model).toBe(tc.model);
      expect(nsBody.choices[0]?.message.content).toBe(tc.expected);
      expect(nsBody.choices[0]?.finish_reason).toBe('stop');
      expect(nsBody.usage.total_tokens).toBe(
        nsBody.usage.prompt_tokens + nsBody.usage.completion_tokens,
      );

      // Streaming SSE
      const sRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: tc.model,
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
      expect(sRes.status).toBe(200);
      expect(sRes.headers.get('content-type')).toContain('text/event-stream');
      const rawSse = await sRes.text();
      expect(rawSse).toContain('data: [DONE]');

      const dataLines = rawSse
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6).trim())
        .filter((l) => l !== '[DONE]');
      const chunks = dataLines.map(
        (l) =>
          JSON.parse(l) as {
            choices: Array<{ delta: { content?: string }; finish_reason: string | null }>;
            usage?: { total_tokens: number };
          },
      );
      const joined = chunks.map((ch) => ch.choices[0]?.delta.content ?? '').join('');
      expect(joined).toBe(tc.expected);
      expect(chunks.some((ch) => ch.choices[0]?.finish_reason === 'stop')).toBe(true);
      expect(chunks.some((ch) => (ch.usage?.total_tokens ?? 0) > 0)).toBe(true);
    }
  }, 20000);

  it('supports plain-text fallback, rate-limit stderr -> 429, and post-first-byte SSE error', async () => {
    const plain = await boot(makeConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'plain-text',
      FAKE_CLI_SPLIT_UTF8: '1',
    });
    const plainRes = await fetch(`${plain.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'agy', messages: [{ role: 'user', content: 'hello' }] }),
    });
    expect(plainRes.status).toBe(200);
    const plainBody = (await plainRes.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(plainBody.choices[0]?.message.content).toBe('Xin chào\nDòng thứ hai: 42');
    expect(plainBody.usage.prompt_tokens).toBeGreaterThan(0);
    expect(plainBody.usage.completion_tokens).toBeGreaterThan(0);

    const rateLimit = await boot(makeConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'exit-error',
      FAKE_CLI_STDERR: 'Error: 429 quota exceeded for today',
    });
    const rlRes = await fetch(`${rateLimit.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        messages: [{ role: 'user', content: 'hello' }],
        stream: true,
      }),
    });
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get('retry-after')).toBe('30');
    const rlBody = (await rlRes.json()) as { error: { type: string } };
    expect(rlBody.error.type).toBe('rate_limit_error');

    const postErr = await boot(makeConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'post-first-byte-error',
      FAKE_CLI_STDERR: 'boom after delta',
    });
    const peRes = await fetch(`${postErr.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        messages: [{ role: 'user', content: 'hello' }],
        stream: true,
      }),
    });
    expect(peRes.status).toBe(200);
    const peText = await peRes.text();
    expect(peText).toContain('partial-');
    expect(peText).toContain('"error"');
    expect(peText).toContain('boom after delta');
    expect(peText).toContain('data: [DONE]');
  }, 15_000);

  it('kills the entire parent + child process tree within <2s on HTTP AbortSignal', async () => {
    const pidDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-pid-'));
    tempDirs.push(pidDir);
    const pidFile = path.join(pidDir, 'pids.json');

    const { baseUrl } = await boot(makeConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'spawn-child-hang',
      FAKE_CLI_PID_FILE: pidFile,
    });

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        messages: [{ role: 'user', content: 'hang' }],
        stream: true,
      }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    // Read first chunk to guarantee parent + child are up and running.
    await reader?.read();

    const pidFileReady = await waitForCondition(() => existsSync(pidFile), 2000, 15);
    expect(pidFileReady).toBe(true);
    const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      parentPid: number;
      childPid: number;
    };
    expect(isProcessAlive(parentPid)).toBe(true);
    expect(isProcessAlive(childPid)).toBe(true);

    const abortStartedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 150));
    controller.abort();
    void reader?.cancel().catch(() => {});

    const bothDead = await waitForCondition(
      () => !isProcessAlive(parentPid) && !isProcessAlive(childPid),
      2000,
      25,
    );
    const elapsedMs = Date.now() - abortStartedAt;
    expect(bothDead).toBe(true);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('enforces maxConcurrency and returns 429 rate_limit_error when queue is full', async () => {
    const { baseUrl } = await boot(makeConfig({ maxConcurrency: 1, maxQueueSize: 0 }), {
      ...process.env,
      FAKE_CLI_MODE: 'slow',
      FAKE_CLI_DELAY_MS: '350',
    });

    const [res1, res2] = await Promise.all([
      fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'agy', messages: [{ role: 'user', content: 'one' }] }),
      }),
      fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'agy', messages: [{ role: 'user', content: 'two' }] }),
      }),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 429]);

    const rejected = res1.status === 429 ? res1 : res2;
    const errBody = (await rejected.json()) as { error: { type: string; code: string } };
    expect(errBody.error.type).toBe('rate_limit_error');
    expect(errBody.error.code).toBe('rate_limit_exceeded');
  });
});
