import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnvIfExists } from '../config/loader.js';
import { createDatabase } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { queryUsageSummary } from '../db/usage.js';
import { createVirtualKey, listVirtualKeys, revokeVirtualKey } from '../db/virtual-keys.js';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: NodeJS.ProcessEnv;
}

const HELP_TEXT = `Unified AI Provider — Admin CLI

Usage:
  pnpm cli -- key create --name <name> [--models <m1,m2>] [--rpm <int>] [--budget <usd>] [--json] [--db <path>]
  pnpm cli -- key list [--json] [--db <path>]
  pnpm cli -- key revoke <id> [--json] [--db <path>]
  pnpm cli -- usage [--days <int>] [--provider <id>] [--key <id>] [--json] [--db <path>]
  pnpm cli -- --help

Commands:
  key create   Create a new virtual API key (plaintext apiKey is printed once only)
  key list     List virtual API keys (metadata only, never keyHash)
  key revoke   Soft-revoke a virtual API key by ID
  usage        Show usage and estimated cost summary
`;

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--name',
  '--models',
  '--rpm',
  '--budget',
  '--db',
  '--days',
  '--provider',
  '--key',
]);
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['--json', '--help', '-h']);

function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) {
      continue;
    }

    if (BOOLEAN_FLAGS.has(token)) {
      flags.set(token, true);
      continue;
    }

    if (VALUE_FLAGS.has(token)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new Error(`Flag ${token} requires a value`);
      }
      flags.set(token, value);
      i += 1;
      continue;
    }

    if (token.startsWith('-')) {
      throw new Error(`Unknown flag: ${token}`);
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function resolveDatabasePath(flags: Map<string, string | boolean>, env: NodeJS.ProcessEnv): string {
  return getStringFlag(flags, '--db') ?? env.DATABASE_PATH ?? './data/gateway.sqlite';
}

function parseModelsCsv(raw: string): string[] {
  const models = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (models.length === 0) {
    throw new Error('--models must contain at least one non-empty model name');
  }
  return models;
}

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flagName} must be a positive integer`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${flagName} must be a positive integer`);
  }
  return parsed;
}

const MAX_KEY_NAME_LENGTH = 128;

function parseNonNegativeNumber(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${flagName} must be a non-negative number`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${flagName} must be a non-negative number`);
  }
  return parsed;
}

