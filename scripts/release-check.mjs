#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_JSON_PATHS = [
  'package.json',
  'web/package.json',
  'packages/cli-bridge/package.json',
];

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidSemver(value) {
  return typeof value === 'string' && SEMVER_RE.test(value);
}

function isValidIsoDate(dateStr) {
  const match = DATE_RE.exec(dateStr);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function checkMonorepoVersions(rootDir) {
  const errors = [];
  const found = [];

  for (const relPath of PACKAGE_JSON_PATHS) {
    const fullPath = path.join(rootDir, relPath);
    if (!existsSync(fullPath)) {
      errors.push(`Missing required manifest: ${relPath}`);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
    } catch (error) {
      errors.push(
        `Invalid JSON in ${relPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    const version = parsed?.version;
    if (!isValidSemver(version)) {
      errors.push(`Invalid SemVer version in ${relPath}: ${JSON.stringify(version)}`);
      continue;
    }

    found.push({ relPath, version });
  }

  if (found.length === PACKAGE_JSON_PATHS.length) {
    const uniqueVersions = new Set(found.map((item) => item.version));
    if (uniqueVersions.size > 1) {
      const summary = found.map((item) => `${item.relPath}=${item.version}`).join(', ');
      errors.push(`Monorepo package versions do not match: ${summary}`);
    }
  }

  const version = errors.length === 0 && found.length > 0 ? found[0].version : null;
  return { version, errors };
}

export function extractChangelogSection(changelogContent, version) {
  const errors = [];
  const lines = changelogContent.replace(/\r\n/g, '\n').split('\n');
  const headingRe = new RegExp(`^## \\[${escapeRegExp(version)}\\] - (\\d{4}-\\d{2}-\\d{2})\\s*$`);

  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = headingRe.exec(lines[i]);
    if (match) {
      matches.push({ lineIndex: i, date: match[1] });
    }
  }

  if (matches.length === 0) {
    errors.push(
      `CHANGELOG.md is missing a section heading matching "## [${version}] - YYYY-MM-DD"`,
    );
    return { found: false, date: null, notes: '', errors };
  }

  if (matches.length > 1) {
    errors.push(`CHANGELOG.md has duplicate sections for version ${version}`);
    return { found: false, date: null, notes: '', errors };
  }

  const { lineIndex, date } = matches[0];
  if (!isValidIsoDate(date)) {
    errors.push(`CHANGELOG.md section for ${version} has an invalid calendar date: ${date}`);
    return { found: false, date: null, notes: '', errors };
  }

  const bodyLines = [];
  for (let i = lineIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^## \[/.test(line) || /^\[[^\]]+\]:\s+https?:\/\//.test(line)) {
      break;
    }
    bodyLines.push(line);
  }

  const notes = bodyLines.join('\n').trim();
  if (notes.length === 0) {
    errors.push(`CHANGELOG.md section "## [${version}] - ${date}" must not be empty`);
    return { found: true, date, notes: '', errors };
  }

  return { found: true, date, notes, errors };
}

export function checkLinuxScriptsLf(rootDir) {
  const errors = [];
  const checkedFiles = [];
  const scriptsDir = path.join(rootDir, 'scripts', 'linux');

  if (!existsSync(scriptsDir)) {
    errors.push('Missing directory: scripts/linux');
    return { checkedFiles, errors };
  }

  const entries = readdirSync(scriptsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sh'))
    .map((entry) => entry.name)
    .sort();

  if (entries.length === 0) {
    errors.push('No shell scripts found in scripts/linux/*.sh');
    return { checkedFiles, errors };
  }

  for (const name of entries) {
    const relPath = `scripts/linux/${name}`;
    const raw = readFileSync(path.join(scriptsDir, name));
    checkedFiles.push(relPath);
    if (raw.includes(0x0d)) {
      errors.push(`${relPath} contains CR/CRLF line endings (LF required)`);
    }
  }

  return { checkedFiles, errors };
}

export function runReleaseCheck(options = {}) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : defaultRoot;
  const tag = options.tag;

  const errors = [];

  const versionResult = checkMonorepoVersions(rootDir);
  errors.push(...versionResult.errors);

  if (tag !== undefined) {
    if (!tag.startsWith('v')) {
      errors.push(`Release tag must start with "v" (received "${tag}")`);
    } else if (versionResult.version !== null && tag.slice(1) !== versionResult.version) {
      errors.push(
        `Release tag "${tag}" does not match monorepo package version "${versionResult.version}"`,
      );
    }
  }

  let date = null;
  let notes = '';
  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    errors.push('Missing CHANGELOG.md at repository root');
  } else if (versionResult.version !== null) {
    const changelogRaw = readFileSync(changelogPath, 'utf8');
    const changelogResult = extractChangelogSection(changelogRaw, versionResult.version);
    date = changelogResult.date;
    notes = changelogResult.notes;
    errors.push(...changelogResult.errors);
  }

  const lfResult = checkLinuxScriptsLf(rootDir);
  errors.push(...lfResult.errors);

  return {
    ok: errors.length === 0,
    version: versionResult.version,
    date,
    notes,
    checkedScripts: lfResult.checkedFiles,
    errors,
  };
}

function parseCliArgs(argv) {
  const parsed = { rootDir: undefined, tag: undefined, extractNotes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--extract-notes') {
      parsed.extractNotes = true;
    } else if (arg === '--root') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Option --root requires a directory path');
      }
      parsed.rootDir = value;
      i += 1;
    } else if (arg === '--tag') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Option --tag requires a tag value (e.g. v1.3.0)');
      }
      parsed.tag = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return parsed;
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url));

if (isDirectRun) {
  let cliArgs;
  try {
    cliArgs = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `release-check error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  const result = runReleaseCheck({
    rootDir: cliArgs.rootDir,
    tag: cliArgs.tag,
  });

  if (!result.ok) {
    process.stderr.write('Release check FAILED:\n');
    for (const err of result.errors) {
      process.stderr.write(`  - ${err}\n`);
    }
    process.exit(1);
  }

  if (cliArgs.extractNotes) {
    process.stdout.write(`${result.notes}\n`);
  } else {
    const lines = [
      `Release check PASSED (v${result.version}, ${result.date})`,
      `  - Monorepo packages synced: ${PACKAGE_JSON_PATHS.join(', ')}`,
      `  - CHANGELOG.md section verified: ## [${result.version}] - ${result.date}`,
      `  - Linux scripts LF verified (${result.checkedScripts.length} files)`,
      ...(cliArgs.tag ? [`  - Git tag verified: ${cliArgs.tag}`] : []),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
}
