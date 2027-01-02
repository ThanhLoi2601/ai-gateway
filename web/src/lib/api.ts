import type {
  AliasItem,
  AuthMeResponse,
  CliAccountItem,
  CliAccountStatusCheckResult,
  CliBridgeModelsResponse,
  CliDriverId,
  CliInstallCancelResponse,
  CliInstallStartResponse,
  CliListResponse,
  CliLoginCancelResponse,
  CliLoginStartResponse,
  CreateAliasPayload,
  CreateCliAccountPayload,
  CreateCredentialPayload,
  CreatePricingRulePayload,
  CreateProviderPayload,
  CreateVirtualKeyPayload,
  CreatedVirtualKey,
  CredentialItem,
  CredentialTestResult,
  DynamicPricingRule,
  LogRetentionStatus,
  LoginResponse,
  PatchAliasPayload,
  PatchCliAccountPayload,
  PatchCredentialPayload,
  PatchPricingRulePayload,
  PatchProviderPayload,
  PatchVirtualKeyPayload,
  PricingOverview,
  ProviderItem,
  ProviderPreset,
  PruneLogsPayload,
  PruneLogsResult,
  UsageLogDetail,
  UsageLogsPage,
  UsageSource,
  UsageSummaryReport,
  VirtualKeySummary,
} from './types';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;
  readonly dependentAliases?: string[];
  readonly targetUrl?: string;
  readonly hint?: string;
  readonly jobId?: string;
  readonly activeJobId?: string;
  readonly sessionId?: string;
  readonly manualInstallUrl?: string | null;

  constructor(params: {
    message: string;
    status: number;
    code?: string;
    retryAfterSec?: number;
    dependentAliases?: string[];
    targetUrl?: string;
    hint?: string;
    jobId?: string;
    activeJobId?: string;
    sessionId?: string;
    manualInstallUrl?: string | null;
  }) {
    super(params.message);
    this.name = 'ApiError';
    this.status = params.status;
    this.code = params.code ?? 'api_error';
    this.retryAfterSec = params.retryAfterSec;
    this.dependentAliases = params.dependentAliases;
    this.targetUrl = params.targetUrl;
    this.hint = params.hint;
    this.jobId = params.jobId;
    this.activeJobId = params.activeJobId;
    this.sessionId = params.sessionId;
    this.manualInstallUrl = params.manualInstallUrl;
  }
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

function parseRetryAfterHeader(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  const parsedSeconds = Number.parseInt(trimmed, 10);
  if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
    return parsedSeconds;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const deltaSec = Math.ceil((parsedDate - Date.now()) / 1000);
    return deltaSec > 0 ? deltaSec : undefined;
  }
  return undefined;
}

