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

export interface VirtualKeyUsageSnapshot {
  spentTodayUsd: number;
  spentMonthUsd: number;
  currentRpm: number;
}

export interface VirtualKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  allowedModels: string[] | null;
  rpmLimit: number | null;
  maxUsdPerDay: number | null;
  maxUsdPerMonth: number | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
  isActive: boolean;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  usage: VirtualKeyUsageSnapshot;
}

export interface CreateVirtualKeyPayload {
  name: string;
  allowedModels?: string[] | null;
  rpmLimit?: number | null;
  maxUsdPerDay?: number | null;
  maxUsdPerMonth?: number | null;
}

export interface PatchVirtualKeyPayload {
  name?: string;
  allowedModels?: string[] | null;
  rpmLimit?: number | null;
  maxUsdPerDay?: number | null;
  maxUsdPerMonth?: number | null;
  isActive?: boolean;
}

export interface CreatedVirtualKey {
  id: string;
  name: string;
  keyPrefix: string;
  apiKey: string;
  allowedModels: string[] | null;
  rpmLimit: number | null;
  maxUsdPerDay: number | null;
  maxUsdPerMonth: number | null;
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
  timeoutMs?: number;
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
  timeoutMs: number | null;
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
  timeoutMs?: number | null;
  presetId?: string | null;
  isActive?: boolean;
}

