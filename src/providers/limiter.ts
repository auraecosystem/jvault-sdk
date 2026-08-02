import { ValidationError } from '../core/errors.js';
import { abortReason, systemClock } from './clock.js';
import type { Clock } from './types.js';

/**
 * The rate limiter is the single most load-bearing piece of the provider
 * layer.
 *
 * toncenter allows **1 request per second** without an API key. Nothing
 * above this file knows that: the chain-read layer fans out over a pool's
 * reward jettons, a page renders six pools at once, and every one of
 * those calls is a separate HTTP request. Unlimited fan-out earns an
 * immediate 429 storm, which the caller experiences as "the SDK is
 * broken" — it is the number one reason a third-party TON integration
 * looks flaky.
 *
 * Two gates, in order:
 *  1. a token bucket, which caps the long-run REQUEST RATE, and
 *  2. a semaphore, which caps how many are IN FLIGHT at once.
 *
 * They are not redundant. The bucket alone would happily launch nine
 * requests in one tick and then leave nine sockets open against an
 * endpoint that answers slowly; the semaphore alone would let a fast
 * endpoint be hammered far above its quota.
 */

export interface LimiterOptions {
  /** Sustained requests per second. */
  rps: number;
  /** Hard ceiling on simultaneously running tasks. */
  maxConcurrent: number;
  /**
   * How many requests may go out back-to-back after an idle period.
   * Defaults to `rps`, i.e. at most one second of budget may be banked —
   * enough for a page's initial fan-out, never enough to look like a
   * flood.
   */
  burst?: number;
  clock?: Clock;
}

export interface Limiter {
  /**
   * Queue `task` and run it once both gates allow. FIFO: the request that
   * asked first goes first, so a long queue degrades into latency rather
   * than into starvation.
   */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Tasks queued but not yet started. Diagnostics only. */
  readonly pending: number;
}

class TokenBucket {
  private tokens: number;
  private lastMs: number;

  constructor(
    private readonly rps: number,
    private readonly capacity: number,
    private readonly clock: Clock,
  ) {
    this.tokens = capacity;
    this.lastMs = clock.now();
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsed = now - this.lastMs;
    // A backwards clock (NTP step, a test's manual clock being rewound)
    // must never mint tokens, so only positive elapsed time counts and
    // `lastMs` is left alone until real time catches up again.
    if (elapsed <= 0) return;
    this.lastMs = now;
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 1000) * this.rps);
  }

  /** 0 when a token is available now, else the wait in whole ms. */
  msUntilToken(): number {
    this.refill();
    if (this.tokens >= 1) return 0;
    return Math.ceil(((1 - this.tokens) / this.rps) * 1000);
  }

  consume(): void {
    this.tokens -= 1;
  }
}

interface Waiter {
  start: () => void;
  fail: (error: unknown) => void;
}

export function createLimiter(options: LimiterOptions): Limiter {
  const { rps, maxConcurrent, burst = options.rps, clock = systemClock } = options;
  if (!(rps > 0) || !Number.isFinite(rps)) {
    throw new ValidationError('rps must be a positive number', { value: rps });
  }
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new ValidationError('maxConcurrent must be an integer >= 1', { value: maxConcurrent });
  }

  const bucket = new TokenBucket(rps, Math.max(1, burst), clock);
  const queue: Waiter[] = [];
  let active = 0;
  let timerPending = false;

  function pump(): void {
    while (queue.length > 0 && active < maxConcurrent) {
      const wait = bucket.msUntilToken();
      if (wait > 0) {
        // One timer for the whole queue: N queued tasks must not become N
        // wakeups, and re-arming on every pump would drift the schedule.
        if (!timerPending) {
          timerPending = true;
          clock.setTimeout(() => {
            timerPending = false;
            pump();
          }, wait);
        }
        return;
      }
      bucket.consume();
      const waiter = queue.shift();
      /* c8 ignore next */
      if (!waiter) return;
      active += 1;
      waiter.start();
    }
  }

  return {
    get pending() {
      return queue.length;
    },

    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) throw abortReason(signal);

      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          start: () => {
            detach();
            resolve();
          },
          fail: (error) => {
            detach();
            reject(error as Error);
          },
        };
        const onAbort = (): void => {
          const index = queue.indexOf(waiter);
          // Only a still-queued waiter can be cancelled here. Once it has
          // started it owns a concurrency slot, and the running task is
          // responsible for honouring the signal itself.
          if (index >= 0) {
            queue.splice(index, 1);
            waiter.fail(abortReason(signal));
          }
        };
        const detach = (): void => {
          signal?.removeEventListener('abort', onAbort);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(waiter);
        pump();
      });

      try {
        return await task();
      } finally {
        active -= 1;
        pump();
      }
    },
  };
}