function assertAllowedFlags(
  flags: Map<string, string | boolean>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of flags.keys()) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected flag for this command: ${key}`);
    }
  }
}

export async function runCli(
  rawArgv: string[],
  io: CliIO = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
  },
): Promise<number> {
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  const env = io.env ?? process.env;

  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    io.stdout(HELP_TEXT);
    return 0;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid arguments';
    io.stderr(`Error: ${message}\n\n${HELP_TEXT}`);
    return 1;
  }

  if (parsed.flags.has('--help') || parsed.flags.has('-h')) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const [group, action, ...rest] = parsed.positionals;
  const dbPath = resolveDatabasePath(parsed.flags, env);
  const jsonOutput = parsed.flags.get('--json') === true;

  if (group === 'usage') {
    try {
      assertAllowedFlags(
        parsed.flags,
        new Set(['--days', '--provider', '--key', '--db', '--json']),
      );
      if (action !== undefined || rest.length > 0) {
        throw new Error('Unexpected positional arguments for usage command');
      }

      const daysRaw = getStringFlag(parsed.flags, '--days');
      const days = daysRaw !== undefined ? parsePositiveInt(daysRaw, '--days') : 7;
      const provider = getStringFlag(parsed.flags, '--provider')?.trim() || undefined;
      const virtualKeyId = getStringFlag(parsed.flags, '--key')?.trim() || undefined;
      const fromMs = Date.now() - days * 24 * 60 * 60 * 1000;

      const conn = createDatabase(dbPath);
      try {
        runMigrations(conn.db);
        const report = queryUsageSummary(conn.db, {
          fromMs,
          provider,
          virtualKeyId,
        });

        if (jsonOutput) {
          io.stdout(`${JSON.stringify({ days, ...report }, null, 2)}\n`);
        } else {
          const lines = [
            `Usage Summary (last ${days} days):`,
            `  requests:       ${report.totals.requests} (ok: ${report.totals.successRequests}, err: ${report.totals.errorRequests})`,
            `  tokens:         in=${report.totals.inputTokens} out=${report.totals.outputTokens} cache_read=${report.totals.cacheReadTokens} cache_write=${report.totals.cacheWriteTokens}`,
            `  costUsd:        $${report.totals.costUsd.toFixed(6)}`,
            `  avgLatencyMs:   ${report.totals.avgLatencyMs}`,
            `  avgTtftMs:      ${report.totals.avgTtftMs ?? 'n/a'}`,
          ];
          if (report.byModel.length > 0) {
            lines.push('', 'By Model:');
            for (const row of report.byModel) {
              lines.push(
                `  ${row.provider}/${row.model} | req=${row.requests} | in=${row.inputTokens} out=${row.outputTokens} | $${row.costUsd.toFixed(6)}`,
              );
            }
          }
          io.stdout(`${lines.join('\n')}\n`);
        }
        return 0;
      } finally {
        conn.close();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to query usage summary';
      io.stderr(`Error: ${message}\n`);
      return 1;
    }
  }

  if (group !== 'key') {
    io.stderr(`Error: Unknown command "${group ?? ''}"\n\n${HELP_TEXT}`);
    return 1;
  }

  if (action === 'create') {
    try {
      assertAllowedFlags(
        parsed.flags,
        new Set(['--name', '--models', '--rpm', '--budget', '--db', '--json']),
      );
      if (rest.length > 0) {
        throw new Error(`Unexpected positional arguments: ${rest.join(' ')}`);
      }
      const name = getStringFlag(parsed.flags, '--name')?.trim();
      if (!name) {
        throw new Error('Missing required flag --name <name>');
      }
      if (name.length > MAX_KEY_NAME_LENGTH) {
        throw new Error(`--name must be at most ${MAX_KEY_NAME_LENGTH} characters`);
      }
      const modelsRaw = getStringFlag(parsed.flags, '--models');
      const rpmRaw = getStringFlag(parsed.flags, '--rpm');
      const budgetRaw = getStringFlag(parsed.flags, '--budget');

      const allowedModels = modelsRaw !== undefined ? parseModelsCsv(modelsRaw) : null;
      const rateLimitRpm = rpmRaw !== undefined ? parsePositiveInt(rpmRaw, '--rpm') : null;
      const monthlyBudgetUsd =
        budgetRaw !== undefined ? parseNonNegativeNumber(budgetRaw, '--budget') : null;

      const conn = createDatabase(dbPath);
      try {
        runMigrations(conn.db);
        const created = createVirtualKey(conn.db, {
          name,
          allowedModels,
          rateLimitRpm,
          monthlyBudgetUsd,
        });

        if (jsonOutput) {
          io.stdout(`${JSON.stringify(created, null, 2)}\n`);
        } else {
          io.stdout(
            [
              'Virtual key created (save this API key now — it will not be shown again):',
              `  id:             ${created.id}`,
              `  name:           ${created.name}`,
              `  keyPrefix:      ${created.keyPrefix}`,
              `  apiKey:         ${created.apiKey}`,
              `  allowedModels:  ${created.allowedModels ? created.allowedModels.join(', ') : '* (all)'}`,
              `  rateLimitRpm:   ${created.rateLimitRpm ?? 'unlimited'}`,
              `  monthlyBudget:  ${created.monthlyBudgetUsd !== null ? `$${created.monthlyBudgetUsd}` : 'unlimited'}`,
              '',
            ].join('\n'),
          );
        }
        return 0;
      } finally {
        conn.close();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create virtual key';
      io.stderr(`Error: ${message}\n`);
      return 1;
    }
  }

  if (action === 'list') {
    try {
      assertAllowedFlags(parsed.flags, new Set(['--db', '--json']));
      if (rest.length > 0) {
        throw new Error(`Unexpected positional arguments: ${rest.join(' ')}`);
      }

      const conn = createDatabase(dbPath);
      try {
        runMigrations(conn.db);
        const keys = listVirtualKeys(conn.db);

        if (jsonOutput) {
          io.stdout(`${JSON.stringify({ data: keys }, null, 2)}\n`);
        } else if (keys.length === 0) {
          io.stdout('No virtual keys found.\n');
        } else {
          const lines = ['ID | NAME | PREFIX | STATUS | ALLOWED MODELS | LAST USED'];
          for (const key of keys) {
            const status = key.isActive ? 'active' : 'revoked';
            const models = key.allowedModels ? key.allowedModels.join(',') : '*';
            const lastUsed =
              key.lastUsedAt !== null ? new Date(key.lastUsedAt).toISOString() : 'never';
            lines.push(
              `${key.id} | ${key.name} | ${key.keyPrefix} | ${status} | ${models} | ${lastUsed}`,
            );
          }
          io.stdout(`${lines.join('\n')}\n`);
        }
        return 0;
      } finally {
        conn.close();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to list virtual keys';
      io.stderr(`Error: ${message}\n`);
      return 1;
    }
  }

  if (action === 'revoke') {
    try {
      assertAllowedFlags(parsed.flags, new Set(['--db', '--json']));
      const id = rest[0];
      if (!id || rest.length > 1) {
        throw new Error('Usage: key revoke <id>');
      }

      const conn = createDatabase(dbPath);
      try {
        runMigrations(conn.db);
        const result = revokeVirtualKey(conn.db, id);
        if (result.status === 'not_found') {
          io.stderr(`Error: Virtual key not found: ${id}\n`);
          return 1;
        }

        if (jsonOutput) {
          io.stdout(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.status === 'already_revoked') {
          io.stdout(
            `Virtual key ${result.id} was already revoked at ${new Date(result.revokedAt).toISOString()}\n`,
          );
        } else {
          io.stdout(
            `Virtual key ${result.id} revoked at ${new Date(result.revokedAt).toISOString()}\n`,
          );
        }
        return 0;
      } finally {
        conn.close();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to revoke virtual key';
      io.stderr(`Error: ${message}\n`);
      return 1;
    }
  }

  io.stderr(`Error: Unknown key subcommand "${action ?? ''}"\n\n${HELP_TEXT}`);
  return 1;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const resolvedEntry = path.resolve(entry);
  const currentFile = fileURLToPath(import.meta.url);
  if (process.platform === 'win32') {
    return resolvedEntry.toLowerCase() === currentFile.toLowerCase();
  }
  return resolvedEntry === currentFile;
}

if (isMainModule()) {
  loadDotEnvIfExists();
  runCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : 'Unexpected CLI error';
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 1;
    });
}