export interface PatchProviderPayload {
  displayName?: string;
  type?: ProviderType;
  baseUrl?: string;
  defaultHeaders?: Record<string, string> | null;
  supportsStreamIncludeUsage?: boolean;
  timeoutMs?: number | null;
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

// Request Trace & Log Retention (v1.5)
export type TraceEndpoint =
  | '/v1/chat/completions'
  | '/v1/responses'
  | '/v1/messages'
  | '/v1/messages/count_tokens'
  | '/admin/playground/chat';

export type TraceProtocolMode = 'native_passthrough' | 'canonical_translation';

export type TraceAttemptOutcome =
  | 'success'
  | 'rotated_key'
  | 'fallback_next'
  | 'failed'
  | 'aborted';

export type TraceRejectionReason =
  | 'rate_limit_exceeded'
  | 'budget_exceeded_daily'
  | 'budget_exceeded_monthly';

export interface RequestTraceAttempt {
  attemptIndex: number;
  provider: string;
  model: string;
  credentialLabel: string | null;
  statusCode: number | null;
  latencyMs: number;
  ttftMs: number | null;
  errorCode: string | null;
  outcome: TraceAttemptOutcome;
}

export interface RequestTrace {
  endpoint: TraceEndpoint;
  protocolMode?: TraceProtocolMode;
  requestedAlias?: string;
  attempts: RequestTraceAttempt[];
  toolNames?: string[];
  clientAborted?: boolean;
  rejectionReason?: TraceRejectionReason;
}

export interface UsageLogDetail extends UsageLogItem {
  trace: RequestTrace | null;
}

export type RetentionConfigSource = 'db' | 'env' | 'yaml' | 'default';

export interface LogRetentionStatus {
  retentionDays: number;
  source: RetentionConfigSource;
  lastPrunedAt: number | null;
  lastDeletedCount: number | null;
}

export interface PruneLogsPayload {
  retentionDays?: number;
  dryRun?: boolean;
}

export interface PruneLogsResult {
  deletedCount: number;
  cutoffIso: string | null;
  durationMs: number;
  dryRun: boolean;
}

// Dynamic Pricing (v1.5)
export type PricingSource = 'db' | 'builtin' | 'override';

export interface DynamicPricingRule {
  id: string | null;
  providerPattern: string;
  modelPattern: string;
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m: number;
  cacheWritePer1m: number;
  isActive: boolean;
  source: PricingSource;
  updatedAt: number | null;
}

export interface PricingOverview {
  custom: DynamicPricingRule[];
  builtin: DynamicPricingRule[];
  effective: DynamicPricingRule[];
}

export interface CreatePricingRulePayload {
  providerPattern: string;
  modelPattern: string;
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m?: number;
  cacheWritePer1m?: number;
  isActive?: boolean;
}

export interface PatchPricingRulePayload {
  inputPer1m?: number;
  outputPer1m?: number;
  cacheReadPer1m?: number;
  cacheWritePer1m?: number;
  isActive?: boolean;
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

// Host CLI Bridge (v1.3)
export type CliDriverId = 'agy' | 'claude' | 'gemini' | 'codex' | 'opencode';
export type CliDetectionStatus = 'detected' | 'missing';
export type CliInstallMethod = 'npm' | 'manual';
export type CliMultiAccountSupport = 'isolated' | 'single-or-isolated';
export type CliAccountStatus = 'pending' | 'authenticated' | 'expired' | 'error';
export type CliAccountHealth = 'healthy' | 'cooldown';
export type CliInstallJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface CliDriverAccountCounts {
  total: number;
  authenticated: number;
  healthy: number;
}

export interface CliToolInfo {
  driver: CliDriverId;
  displayName: string;
  status: CliDetectionStatus;
  binaryPath: string | null;
  version: string | null;
  activeProcesses: number;
  disabled?: boolean;
  installMethod: CliInstallMethod;
  packageName: string | null;
  manualInstallUrl: string | null;
  multiAccountSupport: CliMultiAccountSupport;
  activeJobId: string | null;
  accounts: CliDriverAccountCounts;
}

export interface CliListResponse {
  toolsDir: string;
  clis: CliToolInfo[];
}

export interface CliBridgeOpenAIModelItem {
  id: string;
  object: string;
  owned_by: string;
}

export interface CliBridgeModelItem {
  id: string;
  driver: string;
  model: string | null;
}

export interface CliBridgeModelsResponse {
  object: 'list';
  data: CliBridgeOpenAIModelItem[];
  models: CliBridgeModelItem[];
}

export interface CliInstallStartResponse {
  jobId: string;
  driver: CliDriverId;
  packageName: string;
}

export interface CliInstallCancelResponse {
  jobId: string;
  cancelled: boolean;
  status: CliInstallJobStatus;
}

export interface CliLogEntry {
  stream: 'stdout' | 'stderr';
  line: string;
  ts: number;
}

export type CliInstallSseEvent =
  | { event: 'log'; data: CliLogEntry }
  | {
      event: 'status';
      data: { jobId: string; driver: CliDriverId; status: CliInstallJobStatus; ts: number };
    }
  | {
      event: 'done';
      data: {
        jobId: string;
        driver: CliDriverId;
        ok: boolean;
        exitCode: number | null;
        status: CliInstallJobStatus;
        error?: string;
        cli: Partial<CliToolInfo> & { driver: CliDriverId; status: CliDetectionStatus };
      };
    };

export interface CliAccountItem {
  id: string;
  driver: CliDriverId;
  label: string;
  profileDir: string;
  status: CliAccountStatus;
  isActive: boolean;
  cooldownUntil: number | null;
  consecutiveErrors: number;
  lastErrorCode: string | null;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
  health: CliAccountHealth;
  cooldownRemainingSec: number;
  activeLoginSessionId: string | null;
}

export interface CreateCliAccountPayload {
  driver: CliDriverId;
  label: string;
}

export interface PatchCliAccountPayload {
  label?: string;
  isActive?: boolean;
}

export interface CliAccountStatusCheckResult {
  account: CliAccountItem;
  authenticated: boolean;
  output: string;
}

export interface CliLoginStartResponse {
  sessionId: string;
  accountId: string;
  driver: CliDriverId;
  expiresAt: number;
}

export interface CliLoginCancelResponse {
  sessionId: string;
  cancelled: boolean;
  status: CliInstallJobStatus;
}

export type CliLoginSseEvent =
  | { event: 'log'; data: CliLogEntry }
  | { event: 'auth_url'; data: { url: string; ts: number } }
  | { event: 'device_code'; data: { code: string; ts: number } }
  | { event: 'awaiting_input'; data: { prompt: string; ts: number } }
  | { event: 'input_sent'; data: { ok: true; ts: number } }
  | { event: 'error'; data: { message: string; code: string; ts: number } }
  | {
      event: 'done';
      data: {
        ok: boolean;
        exitCode: number | null;
        status: CliAccountStatus;
        cancelled?: boolean;
        account: CliAccountItem;
      };
    };
