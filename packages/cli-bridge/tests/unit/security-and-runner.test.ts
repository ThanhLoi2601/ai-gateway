import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_STDERR_BYTES,
  appendCappedBuffer,
  buildSubprocessEnv,
  prepareSpawnCommand,
  resolveExecutablePath,
  runCliProcess,
  validateModelId,
} from '../../src/core/process-runner.js';
import { redactSecrets } from '../../src/core/types.js';
import { agyDriver } from '../../src/drivers/agy.js';
import { claudeDriver } from '../../src/drivers/claude.js';
import { codexDriver } from '../../src/drivers/codex.js';
import { geminiDriver } from '../../src/drivers/gemini.js';
import { opencodeDriver } from '../../src/drivers/opencode.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-cli.mjs',
);

describe('security, driver args & process runner', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('validates model IDs and rejects option or shell injection attempts', () => {
    expect(validateModelId('gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(validateModelId('anthropic/claude-sonnet-4-5')).toBe('anthropic/claude-sonnet-4-5');
    expect(validateModelId('gpt-5:2026.1')).toBe('gpt-5:2026.1');

    expect(() => validateModelId('--model=-x')).toThrow();
    expect(() => validateModelId('-rf')).toThrow();
    expect(() => validateModelId('foo; rm -rf /')).toThrow();
    expect(() => validateModelId('foo && whoami')).toThrow();
    expect(() => validateModelId('')).toThrow();
  });

  it('builds safe non-interactive flags for all 5 drivers without putting prompt in args', () => {
    const baseOpts = {
      model: 'test-model',
      timeoutMs: 90000,
      requestId: 'req-1',
      signal: new AbortController().signal,
      prompt: 'SUPER_SECRET_PROMPT_TEXT',
      config: {
        enabled: true,
        binaryPath: 'cli',
        defaultModel: '',
        extraArgs: [],
        timeoutMs: 90000,
        outputMode: 'auto' as const,
        effort: 'medium' as const,
      },
    };

    const agyArgs = agyDriver.buildArgs(baseOpts);
    expect(agyArgs).not.toContain('--print');
    expect(agyArgs).not.toContain('-p');
    expect(agyArgs).not.toContain('--prompt');
    expect(agyArgs.some((arg) => arg.startsWith('--print='))).toBe(false);
    expect(agyArgs).toContain('--output-format');
    expect(agyArgs).toContain('stream-json');
    expect(agyArgs).toContain('--disable-slash-commands');
    expect(agyArgs).toContain('--sandbox');
    expect(agyArgs).toContain('--mode');
    expect(agyArgs).toContain('plan');
    expect(agyArgs).toContain('--print-timeout');
    expect(agyArgs).toContain('90s');
    expect(agyArgs).toContain('--model');
    expect(agyArgs).toContain('test-model');
    expect(agyArgs).toContain('--effort');
    expect(agyArgs).toContain('medium');
    expect(agyArgs.join(' ')).not.toContain('SUPER_SECRET_PROMPT_TEXT');

    const claudeArgs = claudeDriver.buildArgs(baseOpts);
    expect(claudeArgs).toContain('--tools');
    expect(claudeArgs).toContain('');
    expect(claudeArgs).toContain('--strict-mcp-config');
    expect(claudeArgs).toContain('--permission-mode');
    expect(claudeArgs).toContain('plan');
    expect(claudeArgs).toContain('--max-turns');
    expect(claudeArgs).toContain('1');
    expect(claudeArgs).toContain('--no-session-persistence');
    expect(claudeArgs.join(' ')).not.toContain('SUPER_SECRET_PROMPT_TEXT');

    const geminiArgs = geminiDriver.buildArgs(baseOpts);
    expect(geminiArgs).toContain('--sandbox');
    expect(geminiArgs).not.toContain('--yolo');
    expect(geminiArgs.join(' ')).not.toContain('SUPER_SECRET_PROMPT_TEXT');
    const geminiTempFiles = geminiDriver.buildTempFiles?.(baseOpts) ?? [];
    expect(geminiTempFiles).toHaveLength(1);
    expect(geminiTempFiles[0]?.relativePath).toBe('.gemini/settings.json');
    expect(JSON.parse(geminiTempFiles[0]?.content ?? '{}')).toEqual({
      mcpServers: {},
      tools: { exclude: ['*'] },
    });

    const codexArgs = codexDriver.buildArgs(baseOpts);
    expect(codexArgs).toContain('--sandbox');
    expect(codexArgs).toContain('read-only');
    expect(codexArgs).toContain('--skip-git-repo-check');
    expect(codexArgs).toContain('-c');
    expect(codexArgs).toContain('mcp_servers={}');
    expect(codexArgs[codexArgs.length - 1]).toBe('-');
    expect(codexArgs.join(' ')).not.toContain('SUPER_SECRET_PROMPT_TEXT');

    const opencodeArgs = opencodeDriver.buildArgs(baseOpts);
    expect(opencodeArgs).toEqual(['run', '--format', 'json', '-m', 'test-model']);
    expect(opencodeDriver.buildEnv?.(baseOpts)).toMatchObject({
      OPENCODE_PERMISSION: '{"edit":"deny","bash":"deny","write":"deny"}',
    });
    const opencodeTempFiles = opencodeDriver.buildTempFiles?.(baseOpts) ?? [];
    expect(opencodeTempFiles).toHaveLength(1);
    expect(opencodeTempFiles[0]?.relativePath).toBe('opencode.json');
    expect(JSON.parse(opencodeTempFiles[0]?.content ?? '{}')).toEqual({
      tools: { '*': false },
      mcp: {},
    });
  });

  it('always uses shell:false and safely resolves Windows .cmd shims to node.exe', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-shim-'));
    tempDirs.push(dir);

    const entryJs = path.join(dir, 'node_modules', 'pkg', 'bin.js');
    const shimDir = path.join(dir, 'node_modules', 'pkg');
    rmSync(shimDir, { recursive: true, force: true });
    // Create JS entry so extractNodeEntryFromCmdShim verifies it exists.
    const binDir = path.join(dir, 'bin');
    const scriptPath = path.join(dir, 'entry.mjs');
    writeFileSync(scriptPath, 'console.log("ok");', 'utf8');
    const shimPath = path.join(binDir, 'tool.cmd');

    const resolved = prepareSpawnCommand(shimPath, ['-m', 'gemini-2.5-flash'], {
      platform: 'win32',
      nodeExecPath: 'C:\\node\\node.exe',
      readShim: () => `"%~dp0\\..\\entry.mjs" %*`,
    });
    expect(resolved).toEqual({
      command: 'C:\\node\\node.exe',
      args: [scriptPath, '-m', 'gemini-2.5-flash'],
      shell: false,
    });

    // Standard npm global .cmd shim uses %dp0%\...
    const npmResolved = prepareSpawnCommand(shimPath, ['--version'], {
      platform: 'win32',
      nodeExecPath: 'C:\\node\\node.exe',
      readShim: () => `@ECHO off\r\n"%dp0%\\..\\entry.mjs" %*\r\n`,
    });
    expect(npmResolved).toEqual({
      command: 'C:\\node\\node.exe',
      args: [scriptPath, '--version'],
      shell: false,
    });
    expect(entryJs).toBeTruthy();

    // Non-JS .cmd fallback rejects unsafe args.
    expect(() =>
      prepareSpawnCommand(shimPath, ['-m', 'bad;whoami'], {
        platform: 'win32',
        readShim: () => '@echo off\nreal.exe %*',
      }),
    ).toThrow(/Unsafe argument rejected/);

    // Non-JS .cmd fallback allows safe args including empty string '' and codex -c mcp_servers={}.
    const fallback = prepareSpawnCommand(
      shimPath,
      ['--tools', '', '--strict-mcp-config', '-c', 'mcp_servers={}', '-m', 'sonnet'],
      {
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        readShim: () => '@echo off\nreal.exe %*',
      },
    );
    expect(fallback.shell).toBe(false);
    expect(fallback.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(fallback.windowsVerbatimArguments).toBe(true);
    expect(fallback.args[0]).toBe('/d');
    expect(fallback.args[1]).toBe('/s');
    expect(fallback.args[2]).toBe('/c');
    expect(fallback.args[3]).toContain('mcp_servers={}');
  });

  it('strips bridge/gateway secrets from subprocess environment', () => {
    const filtered = buildSubprocessEnv({
      PATH: '/usr/bin',
      CLI_BRIDGE_API_KEY: 'top-secret-bridge-key',
      CLI_BRIDGE_MAX_CONCURRENCY: '3',
      ADMIN_MASTER_KEY: 'top-secret-admin-key',
      ENCRYPTION_MASTER_KEY: 'top-secret-enc-key',
      USERPROFILE: 'C:\\Users\\demo',
    });

    expect(filtered.PATH).toBe('/usr/bin');
    expect(filtered.USERPROFILE).toBe('C:\\Users\\demo');
    expect(filtered.CLI_BRIDGE_API_KEY).toBeUndefined();
    expect(filtered.CLI_BRIDGE_MAX_CONCURRENCY).toBeUndefined();
    expect(filtered.ADMIN_MASTER_KEY).toBeUndefined();
    expect(filtered.ENCRYPTION_MASTER_KEY).toBeUndefined();

    // Case-insensitive env override replaces existing Windows-cased key cleanly.
    const overridden = buildSubprocessEnv(
      { UserProfile: 'C:\\Users\\Original', AppData: 'C:\\Orig\\Roaming' },
      { USERPROFILE: 'C:\\Profiles\\Acc1', APPDATA: 'C:\\Profiles\\Acc1\\Roaming' },
    );
    expect(overridden.UserProfile).toBeUndefined();
    expect(overridden.USERPROFILE).toBe('C:\\Profiles\\Acc1');
    expect(overridden.AppData).toBeUndefined();
    expect(overridden.APPDATA).toBe('C:\\Profiles\\Acc1\\Roaming');
  });

  it('prefers extraSearchDirs (toolsDir/.bin) before system PATH', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-path-pref-'));
    tempDirs.push(dir);
    const toolsBin = path.join(dir, 'tools-bin');
    const pathBin = path.join(dir, 'path-bin');
    mkdirSync(toolsBin, { recursive: true });
    mkdirSync(pathBin, { recursive: true });

    const ext = process.platform === 'win32' ? '.cmd' : '';
    const toolsFile = path.join(toolsBin, `mycli${ext}`);
    const pathFile = path.join(pathBin, `mycli${ext}`);
    writeFileSync(toolsFile, '#!/bin/sh\necho tools\n', { mode: 0o755 });
    writeFileSync(pathFile, '#!/bin/sh\necho path\n', { mode: 0o755 });

    const resolved = resolveExecutablePath('mycli', { PATH: pathBin }, process.platform, [
      toolsBin,
    ]);
    expect(resolved).toBe(toolsFile);
  });

  it('runs fake-cli inside an isolated empty cwd, strips secrets, and deletes cwd after completion', async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cli-bridge-root-'));
    tempDirs.push(tempRoot);

    const handle = await runCliProcess({
      binaryPath: FAKE_CLI_PATH,
      args: ['--print'],
      prompt: 'stdin prompt check',
      requestId: 'inspect-req',
      timeoutMs: 10000,
      signal: new AbortController().signal,
      tempRootDir: tempRoot,
      baseEnv: {
        ...process.env,
        FAKE_CLI_MODE: 'inspect',
        CLI_BRIDGE_API_KEY: 'should-be-stripped-secret',
        ADMIN_MASTER_KEY: 'admin-secret',
        ENCRYPTION_MASTER_KEY: 'enc-secret',
      },
      envOverrides: {
        OPENCODE_PERMISSION: '{"edit":"deny","bash":"deny","write":"deny"}',
      },
    });

    expect(handle.cwd).not.toBe(process.cwd());
    expect(handle.cwd.startsWith(tempRoot)).toBe(true);

    const chunks: Buffer[] = [];
    for await (const chunk of handle.stdout) {
      chunks.push(chunk);
    }
    const result = await handle.done;
    expect(result.exitCode).toBe(0);
    expect(existsSync(handle.cwd)).toBe(false);

    const line = JSON.parse(Buffer.concat(chunks).toString('utf8').trim()) as {
      text: string;
    };
    const inspect = JSON.parse(line.text) as {
      cwd: string;
      stdin: string;
      envCheck: {
        hasCliBridgeApiKey: boolean;
        hasAdminMasterKey: boolean;
        hasEncryptionMasterKey: boolean;
        hasOpencodePermission: string | null;
      };
    };
    expect(path.resolve(inspect.cwd)).toBe(path.resolve(handle.cwd));
    expect(inspect.stdin).toBe('stdin prompt check');
    expect(inspect.envCheck.hasCliBridgeApiKey).toBe(false);
    expect(inspect.envCheck.hasAdminMasterKey).toBe(false);
    expect(inspect.envCheck.hasEncryptionMasterKey).toBe(false);
    expect(inspect.envCheck.hasOpencodePermission).toBe(
      '{"edit":"deny","bash":"deny","write":"deny"}',
    );
  });

  it('caps stderr buffer at 16 KB and redacts secrets', () => {
    let buf: Buffer = Buffer.alloc(0);
    buf = appendCappedBuffer(buf, Buffer.alloc(20 * 1024, 'A'), MAX_STDERR_BYTES);
    buf = appendCappedBuffer(buf, Buffer.from('\nBearer my-secret-token'), MAX_STDERR_BYTES);
    expect(buf.length).toBe(MAX_STDERR_BYTES);
    const redacted = redactSecrets(buf.toString('utf8'), ['extra-key-999']);
    expect(redacted).not.toContain('my-secret-token');
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redactSecrets('failed with extra-key-999', ['extra-key-999'])).toBe(
      'failed with [REDACTED]',
    );
  });

  it('cleans up isolated cwd even when CLI exits non-zero', async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cli-bridge-err-'));
    tempDirs.push(tempRoot);

    const handle = await runCliProcess({
      binaryPath: FAKE_CLI_PATH,
      args: [],
      prompt: 'hi',
      requestId: 'err-req',
      timeoutMs: 10000,
      signal: new AbortController().signal,
      tempRootDir: tempRoot,
      baseEnv: {
        ...process.env,
        FAKE_CLI_MODE: 'exit-error',
        FAKE_CLI_STDERR: 'Authorization: Bearer topsecret123 failed',
        CLI_BRIDGE_API_KEY: 'my-bridge-secret-value',
      },
    });

    for await (const _chunk of handle.stdout) {
      // drain
    }
    const result = await handle.done;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain('topsecret123');
    expect(result.stderr).toContain('[REDACTED]');
    expect(existsSync(handle.cwd)).toBe(false);
  });

  it('writes isolated driver tempFiles before spawn, rejects path traversal, and deletes them after exit', async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cli-bridge-tempfiles-'));
    tempDirs.push(tempRoot);

    const handle = await runCliProcess({
      binaryPath: FAKE_CLI_PATH,
      args: [],
      prompt: 'check temp files',
      requestId: 'tempfiles-req',
      timeoutMs: 10000,
      signal: new AbortController().signal,
      tempRootDir: tempRoot,
      tempFiles: [
        { relativePath: 'opencode.json', content: '{"tools":{"*":false},"mcp":{}}' },
        {
          relativePath: '.gemini/settings.json',
          content: '{"mcpServers":{},"tools":{"exclude":["*"]}}',
        },
      ],
      baseEnv: {
        ...process.env,
        FAKE_CLI_MODE: 'inspect',
      },
    });

    const chunks: Buffer[] = [];
    for await (const chunk of handle.stdout) {
      chunks.push(chunk);
    }
    const result = await handle.done;
    expect(result.exitCode).toBe(0);
    expect(existsSync(handle.cwd)).toBe(false);

    const line = JSON.parse(Buffer.concat(chunks).toString('utf8').trim()) as { text: string };
    const inspect = JSON.parse(line.text) as { cwdFiles: Record<string, string> };
    expect(JSON.parse(inspect.cwdFiles['opencode.json'] ?? '{}')).toEqual({
      tools: { '*': false },
      mcp: {},
    });
    expect(JSON.parse(inspect.cwdFiles['.gemini/settings.json'] ?? '{}')).toEqual({
      mcpServers: {},
      tools: { exclude: ['*'] },
    });

    await expect(
      runCliProcess({
        binaryPath: FAKE_CLI_PATH,
        args: [],
        prompt: 'traversal',
        requestId: 'traversal-req',
        timeoutMs: 5000,
        signal: new AbortController().signal,
        tempRootDir: tempRoot,
        tempFiles: [{ relativePath: '../escape.json', content: '{}' }],
      }),
    ).rejects.toThrow(/Invalid isolated temp file path/);
  });
});
