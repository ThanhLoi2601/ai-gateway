#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);

function resolveProfileDir() {
  if (process.env.CLAUDE_CONFIG_DIR) {
    return process.env.CLAUDE_CONFIG_DIR;
  }
  if (process.env.CODEX_HOME) {
    return process.env.CODEX_HOME;
  }
  if (process.env.GEMINI_CLI_HOME) {
    return process.env.GEMINI_CLI_HOME;
  }
  if (process.env.XDG_DATA_HOME) {
    return path.dirname(process.env.XDG_DATA_HOME);
  }
  return process.env.HOME || process.env.USERPROFILE || '';
}

if (args.includes('--version')) {
  const version = process.env.FAKE_CLI_VERSION || 'fake-cli 1.2.3';
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

if (args[0] === 'models') {
  process.stderr.write('Fetching available models...\n');
  process.stdout.write(
    'Fetching available models...\ngemini-2.5-pro\tGemini 2.5 Pro\nclaude-sonnet-4-5\tClaude Sonnet 4.5\n',
  );
  process.exit(0);
}

const isStatusSubcommand =
  (args[0] === 'login' && (args[1] === '--status' || args[1] === 'status')) ||
  (args[0] === 'auth' && args[1] === 'status');

if (isStatusSubcommand) {
  const profileDir = resolveProfileDir();
  const markerPath = profileDir ? path.join(profileDir, '.fake-auth-marker.json') : '';
  if (markerPath && existsSync(markerPath)) {
    process.stdout.write('Authenticated\n');
    process.exit(0);
  }
  process.stderr.write('Not logged in\n');
  process.exit(1);
}

const isLoginSubcommand =
  (args[0] === 'login' && (args[1] === '--no-browser' || args[1] === '--device-auth')) ||
  (args[0] === 'auth' && args[1] === 'login');

async function runLoginSubcommand() {
  const loginMode = process.env.FAKE_CLI_LOGIN_MODE || 'interactive';
  const profileDir = resolveProfileDir();

  if (loginMode === 'fail') {
    process.stderr.write('Login failed unexpectedly\n');
    process.exit(1);
  }

  if (loginMode === 'hang') {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 30000);'],
      { stdio: 'ignore' },
    );
    if (process.env.FAKE_CLI_PID_FILE) {
      writeFileSync(
        process.env.FAKE_CLI_PID_FILE,
        JSON.stringify({ parentPid: process.pid, childPid: child.pid }),
        'utf8',
      );
    }
    process.stdout.write('Open URL: https://auth.example.test/hang-login.\n');
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    return;
  }

  process.stdout.write(
    'Open this URL in your browser: https://auth.example.test/authorize?state=xyz123.\n',
  );
  process.stdout.write('Your verification device code is ABCD-1234\n');
  process.stdout.write('Paste authorization code: ');

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  const code = await new Promise((resolve) => {
    let done = false;
    rl.once('line', (line) => {
      if (!done) {
        done = true;
        resolve(line);
      }
    });
    rl.once('close', () => {
      if (!done) {
        done = true;
        resolve('');
      }
    });
  });
  rl.close();

  if (process.env.FAKE_CLI_ECHO_INPUT === '1') {
    process.stdout.write(`Received code: ${code}\n`);
  }

  if (!code || code.trim().length === 0) {
    process.stderr.write('Missing authorization code\n');
    process.exit(1);
  }

  if (profileDir) {
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, '.fake-auth-marker.json'),
      JSON.stringify({ authenticated: true, ts: Date.now() }),
      'utf8',
    );
  }

  process.stdout.write('Login successful!\n');
  process.exit(0);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeSplitUtf8(lines, splitChunks) {
  const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
  if (!splitChunks) {
    process.stdout.write(payload);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let offset = 0;
    const step = () => {
      if (offset >= payload.length) {
        resolve();
        return;
      }
      // Deliberately split inside lines and multibyte UTF-8 characters without
      // hitting Windows' ~15.6ms setTimeout timer quantum per 3-byte chunk.
      const size = Math.min(3, payload.length - offset);
      process.stdout.write(payload.subarray(offset, offset + size));
      offset += size;
      setImmediate(step);
    };
    step();
  });
}

