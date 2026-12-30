import type { ProviderType } from '../config/schema.js';

export interface ProviderPreset {
  id: string;
  displayName: string;
  type: ProviderType;
  baseUrl: string;
  supportsStreamIncludeUsage: boolean;
  timeoutMs?: number;
  defaultHeaders?: Record<string, string>;
  note?: string;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'anthropic',
    displayName: 'Anthropic',
    type: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    supportsStreamIncludeUsage: false,
  },
  {
    id: 'gemini',
    displayName: 'Google Gemini',
    type: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    supportsStreamIncludeUsage: false,
  },
  {
    id: 'openai',
    displayName: 'OpenAI',
    type: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    supportsStreamIncludeUsage: true,
  },
  {
    id: 'opencode-zen',
    displayName: 'OpenCode Zen',
    type: 'openai_compat',
    baseUrl: 'https://opencode.ai/zen/v1',
    supportsStreamIncludeUsage: true,
  },
  {
    id: 'opencode-go',
    displayName: 'OpenCode Go',
    type: 'openai_compat',
    baseUrl: 'https://opencode.ai/zen/v1',
    supportsStreamIncludeUsage: true,
    note: 'Adjust baseUrl/endpoint according to your OpenCode Go plan if required.',
  },
  {
    id: 'openrouter',
    displayName: 'OpenRouter',
    type: 'openai_compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    supportsStreamIncludeUsage: true,
    defaultHeaders: {
      'HTTP-Referer': 'http://localhost:8787',
      'X-Title': 'Unified AI Provider',
    },
  },
  {
    id: 'ollama-local',
    displayName: 'Ollama (Local)',
    type: 'openai_compat',
    baseUrl: 'http://host.docker.internal:11434/v1',
    supportsStreamIncludeUsage: false,
    note: 'Use http://127.0.0.1:11434/v1 when running outside Docker.',
  },
  {
    id: 'external-bridge-openai',
    displayName: 'External Bridge (OpenAI-compat)',
    type: 'openai_compat',
    baseUrl: 'http://host.docker.internal:8080/v1',
    supportsStreamIncludeUsage: true,
    note: 'Connect to an external OpenAI-compatible proxy or bridge running on the host.',
  },
  {
    id: 'external-bridge-anthropic',
    displayName: 'External Bridge (Anthropic)',
    type: 'anthropic',
    baseUrl: 'http://host.docker.internal:8080',
    supportsStreamIncludeUsage: false,
    note: 'Connect to an external Anthropic-compatible proxy or bridge running on the host.',
  },
  {
    id: 'host-cli-bridge',
    displayName: 'Host CLI Bridge (agy / claude / gemini / codex / opencode)',
    type: 'openai_compat',
    baseUrl: 'http://127.0.0.1:8790/v1',
    supportsStreamIncludeUsage: true,
    timeoutMs: 120000,
    note: 'Connect to packages/cli-bridge running on your host. Use http://host.docker.internal:8790/v1 when ai-gateway runs inside Docker.',
  },
];

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}
