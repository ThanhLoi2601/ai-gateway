import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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

const SAMPLE_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'read',
      description: 'Read a file from the workspace.',
      parameters: {
        type: 'object',
        required: ['filePath'],
        properties: {
          filePath: { type: 'string', description: 'Relative path to read' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'grep',
      description: 'Search text across files.',
      parameters: {
        type: 'object',
        required: ['pattern'],
        properties: {
          pattern: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'glob',
      description: 'Find files by glob pattern.',
      parameters: {
        type: 'object',
        required: ['pattern'],
        properties: {
          pattern: { type: 'string' },
        },
      },
    },
  },
];

interface ParsedSseResult {
  content: string;
  toolCalls: Array<{
    index: number;
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
  finishReason: string | null;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  hasDone: boolean;
}

function parseOpenAiSse(rawSse: string): ParsedSseResult {
  const hasDone = rawSse.includes('data: [DONE]');
  const dataLines = rawSse
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6).trim())
    .filter((line) => line.length > 0 && line !== '[DONE]');

  let content = '';
  let finishReason: string | null = null;
  let usage: ParsedSseResult['usage'];
  const callsByIndex = new Map<
    number,
    { index: number; id: string; type: string; function: { name: string; arguments: string } }
  >();

  for (const line of dataLines) {
    const parsed = JSON.parse(line) as {
      choices?: Array<{
        delta?: {
          content?: string;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            type?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };

    if (parsed.usage) {
      usage = parsed.usage;
    }

    const choice = parsed.choices?.[0];
    if (!choice) {
      continue;
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = choice.finish_reason;
    }
    if (typeof choice.delta?.content === 'string') {
      content += choice.delta.content;
    }
    if (Array.isArray(choice.delta?.tool_calls)) {
      for (const tc of choice.delta.tool_calls) {
        const idx = tc.index ?? 0;
        const existing = callsByIndex.get(idx) ?? {
          index: idx,
          id: '',
          type: 'function',
          function: { name: '', arguments: '' },
        };
        if (tc.id) {
          existing.id = tc.id;
        }
        if (tc.type) {
          existing.type = tc.type;
        }
        if (tc.function?.name) {
          existing.function.name += tc.function.name;
        }
        if (tc.function?.arguments) {
          existing.function.arguments += tc.function.arguments;
        }
        callsByIndex.set(idx, existing);
      }
    }
  }

  return {
    content,
    toolCalls: [...callsByIndex.values()].sort((a, b) => a.index - b.index),
    finishReason,
    usage,
    hasDone,
  };
}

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

function makeAllDriversConfig(
  overrides: Partial<{
    toolCallingEnabled: boolean;
    maxRepairAttempts: number;
    apiKey: string;
  }> = {},
): BridgeConfig {
  const env: NodeJS.ProcessEnv = {
    CLI_BRIDGE_HOST: '127.0.0.1',
    CLI_BRIDGE_PORT: '8790',
    CLI_BRIDGE_LOG_LEVEL: 'debug',
    CLI_BRIDGE_AGY_BIN: FAKE_CLI_PATH,
    CLI_BRIDGE_CLAUDE_BIN: FAKE_CLI_PATH,
    CLI_BRIDGE_GEMINI_BIN: FAKE_CLI_PATH,
    CLI_BRIDGE_CODEX_BIN: FAKE_CLI_PATH,
    CLI_BRIDGE_OPENCODE_BIN: FAKE_CLI_PATH,
  };
  if (overrides.toolCallingEnabled !== undefined) {
    env.CLI_BRIDGE_TOOL_CALLING_ENABLED = String(overrides.toolCallingEnabled);
  }
  if (overrides.apiKey) {
    env.CLI_BRIDGE_API_KEY = overrides.apiKey;
  }
  const config = loadBridgeConfig({ env });
  config.server.port = 0;
  if (overrides.maxRepairAttempts !== undefined) {
    config.toolCalling.maxRepairAttempts = overrides.maxRepairAttempts;
  }
  return config;
}

describe('cli-bridge v1.4 tool calling integration', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  async function boot(
    config: BridgeConfig,
    baseEnv: NodeJS.ProcessEnv = process.env,
    logSink?: (line: string) => void,
  ): Promise<{ handle: BridgeServerHandle; baseUrl: string; tempRoot: string }> {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cli-bridge-tools-'));
    tempDirs.push(tempRoot);
    config.server.profilesDir = path.join(tempRoot, 'profiles');
    const handle = await startBridgeServer({
      config,
      baseEnv,
      registerSignalHandlers: false,
      logger: createBridgeLogger(
        logSink ? 'debug' : 'error',
        config.server.apiKey ? [config.server.apiKey] : [],
        logSink ?? (() => {}),
      ),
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
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
      }
    }
  });

  it('completes a 2-turn tool_calls -> role=tool -> final answer flow for both stream=false and stream=true', async () => {
    const { baseUrl } = await boot(makeAllDriversConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-multi-turn',
      FAKE_CLI_SPLIT_UTF8: '1',
      FAKE_CLI_PREAMBLE: 'Let me read package.json.\n',
    });

    // --- Non-stream 2-turn flow ---
    const nsTurn1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy/gemini-2.5-pro',
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'What is the package name?' }] },
        ],
      }),
    });
    expect(nsTurn1.status).toBe(200);
    const nsBody1 = (await nsTurn1.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          role: string;
          content: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };
    expect(nsBody1.choices[0]?.finish_reason).toBe('tool_calls');
    expect(nsBody1.choices[0]?.message.content).toBe('Let me read package.json.\n');
    expect(nsBody1.choices[0]?.message.tool_calls).toHaveLength(1);
    const call1 = nsBody1.choices[0]?.message.tool_calls?.[0];
    expect(call1?.id).toMatch(/^call_[A-Za-z0-9_-]{16}$/);
    expect(call1?.type).toBe('function');
    expect(call1?.function.name).toBe('read');
    expect(JSON.parse(call1?.function.arguments ?? '{}')).toEqual({ filePath: 'package.json' });

    const nsTurn2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy/gemini-2.5-pro',
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [
          { role: 'user', content: 'What is the package name?' },
          {
            role: 'assistant',
            content: 'Let me read package.json.\n',
            tool_calls: [call1],
          },
          {
            role: 'tool',
            tool_call_id: call1?.id,
            content: '{"name":"unified-ai-provider"}',
          },
        ],
      }),
    });
    expect(nsTurn2.status).toBe(200);
    const nsBody2 = (await nsTurn2.json()) as {
      choices: Array<{
        finish_reason: string;
        message: { content: string; tool_calls?: unknown[] };
      }>;
    };
    expect(nsBody2.choices[0]?.finish_reason).toBe('stop');
    expect(nsBody2.choices[0]?.message.tool_calls).toBeUndefined();
    expect(nsBody2.choices[0]?.message.content).toBe(
      'Final answer: package is unified-ai-provider.',
    );

    // --- Streaming SSE 2-turn flow ---
    const sTurn1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy/gemini-2.5-pro',
        stream: true,
        stream_options: { include_usage: true },
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'What is the package name?' }],
      }),
    });
    expect(sTurn1.status).toBe(200);
    const sse1 = parseOpenAiSse(await sTurn1.text());
    expect(sse1.hasDone).toBe(true);
    expect(sse1.content).toBe('Let me read package.json.\n');
    expect(sse1.finishReason).toBe('tool_calls');
    expect(sse1.toolCalls).toHaveLength(1);
    expect(sse1.toolCalls[0]?.index).toBe(0);
    expect(sse1.toolCalls[0]?.id).toMatch(/^call_[A-Za-z0-9_-]{16}$/);
    expect(sse1.toolCalls[0]?.function.name).toBe('read');
    expect(JSON.parse(sse1.toolCalls[0]?.function.arguments ?? '{}')).toEqual({
      filePath: 'package.json',
    });
    expect((sse1.usage?.total_tokens ?? 0) > 0).toBe(true);

    const sTurn2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy/gemini-2.5-pro',
        stream: true,
        stream_options: { include_usage: true },
        tools: SAMPLE_TOOLS,
        messages: [
          { role: 'user', content: 'What is the package name?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: sse1.toolCalls[0]?.id,
                type: 'function',
                function: sse1.toolCalls[0]?.function,
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: sse1.toolCalls[0]?.id,
            content: '{"name":"unified-ai-provider"}',
          },
        ],
      }),
    });
    expect(sTurn2.status).toBe(200);
    const sse2 = parseOpenAiSse(await sTurn2.text());
    expect(sse2.hasDone).toBe(true);
    expect(sse2.finishReason).toBe('stop');
    expect(sse2.toolCalls).toEqual([]);
    expect(sse2.content).toBe('Final answer: package is unified-ai-provider.');
  }, 15000);

  it('supports parallel tool calls (3 calls with indices 0, 1, 2) and enforces parallel_tool_calls=false', async () => {
    const { baseUrl } = await boot(makeAllDriversConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-parallel',
      FAKE_CLI_SPLIT_UTF8: '1',
    });

    // Stream parallel
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Inspect everything' }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const sse = parseOpenAiSse(await streamRes.text());
    expect(sse.finishReason).toBe('tool_calls');
    expect(sse.toolCalls).toHaveLength(3);
    expect(sse.toolCalls.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(sse.toolCalls.map((c) => c.function.name)).toEqual(['read', 'grep', 'glob']);
    expect(new Set(sse.toolCalls.map((c) => c.id)).size).toBe(3);

    // Non-stream with parallel_tool_calls: false -> capped at 1 tool call
    const singleRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: false,
        tools: SAMPLE_TOOLS,
        parallel_tool_calls: false,
        messages: [{ role: 'user', content: 'Inspect one thing' }],
      }),
    });
    expect(singleRes.status).toBe(200);
    const singleBody = (await singleRes.json()) as {
      choices: Array<{
        finish_reason: string;
        message: { tool_calls: Array<{ function: { name: string } }> };
      }>;
    };
    expect(singleBody.choices[0]?.finish_reason).toBe('tool_calls');
    expect(singleBody.choices[0]?.message.tool_calls).toHaveLength(1);
    expect(singleBody.choices[0]?.message.tool_calls[0]?.function.name).toBe('read');
  });

  it('bypasses tool extraction when tool_choice=none and streams plain text verbatim', async () => {
    const { baseUrl } = await boot(makeAllDriversConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-always-plain',
    });

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: SAMPLE_TOOLS,
        tool_choice: 'none',
        messages: [{ role: 'user', content: 'Just answer in text' }],
      }),
    });
    expect(res.status).toBe(200);
    const sse = parseOpenAiSse(await res.text());
    expect(sse.finishReason).toBe('stop');
    expect(sse.toolCalls).toEqual([]);
    expect(sse.content).toContain('<gw_tool_call>');
  });

  it('runs 1-turn repair before first-byte when attempt 1 returns malformed JSON or omits required tool call', async () => {
    // 1. Malformed JSON repaired (both non-stream & stream)
    const malformed = await boot(makeAllDriversConfig({ maxRepairAttempts: 1 }), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-repair-malformed-json',
    });

    const nsRes = await fetch(`${malformed.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Read repaired.ts' }],
      }),
    });
    expect(nsRes.status).toBe(200);
    const nsBody = (await nsRes.json()) as {
      choices: Array<{
        finish_reason: string;
        message: { tool_calls: Array<{ function: { name: string; arguments: string } }> };
      }>;
    };
    expect(nsBody.choices[0]?.finish_reason).toBe('tool_calls');
    expect(nsBody.choices[0]?.message.tool_calls[0]?.function.name).toBe('read');
    expect(
      JSON.parse(nsBody.choices[0]?.message.tool_calls[0]?.function.arguments ?? '{}'),
    ).toEqual({
      filePath: 'repaired.ts',
    });

    const sRes = await fetch(`${malformed.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Read repaired.ts' }],
      }),
    });
    expect(sRes.status).toBe(200);
    const sse = parseOpenAiSse(await sRes.text());
    expect(sse.finishReason).toBe('tool_calls');
    expect(sse.toolCalls).toHaveLength(1);
    expect(JSON.parse(sse.toolCalls[0]?.function.arguments ?? '{}')).toEqual({
      filePath: 'repaired.ts',
    });

    // 2. tool_choice=required missing tool on attempt 1 -> buffered + repaired before first-byte
    const missingReq = await boot(makeAllDriversConfig({ maxRepairAttempts: 1 }), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-repair-missing-required',
    });

    for (const stream of [false, true]) {
      const res = await fetch(`${missingReq.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'agy',
          stream,
          tools: SAMPLE_TOOLS,
          tool_choice: 'required',
          messages: [{ role: 'user', content: 'Must call read' }],
        }),
      });
      expect(res.status).toBe(200);
      if (stream) {
        const parsed = parseOpenAiSse(await res.text());
        expect(parsed.finishReason).toBe('tool_calls');
        expect(parsed.toolCalls).toHaveLength(1);
        expect(JSON.parse(parsed.toolCalls[0]?.function.arguments ?? '{}')).toEqual({
          filePath: 'required-repaired.ts',
        });
      } else {
        const body = (await res.json()) as {
          choices: Array<{
            finish_reason: string;
            message: { tool_calls: Array<{ function: { arguments: string } }> };
          }>;
        };
        expect(body.choices[0]?.finish_reason).toBe('tool_calls');
        expect(
          JSON.parse(body.choices[0]?.message.tool_calls[0]?.function.arguments ?? '{}'),
        ).toEqual({
          filePath: 'required-repaired.ts',
        });
      }
    }
  }, 15000);

  it('returns HTTP 502 tool_choice_not_satisfied when required/forced repair fails, and safely falls back to text in auto mode', async () => {
    const broken = await boot(makeAllDriversConfig({ maxRepairAttempts: 1 }), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-always-invalid',
    });

    // Required & forced fail with 502 tool_choice_not_satisfied (both stream=false and stream=true)
    for (const stream of [false, true]) {
      for (const toolChoice of [
        'required',
        { type: 'function', function: { name: 'read' } },
      ] as const) {
        const res = await fetch(`${broken.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'agy',
            stream,
            tools: SAMPLE_TOOLS,
            tool_choice: toolChoice,
            messages: [{ role: 'user', content: 'Must call a tool' }],
          }),
        });
        expect(res.status).toBe(502);
        const body = (await res.json()) as { error: { type: string; code: string } };
        expect(body.error.type).toBe('api_error');
        expect(body.error.code).toBe('tool_choice_not_satisfied');
      }
    }

    // Auto mode falls back to raw text safely (never swallows message, never emits broken tool_calls)
    const autoNs = await fetch(`${broken.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: false,
        tools: SAMPLE_TOOLS,
        tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Maybe call tool' }],
      }),
    });
    expect(autoNs.status).toBe(200);
    const autoNsBody = (await autoNs.json()) as {
      choices: Array<{ finish_reason: string; message: { content: string; tool_calls?: unknown } }>;
    };
    expect(autoNsBody.choices[0]?.finish_reason).toBe('stop');
    expect(autoNsBody.choices[0]?.message.tool_calls).toBeUndefined();
    expect(autoNsBody.choices[0]?.message.content).toContain('{still broken json}');

    const autoStream = await fetch(`${broken.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: SAMPLE_TOOLS,
        tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Maybe call tool' }],
      }),
    });
    expect(autoStream.status).toBe(200);
    const autoSse = parseOpenAiSse(await autoStream.text());
    expect(autoSse.finishReason).toBe('stop');
    expect(autoSse.toolCalls).toEqual([]);
    expect(autoSse.content).toContain('{still broken json}');
  }, 15000);

  it('enforces native-tool suppression flags and isolated temp config files for all 5 drivers and cleans up isolatedEmptyDir', async () => {
    const { baseUrl, tempRoot } = await boot(makeAllDriversConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'inspect',
    });

    const inspectDriver = async (model: string) => {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          tools: SAMPLE_TOOLS,
          tool_choice: 'none',
          messages: [{ role: 'user', content: 'inspect flags' }],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
      return JSON.parse(body.choices[0]?.message.content ?? '{}') as {
        cwd: string;
        cwdFiles: Record<string, string>;
        argv: string[];
        stdin: string;
      };
    };

    const claude = await inspectDriver('claude/sonnet');
    expect(claude.argv).toContain('--tools');
    expect(claude.argv[claude.argv.indexOf('--tools') + 1]).toBe('');
    expect(claude.argv).toContain('--strict-mcp-config');
    expect(claude.argv).toContain('--permission-mode');
    expect(claude.argv).toContain('plan');
    expect(claude.argv).toContain('--max-turns');
    expect(claude.argv).toContain('1');
    expect(claude.argv).toContain('--no-session-persistence');
    expect(existsSync(claude.cwd)).toBe(false);

    const opencode = await inspectDriver('opencode/anthropic/claude-sonnet-4-5');
    expect(opencode.argv).toEqual(['run', '--format', 'json', '-m', 'anthropic/claude-sonnet-4-5']);
    expect(JSON.parse(opencode.cwdFiles['opencode.json'] ?? '{}')).toEqual({
      tools: { '*': false },
      mcp: {},
    });
    expect(existsSync(opencode.cwd)).toBe(false);

    const gemini = await inspectDriver('gemini/gemini-2.5-pro');
    expect(gemini.argv).toContain('--sandbox');
    expect(JSON.parse(gemini.cwdFiles['.gemini/settings.json'] ?? '{}')).toEqual({
      mcpServers: {},
      tools: { exclude: ['*'] },
    });
    expect(existsSync(gemini.cwd)).toBe(false);

    const codex = await inspectDriver('codex/gpt-5');
    expect(codex.argv).toContain('--sandbox');
    expect(codex.argv).toContain('read-only');
    expect(codex.argv).toContain('--skip-git-repo-check');
    expect(codex.argv).toContain('--ephemeral');
    expect(codex.argv).toContain('--web-search');
    expect(codex.argv[codex.argv.indexOf('--web-search') + 1]).toBe('disabled');
    expect(codex.argv).toContain('--no-subagents');
    expect(codex.argv).toContain('--no-read-memories');
    expect(codex.argv).toContain('--disable');
    expect(codex.argv).toContain('shell_tool');
    expect(codex.argv).toContain('unified_exec');
    expect(codex.argv).toContain('view_image');
    expect(codex.argv).toContain('-c');
    expect(codex.argv).toContain('mcp_servers={}');
    expect(codex.argv[codex.argv.length - 1]).toBe('-');
    expect(existsSync(codex.cwd)).toBe(false);

    const agy = await inspectDriver('agy/gemini-2.5-pro');
    expect(agy.argv).not.toContain('--print');
    expect(agy.argv).not.toContain('-p');
    expect(agy.argv).not.toContain('--prompt');
    expect(agy.argv).toContain('--output-format');
    expect(agy.argv).toContain('stream-json');
    expect(agy.argv).toContain('--disable-slash-commands');
    expect(agy.argv).toContain('--sandbox');
    expect(agy.argv).toContain('--mode');
    expect(agy.argv).toContain('plan');
    expect(existsSync(agy.cwd)).toBe(false);

    // Every per-request isolatedEmptyDir under tempRoot must have been recursively deleted.
    expect(readdirSync(tempRoot)).toEqual([]);
  }, 15000);

  it('suppresses NDJSON native tool events without forwarding them and logs WARN metadata with zero secret leakage', async () => {
    const logs: string[] = [];
    const { baseUrl } = await boot(
      makeAllDriversConfig(),
      { ...process.env, FAKE_CLI_MODE: 'tool-native-suppressed' },
      (line) => logs.push(line),
    );

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Run check' }],
      }),
    });
    expect(res.status).toBe(200);
    const rawSse = await res.text();
    const sse = parseOpenAiSse(rawSse);

    // Native tool args never reach the client
    expect(rawSse).not.toContain('SECRET_NATIVE_TOOL_ARG_DO_NOT_LOG');
    expect(rawSse).not.toContain('SECRET_NATIVE_GEMINI_PATH');
    expect(rawSse).not.toContain('SECRET_CODEX_CMD_ARG');

    // Valid <gw_tool_call> still succeeds cleanly
    expect(sse.finishReason).toBe('tool_calls');
    expect(sse.toolCalls).toHaveLength(1);
    expect(sse.toolCalls[0]?.function.name).toBe('read');

    // Logs emit WARN native_tool_attempt_suppressed with metadata only (zero args/prompt)
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const suppressedLogs = parsedLogs.filter((l) => l.msg === 'native_tool_attempt_suppressed');
    expect(suppressedLogs).toHaveLength(3);
    expect(suppressedLogs.every((l) => l.level === 'warn')).toBe(true);
    const allLogsText = logs.join('\n');
    expect(allLogsText).not.toContain('SECRET_NATIVE_TOOL_ARG_DO_NOT_LOG');
    expect(allLogsText).not.toContain('SECRET_NATIVE_GEMINI_PATH');
    expect(allLogsText).not.toContain('SECRET_CODEX_CMD_ARG');
  });

  it('kills the entire process tree within <2s on AbortSignal both mid-tool-streaming and mid-repair', async () => {
    // 1. Abort mid-tool-streaming
    const pidDir1 = mkdtempSync(path.join(tmpdir(), 'cli-bridge-abort-stream-'));
    tempDirs.push(pidDir1);
    const pidFile1 = path.join(pidDir1, 'pids.json');
    const streamSrv = await boot(makeAllDriversConfig(), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-stream-hang',
      FAKE_CLI_PID_FILE: pidFile1,
    });

    const controller1 = new AbortController();
    const res1 = await fetch(`${streamSrv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Stream and hang' }],
      }),
      signal: controller1.signal,
    });
    expect(res1.status).toBe(200);
    const reader = res1.body?.getReader();
    await reader?.read();

    expect(await waitForCondition(() => existsSync(pidFile1), 2000, 15)).toBe(true);
    const pids1 = JSON.parse(readFileSync(pidFile1, 'utf8')) as {
      parentPid: number;
      childPid: number;
    };
    expect(isProcessAlive(pids1.parentPid)).toBe(true);
    expect(isProcessAlive(pids1.childPid)).toBe(true);

    const t1 = Date.now();
    controller1.abort();
    void reader?.cancel().catch(() => {});
    expect(
      await waitForCondition(
        () => !isProcessAlive(pids1.parentPid) && !isProcessAlive(pids1.childPid),
        2000,
        25,
      ),
    ).toBe(true);
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(
      await waitForCondition(
        () => {
          const stats = streamSrv.handle.limiter.getStats();
          return (
            stats.active === 0 && stats.queued === 0 && readdirSync(streamSrv.tempRoot).length === 0
          );
        },
        3000,
        25,
      ),
    ).toBe(true);

    // 2. Abort mid-repair (pre-first-byte repair turn hangs)
    const pidDir2 = mkdtempSync(path.join(tmpdir(), 'cli-bridge-abort-repair-'));
    tempDirs.push(pidDir2);
    const pidFile2 = path.join(pidDir2, 'pids.json');
    const repairSrv = await boot(makeAllDriversConfig({ maxRepairAttempts: 1 }), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-repair-hang',
      FAKE_CLI_PID_FILE: pidFile2,
    });

    const controller2 = new AbortController();
    const reqPromise = fetch(`${repairSrv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: SAMPLE_TOOLS,
        tool_choice: 'required',
        messages: [{ role: 'user', content: 'Repair and hang' }],
      }),
      signal: controller2.signal,
    }).catch(() => null);

    expect(await waitForCondition(() => existsSync(pidFile2), 4000, 20)).toBe(true);
    const pids2 = JSON.parse(readFileSync(pidFile2, 'utf8')) as {
      parentPid: number;
      childPid: number;
    };
    expect(isProcessAlive(pids2.parentPid)).toBe(true);
    expect(isProcessAlive(pids2.childPid)).toBe(true);

    const t2 = Date.now();
    controller2.abort();
    await reqPromise;
    expect(
      await waitForCondition(
        () => !isProcessAlive(pids2.parentPid) && !isProcessAlive(pids2.childPid),
        2000,
        25,
      ),
    ).toBe(true);
    expect(Date.now() - t2).toBeLessThan(2000);
    expect(
      await waitForCondition(
        () => {
          const stats = repairSrv.handle.limiter.getStats();
          return (
            stats.active === 0 && stats.queued === 0 && readdirSync(repairSrv.tempRoot).length === 0
          );
        },
        3000,
        25,
      ),
    ).toBe(true);
  }, 15000);

  it('propagates same-chunk NDJSON error in tool-calling streaming mode without swallowing it or recording false success', async () => {
    const profilesDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-errchunk-profiles-'));
    tempDirs.push(profilesDir);
    const config = makeAllDriversConfig();
    config.server.profilesDir = profilesDir;

    const { baseUrl, handle } = await boot(config, {
      ...process.env,
      FAKE_CLI_MODE: 'tool-same-chunk-error',
    });

    const acc = handle.accountStore.create({ driver: 'claude', label: 'acc-same-chunk' });
    handle.accountStore.updateRuntimeState(acc.id, { status: 'authenticated' });
    const initialLastUsed = handle.accountStore.getById(acc.id)?.lastUsedAt;

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude/sonnet',
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Stream with same-chunk NDJSON error' }],
      }),
    });
    expect(res.status).toBe(200);
    const rawSse = await res.text();

    expect(rawSse).toContain('partial-chunk-');
    expect(rawSse).toContain('"error"');
    expect(rawSse).toContain('Same-chunk NDJSON stream failure');
    expect(rawSse).toContain('data: [DONE]');
    expect(rawSse).not.toContain('"finish_reason":"stop"');
    expect(rawSse).not.toContain('"finish_reason":"tool_calls"');
    expect(handle.accountStore.getById(acc.id)?.lastUsedAt).toBe(initialLastUsed);
  });

  it('records accountPool cooldown when 1-turn repair fails with 429 rate limit (non-stream and stream)', async () => {
    for (const stream of [false, true]) {
      const profilesDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-repair429-profiles-'));
      tempDirs.push(profilesDir);
      const config = makeAllDriversConfig({ maxRepairAttempts: 1 });
      config.server.profilesDir = profilesDir;

      const { baseUrl, handle } = await boot(config, {
        ...process.env,
        FAKE_CLI_MODE: 'tool-repair-rate-limit',
      });

      const acc = handle.accountStore.create({ driver: 'claude', label: 'acc-repair-rl' });
      handle.accountStore.updateRuntimeState(acc.id, { status: 'authenticated' });

      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'claude/sonnet',
          stream,
          tools: SAMPLE_TOOLS,
          tool_choice: 'required',
          messages: [{ role: 'user', content: 'Trigger repair rate limit' }],
        }),
      });
      expect(res.status).toBe(429);
      const updated = handle.accountStore.getById(acc.id);
      expect(updated?.lastErrorCode).toBe('429');
      expect((updated?.consecutiveErrors ?? 0) >= 1).toBe(true);
      expect((updated?.cooldownUntil ?? 0) > Date.now()).toBe(true);
    }
  });

  it('passes redaction audit: zero prompt, tool schema, tool args, or role=tool secrets in logs while logging safe metadata', async () => {
    const logs: string[] = [];
    const PROMPT_SECRET = 'TOP_SECRET_USER_PROMPT_VALUE_98765';
    const SCHEMA_SECRET = 'TOP_SECRET_SCHEMA_DESC_54321';
    const ARG_SECRET = 'TOP_SECRET_FILE_PATH_XYZ.env';
    const TOOL_RESULT_SECRET = 'DATABASE_PASSWORD=SUPER_SECRET_DB_PASS_112233';

    const { baseUrl } = await boot(
      makeAllDriversConfig({ apiKey: 'bridge-audit-secret-key-999' }),
      {
        ...process.env,
        FAKE_CLI_MODE: 'tool-multi-turn',
        FAKE_CLI_TOOL_FILE: ARG_SECRET,
      },
      (line) => logs.push(line),
    );

    const toolsWithSecretDesc = [
      {
        type: 'function' as const,
        function: {
          name: 'read',
          description: `Reads file (${SCHEMA_SECRET})`,
          parameters: {
            type: 'object',
            required: ['filePath'],
            properties: { filePath: { type: 'string' } },
          },
        },
      },
    ];

    // Turn 1: produces tool call containing ARG_SECRET
    const res1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer bridge-audit-secret-key-999',
      },
      body: JSON.stringify({
        model: 'agy',
        stream: false,
        tools: toolsWithSecretDesc,
        messages: [{ role: 'user', content: `Please inspect ${PROMPT_SECRET}` }],
      }),
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      choices: Array<{
        message: {
          tool_calls: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };
    const tc = body1.choices[0]?.message.tool_calls[0];
    expect(tc?.function.arguments).toContain(ARG_SECRET);

    // Turn 2: sends role=tool with TOOL_RESULT_SECRET
    const res2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer bridge-audit-secret-key-999',
      },
      body: JSON.stringify({
        model: 'agy',
        stream: true,
        tools: toolsWithSecretDesc,
        messages: [
          { role: 'user', content: `Please inspect ${PROMPT_SECRET}` },
          { role: 'assistant', content: null, tool_calls: [tc] },
          { role: 'tool', tool_call_id: tc?.id, content: TOOL_RESULT_SECRET },
        ],
      }),
    });
    expect(res2.status).toBe(200);
    await res2.text();

    expect(logs.length).toBeGreaterThanOrEqual(2);
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain(PROMPT_SECRET);
    expect(joinedLogs).not.toContain(SCHEMA_SECRET);
    expect(joinedLogs).not.toContain(ARG_SECRET);
    expect(joinedLogs).not.toContain(TOOL_RESULT_SECRET);
    expect(joinedLogs).not.toContain('bridge-audit-secret-key-999');

    const completedLogs = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === 'cli_request_completed');
    expect(completedLogs).toHaveLength(2);
    expect(completedLogs[0]).toMatchObject({
      driver: 'agy',
      accountLabel: 'system-default',
      toolsCount: 1,
      parsedToolCallsCount: 1,
      toolNames: ['read'],
      repairAttempted: false,
    });
    expect(typeof completedLogs[0]?.requestId).toBe('string');
    expect(typeof completedLogs[0]?.latencyMs).toBe('number');
  });

  it('triggers 1-turn repair when preamble + suppressed native tool event (command_execution / tool_use / functionCall) produces 0 gw_tool_call in both stream=false and stream=true', async () => {
    for (const nativeKind of ['command_execution', 'tool_use', 'functionCall'] as const) {
      const logs: string[] = [];
      const { baseUrl } = await boot(
        makeAllDriversConfig({ maxRepairAttempts: 1 }),
        {
          ...process.env,
          FAKE_CLI_MODE: 'tool-native-suppressed-preamble-repair',
          FAKE_CLI_NATIVE_KIND: nativeKind,
          FAKE_CLI_SPLIT_UTF8: '1',
        },
        (line) => logs.push(line),
      );

      // Non-stream auto mode
      const nsRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'codex/gpt-5',
          stream: false,
          tools: SAMPLE_TOOLS,
          tool_choice: 'auto',
          messages: [{ role: 'user', content: 'Kiểm tra các project đang chạy' }],
        }),
      });
      expect(nsRes.status).toBe(200);
      const nsBody = (await nsRes.json()) as {
        choices: Array<{
          finish_reason: string;
          message: {
            tool_calls?: Array<{ function: { name: string; arguments: string } }>;
          };
        }>;
      };
      expect(nsBody.choices[0]?.finish_reason).toBe('tool_calls');
      expect(nsBody.choices[0]?.message.tool_calls).toHaveLength(1);
      expect(nsBody.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('read');
      expect(
        JSON.parse(nsBody.choices[0]?.message.tool_calls?.[0]?.function.arguments ?? '{}'),
      ).toEqual({ filePath: 'repaired-from-native.ts' });

      // Streaming SSE auto mode (preamble held pre-first-byte -> repair emits clean tool_calls)
      const sRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'codex/gpt-5',
          stream: true,
          tools: SAMPLE_TOOLS,
          tool_choice: 'auto',
          messages: [{ role: 'user', content: 'Kiểm tra các project đang chạy' }],
        }),
      });
      expect(sRes.status).toBe(200);
      const rawSse = await sRes.text();
      const sse = parseOpenAiSse(rawSse);
      expect(sse.hasDone).toBe(true);
      expect(sse.finishReason).toBe('tool_calls');
      expect(sse.toolCalls).toHaveLength(1);
      expect(sse.toolCalls[0]?.function.name).toBe('read');
      expect(JSON.parse(sse.toolCalls[0]?.function.arguments ?? '{}')).toEqual({
        filePath: 'repaired-from-native.ts',
      });
      expect(rawSse).not.toContain('SECRET_NATIVE_REPAIR_ARG');
      expect(logs.join('\n')).not.toContain('SECRET_NATIVE_REPAIR_ARG');
    }
  }, 20000);

  it('preserves codex multi-item commentary + final_answer tool call without dropping item_1 (stream=false and stream=true)', async () => {
    const { baseUrl } = await boot(makeAllDriversConfig({ maxRepairAttempts: 0 }), {
      ...process.env,
      FAKE_CLI_MODE: 'codex-commentary-then-tool',
      FAKE_CLI_SPLIT_UTF8: '1',
    });

    const nsRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'codex/gpt-5',
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Kiểm tra các project đang chạy' }],
      }),
    });
    expect(nsRes.status).toBe(200);
    const nsBody = (await nsRes.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          content: string | null;
          tool_calls?: Array<{ function: { name: string; arguments: string } }>;
        };
      }>;
    };
    expect(nsBody.choices[0]?.finish_reason).toBe('tool_calls');
    expect(nsBody.choices[0]?.message.content).toContain(
      'Mình sẽ kiểm tra các tiến trình đang chạy.',
    );
    expect(nsBody.choices[0]?.message.tool_calls).toHaveLength(1);
    expect(nsBody.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('read');

    const sRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'codex/gpt-5',
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'Kiểm tra các project đang chạy' }],
      }),
    });
    expect(sRes.status).toBe(200);
    const sse = parseOpenAiSse(await sRes.text());
    expect(sse.finishReason).toBe('tool_calls');
    expect(sse.content).toContain('Mình sẽ kiểm tra các tiến trình đang chạy.');
    expect(sse.toolCalls).toHaveLength(1);
    expect(sse.toolCalls[0]?.function.name).toBe('read');
  }, 15000);

  it('kills process tree, releases semaphore, and cleans temp dir when AbortSignal fires during native-tool-suppression repair', async () => {
    const pidDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-abort-native-repair-'));
    tempDirs.push(pidDir);
    const pidFile = path.join(pidDir, 'pids.json');
    const srv = await boot(makeAllDriversConfig({ maxRepairAttempts: 1 }), {
      ...process.env,
      FAKE_CLI_MODE: 'tool-native-suppressed-repair-hang',
      FAKE_CLI_PID_FILE: pidFile,
    });

    const controller = new AbortController();
    const reqPromise = fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'codex/gpt-5',
        stream: true,
        tools: SAMPLE_TOOLS,
        tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Abort during native-tool repair' }],
      }),
      signal: controller.signal,
    }).catch(() => null);

    expect(await waitForCondition(() => existsSync(pidFile), 4000, 20)).toBe(true);
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      parentPid: number;
      childPid: number;
    };
    expect(isProcessAlive(pids.parentPid)).toBe(true);
    expect(isProcessAlive(pids.childPid)).toBe(true);

    const t0 = Date.now();
    controller.abort();
    await reqPromise;
    expect(
      await waitForCondition(
        () => !isProcessAlive(pids.parentPid) && !isProcessAlive(pids.childPid),
        2000,
        25,
      ),
    ).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(
      await waitForCondition(
        () => {
          const stats = srv.handle.limiter.getStats();
          return stats.active === 0 && stats.queued === 0 && readdirSync(srv.tempRoot).length === 0;
        },
        3000,
        25,
      ),
    ).toBe(true);
  }, 15000);

  it('flushes heldAutoEvents early when post-suppression stream exceeds byte (64KB) or event (200) cap without unbounded buffering', async () => {
    for (const [overflowKind, expectedLen] of [
      ['bytes', 20 * 4096],
      ['events', 210],
    ] as const) {
      const { baseUrl } = await boot(makeAllDriversConfig({ maxRepairAttempts: 1 }), {
        ...process.env,
        FAKE_CLI_MODE: 'tool-native-suppressed-long-stream',
        FAKE_CLI_OVERFLOW_KIND: overflowKind,
      });

      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'codex/gpt-5',
          stream: true,
          tools: SAMPLE_TOOLS,
          tool_choice: 'auto',
          messages: [{ role: 'user', content: 'Long output after suppressed native tool' }],
        }),
      });
      expect(res.status).toBe(200);
      const rawSse = await res.text();
      const sse = parseOpenAiSse(rawSse);
      expect(sse.hasDone).toBe(true);
      expect(sse.finishReason).toBe('stop');
      expect(sse.toolCalls).toEqual([]);
      expect(sse.content).not.toContain('UNEXPECTED_REPAIR_TRIGGERED');
      expect(rawSse).not.toContain('SECRET_OVERFLOW_CMD');
      expect(sse.content.length).toBe(expectedLen);
    }
  }, 15000);
});
