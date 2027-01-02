export const RPM_WINDOW_MS = 60_000;
export const DEFAULT_CLEANUP_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_STALE_ENTRY_TTL_MS = 2 * 60_000;
export const DEFAULT_MAX_TRACKED_KEYS = 10_000;

interface SlidingWindowState {
  prevWindowStartMs: number;
  prevCount: number;
  currWindowStartMs: number;
  currCount: number;
  lastSeenMs: number;
}

export interface SlidingWindowRateLimiterOptions {
  windowMs?: number;
  cleanupIntervalMs?: number;
  staleEntryTtlMs?: number;
  maxTrackedKeys?: number;
  now?: () => number;
  enableCleanupTimer?: boolean;
}

export interface RateLimitConsumeResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
  currentRpm: number;
}

export class SlidingWindowRateLimiter {
  private readonly windowMs: number;
  private readonly staleEntryTtlMs: number;
  private readonly maxTrackedKeys: number;
  private readonly now: () => number;
  private readonly states = new Map<string, SlidingWindowState>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(options: SlidingWindowRateLimiterOptions = {}) {
    this.windowMs = Math.max(1000, options.windowMs ?? RPM_WINDOW_MS);
    this.staleEntryTtlMs = Math.max(
      this.windowMs * 2,
      options.staleEntryTtlMs ?? DEFAULT_STALE_ENTRY_TTL_MS,
    );
    this.maxTrackedKeys = Math.max(1, options.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS);
    this.now = options.now ?? (() => Date.now());

    if (options.enableCleanupTimer !== false) {
      const intervalMs = Math.max(1000, options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS);
      this.cleanupTimer = setInterval(() => {
        this.pruneStaleEntries();
      }, intervalMs);
      this.cleanupTimer.unref();
    }
  }

  consume(virtualKeyId: string, rpmLimit: number): RateLimitConsumeResult {
    const nowMs = this.now();
    const limit = Math.max(1, Math.floor(rpmLimit));
    const windowStartMs = Math.floor(nowMs / this.windowMs) * this.windowMs;
    const elapsedInCurrWindow = nowMs - windowStartMs;
    const weight = (this.windowMs - elapsedInCurrWindow) / this.windowMs;

    let state = this.states.get(virtualKeyId);
    if (state) {
      this.advanceState(state, windowStartMs);
    } else {
      if (this.states.size >= this.maxTrackedKeys) {
        this.pruneStaleEntries(nowMs);
        while (this.states.size >= this.maxTrackedKeys) {
          const oldestKey = this.states.keys().next().value;
          if (oldestKey === undefined) {
            break;
          }
          this.states.delete(oldestKey);
        }
      }
      state = {
        prevWindowStartMs: windowStartMs - this.windowMs,
        prevCount: 0,
        currWindowStartMs: windowStartMs,
        currCount: 0,
        lastSeenMs: nowMs,
      };
      this.states.set(virtualKeyId, state);
    }

    const effectiveBefore = state.prevCount * weight + state.currCount;
    if (effectiveBefore >= limit) {
      const retryAfterMs = this.computeRetryAfterMs(state, limit, elapsedInCurrWindow);
      const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSec,
        currentRpm: Math.ceil(effectiveBefore),
      };
    }

    state.currCount += 1;
    state.lastSeenMs = nowMs;
    // Refresh insertion order for LRU eviction.
    this.states.delete(virtualKeyId);
    this.states.set(virtualKeyId, state);

    const effectiveAfter = state.prevCount * weight + state.currCount;
    const remaining = Math.max(0, Math.floor(limit - effectiveAfter));
    return {
      allowed: true,
      limit,
      remaining,
      retryAfterSec: 0,
      currentRpm: Math.ceil(effectiveAfter),
    };
  }

  getCurrentRpm(virtualKeyId: string): number {
    const state = this.states.get(virtualKeyId);
    if (!state) {
      return 0;
    }
    const nowMs = this.now();
    const windowStartMs = Math.floor(nowMs / this.windowMs) * this.windowMs;
    const elapsedInCurrWindow = nowMs - windowStartMs;
    const weight = (this.windowMs - elapsedInCurrWindow) / this.windowMs;

    if (state.currWindowStartMs === windowStartMs) {
      const effective = state.prevCount * weight + state.currCount;
      return effective <= 0 ? 0 : Math.ceil(effective);
    }
    if (state.currWindowStartMs === windowStartMs - this.windowMs) {
      const effective = state.currCount * weight;
      return effective <= 0 ? 0 : Math.ceil(effective);
    }
    return 0;
  }

  clearKey(virtualKeyId: string): void {
    this.states.delete(virtualKeyId);
  }

  pruneStaleEntries(nowMs: number = this.now()): number {
    let removed = 0;
    for (const [key, state] of this.states.entries()) {
      if (nowMs - state.lastSeenMs > this.staleEntryTtlMs) {
        this.states.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private advanceState(state: SlidingWindowState, windowStartMs: number): void {
    if (state.currWindowStartMs === windowStartMs) {
      return;
    }
    if (state.currWindowStartMs === windowStartMs - this.windowMs) {
      state.prevWindowStartMs = state.currWindowStartMs;
      state.prevCount = state.currCount;
      state.currWindowStartMs = windowStartMs;
      state.currCount = 0;
      return;
    }
    state.prevWindowStartMs = windowStartMs - this.windowMs;
    state.prevCount = 0;
    state.currWindowStartMs = windowStartMs;
    state.currCount = 0;
  }

  private computeRetryAfterMs(
    state: SlidingWindowState,
    limit: number,
    elapsedInCurrWindow: number,
  ): number {
    const timeToWindowEnd = Math.max(1, this.windowMs - elapsedInCurrWindow);
    if (state.currCount >= limit || state.prevCount <= 0) {
      return timeToWindowEnd;
    }
    // Solve: prevCount * ((windowMs - t) / windowMs) + currCount < limit
    // => (windowMs - t) / windowMs < (limit - currCount) / prevCount
    // => t > windowMs * (1 - (limit - currCount) / prevCount)
    const headroom = limit - state.currCount;
    const targetElapsed = this.windowMs * (1 - headroom / state.prevCount);
    const waitMs = Math.max(1, Math.ceil(targetElapsed - elapsedInCurrWindow));
    return Math.min(timeToWindowEnd, waitMs);
  }
}
