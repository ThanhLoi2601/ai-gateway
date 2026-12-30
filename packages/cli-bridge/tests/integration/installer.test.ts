import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBridgeConfig } from '../../src/config/loader.js';
import { createBridgeLogger } from '../../src/core/types.js';
import { type BridgeServerHandle, startBridgeServer } from '../../src/index.js';

const FAKE_NPM_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-npm-cli.mjs',
);
const BRIDGE_KEY = 'installer-test-bearer-key-123456';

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

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = [];
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed) {
      continue;
    }
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

describe('cli-bridge installer & job streaming', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  async function boot(extraEnv: NodeJS.ProcessEnv = {}, options: { pathOverride?: string } = {}) {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-installer-'));
    tempDirs.push(rootDir);
    const toolsDir = path.join(rootDir, 'tools');
    const profilesDir = path.join(rootDir, 'profiles');
    const emptyBin = path.join(rootDir, 'empty-path');
    mkdirSync(emptyBin, { recursive: true });

    const missing = path.join(rootDir, 'missing-bin');
    const env: NodeJS.ProcessEnv = {
      CLI_BRIDGE_HOST: '127.0.0.1',
      CLI_BRIDGE_PORT: '8790',
      CLI_BRIDGE_API_KEY: BRIDGE_KEY,
      CLI_BRIDGE_LOG_LEVEL: 'error',
      CLI_BRIDGE_TOOLS_DIR: toolsDir,
      CLI_BRIDGE_PROFILES_DIR: profilesDir,
      CLI_BRIDGE_AGY_BIN: missing,
      CLI_BRIDGE_GEMINI_BIN: missing,
      CLI_BRIDGE_CODEX_BIN: missing,
      CLI_BRIDGE_OPENCODE_BIN: missing,
    };
    const config = loadBridgeConfig({ env });
    config.server.port = 0;
    config.server.healthRefreshMinIntervalMs = 0;

    const handle = await startBridgeServer({
      config,
      baseEnv: {
        ...process.env,
        PATH: options.pathOverride ?? emptyBin,
        Path: options.pathOverride ?? emptyBin,
        CLI_BRIDGE_NPM_CLI_JS: FAKE_NPM_CLI_PATH,
        ...extraEnv,
      },
      registerSignalHandlers: false,
      logger: createBridgeLogger('error', [], () => {}),
      tempRootDir: rootDir,
    });
    handles.push(handle);
    const info = await handle.ready;
    return {
      handle,
      baseUrl: `http://127.0.0.1:${info.port}`,
      toolsDir,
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

  it('enforces Bearer auth, whitelist, and manual-install rejection for agy', async () => {
    const { baseUrl, toolsDir } = await boot();

    expect((await fetch(`${baseUrl}/admin/clis`)).status).toBe(401);

    const listRes = await fetch(`${baseUrl}/admin/clis`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      toolsDir: string;
      clis: Array<{ driver: string; installMethod: string; packageName: string | null }>;
    };
    expect(listBody.toolsDir).toBe(toolsDir);
    expect(listBody.clis.map((c) => c.driver)).toEqual([
      'agy',
      'claude',
      'gemini',
      'codex',
      'opencode',
    ]);

    const badDriverRes = await fetch(`${baseUrl}/admin/clis/not-a-driver/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(badDriverRes.status).toBe(400);
    expect(((await badDriverRes.json()) as { error: { code: string } }).error.code).toBe(
      'invalid_driver',
    );

    const agyInstallRes = await fetch(`${baseUrl}/admin/clis/agy/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(agyInstallRes.status).toBe(400);
    const agyErr = (await agyInstallRes.json()) as {
      error: { code: string; manualInstallUrl: string };
    };
    expect(agyErr.error.code).toBe('manual_install_required');
    expect(agyErr.error.manualInstallUrl).toMatch(/^https:\/\//);
  });

  it('installs via node.exe + fake-npm-cli.mjs, streams SSE logs, auto-refreshes registry, and prefers toolsDir over PATH', async () => {
    const pathBinDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-syspath-'));
    tempDirs.push(pathBinDir);
    const ext = process.platform === 'win32' ? '.cmd' : '';
    writeFileSync(path.join(pathBinDir, `claude${ext}`), '#!/bin/sh\necho claude 0.0.1-system\n', {
      mode: 0o755,
    });

    const { baseUrl, toolsDir } = await boot(
      { FAKE_NPM_MODE: 'success', FAKE_NPM_INSTALLED_VERSION: '9.9.9' },
      { pathOverride: pathBinDir },
    );

    const installRes = await fetch(`${baseUrl}/admin/clis/claude/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(installRes.status).toBe(202);
    const started = (await installRes.json()) as {
      jobId: string;
      driver: string;
      packageName: string;
    };
    expect(started.driver).toBe('claude');
    expect(started.packageName).toBe('@anthropic-ai/claude-code');

    const streamRes = await fetch(`${baseUrl}/admin/clis/jobs/${started.jobId}/stream`, {
      headers: authHeaders,
    });
    expect(streamRes.status).toBe(200);
    const rawSse = await streamRes.text();
    const events = parseSseEvents(rawSse);

    expect(events.some((e) => e.event === 'log')).toBe(true);
    const doneEvt = events.find((e) => e.event === 'done');
    expect(doneEvt).toBeDefined();
    const doneData = doneEvt?.data as {
      ok: boolean;
      exitCode: number;
      cli: { status: string; binaryPath: string; version: string };
    };
    expect(doneData.ok).toBe(true);
    expect(doneData.exitCode).toBe(0);
    expect(doneData.cli.status).toBe('detected');
    expect(doneData.cli.binaryPath.startsWith(path.join(toolsDir, 'node_modules', '.bin'))).toBe(
      true,
    );
    expect(doneData.cli.version).toContain('9.9.9');

    const invocation = JSON.parse(
      readFileSync(path.join(toolsDir, '.fake-npm-invocation.json'), 'utf8'),
    ) as { argv: string[]; packageName: string };
    expect(invocation.argv).toContain('--prefix');
    expect(invocation.argv).toContain(toolsDir);
    expect(invocation.packageName).toBe('@anthropic-ai/claude-code');

    const refreshRes = await fetch(`${baseUrl}/admin/clis/refresh`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as {
      clis: Array<{ driver: string; status: string; version: string }>;
    };
    const claudeEntry = refreshBody.clis.find((c) => c.driver === 'claude');
    expect(claudeEntry?.status).toBe('detected');
    expect(claudeEntry?.version).toContain('9.9.9');
  }, 15_000);

  it('rejects duplicate parallel install for the same driver with 409 and handles failed installs', async () => {
    const slowBoot = await boot({ FAKE_NPM_MODE: 'slow', FAKE_NPM_DELAY_MS: '600' });
    const first = await fetch(`${slowBoot.baseUrl}/admin/clis/codex/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { jobId: string };

    const second = await fetch(`${slowBoot.baseUrl}/admin/clis/codex/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(second.status).toBe(409);
    const conflict = (await second.json()) as {
      error: { code: string; jobId: string; activeJobId: string };
    };
    expect(conflict.error.code).toBe('install_in_progress');
    expect(conflict.error.jobId).toBe(firstBody.jobId);
    expect(conflict.error.activeJobId).toBe(firstBody.jobId);

    const stream = await fetch(`${slowBoot.baseUrl}/admin/clis/jobs/${firstBody.jobId}/stream`, {
      headers: authHeaders,
    });
    const events = parseSseEvents(await stream.text());
    expect((events.find((e) => e.event === 'done')?.data as { ok: boolean }).ok).toBe(true);

    const failBoot = await boot({ FAKE_NPM_MODE: 'fail' });
    const failStart = await fetch(`${failBoot.baseUrl}/admin/clis/gemini/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(failStart.status).toBe(202);
    const failBody = (await failStart.json()) as { jobId: string };
    const failStream = await fetch(`${failBoot.baseUrl}/admin/clis/jobs/${failBody.jobId}/stream`, {
      headers: authHeaders,
    });
    const failEvents = parseSseEvents(await failStream.text());
    const failDone = failEvents.find((e) => e.event === 'done')?.data as {
      ok: boolean;
      status: string;
      exitCode: number;
    };
    expect(failDone.ok).toBe(false);
    expect(failDone.status).toBe('failed');
    expect(failDone.exitCode).toBe(1);
  });

  it('cancels running install job and kills parent + child process tree within <2s', async () => {
    const pidDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-npm-pid-'));
    tempDirs.push(pidDir);
    const pidFile = path.join(pidDir, 'pids.json');

    const { baseUrl } = await boot({
      FAKE_NPM_MODE: 'hang',
      FAKE_NPM_PID_FILE: pidFile,
    });

    const startRes = await fetch(`${baseUrl}/admin/clis/opencode/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(startRes.status).toBe(202);
    const { jobId } = (await startRes.json()) as { jobId: string };

    const ready = await waitForCondition(() => existsSync(pidFile), 2000, 15);
    expect(ready).toBe(true);
    const { parentPid, childPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      parentPid: number;
      childPid: number;
    };
    expect(isProcessAlive(parentPid)).toBe(true);
    expect(isProcessAlive(childPid)).toBe(true);

    const cancelStart = Date.now();
    const cancelRes = await fetch(`${baseUrl}/admin/clis/jobs/${jobId}/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { cancelled: boolean }).cancelled).toBe(true);

    const bothDead = await waitForCondition(
      () => !isProcessAlive(parentPid) && !isProcessAlive(childPid),
      2000,
      25,
    );
    expect(bothDead).toBe(true);
    expect(Date.now() - cancelStart).toBeLessThan(2000);

    const streamRes = await fetch(`${baseUrl}/admin/clis/jobs/${jobId}/stream`, {
      headers: authHeaders,
    });
    const events = parseSseEvents(await streamRes.text());
    const doneData = events.find((e) => e.event === 'done')?.data as {
      ok: boolean;
      status: string;
    };
    expect(doneData.ok).toBe(false);
    expect(doneData.status).toBe('cancelled');
  });

  it('wraps resolveNpmInstallCommand errors in structured HTTP 500 JSON', async () => {
    const missingNpmCli = path.join(tmpdir(), `missing-npm-cli-${Date.now()}.js`);
    const { baseUrl } = await boot({
      CLI_BRIDGE_NPM_CLI_JS: missingNpmCli,
    });

    const res = await fetch(`${baseUrl}/admin/clis/claude/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('install_prepare_failed');
    expect(body.error.message).toMatch(/CLI_BRIDGE_NPM_CLI_JS/);
  });
});
