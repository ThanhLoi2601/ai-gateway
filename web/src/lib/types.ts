export type ProviderType = 'openai' | 'anthropic' | 'gemini' | 'openai_compat';
export type ConfigSource = 'yaml' | 'db' | 'override';
export type UsageSource = 'api' | 'playground';
export type CredentialHealthStatus = 'healthy' | 'cooldown' | 'circuit_open' | 'disabled';
export type KeyFailureReason = 'rate_limit' | 'server_error' | 'auth_error' | null;

export interface AuthMeResponse {
  authenticated: true;
  authMode: 'cookie' | 'bearer';
}

export interface LoginResponse {
  authenticated: true;
  expiresAt: number;
}

export interface UsageTotalsSummary {
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgLatencyMs: number;
  avgTtftMs: number | null;
}

export interface UsageByModelSummary {
  provider: string;
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  avgLatencyMs: number;
}

export interface UsageByVirtualKeySummary {
  virtualKeyId: string;
  virtualKeyName: string | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  avgLatencyMs: number;
}

export interface UsageSummaryReport {
  totals: UsageTotalsSummary;
  byModel: UsageByModelSummary[];
  byVirtualKey: UsageByVirtualKeySummary[];
}

export interface VirtualKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  allowedModels: string[] | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
  isActive: boolean;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface CreateVirtualKeyPayload {
  name: string;
  allowedModels?: string[] | null;
  rateLimitRpm?: number | null;
  monthlyBudgetUsd?: number | null;
}

export interface CreatedVirtualKey {
  id: string;
  name: string;
  keyPrefix: string;
  apiKey: string;
  allowedModels: string[] | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
  createdAt: number;
}

export interface ProviderPreset {
  id: string;
  displayName: string;
  type: ProviderType;
  baseUrl: string;
  supportsStreamIncludeUsage: boolean;
  defaultHeaders?: Record<string, string>;
  note?: string;
}

export interface ProviderItem {
  id: string;
  displayName: string;
  type: ProviderType;
  baseUrl: string;
  defaultHeaders: Record<string, string> | null;
  supportsStreamIncludeUsage: boolean;
  presetId: string | null;
  isActive: boolean;
  source: ConfigSource;
  activeKeyCount: number;
  healthyKeyCount: number;
  referencedByAliases: string[];
  createdAt: number | null;
  updatedAt: number | null;
}

export interface CreateProviderPayload {
  id: string;
  displayName: string;
  type: ProviderType;
  baseUrl: string;
  defaultHeaders?: Record<string, string> | null;
  supportsStreamIncludeUsage?: boolean;
  presetId?: string | null;
  isActive?: boolean;
}

export interface PatchProviderPayload {
  displayName?: string;
  type?: ProviderType;
  baseUrl?: string;
  defaultHeaders?: Record<string, string> | null;
  supportsStreamIncludeUsage?: boolean;
  presetId?: string | null;
  isActive?: boolean;
}

export interface CredentialItem {
  id: string;
  providerId: string;
  label: string;
  keyHint: string;
  source: ConfigSource;
  isActive: boolean;
  healthy: boolean;
  status: CredentialHealthStatus;
  cooldownUntil: number | null;
  circuitOpenUntil: number | null;
  consecutiveErrors: number;
  lastFailureReason: KeyFailureReason;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface CreateCredentialPayload {
  providerId: string;
  label: string;
  apiKey: string;
  isActive?: boolean;
}

export interface PatchCredentialPayload {
  label?: string;
  apiKey?: string;
  isActive?: boolean;
}

export interface CredentialTestResult {
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  modelsCount?: number;
  message: string;
}

export interface AliasTarget {
  provider: string;
  model: string;
}

export interface AliasItem {
  alias: string;
  targets: AliasTarget[];
  description: string | null;
  isActive: boolean;
  source: ConfigSource;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface CreateAliasPayload {
  alias: string;
  targets: AliasTarget[];
  description?: string | null;
  isActive?: boolean;
}

export interface PatchAliasPayload {
  targets?: AliasTarget[];
  description?: string | null;
  isActive?: boolean;
}

export interface UsageLogItem {
  id: string;
  requestId: string;
  virtualKeyId: string;
  virtualKeyName: string | null;
  requestedModel: string;
  resolvedProvider: string;
  resolvedModel: string;
  credentialLabel: string | null;
  isStream: boolean;
  statusCode: number;
  errorCode: string | null;
  fallbackCount: number;
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  source: UsageSource;
  createdAt: number;
}

export interface UsageLogsPage {
  items: UsageLogItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PlaygroundMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface PlaygroundUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface PlaygroundMeta {
  requestId: string;
  provider: string;
  resolvedModel: string;
  fallbackCount: number;
  ttftMs: number | null;
  latencyMs: number;
  usage: PlaygroundUsage | null;
  costUsd: number;
}

export interface PlaygroundChatRequest {
  model: string;
  messages: PlaygroundMessage[];
  system?: string;
  stream: boolean;
  temperature?: number;
  maxTokens?: number;
  protocol: 'openai' | 'anthropic';
}

export type PlaygroundSseEvent =
  | { event: 'delta'; data: { type: 'text' | 'reasoning'; text: string } }
  | { event: 'meta'; data: PlaygroundMeta }
  | { event: 'error'; data: { code: string; message: string } }
  | { event: 'done'; data: { finishReason: string } };
