import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadDotEnvIfExists,
  loadEnvConfig,
  loadGatewayConfig,
  parseGatewayConfigYaml,
  resolveEnvReferences,
} from '../../src/config/loader.js';

const EXAMPLE_CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../config/gateway.example.yaml',
);

describe('config loader', () => {
  it('loads and validates config/gateway.example.yaml with env references resolved', () => {
    const mockEnv: NodeJS.ProcessEnv = {
      ANTHROPIC_KEY_1: 'sk-ant-test-primary-123456',
      ANTHROPIC_KEY_2: 'sk-ant-test-backup-123456',
      GEMINI_KEY_1: 'AIzaTestGeminiKey123456789012345',
      OPENAI_KEY_1: 'sk-test-openai-key-1234567890',
      OPENCODE_ZEN_KEY_1: 'sk-test-opencode-zen-123456789',
    };

    const config = loadGatewayConfig(EXAMPLE_CONFIG_PATH, mockEnv);

    expect(config.server.requestTimeoutMs).toBe(120000);
    expect(config.server.connectTimeoutMs).toBe(60000);
    expect(config.server.defaultMaxTokens).toBe(4096);
    expect(config.resilience.rateLimitCooldownMs).toBe(30000);
    expect(config.resilience.maxCooldownMs).toBe(300000);
    expect(config.allowDirectProviderPrefix).toBe(true);
    expect(Object.keys(config.providers)).toEqual([
      'anthropic',
      'gemini',
      'openai',
      'opencode-zen',
      'ollama-local',
    ]);
    expect(config.providers.anthropic?.keys[0]?.apiKey).toBe('sk-ant-test-primary-123456');
    expect(config.providers.anthropic?.keys[1]?.apiKey).toBe('sk-ant-test-backup-123456');
    expect(config.providers['ollama-local']?.keys[0]?.apiKey).toBe('ollama');
    expect(config.aliases.smart?.targets).toHaveLength(3);
  });

  it('recursively resolves env: references without mutating input', () => {
    const input = {
      top: 'env:TOP_VAL',
      nested: {
        list: ['literal', 'env:ITEM_VAL'],
      },
    };
    const resolved = resolveEnvReferences(input, {
      TOP_VAL: 'resolved-top',
      ITEM_VAL: 'resolved-item',
    });

    expect(resolved).toEqual({
      top: 'resolved-top',
      nested: {
        list: ['literal', 'resolved-item'],
      },
    });
    expect(input.top).toBe('env:TOP_VAL');
    expect(input.nested.list[1]).toBe('env:ITEM_VAL');
  });

  it('throws ConfigError on missing or empty env references', () => {
    expect(() =>
      resolveEnvReferences(
        { providers: { openai: { keys: [{ apiKey: 'env:MISSING_KEY' }] } } },
        {},
      ),
    ).toThrow(ConfigError);

    expect(() =>
      resolveEnvReferences(
        { apiKey: 'env:EMPTY_KEY' },
        {
          EMPTY_KEY: '',
        },
      ),
    ).toThrow(/EMPTY_KEY/);
  });

  it('throws ConfigError on invalid env: reference syntax', () => {
    expect(() => resolveEnvReferences({ apiKey: 'env:' }, {})).toThrow(ConfigError);
    expect(() => resolveEnvReferences({ apiKey: 'env:123-BAD' }, {})).toThrow(ConfigError);
  });

  it('applies defaults for omitted server, resilience, and allowDirectProviderPrefix fields', () => {
    const config = parseGatewayConfigYaml(`
providers:
  openai:
    type: openai
    baseUrl: https://api.openai.com/v1
    keys:
      - label: primary
        apiKey: literal-key
`);

    expect(config.server).toEqual({
      requestTimeoutMs: 120000,
      connectTimeoutMs: 60000,
      defaultMaxTokens: 4096,
    });
    expect(config.resilience).toEqual({
      rateLimitCooldownMs: 30000,
      maxCooldownMs: 300000,
      consecutiveErrorsToTrip: 3,
      circuitOpenMs: 30000,
    });
    expect(config.aliases).toEqual({});
    expect(config.allowDirectProviderPrefix).toBe(true);
  });

  it('rejects unknown alias providers, duplicate key labels, invalid URLs, and bad cooldowns', () => {
    expect(() =>
      parseGatewayConfigYaml(`
providers:
  openai:
    type: openai
    baseUrl: https://api.openai.com/v1
    keys:
      - label: primary
        apiKey: k1
aliases:
  smart:
    targets:
      - provider: missing-provider
        model: test-model
`),
    ).toThrow(/missing-provider/);

    expect(() =>
      parseGatewayConfigYaml(`
providers:
  openai:
    type: openai
    baseUrl: https://api.openai.com/v1
    keys:
      - label: dup
        apiKey: k1
      - label: dup
        apiKey: k2
`),
    ).toThrow(/Duplicate key label/);

    expect(() =>
      parseGatewayConfigYaml(`
providers:
  openai:
    type: openai
    baseUrl: not-a-url
    keys:
      - label: primary
        apiKey: k1
`),
    ).toThrow(ConfigError);

    expect(() =>
      parseGatewayConfigYaml(`
resilience:
  rateLimitCooldownMs: 60000
  maxCooldownMs: 10000
providers: {}
`),
    ).toThrow(/maxCooldownMs/);
  });

  it('never leaks resolved secret values inside validation error messages', () => {
    const secret = 'super-secret-value-never-log-me-987654';
    try {
      parseGatewayConfigYaml(
        `
providers:
  openai:
    type: openai
    baseUrl: invalid-url
    keys:
      - label: primary
        apiKey: env:OPENAI_KEY_1
`,
        { OPENAI_KEY_1: secret },
      );
      expect.unreachable('Expected ConfigError to be thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it('validates optional per-provider timeoutMs in YAML config', () => {
    const valid = parseGatewayConfigYaml(`
providers:
  bridge:
    type: openai_compat
    baseUrl: http://127.0.0.1:8790/v1
    timeoutMs: 120000
    keys:
      - label: local
        apiKey: local-key
`);
    expect(valid.providers.bridge?.timeoutMs).toBe(120000);

    for (const badTimeout of [0, -100, 999, 600001, 1500.5]) {
      expect(() =>
        parseGatewayConfigYaml(`
providers:
  bad:
    type: openai
    baseUrl: https://api.openai.com/v1
    timeoutMs: ${badTimeout}
    keys:
      - label: k1
        apiKey: k1
`),
      ).toThrow(ConfigError);
    }
  });

  it('rejects non-http(s) baseUrl protocols while accepting http and https', () => {
    const httpConfig = parseGatewayConfigYaml(`
providers:
  local:
    type: openai_compat
    baseUrl: http://localhost:11434/v1
    keys:
      - label: primary
        apiKey: local-key
`);
    expect(httpConfig.providers.local?.baseUrl).toBe('http://localhost:11434/v1');

    for (const badUrl of ['ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)']) {
      expect(() =>
        parseGatewayConfigYaml(`
providers:
  bad:
    type: openai
    baseUrl: ${badUrl}
    keys:
      - label: primary
        apiKey: k1
`),
      ).toThrow(/http:\/\/ or https:\/\//);
    }
  });

  it('validates env config defaults and enforces trimmed ADMIN_MASTER_KEY length', () => {
    const valid = loadEnvConfig({
      ADMIN_MASTER_KEY: `  ${'a'.repeat(32)}  `,
      ENCRYPTION_MASTER_KEY: '',
    });

    expect(valid.PORT).toBe(8787);
    expect(valid.HOST).toBe('0.0.0.0');
    expect(valid.LOG_LEVEL).toBe('info');
    expect(valid.DATABASE_PATH).toBe('./data/gateway.sqlite');
    expect(valid.CONFIG_PATH).toBe('./config/gateway.yaml');
    expect(valid.ADMIN_MASTER_KEY).toBe('a'.repeat(32));
    expect(valid.ENCRYPTION_MASTER_KEY).toBeUndefined();

    expect(() => loadEnvConfig({ ADMIN_MASTER_KEY: 'too-short' })).toThrow(
      /ADMIN_MASTER_KEY must be at least 32 characters/,
    );
    expect(() => loadEnvConfig({ ADMIN_MASTER_KEY: ' '.repeat(32) })).toThrow(
      /ADMIN_MASTER_KEY must be at least 32 characters/,
    );
  });

  it('trims and validates ENCRYPTION_MASTER_KEY via parseEncryptionKey without leaking invalid values', () => {
    const adminKey = 'a'.repeat(32);
    const hexKey = '0123456789abcdef'.repeat(4);
    const base64Key = Buffer.alloc(32, 7).toString('base64');

    const withWhitespace = loadEnvConfig({
      ADMIN_MASTER_KEY: adminKey,
      ENCRYPTION_MASTER_KEY: '   \t  ',
    });
    expect(withWhitespace.ENCRYPTION_MASTER_KEY).toBeUndefined();

    const withHex = loadEnvConfig({
      ADMIN_MASTER_KEY: adminKey,
      ENCRYPTION_MASTER_KEY: `  ${hexKey}  `,
    });
    expect(withHex.ENCRYPTION_MASTER_KEY).toBe(hexKey);

    const withBase64 = loadEnvConfig({
      ADMIN_MASTER_KEY: adminKey,
      ENCRYPTION_MASTER_KEY: ` ${base64Key} `,
    });
    expect(withBase64.ENCRYPTION_MASTER_KEY).toBe(base64Key);

    const badSecret = 'not-a-valid-encryption-key-secret-value';
    try {
      loadEnvConfig({
        ADMIN_MASTER_KEY: adminKey,
        ENCRYPTION_MASTER_KEY: badSecret,
      });
      expect.unreachable('Expected ConfigError to be thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toContain('ENCRYPTION_MASTER_KEY');
      expect((error as Error).message).not.toContain(badSecret);
    }
  });

  it('auto-loads .env when present without overriding existing variables and returns false when missing', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-dotenv-test-'));
    try {
      const missingPath = path.join(dir, 'missing.env');
      const targetEnv: NodeJS.ProcessEnv = { EXISTING_KEY: 'from-process' };
      expect(loadDotEnvIfExists(missingPath, targetEnv)).toBe(false);

      const envPath = path.join(dir, '.env');
      writeFileSync(envPath, 'EXISTING_KEY=from-file\nNEW_FROM_FILE=loaded-value\n', 'utf8');
      expect(loadDotEnvIfExists(envPath, targetEnv)).toBe(true);
      expect(targetEnv.EXISTING_KEY).toBe('from-process');
      expect(targetEnv.NEW_FROM_FILE).toBe('loaded-value');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
