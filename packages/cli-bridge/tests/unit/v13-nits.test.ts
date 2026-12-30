import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { killProcessTreeSpy } = vi.hoisted(() => ({
  killProcessTreeSpy: vi.fn<(...args: unknown[]) => () => void>(),
}));

vi.mock('../../src/core/process-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/process-runner.js')>();
  killProcessTreeSpy.mockImplementation((...args: unknown[]) =>
    actual.killProcessTree(args[0] as number | undefined),
  );
  return {
    ...actual,
    killProcessTree: killProcessTreeSpy,
  };
});

import { LoginSessionError, LoginSessionManager } from '../../src/accounts/login-session.js';
import { AccountStore } from '../../src/accounts/store.js';
import { loadBridgeConfig } from '../../src/config/loader.js';
import { DriverRegistry } from '../../src/drivers/registry.js';
import { InstallJobManager } from '../../src/installer/job-manager.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-cli.mjs',
);
const FAKE_NPM_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/fake-npm-cli.mjs',
);

describe('v1.3 PR 9 nit fixes', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    killProcessTreeSpy.mockClear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  });

  function setupFixture() {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'cli-bridge-nits-'));
    tempDirs.push(rootDir);
    const toolsDir = path.join(rootDir, 'tools');
    const profilesDir = path.join(rootDir, 'profiles');
    const config = loadBridgeConfig({
      env: {
        CLI_BRIDGE_TOOLS_DIR: toolsDir,
        CLI_BRIDGE_PROFILES_DIR: profilesDir,
        CLI_BRIDGE_AGY_BIN: FAKE_CLI_PATH,
      },
    });
    const registry = new DriverRegistry({
      config,
      baseEnv: process.env,
    });
    const store = new AccountStore({ profilesDir });
    return { rootDir, toolsDir, profilesDir, registry, store };
  }

  it('prevents concurrent startLogin TOCTOU races and clears submittedSecrets on finalize', async () => {
    const { rootDir, registry, store } = setupFixture();
    await registry.refreshAll();
    const account = store.create({ driver: 'agy', label: 'race-test' });
    const cleanBaseEnv: NodeJS.ProcessEnv = { ...process.env, FAKE_CLI_ECHO_INPUT: '1' };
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

    const manager = new LoginSessionManager({
      registry,
      store,
      tempRootDir: rootDir,
      baseEnv: cleanBaseEnv,
    });

    try {
      const [first, second] = await Promise.allSettled([
        manager.startLogin(account.id),
        manager.startLogin(account.id),
      ]);

      const fulfilled = [first, second].filter((r) => r.status === 'fulfilled');
      const rejected = [first, second].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const err = (rejected[0] as PromiseRejectedResult).reason;
      expect(err).toBeInstanceOf(LoginSessionError);
      expect((err as LoginSessionError).status).toBe(409);
      expect((err as LoginSessionError).code).toBe('login_in_progress');

      const sessionId = (fulfilled[0] as PromiseFulfilledResult<{ sessionId: string }>).value
        .sessionId;
      const donePromise = new Promise<void>((resolve) => {
        manager.subscribe(account.id, sessionId, (evt) => {
          if (evt.event === 'awaiting_input') {
            manager.sendInput(account.id, sessionId, 'SECRET_CODE_SHOULD_BE_WIPED');
          }
          if (evt.event === 'done') {
            resolve();
          }
        });
      });

      await donePromise;

      const internalSessions = (
        manager as unknown as {
          sessions: Map<string, { submittedSecrets: string[] }>;
        }
      ).sessions;
      const finishedSession = internalSessions.get(sessionId);
      expect(finishedSession).toBeDefined();
      expect(finishedSession?.submittedSecrets).toHaveLength(0);
    } finally {
      manager.shutdown();
    }
  });

  it('calls killProcessTree exactly once on install timeout and on shutdown', async () => {
    const { toolsDir, registry } = setupFixture();

    const timeoutManager = new InstallJobManager({
      registry,
      toolsDir,
      timeoutMs: 120,
      baseEnv: {
        ...process.env,
        CLI_BRIDGE_NPM_CLI_JS: FAKE_NPM_CLI_PATH,
        FAKE_NPM_MODE: 'hang',
      },
    });
    const timeoutJob = timeoutManager.startInstall('claude');
    await new Promise<void>((resolve) => {
      timeoutManager.subscribe(timeoutJob.jobId, (evt) => {
        if (evt.event === 'done') {
          resolve();
        }
      });
    });
    expect(killProcessTreeSpy).toHaveBeenCalledTimes(1);
    timeoutManager.shutdown();

    killProcessTreeSpy.mockClear();

    const shutdownManager = new InstallJobManager({
      registry,
      toolsDir,
      timeoutMs: 10_000,
      baseEnv: {
        ...process.env,
        CLI_BRIDGE_NPM_CLI_JS: FAKE_NPM_CLI_PATH,
        FAKE_NPM_MODE: 'hang',
      },
    });
    const shutdownJob = shutdownManager.startInstall('codex');
    shutdownManager.shutdown();
    const deadline = Date.now() + 3000;
    while (
      shutdownManager.getJob(shutdownJob.jobId)?.status === 'running' &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(shutdownManager.getJob(shutdownJob.jobId)?.status).toBe('cancelled');
    expect(killProcessTreeSpy).toHaveBeenCalledTimes(1);
  });
});
