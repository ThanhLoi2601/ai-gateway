import { createHash } from 'node:crypto';
import type { ResolvedCredential } from '../adapters/upstream/types.js';
import type { GatewayConfig, ProviderType } from '../config/schema.js';
import type { Logger } from '../security/redaction.js';

export const AUTH_ERROR_COOLDOWN_MS = 10 * 60 * 1000;

export type KeyFailureReason = 'rate_limit' | 'server_error' | 'auth_error' | null;
export type KeyHealthStatus = 'healthy' | 'cooldown' | 'circuit_open';

export interface KeyStatusSnapshot {
  label: string;
  status: KeyHealthStatus;
  cooldownUntil: number | null;
  circuitOpenUntil: number | null;
  consecutiveErrors: number;
  lastFailureReason: KeyFailureReason;
}

export interface CredentialHealthSnapshot {
  runtimeId: string;
  label: string;
  healthy: boolean;
  status: KeyHealthStatus;
  cooldownUntil: number | null;
  circuitOpenUntil: number | null;
  consecutiveErrors: number;
  lastFailureReason: KeyFailureReason;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
}

export interface ProviderStatusSnapshot {
  providerId: string;
  type: ProviderType;
  keys: KeyStatusSnapshot[];
}

export interface KeyPoolKeyConfig {
  runtimeId?: string;
  label: string;
  apiKey: string;
}

export interface KeyPoolProviderConfig {
  type: ProviderType;
  baseUrl?: string;
  keys: ReadonlyArray<KeyPoolKeyConfig>;
}

interface InternalKeyState {
  runtimeId: string;
  label: string;
  apiKey: string;
  secretFingerprint: string;
  cooldownUntil: number | null;
  circuitOpenUntil: number | null;
  consecutiveErrors: number;
  rateLimitStreak: number;
  lastFailureReason: KeyFailureReason;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
}

interface PreservedKeyState {
  cooldownUntil: number | null;
  circuitOpenUntil: number | null;
  consecutiveErrors: number;
  rateLimitStreak: number;
  lastFailureReason: KeyFailureReason;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
}

interface InternalProviderPool {
  providerId: string;
  type: ProviderType;
  keys: InternalKeyState[];
  nextIndex: number;
}

export interface KeyPoolOptions {
  providers: Record<string, KeyPoolProviderConfig>;
  resilience: GatewayConfig['resilience'];
  logger?: Logger;
  now?: () => number;
  previousPool?: KeyPool;
}

export function computeSecretFingerprint(providerId: string, apiKey: string): string {
  return createHash('sha256').update(`${providerId}:${apiKey}`, 'utf8').digest('hex');
}

function makePreservationKey(
  providerId: string,
  runtimeId: string,
  secretFingerprint: string,
): string {
  return `${providerId}\0${runtimeId}\0${secretFingerprint}`;
}

export class KeyPool {
  private readonly pools = new Map<string, InternalProviderPool>();
  private readonly resilience: GatewayConfig['resilience'];
  private readonly logger?: Logger;
  private readonly now: () => number;

  constructor(options: KeyPoolOptions) {
    this.resilience = options.resilience;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());

    const preservedByKey = new Map<string, PreservedKeyState>();
    if (options.previousPool) {
      for (const [providerId, pool] of options.previousPool.pools.entries()) {
        for (const state of pool.keys) {
          preservedByKey.set(
            makePreservationKey(providerId, state.runtimeId, state.secretFingerprint),
            {
              cooldownUntil: state.cooldownUntil,
              circuitOpenUntil: state.circuitOpenUntil,
              consecutiveErrors: state.consecutiveErrors,
              rateLimitStreak: state.rateLimitStreak,
              lastFailureReason: state.lastFailureReason,
              lastErrorCode: state.lastErrorCode,
              lastErrorAt: state.lastErrorAt,
            },
          );
        }
      }
    }

