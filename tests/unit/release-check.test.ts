import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'release-check.mjs');

const tempDirs: string[] = [];

function createTempRepo(options?: {
  rootVersion?: string;
  webVersion?: string;
  bridgeVersion?: string;
  changelog?: string | null;
  linuxScriptContent?: string;
  omitLinuxScripts?: boolean;
}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ai-gateway-release-check-'));
  tempDirs.push(dir);

  const rootVersion = options?.rootVersion ?? '1.3.0';
  const webVersion = options?.webVersion ?? '1.3.0';
  const bridgeVersion = options?.bridgeVersion ?? '1.3.0';

  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'root', version: rootVersion }, null, 2),
    'utf8',
  );
  mkdirSync(path.join(dir, 'web'), { recursive: true });
  writeFileSync(
    path.join(dir, 'web', 'package.json'),
    JSON.stringify({ name: 'web', version: webVersion }, null, 2),
    'utf8',
  );
  mkdirSync(path.join(dir, 'packages', 'cli-bridge'), { recursive: true });
  writeFileSync(
    path.join(dir, 'packages', 'cli-bridge', 'package.json'),
    JSON.stringify({ name: '@ai-gateway/cli-bridge', version: bridgeVersion }, null, 2),
    'utf8',
  );

  if (options?.changelog !== null) {
    const defaultChangelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '- Planned work.',
      '',
      '## [1.3.0] - 2026-12-30',
      '',
      '### Added',
      '',
      '- Release tooling and Docs Hub.',
      '',
      '## [1.2.0] - 2026-12-24',
      '',
      '### Added',
      '',
      '- Host CLI Bridge.',
      '',
      '[1.3.0]: https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.3.0',
      '',
    ].join('\n');
    writeFileSync(path.join(dir, 'CHANGELOG.md'), options?.changelog ?? defaultChangelog, 'utf8');
  }

  if (!options?.omitLinuxScripts) {
    mkdirSync(path.join(dir, 'scripts', 'linux'), { recursive: true });
    writeFileSync(
      path.join(dir, 'scripts', 'linux', 'install.sh'),
      options?.linuxScriptContent ?? '#!/usr/bin/env bash\necho "ok"\n',
      'utf8',
    );
  }

  return dir;
}

function runScript(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('scripts/release-check.mjs', () => {
  it('passes against the actual repository state and extracts v1.3.0 notes cleanly', () => {
    const res = runScript(['--tag', 'v1.3.0']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Release check PASSED (v1.3.0, 2026-12-30)');

    const notesRes = runScript(['--tag', 'v1.3.0', '--extract-notes']);
    expect(notesRes.status, notesRes.stderr).toBe(0);
    expect(notesRes.stdout).toContain('POST /v1/responses');
    expect(notesRes.stdout).not.toContain('## [1.2.0]');
    expect(notesRes.stdout).not.toContain('## [Unreleased]');
  });

  it('ships valid LF-only GitHub Actions workflow YAML files', () => {
    const workflows = ['.github/workflows/ci.yml', '.github/workflows/release.yml'];
    for (const relPath of workflows) {
      const fullPath = path.join(REPO_ROOT, relPath);
      expect(existsSync(fullPath), `${relPath} must exist`).toBe(true);
      const raw = readFileSync(fullPath);
      expect(raw.includes(0x0d), `${relPath} must use LF line endings only`).toBe(false);
      const parsed = parseYaml(raw.toString('utf8')) as Record<string, unknown>;
      expect(parsed).toBeTypeOf('object');
      expect(parsed.jobs).toBeDefined();
    }

    const releaseYaml = parseYaml(
      readFileSync(path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8'),
    ) as {
      permissions?: Record<string, string>;
      on?: { push?: { tags?: string[] } };
    };
    expect(releaseYaml.permissions?.contents).toBe('write');
    expect(releaseYaml.on?.push?.tags).toContain('v*.*.*');
  });

  it('passes for a valid synthetic monorepo and verifies matching --tag', () => {
    const dir = createTempRepo();
    const res = runScript(['--root', dir, '--tag', 'v1.3.0']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Release check PASSED (v1.3.0, 2026-12-30)');
    expect(res.stdout).toContain('Git tag verified: v1.3.0');
  });

  it('extracts only the target version section with --extract-notes', () => {
    const dir = createTempRepo();
    const res = runScript(['--root', dir, '--tag', 'v1.3.0', '--extract-notes']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe('### Added\n\n- Release tooling and Docs Hub.');
    expect(res.stdout).not.toContain('Host CLI Bridge');
    expect(res.stdout).not.toContain('Release check PASSED');
  });

  it('fails when monorepo package versions diverge', () => {
    const dir = createTempRepo({ webVersion: '1.2.0' });
    const res = runScript(['--root', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Monorepo package versions do not match');
  });

  it('fails when a package version is not valid SemVer', () => {
    const dir = createTempRepo({
      rootVersion: 'v1.3.0',
      webVersion: 'v1.3.0',
      bridgeVersion: 'v1.3.0',
    });
    const res = runScript(['--root', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Invalid SemVer version');
  });

  it('fails when --tag does not match the monorepo version', () => {
    const dir = createTempRepo();
    const res = runScript(['--root', dir, '--tag', 'v1.3.1']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('does not match monorepo package version');
  });

  it('fails when CHANGELOG.md is missing the current version section', () => {
    const dir = createTempRepo({
      changelog: '# Changelog\n\n## [1.2.0] - 2026-12-24\n\n- Old release.\n',
    });
    const res = runScript(['--root', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('missing a section heading matching "## [1.3.0] - YYYY-MM-DD"');
  });

  it('fails when the matching CHANGELOG.md section is empty', () => {
    const dir = createTempRepo({
      changelog:
        '# Changelog\n\n## [1.3.0] - 2026-12-30\n\n\n## [1.2.0] - 2026-12-24\n\n- Old release.\n',
    });
    const res = runScript(['--root', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must not be empty');
  });

  it('fails when a CHANGELOG.md section date is not a valid calendar date', () => {
    const dir = createTempRepo({
      changelog: '# Changelog\n\n## [1.3.0] - 2026-02-30\n\n- Bad date.\n',
    });
    const res = runScript(['--root', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('invalid calendar date');
  });

  it('fails when any scripts/linux/*.sh file contains CRLF line endings', () => {
    const dir = createTempRepo({
      linuxScriptContent: '#!/usr/bin/env bash\r\necho "bad"\r\n',
    });
    const res = runScript(['--root', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('scripts/linux/install.sh contains CR/CRLF line endings');
  });
});