export async function parseApiError(response: Response): Promise<ApiError> {
  const retryAfterSec = parseRetryAfterHeader(response.headers.get('retry-after'));
  let message = `Request failed (${response.status})`;
  let code = 'api_error';
  let dependentAliases: string[] | undefined;
  let targetUrl: string | undefined;
  let hint: string | undefined;
  let jobId: string | undefined;
  let activeJobId: string | undefined;
  let sessionId: string | undefined;
  let manualInstallUrl: string | null | undefined;

  try {
    const raw: unknown = await response.json();
    if (raw && typeof raw === 'object') {
      const record = raw as Record<string, unknown>;
      if (Array.isArray(record.dependentAliases)) {
        dependentAliases = record.dependentAliases.filter(
          (item): item is string => typeof item === 'string',
        );
      }
      const errObj = record.error;
      if (errObj && typeof errObj === 'object') {
        const errRec = errObj as Record<string, unknown>;
        if (typeof errRec.message === 'string' && errRec.message.trim().length > 0) {
          message = errRec.message;
        }
        if (typeof errRec.code === 'string' && errRec.code.trim().length > 0) {
          code = errRec.code;
        }
        if (typeof errRec.targetUrl === 'string') {
          targetUrl = errRec.targetUrl;
        }
        if (typeof errRec.hint === 'string') {
          hint = errRec.hint;
        }
        if (typeof errRec.jobId === 'string') {
          jobId = errRec.jobId;
        }
        if (typeof errRec.activeJobId === 'string') {
          activeJobId = errRec.activeJobId;
        }
        if (typeof errRec.sessionId === 'string') {
          sessionId = errRec.sessionId;
        }
        if (typeof errRec.manualInstallUrl === 'string' || errRec.manualInstallUrl === null) {
          manualInstallUrl = errRec.manualInstallUrl;
        }
      } else if (typeof record.message === 'string' && record.message.trim().length > 0) {
        message = record.message;
      }
    }
  } catch {
    // Fallback to HTTP status message if response body is not JSON.
  }

  return new ApiError({
    message,
    status: response.status,
    code,
    retryAfterSec,
    dependentAliases,
    targetUrl,
    hint,
    jobId,
    activeJobId,
    sessionId,
    manualInstallUrl,
  });
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  skipAuthRedirect?: boolean;
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers = new Headers(options.headers);
  if (MUTATING_METHODS.has(method)) {
    headers.set('X-Requested-With', 'fetch');
  }

  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(options.body);
  }

  const response = await fetch(path, {
    ...options,
    method,
    headers,
    body,
    credentials: 'include',
  });

  if (!response.ok) {
    const error = await parseApiError(response);
    if (error.status === 401 && !options.skipAuthRedirect) {
      notifyUnauthorized();
    }
    throw error;
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && String(value).trim().length > 0) {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs.length > 0 ? `?${qs}` : '';
}

// Auth
export function getAuthMe(signal?: AbortSignal): Promise<AuthMeResponse> {
  return apiRequest<AuthMeResponse>('/admin/auth/me', {
    signal,
    skipAuthRedirect: true,
  });
}

export function loginWithAdminKey(key: string, signal?: AbortSignal): Promise<LoginResponse> {
  return apiRequest<LoginResponse>('/admin/auth/login', {
    method: 'POST',
    body: { key },
    signal,
    skipAuthRedirect: true,
  });
}

export function logoutAdmin(): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>('/admin/auth/logout', {
    method: 'POST',
    skipAuthRedirect: true,
  });
}

// Usage & Logs
export function getUsageSummary(
  filters: {
    from?: number;
    to?: number;
    virtualKeyId?: string;
    provider?: string;
  },
  signal?: AbortSignal,
): Promise<UsageSummaryReport> {
  return apiRequest<UsageSummaryReport>(`/admin/usage${buildQuery(filters)}`, { signal });
}

export function getUsageLogs(
  filters: {
    page?: number;
    pageSize?: number;
    from?: number;
    to?: number;
    virtualKeyId?: string;
    provider?: string;
    model?: string;
    status?: 'ok' | 'error';
    source?: UsageSource;
  },
  signal?: AbortSignal,
): Promise<UsageLogsPage> {
  return apiRequest<UsageLogsPage>(`/admin/logs${buildQuery(filters)}`, { signal });
}

export function getUsageLogDetail(id: string, signal?: AbortSignal): Promise<UsageLogDetail> {
  return apiRequest<UsageLogDetail>(`/admin/logs/${encodeURIComponent(id)}`, { signal });
}

export function getLogRetention(signal?: AbortSignal): Promise<LogRetentionStatus> {
  return apiRequest<LogRetentionStatus>('/admin/logs/retention', { signal });
}

export function patchLogRetention(retentionDays: number): Promise<LogRetentionStatus> {
  return apiRequest<LogRetentionStatus>('/admin/logs/retention', {
    method: 'PATCH',
    body: { retentionDays },
  });
}

export function pruneLogs(payload: PruneLogsPayload = {}): Promise<PruneLogsResult> {
  return apiRequest<PruneLogsResult>('/admin/logs/prune', {
    method: 'POST',
    body: payload,
  });
}

// Virtual Keys
export async function listVirtualKeys(signal?: AbortSignal): Promise<VirtualKeySummary[]> {
  const res = await apiRequest<{ data: VirtualKeySummary[] }>('/admin/virtual-keys', { signal });
  return res.data;
}

