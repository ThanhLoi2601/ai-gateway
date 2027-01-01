#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PACKAGE_TO_BIN = {
  '@anthropic-ai/claude-code': 'claude',
  '@google/gemini-cli': 'gemini',
  '@openai/codex': 'codex',
  'opencode-ai': 'opencode',
};

const args = process.argv.slice(2);
const prefixIndex = args.indexOf('--prefix');
const prefixDir =
  prefixIndex >= 0 && args[prefixIndex + 1] ? path.resolve(args[prefixIndex + 1]) : process.cwd();
const packageSpec = args[args.length - 1] || '';
const packageName = packageSpec.replace(/@latest$/, '');
const binName = PACKAGE_TO_BIN[packageName] || 'fake-cli';
const mode = process.env.FAKE_NPM_MODE || 'success';

function recordInvocation() {
  try {
    writeFileSync(
      path.join(prefixDir, '.fake-npm-invocation.json'),
      JSON.stringify({ argv: args, cwd: process.cwd(), packageName, binName }, null, 2),
      'utf8',
    );
  } catch {
    // Ignore recording errors in tests that don't create prefixDir.
  }
}

function shQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function writeFakeBinary() {
  const pkgDir = path.join(prefixDir, 'node_modules', binName);
  const binDir = path.join(prefixDir, 'node_modules', '.bin');
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const version = process.env.FAKE_NPM_INSTALLED_VERSION || '9.9.9';
  const entryPath = path.join(pkgDir, 'cli.mjs');
  writeFileSync(
    entryPath,
    [
      '#!/usr/bin/env node',
      'if (process.argv.includes("--version")) {',
      `  process.stdout.write(${JSON.stringify(`${binName} ${version}\n`)});`,
      '  process.exit(0);',
      '}',
      'process.stdout.write(JSON.stringify({ type: "text_delta", text: "installed-ok" }) + "\\n");',
      '',
    ].join('\n'),
    'utf8',
  );
  try {
    chmodSync(entryPath, 0o755);
  } catch {
    // chmod may be a no-op on Windows.
  }

  // Windows npm-style global shim using %dp0%\...
  const cmdShim = path.join(binDir, `${binName}.cmd`);
  writeFileSync(cmdShim, `@ECHO off\r\n"%dp0%\\..\\${binName}\\cli.mjs" %*\r\n`, 'utf8');

  // POSIX executable bin entry: mirror real npm by symlinking to ../<binName>/cli.mjs on POSIX,
  // with a shell wrapper fallback on Windows where symlink creation may require elevated privileges.
  const posixShim = path.join(binDir, binName);
  rmSync(posixShim, { force: true });
  let createdSymlink = false;
  if (process.platform !== 'win32') {
    try {
      symlinkSync(`../${binName}/cli.mjs`, posixShim);
      createdSymlink = true;
    } catch {
      createdSymlink = false;
    }
  }
  if (!createdSymlink) {
    writeFileSync(
      posixShim,
      `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(entryPath)} "$@"\n`,
      'utf8',
    );
    try {
      chmodSync(posixShim, 0o755);
    } catch {
      // chmod may be a no-op on Windows.
    }
  }
}

async function main() {
  mkdirSync(prefixDir, { recursive: true });
  recordInvocation();

  process.stdout.write(`npm http fetch GET 200 https://registry.npmjs.org/${packageName}\n`);
  process.stderr.write(`Resolving ${packageSpec}\n`);

  if (mode === 'fail') {
    process.stderr.write('npm ERR! Simulated install failure\n');
    process.exit(1);
  }

  if (mode === 'hang') {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 30000);'],
      { stdio: 'ignore' },
    );
    if (process.env.FAKE_NPM_PID_FILE) {
      writeFileSync(
        process.env.FAKE_NPM_PID_FILE,
        JSON.stringify({ parentPid: process.pid, childPid: child.pid }),
        'utf8',
      );
    }
    process.stdout.write('Waiting on network tarball download...\n');
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    return;
  }

  if (mode === 'slow') {
    const delayMs = Number(process.env.FAKE_NPM_DELAY_MS || '500');
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  writeFakeBinary();
  process.stdout.write(`added 1 package in ${prefixDir}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
