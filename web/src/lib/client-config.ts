import type { AliasItem, ProviderItem, ProviderType } from './types.js';

export const DEFAULT_PLACEHOLDER_KEY = 'vkey_YOUR_KEY';
export const FALLBACK_MODEL_NAME = 'smart';

export const QUICK_ORIGIN_PRESETS = [
  { id: 'localhost', label: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
  {
    id: 'docker-host',
    label: 'host.docker.internal:8787',
    origin: 'http://host.docker.internal:8787',
  },
] as const;

export function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed) {
    return 'http://127.0.0.1:8787';
  }
  return trimmed.replace(/\/+$/, '');
}

export function resolveApiKey(apiKey: string | null | undefined): string {
  const trimmed = apiKey?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_PLACEHOLDER_KEY;
}

export function filterActiveAliasesForKey(
  aliases: readonly AliasItem[],
  allowedModels: readonly string[] | null,
): AliasItem[] {
  const allowedSet = allowedModels !== null ? new Set(allowedModels) : null;
  return aliases.filter((alias) => {
    if (!alias.isActive) {
      return false;
    }
    if (allowedSet !== null) {
      return allowedSet.has(alias.alias);
    }
    return true;
  });
}

export interface OpenCodeAliasPartition {
  chatAliases: AliasItem[];
  responsesAliases: AliasItem[];
}

export function partitionOpenCodeAliases(
  activeAliases: readonly AliasItem[],
  providers: readonly ProviderItem[],
): OpenCodeAliasPartition {
  const providerTypeMap = new Map<string, ProviderType>();
  for (const provider of providers) {
    providerTypeMap.set(provider.id, provider.type);
  }

  const chatAliases: AliasItem[] = [];
  const responsesAliases: AliasItem[] = [];

  for (const alias of activeAliases) {
    const primaryTarget = alias.targets[0];
    const providerType = primaryTarget ? providerTypeMap.get(primaryTarget.provider) : undefined;
    if (providerType === 'openai') {
      responsesAliases.push(alias);
    } else {
      chatAliases.push(alias);
    }
  }

  return { chatAliases, responsesAliases };
}

export interface BuildOpenCodeConfigParams {
  origin: string;
  apiKey?: string | null;
  activeAliases: readonly AliasItem[];
  providers: readonly ProviderItem[];
  mergeAllToChat?: boolean;
}

export interface OpenCodeConfigResult {
  json: string;
  chatCount: number;
  responsesCount: number;
}

function buildOpenCodeModelsMap(aliases: readonly AliasItem[]): Record<string, { name: string }> {
  const models: Record<string, { name: string }> = {};
  for (const alias of aliases) {
    const primary = alias.targets[0];
    const label = primary
      ? `${alias.alias} (${primary.provider}/${primary.model})`
      : `Gateway ${alias.alias}`;
    models[alias.alias] = { name: label };
  }
  return models;
}

export function buildOpenCodeConfig(params: BuildOpenCodeConfigParams): OpenCodeConfigResult {
  const origin = normalizeOrigin(params.origin);
  const apiKey = resolveApiKey(params.apiKey);
  const baseURL = `${origin}/v1`;
  const { chatAliases, responsesAliases } = partitionOpenCodeAliases(
    params.activeAliases,
    params.providers,
  );

  const providerConfig: Record<string, unknown> = {};

  if (params.mergeAllToChat) {
    const allAliases = [...chatAliases, ...responsesAliases];
    const models =
      allAliases.length > 0
        ? buildOpenCodeModelsMap(allAliases)
        : { [FALLBACK_MODEL_NAME]: { name: `Gateway ${FALLBACK_MODEL_NAME}` } };

    providerConfig['ai-gateway-chat'] = {
      npm: '@ai-sdk/openai-compatible',
      name: 'AI Gateway (Chat Completions)',
      options: {
        baseURL,
        apiKey,
      },
      models,
    };

    return {
      json: JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          provider: providerConfig,
        },
        null,
        2,
      ),
      chatCount: allAliases.length,
      responsesCount: 0,
    };
  }

  if (chatAliases.length > 0 || responsesAliases.length === 0) {
    const models =
      chatAliases.length > 0
        ? buildOpenCodeModelsMap(chatAliases)
        : { [FALLBACK_MODEL_NAME]: { name: `Gateway ${FALLBACK_MODEL_NAME}` } };
    providerConfig['ai-gateway-chat'] = {
      npm: '@ai-sdk/openai-compatible',
      name: 'AI Gateway (Chat Completions)',
      options: {
        baseURL,
        apiKey,
      },
      models,
    };
  }

  if (responsesAliases.length > 0) {
    providerConfig['ai-gateway-responses'] = {
      npm: '@ai-sdk/openai',
      name: 'AI Gateway (OpenAI Responses)',
      options: {
        baseURL,
        apiKey,
      },
      models: buildOpenCodeModelsMap(responsesAliases),
    };
  }

  return {
    json: JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        provider: providerConfig,
      },
      null,
      2,
    ),
    chatCount: chatAliases.length,
    responsesCount: responsesAliases.length,
  };
}

export interface CodexConfigResult {
  configToml: string;
  powershellEnv: string;
  bashEnv: string;
}