export function createVirtualKey(payload: CreateVirtualKeyPayload): Promise<CreatedVirtualKey> {
  return apiRequest<CreatedVirtualKey>('/admin/virtual-keys', {
    method: 'POST',
    body: payload,
  });
}

export function patchVirtualKey(
  id: string,
  payload: PatchVirtualKeyPayload,
): Promise<VirtualKeySummary> {
  return apiRequest<VirtualKeySummary>(`/admin/virtual-keys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export function revokeVirtualKey(
  id: string,
): Promise<{ id: string; isActive: false; revokedAt: number }> {
  return apiRequest<{ id: string; isActive: false; revokedAt: number }>(
    `/admin/virtual-keys/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}

// Presets & Providers
export async function listPresets(signal?: AbortSignal): Promise<ProviderPreset[]> {
  const res = await apiRequest<{ data: ProviderPreset[] }>('/admin/presets', { signal });
  return res.data;
}

export async function listProviders(signal?: AbortSignal): Promise<ProviderItem[]> {
  const res = await apiRequest<{ data: ProviderItem[] }>('/admin/providers', { signal });
  return res.data;
}

export function createProvider(payload: CreateProviderPayload): Promise<ProviderItem> {
  return apiRequest<ProviderItem>('/admin/providers', {
    method: 'POST',
    body: payload,
  });
}

export function patchProvider(id: string, payload: PatchProviderPayload): Promise<ProviderItem> {
  return apiRequest<ProviderItem>(`/admin/providers/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export function deleteProvider(
  id: string,
  options?: { force?: boolean },
): Promise<{ id: string; deleted: boolean; restoredFromYaml: boolean }> {
  const query = options?.force ? '?force=true' : '';
  return apiRequest<{ id: string; deleted: boolean; restoredFromYaml: boolean }>(
    `/admin/providers/${encodeURIComponent(id)}${query}`,
    { method: 'DELETE' },
  );
}

// Credentials
export async function listCredentials(
  providerId?: string,
  signal?: AbortSignal,
): Promise<CredentialItem[]> {
  const res = await apiRequest<{ data: CredentialItem[] }>(
    `/admin/credentials${buildQuery({ providerId })}`,
    { signal },
  );
  return res.data;
}

export function createCredential(payload: CreateCredentialPayload): Promise<CredentialItem> {
  return apiRequest<CredentialItem>('/admin/credentials', {
    method: 'POST',
    body: payload,
  });
}

export function patchCredential(
  id: string,
  payload: PatchCredentialPayload,
): Promise<CredentialItem> {
  return apiRequest<CredentialItem>(`/admin/credentials/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export function deleteCredential(id: string): Promise<{ id: string; deleted: boolean }> {
  return apiRequest<{ id: string; deleted: boolean }>(
    `/admin/credentials/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}

export function testCredential(id: string, signal?: AbortSignal): Promise<CredentialTestResult> {
  return apiRequest<CredentialTestResult>(`/admin/credentials/${encodeURIComponent(id)}/test`, {
    method: 'POST',
    signal,
  });
}

// Model Aliases
export async function listAliases(signal?: AbortSignal): Promise<AliasItem[]> {
  const res = await apiRequest<{ data: AliasItem[] }>('/admin/aliases', { signal });
  return res.data;
}

export function createAlias(payload: CreateAliasPayload): Promise<AliasItem> {
  return apiRequest<AliasItem>('/admin/aliases', {
    method: 'POST',
    body: payload,
  });
}

export function patchAlias(alias: string, payload: PatchAliasPayload): Promise<AliasItem> {
  return apiRequest<AliasItem>(`/admin/aliases/${encodeURIComponent(alias)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export function deleteAlias(
  alias: string,
): Promise<{ alias: string; deleted: boolean; restoredFromYaml: boolean }> {
  return apiRequest<{ alias: string; deleted: boolean; restoredFromYaml: boolean }>(
    `/admin/aliases/${encodeURIComponent(alias)}`,
    { method: 'DELETE' },
  );
}

// Dynamic Pricing (v1.5)
export function getPricingOverview(signal?: AbortSignal): Promise<PricingOverview> {
  return apiRequest<PricingOverview>('/admin/pricing', { signal });
}

export function createPricingRule(payload: CreatePricingRulePayload): Promise<DynamicPricingRule> {
  return apiRequest<DynamicPricingRule>('/admin/pricing', {
    method: 'POST',
    body: payload,
  });
}

export function patchPricingRule(
  id: string,
  payload: PatchPricingRulePayload,
): Promise<DynamicPricingRule> {
  return apiRequest<DynamicPricingRule>(`/admin/pricing/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export function deletePricingRule(id: string): Promise<{ id: string; deleted: boolean }> {
  return apiRequest<{ id: string; deleted: boolean }>(`/admin/pricing/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// Host CLI Bridge (always proxied through ai-gateway /admin/cli-bridge/*)
export function listCliTools(signal?: AbortSignal): Promise<CliListResponse> {
  return apiRequest<CliListResponse>('/admin/cli-bridge/clis', { signal });
}

export function refreshCliTools(signal?: AbortSignal): Promise<CliListResponse> {
  return apiRequest<CliListResponse>('/admin/cli-bridge/clis/refresh', {
    method: 'POST',
    signal,
  });
}

export function listCliBridgeModels(signal?: AbortSignal): Promise<CliBridgeModelsResponse> {
  return apiRequest<CliBridgeModelsResponse>('/admin/cli-bridge/models', { signal });
}

export function startCliInstall(driver: CliDriverId): Promise<CliInstallStartResponse> {
  return apiRequest<CliInstallStartResponse>(
    `/admin/cli-bridge/clis/${encodeURIComponent(driver)}/install`,
    { method: 'POST' },
  );
}

export function cancelCliInstallJob(jobId: string): Promise<CliInstallCancelResponse> {
  return apiRequest<CliInstallCancelResponse>(
    `/admin/cli-bridge/clis/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' },
  );
}

export async function listCliAccounts(
  driver?: CliDriverId,
  signal?: AbortSignal,
): Promise<CliAccountItem[]> {
  const res = await apiRequest<{ accounts: CliAccountItem[] }>(
    `/admin/cli-bridge/accounts${buildQuery({ driver })}`,
    { signal },
  );
  return res.accounts;
}

export function createCliAccount(payload: CreateCliAccountPayload): Promise<CliAccountItem> {
  return apiRequest<CliAccountItem>('/admin/cli-bridge/accounts', {
    method: 'POST',
    body: payload,
  });
}

export function patchCliAccount(
  id: string,
  payload: PatchCliAccountPayload,
): Promise<CliAccountItem> {
  return apiRequest<CliAccountItem>(`/admin/cli-bridge/accounts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export function deleteCliAccount(id: string): Promise<{ id: string; deleted: boolean }> {
  return apiRequest<{ id: string; deleted: boolean }>(
    `/admin/cli-bridge/accounts/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}

export function checkCliAccountStatus(
  id: string,
  signal?: AbortSignal,
): Promise<CliAccountStatusCheckResult> {
  return apiRequest<CliAccountStatusCheckResult>(
    `/admin/cli-bridge/accounts/${encodeURIComponent(id)}/status`,
    { method: 'POST', signal },
  );
}

export function startCliLogin(accountId: string): Promise<CliLoginStartResponse> {
  return apiRequest<CliLoginStartResponse>(
    `/admin/cli-bridge/accounts/${encodeURIComponent(accountId)}/login/start`,
    { method: 'POST' },
  );
}

export function sendCliLoginInput(
  accountId: string,
  sessionId: string,
  input: string,
): Promise<{ ok: true }> {
  return apiRequest<{ ok: true }>(
    `/admin/cli-bridge/accounts/${encodeURIComponent(accountId)}/login/${encodeURIComponent(sessionId)}/input`,
    {
      method: 'POST',
      body: { input },
    },
  );
}

export function cancelCliLogin(
  accountId: string,
  sessionId: string,
): Promise<CliLoginCancelResponse> {
  return apiRequest<CliLoginCancelResponse>(
    `/admin/cli-bridge/accounts/${encodeURIComponent(accountId)}/login/${encodeURIComponent(sessionId)}/cancel`,
    { method: 'POST' },
  );
}
