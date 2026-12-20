import type { ResolvedCredential } from '../adapters/upstream/types.js';
import type { GatewayConfig, ProviderConfig, ProviderType } from '../config/schema.js';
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

export interface ProviderStatusSnapshot {
  providerId: string;
  type: ProviderType;
  keys: KeyStatusSnapshot[];
}

interface InternalKeyState {
  label: string;
  apiKey: string;
  cooldownUntil: number | null;
  circuitOpenUntil: number | null;
  consecutiveErrors: number;
  rateLimitStreak: number;
  lastFailureReason: KeyFailureReason;
}

interface InternalProviderPool {
  providerId: string;
  type: ProviderType;
  keys: InternalKeyState[];
  nextIndex: number;
}

export interface KeyPoolOptions {
  providers: Record<string, ProviderConfig>;
  resilience: GatewayConfig['resilience'];
  logger?: Logger;
  now?: () => number;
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

    for (const [providerId, providerConfig] of Object.entries(options.providers)) {
      this.pools.set(providerId, {
        providerId,
        type: providerConfig.type,
        nextIndex: 0,
        keys: providerConfig.keys.map((key) => ({
          label: key.label,
          apiKey: key.apiKey,
          cooldownUntil: null,
          circuitOpenUntil: null,
          consecutiveErrors: 0,
          rateLimitStreak: 0,
          lastFailureReason: null,
        })),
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
  }

  recordRateLimit(providerId: string, label: string, retryAfterMs?: number): void {
    const state = this.findKeyState(providerId, label);
    if (!state) {
      return;
    }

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

    state.cooldownUntil = this.now() + effectiveCooldownMs;
    state.lastFailureReason = 'rate_limit';
  }

  recordServerError(providerId: string, label: string): void {
    const state = this.findKeyState(providerId, label);
    if (!state) {
      return;
    }

    state.consecutiveErrors += 1;
    state.lastFailureReason = 'server_error';

    if (state.consecutiveErrors >= this.resilience.consecutiveErrorsToTrip) {
      state.circuitOpenUntil = this.now() + this.resilience.circuitOpenMs;
    }
  }

  recordAuthError(providerId: string, label: string, upstreamStatus?: number): void {
    const state = this.findKeyState(providerId, label);
    if (!state) {
      return;
    }

    state.cooldownUntil = this.now() + AUTH_ERROR_COOLDOWN_MS;
    state.lastFailureReason = 'auth_error';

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

  private findKeyState(providerId: string, label: string): InternalKeyState | undefined {
    const pool = this.pools.get(providerId);
    if (!pool) {
      return undefined;
    }
    return pool.keys.find((key) => key.label === label);
  }
}
