import { describe, expect, it } from 'vitest';
import { ValidationError } from '../core/errors.js';
import { createLimiter } from './limiter.js';
import { createManualClock } from './manual-clock.js';

/**
 * These tests assert the ACTUAL rate, not that a timer was armed. The
 * manual clock makes that possible: a hundred simulated seconds pass in
 * microseconds, so "1 rps means one request per second" is a measurement
 * rather than a hope.
 */

/** Run `count` tasks through `limiter`, recording the simulated start time of each. */
function record(
  limiter: ReturnType<typeof createLimiter>,
  clock: ReturnType<typeof createManualClock>,
  count: number,
  taskMs = 0,
): { starts: number[]; done: Promise<unknown> } {
  const starts: number[] = [];
  const done = Promise.all(
    Array.from({ length: count }, () =>
      limiter.run(async () => {
        starts.push(clock.nowMs);
        if (taskMs > 0) {
          await new Promise<void>((resolve) => clock.setTimeout(resolve, taskMs));
        }
      }),
    ),
  );
  return { starts, done };
}

/** Let queued microtasks run, then advance simulated time, repeatedly. */
async function settle(clock: ReturnType<typeof createManualClock>, ms: number, steps = 40): Promise<void> {
  for (let i = 0; i < steps; i += 1) {
    await Promise.resolve();
    clock.advance(ms / steps);
  }
  await Promise.resolve();
}

describe('createLimiter', () => {
  it('holds the configured rate: 1 rps means one request per simulated second', async () => {
    const clock = createManualClock();
    const limiter = createLimiter({ rps: 1, maxConcurrent: 4, clock });
    const { starts, done } = record(limiter, clock, 4);

    await settle(clock, 4_000);
    await done;

    // One request may go immediately (the burst allowance is `rps`), then
    // strictly one per second. This is the toncenter anonymous tier.
    expect(starts).toEqual([0, 1_000, 2_000, 3_000]);
  });

  it('lets `burst` requests through back to back, then falls back to the rate', async () => {
    const clock = createManualClock();
    const limiter = createLimiter({ rps: 9, maxConcurrent: 9, burst: 9, clock });
    const { starts, done } = record(limiter, clock, 12);

    // 1 ms resolution, so the measurement is the limiter's and not the
    // harness's rounding.
    await settle(clock, 2_000, 2_000);
    await done;

    expect(starts.slice(0, 9)).toEqual(Array<number>(9).fill(0));
    // Past the burst the bucket earns one token every 1/9 s ≈ 111 ms, so
    // the tail runs at exactly 9 rps.
    expect(starts[9]).toBeGreaterThanOrEqual(111);
    expect(starts[9]).toBeLessThanOrEqual(113);
    expect((starts[11] ?? 0) - (starts[9] ?? 0)).toBeGreaterThanOrEqual(221);
    expect((starts[11] ?? 0) - (starts[9] ?? 0)).toBeLessThanOrEqual(224);
  });

  it('never exceeds maxConcurrent, whatever the rate allows', async () => {
    const clock = createManualClock();
    const limiter = createLimiter({ rps: 1_000, maxConcurrent: 2, clock });
    let inFlight = 0;
    let peak = 0;

    const done = Promise.all(
      Array.from({ length: 6 }, () =>
        limiter.run(async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => clock.setTimeout(resolve, 50));
          inFlight -= 1;
        }),
      ),
    );

    await settle(clock, 1_000);
    await done;
    expect(peak).toBe(2);
  });

  it('is FIFO, so a long queue degrades into latency and not starvation', async () => {
    const clock = createManualClock();
    const limiter = createLimiter({ rps: 1, maxConcurrent: 1, clock });
    const order: number[] = [];
    const done = Promise.all(
      [0, 1, 2, 3].map((n) =>
        limiter.run(() => {
          order.push(n);
          return Promise.resolve();
        }),
      ),
    );

    await settle(clock, 4_000);
    await done;
    expect(order).toEqual([0, 1, 2, 3]);
  });

  it('drops a queued task when its caller aborts, without disturbing the others', async () => {
    const clock = createManualClock();
    const limiter = createLimiter({ rps: 1, maxConcurrent: 1, clock });
    const controller = new AbortController();
    const ran: string[] = [];

    const first = limiter.run(() => {
      ran.push('first');
      return Promise.resolve();
    });
    const cancelled = limiter.run(() => {
      ran.push('cancelled');
      return Promise.resolve();
    }, controller.signal);
    const third = limiter.run(() => {
      ran.push('third');
      return Promise.resolve();
    });

    await Promise.resolve();
    controller.abort();

    await expect(cancelled).rejects.toThrow();
    await settle(clock, 3_000);
    await Promise.all([first, third]);
    expect(ran).toEqual(['first', 'third']);
  });

  it('rejects immediately for an already-aborted signal, without taking a token', async () => {
    const clock = createManualClock();
    const limiter = createLimiter({ rps: 1, maxConcurrent: 1, clock });
    const controller = new AbortController();
    controller.abort();

    await expect(limiter.run(() => Promise.resolve('x'), controller.signal)).rejects.toThrow();

    // The budget is untouched: the next task still starts at t=0.
    const { starts, done } = record(limiter, clock, 1);
    await settle(clock, 100);
    await done;
    expect(starts).toEqual([0]);
  });

  it('releases the concurrency slot even when the task throws', async () => {
    const clock = createManualClock();
    const limiter = createLimiter({ rps: 1_000, maxConcurrent: 1, clock });

    await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(limiter.run(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('rejects nonsensical configuration up front', () => {
    expect(() => createLimiter({ rps: 0, maxConcurrent: 1 })).toThrow(ValidationError);
    expect(() => createLimiter({ rps: 1, maxConcurrent: 0 })).toThrow(ValidationError);
    expect(() => createLimiter({ rps: Number.NaN, maxConcurrent: 1 })).toThrow(ValidationError);
  });
});
