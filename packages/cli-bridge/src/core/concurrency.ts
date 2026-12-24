export class ConcurrencyLimitError extends Error {
  readonly status = 429;
  readonly type = 'rate_limit_error';
  readonly code = 'rate_limit_exceeded';
  readonly reason: 'queue_full' | 'queue_timeout';

  constructor(reason: 'queue_full' | 'queue_timeout', message: string) {
    super(message);
    this.name = 'ConcurrencyLimitError';
    this.reason = reason;
  }
}

export interface ConcurrencyLimiterOptions {
  maxConcurrency: number;
  maxQueueSize: number;
  queueTimeoutMs: number;
}

export interface ConcurrencyStats {
  active: number;
  queued: number;
  max: number;
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error('Request aborted while waiting for a CLI Bridge slot');
  error.name = 'AbortError';
  return error;
}

export class ConcurrencyLimiter {
  private readonly maxConcurrency: number;
  private readonly maxQueueSize: number;
  private readonly queueTimeoutMs: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(options: ConcurrencyLimiterOptions) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency);
    this.maxQueueSize = Math.max(0, options.maxQueueSize);
    this.queueTimeoutMs = Math.max(1, options.queueTimeoutMs);
  }

  getStats(): ConcurrencyStats {
    return {
      active: this.active,
      queued: this.queue.length,
      max: this.maxConcurrency,
    };
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return this.createReleaser();
    }

    if (this.queue.length >= this.maxQueueSize) {
      throw new ConcurrencyLimitError(
        'queue_full',
        'CLI Bridge concurrency queue is full; try again shortly.',
      );
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          this.removeWaiter(waiter);
          this.cleanupWaiter(waiter);
          waiter.reject(
            new ConcurrencyLimitError(
              'queue_timeout',
              `Timed out after ${this.queueTimeoutMs}ms waiting for a CLI Bridge concurrency slot.`,
            ),
          );
        }, this.queueTimeoutMs),
        signal,
        settled: false,
      };

      if (typeof waiter.timer.unref === 'function') {
        waiter.timer.unref();
      }

      if (signal) {
        const onAbort = (): void => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          this.removeWaiter(waiter);
          this.cleanupWaiter(waiter);
          waiter.reject(createAbortError(signal));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.queue.push(waiter);
    });
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.releaseSlot();
    };
  }

  private releaseSlot(): void {
    while (this.queue.length > 0) {
      const waiter = this.queue.shift();
      if (!waiter || waiter.settled) {
        continue;
      }
      if (waiter.signal?.aborted) {
        waiter.settled = true;
        this.cleanupWaiter(waiter);
        waiter.reject(createAbortError(waiter.signal));
        continue;
      }
      waiter.settled = true;
      this.cleanupWaiter(waiter);
      // Slot transfers directly to the waiter; `active` stays unchanged.
      waiter.resolve(this.createReleaser());
      return;
    }

    this.active = Math.max(0, this.active - 1);
  }

  private removeWaiter(target: Waiter): void {
    const index = this.queue.indexOf(target);
    if (index >= 0) {
      this.queue.splice(index, 1);
    }
  }

  private cleanupWaiter(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }
}
