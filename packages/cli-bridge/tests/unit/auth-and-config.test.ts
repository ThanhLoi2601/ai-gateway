import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBridgeConfig } from '../../src/config/loader.js';
import {
  assertBindAddressSafety,
  isLoopbackHost,
  timingSafeEqualString,
} from '../../src/core/auth.js';

describe('auth & config loader', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('allows zero-YAML boot with safe loopback defaults', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-cfg-'));
    tempDirs.push(dir);

    const cfg = loadBridgeConfig({ env: {}, cwd: dir });
    expect(cfg.server.host).toBe('127.0.0.1');
    expect(cfg.server.port).toBe(8790);
    expect(cfg.server.maxConcurrency).toBe(3);
    expect(cfg.server.maxQueueSize).toBe(10);
    expect(cfg.server.queueTimeoutMs).toBe(15000);
    expect(cfg.drivers.agy.binaryPath).toBe('agy');
    expect(cfg.drivers.opencode.binaryPath).toBe('opencode');
  });

  it('loads YAML config and applies environment variable overrides', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-yaml-'));
    tempDirs.push(dir);
    const yamlPath = path.join(dir, 'custom.yaml');
    writeFileSync(
      yamlPath,
      [
        'server:',
        '  port: 9001',
        '  maxConcurrency: 2',
        'drivers:',
        '  agy:',
        '    binaryPath: custom-agy',
        '    effort: high',
      ].join('\n'),
      'utf8',
    );

    const cfg = loadBridgeConfig({
      cwd: dir,
      env: {
        CLI_BRIDGE_CONFIG_PATH: yamlPath,
        CLI_BRIDGE_PORT: '9100',
        CLI_BRIDGE_MAX_CONCURRENCY: '4',
        CLI_BRIDGE_AGY_BIN: 'C:\\tools\\agy.exe',
        CLI_BRIDGE_GEMINI_BIN: 'gemini-custom',
      },
    });

    expect(cfg.server.port).toBe(9100);
    expect(cfg.server.maxConcurrency).toBe(4);
    expect(cfg.drivers.agy.binaryPath).toBe('C:\\tools\\agy.exe');
    expect(cfg.drivers.agy.effort).toBe('high');
    expect(cfg.drivers.gemini.binaryPath).toBe('gemini-custom');
  });

  it('recognizes loopback hosts and fails closed on non-loopback without >=16 char key', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('192.168.1.5')).toBe(false);

    expect(() => assertBindAddressSafety('127.0.0.1', undefined)).not.toThrow();
    expect(() => assertBindAddressSafety('0.0.0.0', undefined)).toThrow(/at least 16/);
    expect(() => assertBindAddressSafety('0.0.0.0', 'short-key-12345')).toThrow(/at least 16/);
    expect(() => assertBindAddressSafety('0.0.0.0', 'valid-key-123456')).not.toThrow();

    expect(() => loadBridgeConfig({ env: { CLI_BRIDGE_HOST: '0.0.0.0' } })).toThrow(/at least 16/);
    expect(() =>
      loadBridgeConfig({
        env: { CLI_BRIDGE_HOST: '0.0.0.0', CLI_BRIDGE_API_KEY: '123456789012345' },
      }),
    ).toThrow(/at least 16/);
    expect(() =>
      loadBridgeConfig({
        env: { CLI_BRIDGE_HOST: '0.0.0.0', CLI_BRIDGE_API_KEY: '1234567890123456' },
      }),
    ).not.toThrow();
  });

  it('compares tokens using timingSafeEqualString', () => {
    expect(timingSafeEqualString('secret-token-1', 'secret-token-1')).toBe(true);
    expect(timingSafeEqualString('secret-token-1', 'secret-token-2')).toBe(false);
    expect(timingSafeEqualString('short', 'much-longer-token')).toBe(false);
  });

  it('rejects whitespace-only or padded short API keys on non-loopback hosts', () => {
    expect(() => assertBindAddressSafety('0.0.0.0', '                    ')).toThrow(/at least 16/);
    expect(() => assertBindAddressSafety('0.0.0.0', '   short-key   ')).toThrow(/at least 16/);
    expect(() => assertBindAddressSafety('0.0.0.0', '  valid-key-123456  ')).not.toThrow();
  });

  it('probes packages/cli-bridge/cli-bridge.yaml fallback and inherits server.requestTimeoutMs into drivers', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-fallback-yaml-'));
    tempDirs.push(dir);
    const nestedDir = path.join(dir, 'packages', 'cli-bridge');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(
      path.join(nestedDir, 'cli-bridge.yaml'),
      [
        'server:',
        '  port: 9012',
        '  requestTimeoutMs: 42000',
        '  toolsDir: ./custom-tools',
        '  profilesDir: ./custom-profiles',
        'drivers:',
        '  agy:',
        '    binaryPath: custom-agy',
        '  claude:',
        '    timeoutMs: 99000',
      ].join('\n'),
      'utf8',
    );

    const cfg = loadBridgeConfig({ cwd: dir, env: {} });
    expect(cfg.server.port).toBe(9012);
    expect(cfg.server.requestTimeoutMs).toBe(42000);
    expect(cfg.server.toolsDir).toBe(path.resolve(dir, 'custom-tools'));
    expect(cfg.server.profilesDir).toBe(path.resolve(dir, 'custom-profiles'));
    expect(cfg.drivers.agy.timeoutMs).toBe(42000);
    expect(cfg.drivers.gemini.timeoutMs).toBe(42000);
    expect(cfg.drivers.claude.timeoutMs).toBe(99000);
  });

  it('expands leading ~ in toolsDir and profilesDir for env vars and YAML', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-tilde-'));
    tempDirs.push(dir);
    const yamlPath = path.join(dir, 'tilde.yaml');
    writeFileSync(
      yamlPath,
      ['server:', '  toolsDir: "~/.ai-gateway/cli-tools"', '  profilesDir: "~"'].join('\n'),
      'utf8',
    );

    const yamlCfg = loadBridgeConfig({ cwd: dir, env: { CLI_BRIDGE_CONFIG_PATH: yamlPath } });
    expect(yamlCfg.server.toolsDir).toBe(path.join(os.homedir(), '.ai-gateway', 'cli-tools'));
    expect(yamlCfg.server.profilesDir).toBe(os.homedir());

    const envCfg = loadBridgeConfig({
      cwd: dir,
      env: {
        CLI_BRIDGE_TOOLS_DIR: '~/custom-tools',
        CLI_BRIDGE_PROFILES_DIR: '~\\custom-profiles',
      },
    });
    expect(envCfg.server.toolsDir).toBe(path.join(os.homedir(), 'custom-tools'));
    expect(envCfg.server.profilesDir).toBe(path.join(os.homedir(), 'custom-profiles'));
  });
});