export function buildCodexConfig(params: {
  origin: string;
  apiKey?: string | null;
  defaultModel?: string;
}): CodexConfigResult {
  const origin = normalizeOrigin(params.origin);
  const apiKey = resolveApiKey(params.apiKey);
  const model = params.defaultModel?.trim() || FALLBACK_MODEL_NAME;

  const configToml = [
    'model_provider = "ai_gateway"',
    `model = "${model}"`,
    '',
    '[model_providers.ai_gateway]',
    'name = "Unified AI Gateway"',
    `base_url = "${origin}/v1"`,
    'env_key = "AI_GATEWAY_API_KEY"',
    'wire_api = "responses"',
  ].join('\n');

  return {
    configToml,
    powershellEnv: `$env:AI_GATEWAY_API_KEY = "${apiKey}"`,
    bashEnv: `export AI_GATEWAY_API_KEY="${apiKey}"`,
  };
}

export interface ClaudeCodeConfigResult {
  powershellEnv: string;
  bashEnv: string;
  settingsJson: string;
}

export function buildClaudeCodeConfig(params: {
  origin: string;
  apiKey?: string | null;
  defaultModel?: string;
}): ClaudeCodeConfigResult {
  const origin = normalizeOrigin(params.origin);
  const apiKey = resolveApiKey(params.apiKey);
  const model = params.defaultModel?.trim() || FALLBACK_MODEL_NAME;

  const powershellEnv = [
    `$env:ANTHROPIC_BASE_URL = "${origin}"`,
    `$env:ANTHROPIC_API_KEY = "${apiKey}"`,
    `$env:ANTHROPIC_MODEL = "${model}"`,
  ].join('\n');

  const bashEnv = [
    `export ANTHROPIC_BASE_URL="${origin}"`,
    `export ANTHROPIC_API_KEY="${apiKey}"`,
    `export ANTHROPIC_MODEL="${model}"`,
  ].join('\n');

  const settingsJson = JSON.stringify(
    {
      env: {
        ANTHROPIC_BASE_URL: origin,
        ANTHROPIC_API_KEY: apiKey,
        ANTHROPIC_MODEL: model,
      },
    },
    null,
    2,
  );

  return { powershellEnv, bashEnv, settingsJson };
}

export interface CursorCopilotConfigResult {
  baseUrl: string;
  apiKey: string;
  models: string[];
}

export function buildCursorCopilotConfig(params: {
  origin: string;
  apiKey?: string | null;
  activeAliases: readonly AliasItem[];
  allowedModels: readonly string[] | null;
}): CursorCopilotConfigResult {
  const origin = normalizeOrigin(params.origin);
  const apiKey = resolveApiKey(params.apiKey);
  const aliasNames = params.activeAliases.map((item) => item.alias);
  const fallbackNames =
    aliasNames.length > 0
      ? aliasNames
      : params.allowedModels && params.allowedModels.length > 0
        ? [...params.allowedModels]
        : [FALLBACK_MODEL_NAME];

  return {
    baseUrl: `${origin}/v1`,
    apiKey,
    models: Array.from(new Set(fallbackNames)),
  };
}

export interface CurlSdkConfigResult {
  curlOpenAi: string;
  curlAnthropic: string;
  typescriptSnippet: string;
}

export function buildCurlSdkConfig(params: {
  origin: string;
  apiKey?: string | null;
  defaultModel?: string;
}): CurlSdkConfigResult {
  const origin = normalizeOrigin(params.origin);
  const apiKey = resolveApiKey(params.apiKey);
  const model = params.defaultModel?.trim() || FALLBACK_MODEL_NAME;

  const curlOpenAi = [
    `curl -X POST "${origin}/v1/chat/completions" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -H "Authorization: Bearer ${apiKey}" \\`,
    `  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello from AI Gateway"}]}'`,
  ].join('\n');

  const curlAnthropic = [
    `curl -X POST "${origin}/v1/messages" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -H "x-api-key: ${apiKey}" \\`,
    '  -H "anthropic-version: 2023-06-01" \\',
    `  -d '{"model":"${model}","max_tokens":256,"messages":[{"role":"user","content":"Hello from AI Gateway"}]}'`,
  ].join('\n');

  const typescriptSnippet = [
    "import OpenAI from 'openai';",
    "import Anthropic from '@anthropic-ai/sdk';",
    '',
    'const openai = new OpenAI({',
    `  baseURL: '${origin}/v1',`,
    `  apiKey: '${apiKey}',`,
    '});',
    '',
    'const chatRes = await openai.chat.completions.create({',
    `  model: '${model}',`,
    "  messages: [{ role: 'user', content: 'Hello!' }],",
    '});',
    '',
    'const anthropic = new Anthropic({',
    `  baseURL: '${origin}',`,
    `  apiKey: '${apiKey}',`,
    '});',
    '',
    'const msgRes = await anthropic.messages.create({',
    `  model: '${model}',`,
    '  max_tokens: 256,',
    "  messages: [{ role: 'user', content: 'Hello!' }],",
    '});',
  ].join('\n');

  return { curlOpenAi, curlAnthropic, typescriptSnippet };
}