    for (const [providerId, providerConfig] of Object.entries(options.providers)) {
      this.pools.set(providerId, {
        providerId,
        type: providerConfig.type,
        nextIndex: 0,
        keys: providerConfig.keys.map((key) => {
          const runtimeId = key.runtimeId ?? `yaml:${providerId}:${key.label}`;
          const secretFingerprint = computeSecretFingerprint(providerId, key.apiKey);
          const preserved = preservedByKey.get(
            makePreservationKey(providerId, runtimeId, secretFingerprint),
          );
          return {
            runtimeId,
            label: key.label,
            apiKey: key.apiKey,
            secretFingerprint,
            cooldownUntil: preserved?.cooldownUntil ?? null,
            circuitOpenUntil: preserved?.circuitOpenUntil ?? null,
            consecutiveErrors: preserved?.consecutiveErrors ?? 0,
            rateLimitStreak: preserved?.rateLimitStreak ?? 0,
            lastFailureReason: preserved?.lastFailureReason ?? null,
            lastErrorCode: preserved?.lastErrorCode ?? null,
            lastErrorAt: preserved?.lastErrorAt ?? null,
          };
        }),
      });
    }
  }

  acquireKey(providerId: string, excludeLabels?: ReadonlySet<string>): ResolvedCredential | null {
    const pool = this.pools.get(providerId);
    if (!pool || pool.keys.length === 0) {
      return null;
    }

    const nowMs = this.now();
    const count = pool.keys.length;

    for (let offset = 0; offset < count; offset += 1) {
      const idx = (pool.nextIndex + offset) % count;
      const state = pool.keys[idx];
      if (!state) {
        continue;
      }
      if (excludeLabels?.has(state.label)) {
        continue;
      }
      const inCooldown = state.cooldownUntil !== null && state.cooldownUntil > nowMs;
      const circuitOpen = state.circuitOpenUntil !== null && state.circuitOpenUntil > nowMs;
      if (inCooldown || circuitOpen) {
        continue;
      }

      pool.nextIndex = (idx + 1) % count;
      return {
        label: state.label,
        apiKey: state.apiKey,
      };
    }

    return null;
  }

  recordSuccess(providerId: string, label: string): void {
    const state = this.findKeyState(providerId, label);
    if (!state) {
      return;
    }
    state.cooldownUntil = null;
    state.circuitOpenUntil = null;
    state.consecutiveErrors = 0;
    state.rateLimitStreak = 0;
    state.lastFailureReason = null;
    state.lastErrorCode = null;
    state.lastErrorAt = null;
  }

  recordRateLimit(providerId: string, label: string, retryAfterMs?: number): void {
    const state = this.findKeyState(providerId, label);
    if (!state) {
      return;
    }

    const nowMs = this.now();
    state.rateLimitStreak += 1;
    const exponent = Math.min(state.rateLimitStreak - 1, 20);
    const backoffMs = Math.min(
      this.resilience.maxCooldownMs,
      this.resilience.rateLimitCooldownMs * 2 ** exponent,
    );
    const effectiveCooldownMs =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(this.resilience.maxCooldownMs, Math.ceil(retryAfterMs))
        : backoffMs;

    state.cooldownUntil = nowMs + effectiveCooldownMs;
    state.lastFailureReason = 'rate_limit';
    state.lastErrorCode = '429';
    state.lastErrorAt = nowMs;
  }

  recordServerError(providerId: string, label: string, upstreamStatus?: number): void {
    const state = this.findKeyState(providerId, label);
    if (!state) {
      return;
    }

    const nowMs = this.now();
    state.consecutiveErrors += 1;
    state.lastFailureReason = 'server_error';
    state.lastErrorCode = upstreamStatus !== undefined ? String(upstreamStatus) : 'server_error';
    state.lastErrorAt = nowMs;

    if (state.consecutiveErrors >= this.resilience.consecutiveErrorsToTrip) {
      state.circuitOpenUntil = nowMs + this.resilience.circuitOpenMs;
    }
  }

  recordAuthError(providerId: string, label: string, upstreamStatus?: number): void {
    const state = this.findKeyState(providerId, label);
    if (!state) {
      return;
    }

    const nowMs = this.now();
    state.cooldownUntil = nowMs + AUTH_ERROR_COOLDOWN_MS;
    state.lastFailureReason = 'auth_error';
    state.lastErrorCode = upstreamStatus !== undefined ? String(upstreamStatus) : 'auth_error';
    state.lastErrorAt = nowMs;

    this.logger?.warn('provider_key_auth_failed', {
      providerId,
      label,
      statusCode: upstreamStatus,
      cooldownMs: AUTH_ERROR_COOLDOWN_MS,
    });
  }

  getProvidersStatus(): ProviderStatusSnapshot[] {
    const nowMs = this.now();
    const snapshots: ProviderStatusSnapshot[] = [];

    for (const pool of this.pools.values()) {
      const keys: KeyStatusSnapshot[] = pool.keys.map((state) => {
        const circuitOpen = state.circuitOpenUntil !== null && state.circuitOpenUntil > nowMs;
        const inCooldown = state.cooldownUntil !== null && state.cooldownUntil > nowMs;
        const status: KeyHealthStatus = circuitOpen
          ? 'circuit_open'
          : inCooldown
            ? 'cooldown'
            : 'healthy';

        return {
          label: state.label,
          status,
          cooldownUntil: inCooldown ? state.cooldownUntil : null,
          circuitOpenUntil: circuitOpen ? state.circuitOpenUntil : null,
          consecutiveErrors: state.consecutiveErrors,
          lastFailureReason: state.lastFailureReason,
        };
      });

      snapshots.push({
        providerId: pool.providerId,
        type: pool.type,
        keys,
      });
    }

    return snapshots;
  }

  getCredentialHealth(providerId: string, runtimeId: string): CredentialHealthSnapshot | null {
    const pool = this.pools.get(providerId);
    if (!pool) {
      return null;
    }
    const state = pool.keys.find((key) => key.runtimeId === runtimeId);
    if (!state) {
      return null;
    }
    return this.toCredentialHealthSnapshot(state, this.now());
  }

  getProviderCredentialHealth(providerId: string): CredentialHealthSnapshot[] {
    const pool = this.pools.get(providerId);
    if (!pool) {
      return [];
    }
    const nowMs = this.now();
    return pool.keys.map((state) => this.toCredentialHealthSnapshot(state, nowMs));
  }

  private toCredentialHealthSnapshot(
    state: InternalKeyState,
    nowMs: number,
  ): CredentialHealthSnapshot {
    const circuitOpen = state.circuitOpenUntil !== null && state.circuitOpenUntil > nowMs;
    const inCooldown = state.cooldownUntil !== null && state.cooldownUntil > nowMs;
    const status: KeyHealthStatus = circuitOpen
      ? 'circuit_open'
      : inCooldown
        ? 'cooldown'
        : 'healthy';
    return {
      runtimeId: state.runtimeId,
      label: state.label,
      healthy: !circuitOpen && !inCooldown,
      status,
      cooldownUntil: inCooldown ? state.cooldownUntil : null,
      circuitOpenUntil: circuitOpen ? state.circuitOpenUntil : null,
      consecutiveErrors: state.consecutiveErrors,
      lastFailureReason: state.lastFailureReason,
      lastErrorCode: state.lastErrorCode,
      lastErrorAt: state.lastErrorAt,
    };
  }

  private findKeyState(providerId: string, label: string): InternalKeyState | undefined {
    const pool = this.pools.get(providerId);
    if (!pool) {
      return undefined;
    }
    return pool.keys.find((key) => key.label === label);
  }
}
