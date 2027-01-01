import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureProfileDirectories } from '../../src/accounts/profile-env.js';
import { AccountStore } from '../../src/accounts/store.js';
import { loadBridgeConfig } from '../../src/config/loader.js';
import {
  killProcessTree,
  prepareSpawnCommand,
  resolveExecutablePath,
} from '../../src/core/process-runner.js';
import { DriverRegistry } from '../../src/drivers/registry.js';
import { findBundledNpmCliJs, resolveNpmInstallCommand } from '../../src/installer/npm-runner.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-cli.mjs',
);

describe('cli-bridge Linux / POSIX compatibility', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  });

  it('finds npm-cli.js for Linux tarball/nvm (lib), 64-bit distro (lib64), and Debian/Ubuntu system paths', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-bridge-linux-npm-'));
    tempDirs.push(root);

    // 1. Standard Linux tarball / nvm / fnm layout: <prefix>/bin/node + <prefix>/lib/node_modules/npm/bin/npm-cli.js
    const nvmPrefix = path.join(root, 'nvm-node');
    const nvmNode = path.join(nvmPrefix, 'bin', 'node');
    const nvmNpmCli = path.join(nvmPrefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(path.dirname(nvmNode), { recursive: true });
    mkdirSync(path.dirname(nvmNpmCli), { recursive: true });
    writeFileSync(nvmNode, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(nvmNpmCli, 'console.log("nvm npm");\n', 'utf8');

    expect(findBundledNpmCliJs(nvmNode, {}, 'linux', [])).toBe(nvmNpmCli);

    // 2. Fedora / RHEL / openSUSE lib64 layout
    const lib64Prefix = path.join(root, 'lib64-node');
    const lib64Node = path.join(lib64Prefix, 'bin', 'node');
    const lib64NpmCli = path.join(lib64Prefix, 'lib64', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(path.dirname(lib64Node), { recursive: true });
    mkdirSync(path.dirname(lib64NpmCli), { recursive: true });
    writeFileSync(lib64Node, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(lib64NpmCli, 'console.log("lib64 npm");\n', 'utf8');

    expect(findBundledNpmCliJs(lib64Node, {}, 'linux', [])).toBe(lib64NpmCli);

    // 3. Debian/Ubuntu apt layout (/usr/bin/node + /usr/share/nodejs/npm/bin/npm-cli.js)
    const aptPrefix = path.join(root, 'apt-node');
    const aptNode = path.join(aptPrefix, 'bin', 'node');
    const aptShareNpmCli = path.join(root, 'usr-share-nodejs', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(path.dirname(aptNode), { recursive: true });
    mkdirSync(path.dirname(aptShareNpmCli), { recursive: true });
    writeFileSync(aptNode, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(aptShareNpmCli, 'console.log("apt npm");\n', 'utf8');

    expect(findBundledNpmCliJs(aptNode, {}, 'linux', [aptShareNpmCli])).toBe(aptShareNpmCli);
  });

  it('falls back to sibling npm executable next to nodeExecPath even when PATH is empty', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-bridge-linux-npm-fallback-'));
    tempDirs.push(root);

    const binDir = path.join(root, 'custom-node', 'bin');
    const nodePath = path.join(binDir, 'node');
    const npmPath = path.join(binDir, 'npm');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(nodePath, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(npmPath, '#!/bin/sh\necho npm\n', { mode: 0o755 });

    const prepared = resolveNpmInstallCommand({
      packageName: '@anthropic-ai/claude-code',
      toolsDir: path.join(root, 'tools'),
      env: { PATH: '' },
      platform: 'linux',
      nodeExecPath: nodePath,
      posixSystemCandidates: [],
    });

    expect(prepared.shell).toBe(false);
    expect(prepared.command).toBe(npmPath);
    expect(prepared.args).toContain('@anthropic-ai/claude-code@latest');
  });

  it('detects binaries in POSIX <toolsDir>/bin/<name> and prefers <toolsDir>/node_modules/.bin', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-bridge-posix-tools-'));
    tempDirs.push(root);

    const toolsDir = path.join(root, 'tools');
    const posixBinDir = path.join(toolsDir, 'bin');
    const nmBinDir = path.join(toolsDir, 'node_modules', '.bin');
    const emptyPath = path.join(root, 'empty-path');
    mkdirSync(posixBinDir, { recursive: true });
    mkdirSync(emptyPath, { recursive: true });

    const binName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    const posixBin = path.join(posixBinDir, binName);
    const scriptContent =
      process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${FAKE_CLI_PATH}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI_PATH}" "$@"\n`;
    writeFileSync(posixBin, scriptContent, { mode: 0o755 });

    const missing = path.join(root, 'missing-bin');
    const config = loadBridgeConfig({
      env: {
        CLI_BRIDGE_TOOLS_DIR: toolsDir,
        CLI_BRIDGE_AGY_BIN: missing,
        CLI_BRIDGE_GEMINI_BIN: missing,
        CLI_BRIDGE_CODEX_BIN: missing,
        CLI_BRIDGE_OPENCODE_BIN: missing,
      },
    });
    const registry = new DriverRegistry({
      config,
      baseEnv: { ...process.env, PATH: emptyPath, Path: emptyPath },
    });

    const detected = await registry.refreshDriver('claude');
    expect(detected.status).toBe('detected');
    expect(detected.binaryPath).toBe(posixBin);

    // Adding <toolsDir>/node_modules/.bin/claude takes precedence over <toolsDir>/bin/claude.
    mkdirSync(nmBinDir, { recursive: true });
    const nmBin = path.join(nmBinDir, binName);
    writeFileSync(nmBin, scriptContent, { mode: 0o755 });

    const afterPriority = await registry.refreshDriver('claude');
    expect(afterPriority.status).toBe('detected');
    expect(afterPriority.binaryPath).toBe(nmBin);
  });

  it('resolves colon-delimited PATH entries on linux', () => {
    // On Windows, stripping a drive letter makes the path drive-relative to process.cwd(),
    // so place the temp dir on the same drive as process.cwd() when tmpdir() is on another drive.
    const sameDriveBase =
      process.platform === 'win32' &&
      path.parse(tmpdir()).root.toLowerCase() !== path.parse(process.cwd()).root.toLowerCase()
        ? process.cwd()
        : tmpdir();
    const root = mkdtempSync(path.join(sameDriveBase, '.tmp-cli-bridge-linux-path-'));
    tempDirs.push(root);

    const dirA = path.join(root, 'a');
    const dirB = path.join(root, 'b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const toolInB = path.join(dirB, 'codex');
    writeFileSync(toolInB, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    // Strip any Windows drive letter (e.g. "C:") so colon-splitting simulates POSIX PATH cleanly.
    const toColonSafePath = (p: string) => p.replace(/^[A-Za-z]:/, '');
    const resolved = resolveExecutablePath(
      'codex',
      { PATH: `${toColonSafePath(dirA)}:${toColonSafePath(dirB)}` },
      'linux',
    );
    expect(resolved).not.toBeNull();
    expect(path.resolve(resolved ?? '')).toBe(path.resolve(toolInB));
  });

  it('kills POSIX process group (-pid) with SIGTERM then escalates to SIGKILL', () => {
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    const cancel = killProcessTree(4242, 'linux');
    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM');

    vi.advanceTimersByTime(3000);
    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGKILL');
    cancel();
  });

  it('creates isolated profile directories and accounts.json with restricted POSIX permissions', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-bridge-posix-perms-'));
    tempDirs.push(root);

    const profilesDir = path.join(root, 'profiles');
    mkdirSync(profilesDir, { recursive: true, mode: 0o755 });

    const store = new AccountStore({ profilesDir });
    const account = store.create({ driver: 'claude', label: 'linux-prod' });
    ensureProfileDirectories('claude', account.profileDir);

    if (process.platform !== 'win32') {
      expect(statSync(profilesDir).mode & 0o777).toBe(0o700);
      expect(statSync(account.profileDir).mode & 0o777).toBe(0o700);
      expect(statSync(store.storePath).mode & 0o777).toBe(0o600);
    } else {
      expect(statSync(store.storePath).isFile()).toBe(true);
    }
  });

  it('resolves POSIX #!/usr/bin/env node shims to nodeExecPath while leaving shell scripts untouched', () => {
    const nodeResolved = prepareSpawnCommand('/tools/node_modules/.bin/claude', ['--version'], {
      platform: 'linux',
      nodeExecPath: '/opt/node22/bin/node',
      readShim: () => '#!/usr/bin/env node\nconsole.log("9.9.9");\n',
    });
    expect(nodeResolved).toEqual({
      command: '/opt/node22/bin/node',
      args: ['/tools/node_modules/.bin/claude', '--version'],
      shell: false,
    });

    const shellResolved = prepareSpawnCommand('/usr/local/bin/my-cli', ['--version'], {
      platform: 'linux',
      nodeExecPath: '/opt/node22/bin/node',
      readShim: () => '#!/bin/sh\necho 1.0.0\n',
    });
    expect(shellResolved).toEqual({
      command: '/usr/local/bin/my-cli',
      args: ['--version'],
      shell: false,
    });

    const nativeResolved = prepareSpawnCommand('/usr/local/bin/elf-cli', ['--version'], {
      platform: 'linux',
      nodeExecPath: '/opt/node22/bin/node',
      readShim: () => '\x7fELF\x02\x01\x01',
    });
    expect(nativeResolved).toEqual({
      command: '/usr/local/bin/elf-cli',
      args: ['--version'],
      shell: false,
    });
  });

  it('preserves deterministic account creation order even when Date.now() returns the same millisecond', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-bridge-monotonic-store-'));
    tempDirs.push(root);
    const profilesDir = path.join(root, 'profiles');

    const fixedClock = () => 1_700_000_000_000;
    const store = new AccountStore({ profilesDir, now: fixedClock });
    const labels = ['acc1', 'acc2', 'acc3', 'acc4', 'acc5', 'acc6'];
    const created = labels.map((label) => store.create({ driver: 'claude', label }));

    expect(store.list('claude').map((a) => a.label)).toEqual(labels);
    for (let i = 1; i < created.length; i += 1) {
      expect(created[i]?.createdAt).toBeGreaterThan(created[i - 1]?.createdAt ?? 0);
    }

    // Order remains identical after reloading from persisted accounts.json
    const reloaded = new AccountStore({ profilesDir, now: fixedClock });
    expect(reloaded.list('claude').map((a) => a.label)).toEqual(labels);
    const acc7 = reloaded.create({ driver: 'claude', label: 'acc7' });
    expect(acc7.createdAt).toBeGreaterThan(created[created.length - 1]?.createdAt ?? 0);
    expect(reloaded.list('claude').map((a) => a.label)).toEqual([...labels, 'acc7']);
  });
});
