import { describe, expect, it } from 'vitest';
import { ConcurrencyLimitError, ConcurrencyLimiter } from '../../src/core/concurrency.js';

describe('ConcurrencyLimiter', () => {
  it('enforces maxConcurrency and rejects immediately when queue is full', async () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrency: 1,
      maxQueueSize: 0,
      queueTimeoutMs: 1000,
    });

    const release1 = await limiter.acquire();
    expect(limiter.getStats()).toEqual({ active: 1, queued: 0, max: 1 });

    await expect(limiter.acquire()).rejects.toBeInstanceOf(ConcurrencyLimitError);
    release1();
    release1(); // idempotent
    expect(limiter.getStats()).toEqual({ active: 0, queued: 0, max: 1 });
  });

  it('queues FIFO and times out with queue_timeout error', async () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrency: 1,
      maxQueueSize: 2,
      queueTimeoutMs: 80,
    });

    const release1 = await limiter.acquire();
    const order: string[] = [];

    const waiter = limiter.acquire().then((release) => {
      order.push('acquired');
      release();
    });

    expect(limiter.getStats()).toEqual({ active: 1, queued: 1, max: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release1();
    await waiter;
    expect(order).toEqual(['acquired']);
    expect(limiter.getStats()).toEqual({ active: 0, queued: 0, max: 1 });

    const release2 = await limiter.acquire();
    await expect(limiter.acquire()).rejects.toMatchObject({
      name: 'ConcurrencyLimitError',
      reason: 'queue_timeout',
      status: 429,
    });
    release2();
  });

  it('removes aborted waiters from the queue without consuming a slot', async () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrency: 1,
      maxQueueSize: 1,
      queueTimeoutMs: 5000,
    });

    const release1 = await limiter.acquire();
    const controller = new AbortController();
    const waiterPromise = limiter.acquire(controller.signal);
    expect(limiter.getStats().queued).toBe(1);

    controller.abort();
    await expect(waiterPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(limiter.getStats().queued).toBe(0);
    release1();
    expect(limiter.getStats()).toEqual({ active: 0, queued: 0, max: 1 });
  });
});