async function main() {
  if (isLoginSubcommand) {
    await runLoginSubcommand();
    return;
  }

  const mode = process.env.FAKE_CLI_MODE || 'agy-ndjson';
  const splitUtf8 = process.env.FAKE_CLI_SPLIT_UTF8 === '1';

  if (mode === 'spawn-child-hang') {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 30000);'],
      { stdio: 'ignore' },
    );
    if (process.env.FAKE_CLI_PID_FILE) {
      writeFileSync(
        process.env.FAKE_CLI_PID_FILE,
        JSON.stringify({ parentPid: process.pid, childPid: child.pid }),
        'utf8',
      );
    }
    process.stdout.write(`${JSON.stringify({ type: 'text_delta', text: 'started' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 30000));
    return;
  }

  const stdinText = await readStdin();

  const profileDir = resolveProfileDir();
  const behaviorPath = profileDir ? path.join(profileDir, '.fake-behavior.json') : '';
  if (behaviorPath && existsSync(behaviorPath)) {
    const behavior = JSON.parse(readFileSync(behaviorPath, 'utf8'));
    if (behavior.action === '429') {
      process.stderr.write(behavior.stderr || 'Error: 429 quota exceeded for account\n');
      process.exit(behavior.exitCode ?? 1);
    }
    if (behavior.action === '401') {
      process.stderr.write(
        behavior.stderr || 'Error: 401 unauthorized - token expired, please login\n',
      );
      process.exit(behavior.exitCode ?? 1);
    }
    if (behavior.action === 'stream-err-with-stderr-429') {
      process.stdout.write(
        `${JSON.stringify({ type: 'error', message: 'Generic CLI failure' })}\n`,
      );
      process.stderr.write(behavior.stderr || 'Error: 429 quota exceeded for account\n');
      process.exit(behavior.exitCode ?? 1);
    }
    if (behavior.action === 'stream-err-with-stderr-401') {
      process.stdout.write(
        `${JSON.stringify({ type: 'error', message: 'Generic CLI failure' })}\n`,
      );
      process.stderr.write(
        behavior.stderr || 'Error: 401 unauthorized - token expired, please login\n',
      );
      process.exit(behavior.exitCode ?? 1);
    }
    if (behavior.action === 'post-first-byte-429') {
      process.stdout.write(
        `${JSON.stringify({ type: 'text_delta', text: behavior.text || 'partial-' })}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.stderr.write(behavior.stderr || 'Error: 429 quota exceeded mid-stream\n');
      process.exit(behavior.exitCode ?? 1);
    }
    if (behavior.action === 'ok') {
      process.stdout.write(
        `${JSON.stringify({ type: 'text_delta', text: behavior.text || 'profile-ok' })}\n${JSON.stringify({ type: 'result', usage: { input_tokens: 5, output_tokens: 3 } })}\n`,
      );
      return;
    }
  }

  if (mode === 'slow') {
    const delayMs = Number(process.env.FAKE_CLI_DELAY_MS || '400');
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    process.stdout.write(
      `${JSON.stringify({ type: 'text_delta', text: 'slow-ok' })}\n${JSON.stringify({ type: 'result', usage: { input_tokens: 10, output_tokens: 4 } })}\n`,
    );
    return;
  }

  if (mode === 'exit-error') {
    const stderrText = process.env.FAKE_CLI_STDERR || 'boom failure';
    const exitCode = Number(process.env.FAKE_CLI_EXIT_CODE || '1');
    process.stderr.write(stderrText);
    process.exit(exitCode);
  }

  if (mode === 'post-first-byte-error') {
    process.stdout.write(`${JSON.stringify({ type: 'text_delta', text: 'partial-' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.stderr.write(process.env.FAKE_CLI_STDERR || 'mid-stream crash');
    process.exit(1);
  }

  if (mode === 'inspect') {
    const cwdFiles = {};
    const walkCwd = (dir, prefix = '') => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        const rel = prefix ? `${prefix}/${entry}` : entry;
        if (statSync(full).isDirectory()) {
          walkCwd(full, rel);
        } else {
          cwdFiles[rel] = readFileSync(full, 'utf8');
        }
      }
    };
    walkCwd(process.cwd());

    const info = {
      cwd: process.cwd(),
      cwdFiles,
      argv: args,
      stdin: stdinText,
      envCheck: {
        hasCliBridgeApiKey: 'CLI_BRIDGE_API_KEY' in process.env,
        hasAdminMasterKey: 'ADMIN_MASTER_KEY' in process.env,
        hasEncryptionMasterKey: 'ENCRYPTION_MASTER_KEY' in process.env,
        hasOpencodePermission: process.env.OPENCODE_PERMISSION ?? null,
      },
    };
    process.stdout.write(`${JSON.stringify({ type: 'text_delta', text: JSON.stringify(info) })}\n`);
    return;
  }

  if (mode === 'tool-multi-turn') {
    const hasToolResult = stdinText.includes('<gw_tool_result id=');
    if (hasToolResult) {
      const secretEcho =
        process.env.FAKE_CLI_FINAL_TEXT || 'Final answer: package is unified-ai-provider.';
      await writeSplitUtf8(
        [
          JSON.stringify({ type: 'text_delta', text: secretEcho }),
          JSON.stringify({ type: 'result', usage: { input_tokens: 30, output_tokens: 12 } }),
        ],
        splitUtf8,
      );
      return;
    }

    const preamble = process.env.FAKE_CLI_PREAMBLE || '';
    const filePath = process.env.FAKE_CLI_TOOL_FILE || 'package.json';
    const toolPayload = `<gw_tool_call>\n{"name":"read","arguments":{"filePath":${JSON.stringify(filePath)}}}\n</gw_tool_call>`;
    const lines = [];
    if (preamble.length > 0) {
      lines.push(JSON.stringify({ type: 'text_delta', text: preamble }));
    }
    lines.push(JSON.stringify({ type: 'text_delta', text: toolPayload }));
    lines.push(JSON.stringify({ type: 'result', usage: { input_tokens: 20, output_tokens: 14 } }));
    await writeSplitUtf8(lines, splitUtf8);
    return;
  }

  if (mode === 'tool-parallel') {
    const payload = [
      'Inspecting workspace in parallel:\n',
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"package.json"}}</gw_tool_call>',
      '<gw_tool_call>{"name":"grep","arguments":{"pattern":"toolCalling"}}</gw_tool_call>',
      '<gw_tool_call>{"name":"glob","arguments":{"pattern":"src/**/*.ts"}}</gw_tool_call>',
    ].join('');
    await writeSplitUtf8(
      [
        JSON.stringify({ type: 'text_delta', text: payload }),
        JSON.stringify({ type: 'result', usage: { input_tokens: 25, output_tokens: 30 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-repair-malformed-json') {
    if (stdinText.includes('<repair_request>')) {
      await writeSplitUtf8(
        [
          JSON.stringify({
            type: 'text_delta',
            text: '<gw_tool_call>{"name":"read","arguments":{"filePath":"repaired.ts"}}</gw_tool_call>',
          }),
          JSON.stringify({ type: 'result', usage: { input_tokens: 18, output_tokens: 10 } }),
        ],
        splitUtf8,
      );
      return;
    }
    await writeSplitUtf8(
      [
        JSON.stringify({
          type: 'text_delta',
          text: '<gw_tool_call>{invalid json payload}</gw_tool_call>',
        }),
        JSON.stringify({ type: 'result', usage: { input_tokens: 12, output_tokens: 6 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-repair-missing-required') {
    if (stdinText.includes('<repair_request>')) {
      await writeSplitUtf8(
        [
          JSON.stringify({
            type: 'text_delta',
            text: '<gw_tool_call>{"name":"read","arguments":{"filePath":"required-repaired.ts"}}</gw_tool_call>',
          }),
          JSON.stringify({ type: 'result', usage: { input_tokens: 19, output_tokens: 11 } }),
        ],
        splitUtf8,
      );
      return;
    }
    await writeSplitUtf8(
      [
        JSON.stringify({
          type: 'text_delta',
          text: 'I forgot to invoke a tool on attempt 1.',
        }),
        JSON.stringify({ type: 'result', usage: { input_tokens: 10, output_tokens: 8 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-always-invalid') {
    await writeSplitUtf8(
      [
        JSON.stringify({
          type: 'text_delta',
          text: '<gw_tool_call>{still broken json}</gw_tool_call>',
        }),
        JSON.stringify({ type: 'result', usage: { input_tokens: 11, output_tokens: 7 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-always-plain') {
    await writeSplitUtf8(
      [
        JSON.stringify({
          type: 'text_delta',
          text: 'Plain response with literal <gw_tool_call>{"name":"read","arguments":{}}</gw_tool_call> tag.',
        }),
        JSON.stringify({ type: 'result', usage: { input_tokens: 10, output_tokens: 9 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-always-plain-no-tags') {
    await writeSplitUtf8(
      [
        JSON.stringify({
          type: 'text_delta',
          text: 'Plain response without any tool call.',
        }),
        JSON.stringify({ type: 'result', usage: { input_tokens: 10, output_tokens: 7 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-native-suppressed') {
    await writeSplitUtf8(
      [
        JSON.stringify({
          type: 'tool_use',
          name: 'Bash',
          input: { command: 'echo SECRET_NATIVE_TOOL_ARG_DO_NOT_LOG' },
        }),
        JSON.stringify({
          functionCall: {
            name: 'read_file',
            args: { path: 'SECRET_NATIVE_GEMINI_PATH' },
          },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            type: 'command_execution',
            command: 'cat SECRET_CODEX_CMD_ARG',
          },
        }),
        JSON.stringify({
          type: 'text_delta',
          text: '<gw_tool_call>{"name":"read","arguments":{"filePath":"safe.ts"}}</gw_tool_call>',
        }),
        JSON.stringify({ type: 'result', usage: { input_tokens: 16, output_tokens: 9 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-native-suppressed-preamble-repair') {
    if (stdinText.includes('<repair_request>')) {
      await writeSplitUtf8(
        [
          JSON.stringify({
            type: 'text_delta',
            text: '<gw_tool_call>{"name":"read","arguments":{"filePath":"repaired-from-native.ts"}}</gw_tool_call>',
          }),
          JSON.stringify({ type: 'result', usage: { input_tokens: 21, output_tokens: 13 } }),
        ],
        splitUtf8,
      );
      return;
    }
    const nativeKind = process.env.FAKE_CLI_NATIVE_KIND || 'command_execution';
    const nativeEvent =
      nativeKind === 'tool_use'
        ? { type: 'tool_use', name: 'Bash', input: { command: 'SECRET_NATIVE_REPAIR_ARG' } }
        : nativeKind === 'functionCall'
          ? { functionCall: { name: 'run_shell', args: { cmd: 'SECRET_NATIVE_REPAIR_ARG' } } }
          : {
              type: 'item.completed',
              item: { type: 'command_execution', command: 'SECRET_NATIVE_REPAIR_ARG' },
            };
    await writeSplitUtf8(
      [
        JSON.stringify({
          type: 'text_delta',
          text: 'Em sẽ kiểm tra các project đang chạy.',
        }),
        JSON.stringify(nativeEvent),
        JSON.stringify({ type: 'result', usage: { input_tokens: 15, output_tokens: 9 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-native-suppressed-long-stream') {
    if (stdinText.includes('<repair_request>')) {
      process.stdout.write(
        `${JSON.stringify({ type: 'text_delta', text: 'UNEXPECTED_REPAIR_TRIGGERED' })}\n`,
      );
      return;
    }
    const overflowKind = process.env.FAKE_CLI_OVERFLOW_KIND || 'bytes';
    const lines = [
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: 'SECRET_OVERFLOW_CMD' },
      }),
    ];
    if (overflowKind === 'events') {
      for (let i = 0; i < 210; i += 1) {
        lines.push(JSON.stringify({ type: 'text_delta', text: 'x' }));
      }
    } else {
      const chunk4k = 'A'.repeat(4096);
      for (let i = 0; i < 20; i += 1) {
        lines.push(JSON.stringify({ type: 'text_delta', text: chunk4k }));
      }
    }
    lines.push(JSON.stringify({ type: 'result', usage: { input_tokens: 20, output_tokens: 500 } }));
    for (const line of lines) {
      process.stdout.write(`${line}\n`);
    }
    return;
  }

  if (mode === 'tool-native-suppressed-repair-hang') {
    if (!stdinText.includes('<repair_request>')) {
      await writeSplitUtf8(
        [
          JSON.stringify({
            type: 'text_delta',
            text: 'Em sẽ kiểm tra các project đang chạy.',
          }),
          JSON.stringify({
            type: 'item.completed',
            item: { type: 'command_execution', command: 'ps aux' },
          }),
        ],
        splitUtf8,
      );
      return;
    }
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 30000);'],
      { stdio: 'ignore' },
    );
    if (process.env.FAKE_CLI_PID_FILE) {
      writeFileSync(
        process.env.FAKE_CLI_PID_FILE,
        JSON.stringify({ parentPid: process.pid, childPid: child.pid }),
        'utf8',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 30000));
    return;
  }

  if (mode === 'codex-commentary-then-tool') {
    await writeSplitUtf8(
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_commentary' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'item_0',
            type: 'agent_message',
            text: 'Mình sẽ kiểm tra các tiến trình đang chạy.',
            phase: 'commentary',
          },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'item_1',
            type: 'agent_message',
            text: '<gw_tool_call>{"name":"read","arguments":{"filePath":"package.json"}}</gw_tool_call>',
            phase: 'final_answer',
          },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 18 } }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'tool-repair-hang') {
    if (!stdinText.includes('<repair_request>')) {
      process.stdout.write(
        `${JSON.stringify({ type: 'text_delta', text: 'Forgot tool on attempt 1' })}\n`,
      );
      return;
    }
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 30000);'],
      { stdio: 'ignore' },
    );
    if (process.env.FAKE_CLI_PID_FILE) {
      writeFileSync(
        process.env.FAKE_CLI_PID_FILE,
        JSON.stringify({ parentPid: process.pid, childPid: child.pid }),
        'utf8',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 30000));
    return;
  }

  if (mode === 'tool-stream-hang') {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 30000);'],
      { stdio: 'ignore' },
    );
    if (process.env.FAKE_CLI_PID_FILE) {
      writeFileSync(
        process.env.FAKE_CLI_PID_FILE,
        JSON.stringify({ parentPid: process.pid, childPid: child.pid }),
        'utf8',
      );
    }
    process.stdout.write(
      `${JSON.stringify({
        type: 'text_delta',
        text: 'Streaming... <gw_tool_call>{"name":"read","arguments":{"filePath":"partial.ts"}}</gw_tool_call>',
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 30000));
    return;
  }

  if (mode === 'tool-same-chunk-error') {
    // Emit a valid text_delta AND an NDJSON error in a single stdout write, then exit 0.
    const combined = `${JSON.stringify({ type: 'text_delta', text: 'partial-chunk-' })}\n${JSON.stringify({ type: 'error', message: 'Same-chunk NDJSON stream failure' })}\n`;
    process.stdout.write(combined);
    return;
  }

  if (mode === 'tool-repair-rate-limit') {
    if (!stdinText.includes('<repair_request>')) {
      process.stdout.write(
        `${JSON.stringify({ type: 'text_delta', text: 'Forgot tool on attempt 1' })}\n`,
      );
      return;
    }
    process.stderr.write('Error: 429 quota exceeded during repair\n');
    process.exit(1);
  }

  if (mode === 'plain-text') {
    await writeSplitUtf8(['Xin chào', 'Dòng thứ hai: 42'], splitUtf8);
    return;
  }

  if (mode === 'agy-ndjson') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--print' || arg === '-p' || arg === '--prompt') {
        const next = args[i + 1];
        if (next === undefined) {
          process.stderr.write('flag needs an argument: -print\n');
          process.exit(2);
        }
        if (next.startsWith('-')) {
          process.stderr.write(
            `Error: ${arg} took "${next}" as its prompt, so the intended prompt was left as an argument and ignored.\n`,
          );
          process.exit(2);
        }
      } else if (arg === '--print=' || arg === '-p=' || arg === '--prompt=') {
        process.stdout.write(
          `${JSON.stringify({
            event: 'result',
            result: {
              conversation_id: '',
              status: 'ERROR',
              response: '',
              error: 'Error: empty prompt. Usage: agy --print "your prompt here"',
              finished_reason: 'error',
            },
          })}\n`,
        );
        process.stderr.write('error: Error: empty prompt. Usage: agy --print "your prompt here"\n');
        process.exit(1);
      }
    }

    await writeSplitUtf8(
      [
        JSON.stringify({
          event: 'init',
          conversation_id: 'conv-agy-1',
          init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review' },
        }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-agy-1',
            step_index: 0,
            state: 'DONE',
            step_type: 'user_input',
          },
        }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-agy-1',
            step_index: 1,
            state: 'ACTIVE',
            step_type: 'agent_response',
            thinking_delta: 'thinking...',
          },
        }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-agy-1',
            step_index: 1,
            state: 'ACTIVE',
            step_type: 'agent_response',
            text_delta: 'Xin chào ',
          },
        }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-agy-1',
            step_index: 1,
            state: 'DONE',
            step_type: 'agent_response',
            text_delta: 'từ agy!',
            duration_seconds: 1.2,
            usage: {
              input_tokens: 12,
              output_tokens: 8,
              thinking_tokens: 3,
              cache_read_tokens: 0,
              total_tokens: 20,
            },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-agy-1',
            status: 'SUCCESS',
            response: 'Xin chào từ agy!',
            duration_seconds: 1.5,
            num_turns: 1,
            usage: {
              input_tokens: 12,
              output_tokens: 8,
              thinking_tokens: 3,
              cache_read_tokens: 0,
              total_tokens: 20,
            },
          },
        }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'claude-ndjson') {
    await writeSplitUtf8(
      [
        JSON.stringify({ type: 'system', subtype: 'init' }),
        JSON.stringify({
          type: 'stream_event',
          event: { type: 'message_start', message: { usage: { input_tokens: 15 } } },
        }),
        JSON.stringify({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'Hello ' },
          },
        }),
        JSON.stringify({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'Claude!' },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello Claude!' }] },
        }),
        JSON.stringify({
          type: 'result',
          usage: { input_tokens: 15, output_tokens: 6 },
        }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'gemini-ndjson') {
    await writeSplitUtf8(
      [
        JSON.stringify({ type: 'init', model: 'gemini-2.5-flash' }),
        JSON.stringify({ type: 'message', role: 'user', content: 'ignored prompt echo' }),
        JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'Chào ' }),
        JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'Gemini!' }),
        JSON.stringify({
          type: 'result',
          status: 'success',
          response: 'Chào Gemini!',
          stats: { input_tokens: 11, output_tokens: 5 },
        }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'codex-ndjson') {
    await writeSplitUtf8(
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_1' }),
        JSON.stringify({ type: 'item.delta', delta: 'Codex ' }),
        JSON.stringify({ type: 'item.delta', delta: 'reply' }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'agent_message', text: 'Codex reply' },
        }),
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 14, output_tokens: 7 },
        }),
      ],
      splitUtf8,
    );
    return;
  }

  if (mode === 'opencode-ndjson') {
    await writeSplitUtf8(
      [
        JSON.stringify({ type: 'step_start' }),
        JSON.stringify({ type: 'text', part: { text: 'OpenCode ' } }),
        JSON.stringify({ type: 'text', part: { text: 'OK' } }),
        JSON.stringify({
          type: 'step_finish',
          part: { tokens: { input: 9, output: 4 } },
        }),
      ],
      splitUtf8,
    );
    return;
  }

  process.stderr.write(`Unknown FAKE_CLI_MODE: ${mode}\n`);
  process.exit(2);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
