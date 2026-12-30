import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const LINUX_SCRIPTS = [
  'scripts/linux/_common.sh',
  'scripts/linux/install.sh',
  'scripts/linux/start.sh',
  'scripts/linux/stop.sh',
  'scripts/linux/status.sh',
  'scripts/linux/update.sh',
];

const SYSTEMD_UNITS = ['deploy/systemd/ai-gateway.service', 'deploy/systemd/cli-bridge.service'];

const REVERSE_PROXY_TEMPLATES = [
  'deploy/reverse-proxy/Caddyfile.example',
  'deploy/reverse-proxy/nginx.conf.example',
];

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('Linux deployment scripts, templates, LF endings, and core invariants', () => {
  it('ships all Linux scripts and deploy templates with 100% LF line endings (no CRLF)', () => {
    const allLfFiles = [
      ...LINUX_SCRIPTS,
      ...SYSTEMD_UNITS,
      ...REVERSE_PROXY_TEMPLATES,
      '.gitattributes',
    ];

    for (const relPath of allLfFiles) {
      const fullPath = path.join(REPO_ROOT, relPath);
      expect(existsSync(fullPath), `Expected ${relPath} to exist`).toBe(true);
      const raw = readFileSync(fullPath);
      expect(raw.includes(Buffer.from('\r\n')), `${relPath} must use LF line endings only`).toBe(
        false,
      );
    }
  });

  it('uses portable bash shebangs and multi-distro package manager detection in scripts/linux', () => {
    for (const relPath of LINUX_SCRIPTS) {
      const content = readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      expect(content.startsWith('#!/usr/bin/env bash\n'), `${relPath} missing bash shebang`).toBe(
        true,
      );
    }

    const common = readFileSync(path.join(REPO_ROOT, 'scripts/linux/_common.sh'), 'utf8');
    for (const pm of ['apt-get', 'dnf', 'yum', 'pacman', 'zypper', 'apk']) {
      expect(common).toContain(pm);
    }

    const install = readFileSync(path.join(REPO_ROOT, 'scripts/linux/install.sh'), 'utf8');
    for (const flag of ['--systemd-user', '--systemd-system', '--no-bridge', '--non-interactive']) {
      expect(install).toContain(flag);
    }
    expect(install).toContain('chmod 600');
    expect(install).toContain('loginctl enable-linger');
    expect(install).toContain('scripts/linux/start.sh');
  });

  it('configures production-grade systemd unit templates and placeholders', () => {
    for (const relPath of SYSTEMD_UNITS) {
      const content = readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      for (const required of [
        '__INSTALL_DIR__',
        '__NODE_BIN__',
        '__USER__',
        'Restart=on-failure',
        'RestartSec=5',
        'EnvironmentFile=-__INSTALL_DIR__/.env',
        'WorkingDirectory=__INSTALL_DIR__',
        'NoNewPrivileges=true',
        'PrivateTmp=true',
        'UMask=0077',
        'TimeoutStopSec=15',
      ]) {
        expect(content, `${relPath} missing ${required}`).toContain(required);
      }
    }

    const bridgeUnit = readFileSync(
      path.join(REPO_ROOT, 'deploy/systemd/cli-bridge.service'),
      'utf8',
    );
    expect(bridgeUnit).toContain('.ai-gateway/cli-tools/node_modules/.bin');
    expect(bridgeUnit).toContain('.ai-gateway/cli-tools/bin');
    expect(bridgeUnit).toContain('.local/bin');
  });

  it('configures SSE-optimized Caddy & Nginx templates, .gitattributes, .gitignore, and docker-compose', () => {
    const caddy = readFileSync(
      path.join(REPO_ROOT, 'deploy/reverse-proxy/Caddyfile.example'),
      'utf8',
    );
    expect(caddy).toContain('flush_interval -1');

    const nginx = readFileSync(
      path.join(REPO_ROOT, 'deploy/reverse-proxy/nginx.conf.example'),
      'utf8',
    );
    expect(nginx).toContain('proxy_buffering off;');
    expect(nginx).toContain('proxy_cache off;');
    expect(nginx).toContain('proxy_read_timeout 600s;');
    expect(nginx).toContain('X-Accel-Buffering');
    expect(nginx).toContain('proxy_http_version 1.1;');

    const gitattributes = readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
    for (const rule of ['*.sh', '*.service', 'Caddyfile*', 'nginx.conf*']) {
      expect(gitattributes).toContain(rule);
    }

    const gitignore = readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.run/');

    const compose = readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('host.docker.internal:host-gateway');

    expect(existsSync(path.join(REPO_ROOT, 'docs/linux-deploy.md'))).toBe(true);
  });

  it('keeps core src/ completely free of child_process subprocesses', () => {
    const srcDir = path.join(REPO_ROOT, 'src');
    const tsFiles = collectTsFiles(srcDir);
    expect(tsFiles.length).toBeGreaterThan(0);

    for (const file of tsFiles) {
      const content = readFileSync(file, 'utf8');
      expect(
        content,
        `${path.relative(REPO_ROOT, file)} must not import child_process`,
      ).not.toMatch(/['"](?:node:)?child_process['"]/);
    }
  });
});
