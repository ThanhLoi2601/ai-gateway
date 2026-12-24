import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAIUpstreamAdapter } from '../../../../src/adapters/upstream/openai.js';
import { GatewayError, classifyRetryability } from '../../../../src/core/errors.js';
import { loadBridgeConfig } from '../../src/config/loader.js';
import { createBridgeLogger } from '../../src/core/types.js';
import { type BridgeServerHandle, startBridgeServer } from '../../src/index.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-cli.mjs',
);

describe('E2E: cli-bridge with ai-gateway OpenAIUpstreamAdapter', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  async function bootBridge(
    extraEnv: NodeJS.ProcessEnv = {},
    overrides: { maxConcurrency?: number; maxQueueSize?: number } = {},
  ): Promise<string> {
    const missing = path.join(tmpdir(), 'missing-cli-e2e-xyz');
    const config = loadBridgeConfig({
      env: {
        CLI_BRIDGE_HOST: '127.0.0.1',
        CLI_BRIDGE_PORT: '8790',
        CLI_BRIDGE_API_KEY: 'e2e-bridge-api-key-123456',
        CLI_BRIDGE_LOG_LEVEL: 'error',
        CLI_BRIDGE_MAX_CONCURRENCY: String(overrides.maxConcurrency ?? 3),
        CLI_BRIDGE_MAX_QUEUE_SIZE: String(overrides.maxQueueSize ?? 10),
        CLI_BRIDGE_AGY_BIN: FAKE_CLI_PATH,
        CLI_BRIDGE_CLAUDE_BIN: missing,
        CLI_BRIDGE_GEMINI_BIN: missing,
        CLI_BRIDGE_CODEX_BIN: missing,
        CLI_BRIDGE_OPENCODE_BIN: missing,
      },
    });
    config.server.port = 0;

    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cli-bridge-e2e-'));
    tempDirs.push(tempRoot);
    const handle = await startBridgeServer({
      config,
      baseEnv: { ...process.env, ...extraEnv },
      registerSignalHandlers: false,
      logger: createBridgeLogger('error', [], () => {}),
      tempRootDir: tempRoot,
    });
    handles.push(handle);
    const info = await handle.ready;
    return `http://127.0.0.1:${info.port}/v1`;
  }

  afterEach(async () => {
    while (handles.length > 0) {
      const h = handles.pop();
      if (h) {
        await h.shutdown('manual');
      }
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it('completes non-stream and SSE requests via OpenAIUpstreamAdapter and flags 503/429 as fallback-eligible', async () => {
    const baseUrl = await bootBridge({ FAKE_CLI_MODE: 'agy-ndjson', FAKE_CLI_SPLIT_UTF8: '1' });
    const adapter = new OpenAIUpstreamAdapter();
    const ctx = {
      providerId: 'host-cli-bridge',
      providerConfig: {
        type: 'openai_compat' as const,
        baseUrl,
        keys: [{ label: 'bridge', apiKey: 'e2e-bridge-api-key-123456' }],
        supportsStreamIncludeUsage: true,
      },
      credential: { label: 'bridge', apiKey: 'e2e-bridge-api-key-123456' },
      serverConfig: {
        connectTimeoutMs: 5000,
        requestTimeoutMs: 15000,
        defaultMaxTokens: 4096,
      },
      signal: new AbortController().signal,
    };

    const nonStream = await adapter.invoke(
      {
        requestId: 'req-e2e-1',
        model: 'agy/gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Chào!' }] }],
        stream: false,
      },
      ctx,
    );
    expect(nonStream.content).toEqual([
      { type: 'thinking', thinking: 'thinking...' },
      { type: 'text', text: 'Xin chào từ agy!' },
    ]);
    expect(nonStream.usage).toEqual({ inputTokens: 12, outputTokens: 8 });

    const stream = await adapter.invokeStream(
      {
        requestId: 'req-e2e-2',
        model: 'agy/gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Chào SSE!' }] }],
        stream: true,
      },
      ctx,
    );
    let text = '';
    let inputTokens = 0;
    let outputTokens = 0;
    for await (const event of stream) {
      if (event.type === 'text_delta') {
        text += event.text;
      } else if (event.type === 'usage') {
        inputTokens = event.usage.inputTokens;
        outputTokens = event.usage.outputTokens;
      }
    }
    expect(text).toBe('Xin chào từ agy!');
    expect(inputTokens).toBe(12);
    expect(outputTokens).toBe(8);

    // 503 missing driver -> retryable fallback error
    let missingError: unknown;
    try {
      await adapter.invoke(
        {
          requestId: 'req-e2e-503',
          model: 'claude/sonnet',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          stream: false,
        },
        ctx,
      );
    } catch (error) {
      missingError = error;
    }
    expect(missingError).toBeInstanceOf(GatewayError);
    expect((missingError as GatewayError).status).toBe(503);
    expect(classifyRetryability(missingError).fallbackNextTarget).toBe(true);

    // 429 concurrency limit -> retryable fallback error
    const rlBaseUrl = await bootBridge(
      { FAKE_CLI_MODE: 'slow', FAKE_CLI_DELAY_MS: '300' },
      { maxConcurrency: 1, maxQueueSize: 0 },
    );
    const rlCtx = { ...ctx, providerConfig: { ...ctx.providerConfig, baseUrl: rlBaseUrl } };
    const results = await Promise.allSettled([
      adapter.invoke(
        {
          requestId: 'req-rl-1',
          model: 'agy',
          messages: [{ role: 'user', content: [{ type: 'text', text: '1' }] }],
          stream: false,
        },
        rlCtx,
      ),
      adapter.invoke(
        {
          requestId: 'req-rl-2',
          model: 'agy',
          messages: [{ role: 'user', content: [{ type: 'text', text: '2' }] }],
          stream: false,
        },
        rlCtx,
      ),
    ]);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected).toBeDefined();
    if (rejected?.status === 'rejected') {
      expect(rejected.reason).toBeInstanceOf(GatewayError);
      expect((rejected.reason as GatewayError).status).toBe(429);
      expect(classifyRetryability(rejected.reason).fallbackNextTarget).toBe(true);
    }
  }, 15000);
});
