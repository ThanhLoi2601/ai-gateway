import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLACEHOLDER_KEY,
  buildClaudeCodeConfig,
  buildCodexConfig,
  buildCurlSdkConfig,
  buildCursorCopilotConfig,
  buildOpenCodeConfig,
  filterActiveAliasesForKey,
  normalizeOrigin,
  partitionOpenCodeAliases,
} from '../../web/src/lib/client-config.js';
import type { AliasItem, ProviderItem } from '../../web/src/lib/types.js';

function makeProvider(id: string, type: ProviderItem['type']): ProviderItem {
  return {
    id,
    displayName: id,
    type,
    baseUrl: 'https://example.invalid/v1',
    defaultHeaders: null,
    supportsStreamIncludeUsage: true,
    timeoutMs: 30_000,
    presetId: null,
    isActive: true,
    source: 'db',
    activeKeyCount: 1,
    healthyKeyCount: 1,
    referencedByAliases: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeAlias(alias: string, provider: string, model: string, isActive = true): AliasItem {
  return {
    alias,
    targets: [{ provider, model }],
    description: null,
    isActive,
    source: 'db',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

const SAMPLE_PROVIDERS: ProviderItem[] = [
  makeProvider('openai', 'openai'),
  makeProvider('anthropic', 'anthropic'),
  makeProvider('gemini', 'gemini'),
  makeProvider('host-cli-bridge', 'openai_compat'),
];

const SAMPLE_ALIASES: AliasItem[] = [
  makeAlias('gpt-main', 'openai', 'gpt-4.1', true),
  makeAlias('claude-main', 'anthropic', 'claude-sonnet-4-5', true),
  makeAlias('gemini-flash', 'gemini', 'gemini-2.5-flash', true),
  makeAlias('cli-codex', 'host-cli-bridge', 'codex/gpt-5', true),
  makeAlias('disabled-alias', 'openai', 'gpt-4o-mini', false),
];

const TEST_VKEY = 'vkey_test_placeholder_000000';

describe('client-config generator helpers', () => {
  it('normalizes trailing slashes from gateway origin', () => {
    expect(normalizeOrigin('http://127.0.0.1:8787///')).toBe('http://127.0.0.1:8787');
    expect(normalizeOrigin('  http://host.docker.internal:8787/  ')).toBe(
      'http://host.docker.internal:8787',
    );
    expect(normalizeOrigin('')).toBe('http://127.0.0.1:8787');
  });

  it('filters only active aliases and intersects with allowedModels when restricted', () => {
    const allActive = filterActiveAliasesForKey(SAMPLE_ALIASES, null);
    expect(allActive.map((item) => item.alias)).toEqual([
      'gpt-main',
      'claude-main',
      'gemini-flash',
      'cli-codex',
    ]);

    const restricted = filterActiveAliasesForKey(SAMPLE_ALIASES, [
      'claude-main',
      'disabled-alias',
      'cli-codex',
    ]);
    expect(restricted.map((item) => item.alias)).toEqual(['claude-main', 'cli-codex']);
  });

  it('partitions OpenCode aliases into Chat Completions vs OpenAI Responses', () => {
    const active = filterActiveAliasesForKey(SAMPLE_ALIASES, null);
    const { chatAliases, responsesAliases } = partitionOpenCodeAliases(active, SAMPLE_PROVIDERS);

    expect(responsesAliases.map((item) => item.alias)).toEqual(['gpt-main']);
    expect(chatAliases.map((item) => item.alias)).toEqual([
      'claude-main',
      'gemini-flash',
      'cli-codex',
    ]);
  });

  it('generates split OpenCode config with @ai-sdk/openai-compatible and @ai-sdk/openai', () => {
    const active = filterActiveAliasesForKey(SAMPLE_ALIASES, null);
    const result = buildOpenCodeConfig({
      origin: 'http://127.0.0.1:8787/',
      apiKey: TEST_VKEY,
      activeAliases: active,
      providers: SAMPLE_PROVIDERS,
      mergeAllToChat: false,
    });

    expect(result.chatCount).toBe(3);
    expect(result.responsesCount).toBe(1);

    const parsed = JSON.parse(result.json) as {
      $schema: string;
      provider: Record<
        string,
        {
          npm: string;
          options: { baseURL: string; apiKey: string };
          models: Record<string, { name: string }>;
        }
      >;
    };

    expect(parsed.$schema).toBe('https://opencode.ai/config.json');
    expect(parsed.provider['ai-gateway-chat']?.npm).toBe('@ai-sdk/openai-compatible');
    expect(parsed.provider['ai-gateway-chat']?.options.baseURL).toBe('http://127.0.0.1:8787/v1');
    expect(parsed.provider['ai-gateway-chat']?.options.apiKey).toBe(TEST_VKEY);
    expect(Object.keys(parsed.provider['ai-gateway-chat']?.models ?? {})).toEqual([
      'claude-main',
      'gemini-flash',
      'cli-codex',
    ]);

    expect(parsed.provider['ai-gateway-responses']?.npm).toBe('@ai-sdk/openai');
    expect(parsed.provider['ai-gateway-responses']?.options.baseURL).toBe(
      'http://127.0.0.1:8787/v1',
    );
    expect(Object.keys(parsed.provider['ai-gateway-responses']?.models ?? {})).toEqual([
      'gpt-main',
    ]);
  });

  it('merges all OpenCode aliases into ai-gateway-chat when mergeAllToChat is enabled', () => {
    const active = filterActiveAliasesForKey(SAMPLE_ALIASES, null);
    const result = buildOpenCodeConfig({
      origin: 'http://host.docker.internal:8787',
      apiKey: null,
      activeAliases: active,
      providers: SAMPLE_PROVIDERS,
      mergeAllToChat: true,
    });

    expect(result.chatCount).toBe(4);
    expect(result.responsesCount).toBe(0);

    const parsed = JSON.parse(result.json) as {
      provider: Record<
        string,
        {
          options: { apiKey: string };
          models: Record<string, { name: string }>;
        }
      >;
    };

    expect(parsed.provider['ai-gateway-responses']).toBeUndefined();
    expect(parsed.provider['ai-gateway-chat']?.options.apiKey).toBe(DEFAULT_PLACEHOLDER_KEY);
    expect(Object.keys(parsed.provider['ai-gateway-chat']?.models ?? {})).toHaveLength(4);
  });

  it('generates OpenAI Codex CLI config.toml and PowerShell/Bash env snippets', () => {
    const result = buildCodexConfig({
      origin: 'http://127.0.0.1:8787/',
      apiKey: TEST_VKEY,
      defaultModel: 'gpt-main',
    });

    expect(result.configToml).toContain('model_provider = "ai_gateway"');
    expect(result.configToml).toContain('model = "gpt-main"');
    expect(result.configToml).toContain('base_url = "http://127.0.0.1:8787/v1"');
    expect(result.configToml).toContain('wire_api = "responses"');
    expect(result.powershellEnv).toBe(`$env:AI_GATEWAY_API_KEY = "${TEST_VKEY}"`);
    expect(result.bashEnv).toBe(`export AI_GATEWAY_API_KEY="${TEST_VKEY}"`);
  });

  it('generates Claude Code env snippets (without /v1) and settings.json', () => {
    const result = buildClaudeCodeConfig({
      origin: 'http://127.0.0.1:8787/',
      apiKey: TEST_VKEY,
      defaultModel: 'claude-main',
    });

    expect(result.powershellEnv).toContain('$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"');
    expect(result.powershellEnv).toContain(`$env:ANTHROPIC_API_KEY = "${TEST_VKEY}"`);
    expect(result.powershellEnv).toContain('$env:ANTHROPIC_MODEL = "claude-main"');
    expect(result.bashEnv).toContain('export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"');

    const settings = JSON.parse(result.settingsJson) as {
      env: Record<string, string>;
    };
    expect(settings.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8787');
    expect(settings.env.ANTHROPIC_API_KEY).toBe(TEST_VKEY);
    expect(settings.env.ANTHROPIC_MODEL).toBe('claude-main');
  });

  it('generates Cursor / VS Code Copilot fields with active models', () => {
    const active = filterActiveAliasesForKey(SAMPLE_ALIASES, ['claude-main', 'gpt-main']);
    const result = buildCursorCopilotConfig({
      origin: 'http://127.0.0.1:8787',
      apiKey: TEST_VKEY,
      activeAliases: active,
      allowedModels: ['claude-main', 'gpt-main'],
    });

    expect(result.baseUrl).toBe('http://127.0.0.1:8787/v1');
    expect(result.apiKey).toBe(TEST_VKEY);
    expect(result.models).toEqual(['gpt-main', 'claude-main']);
  });

  it('generates cURL commands for /v1/chat/completions and /v1/messages plus TypeScript SDK', () => {
    const result = buildCurlSdkConfig({
      origin: 'http://127.0.0.1:8787',
      apiKey: TEST_VKEY,
      defaultModel: 'claude-main',
    });

    expect(result.curlOpenAi).toContain('http://127.0.0.1:8787/v1/chat/completions');
    expect(result.curlOpenAi).toContain(`Authorization: Bearer ${TEST_VKEY}`);
    expect(result.curlAnthropic).toContain('http://127.0.0.1:8787/v1/messages');
    expect(result.curlAnthropic).toContain(`x-api-key: ${TEST_VKEY}`);
    expect(result.typescriptSnippet).toContain("import OpenAI from 'openai'");
    expect(result.typescriptSnippet).toContain("import Anthropic from '@anthropic-ai/sdk'");
  });
});
