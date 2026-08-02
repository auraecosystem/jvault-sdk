import { describe, expect, it } from 'vitest';
import { ProviderError, TransactionAbortedError } from '../core/errors.js';
import { systemClock } from '../providers/clock.js';
import type { Clock, TonProvider } from '../providers/types.js';
import { createConfirmable, pollConfirmation } from './confirm.js';

/**
 * The cancellation paths, which the sender's own suite cannot reach:
 * `send()` never passes a signal it did not get from the caller, and by
 * the time confirmation starts the transaction is already broadcast.
 */

/** Fires timers immediately, moving simulated time by the delay asked for. */
function fastClock(): Clock {
  let now = 0;
  return {
    now: () => now,
    setTimeout(fn, ms) {
      now += ms;
      queueMicrotask(fn);
      return () => undefined;
    },
  };
}

function providerAnswering(answer: () => Promise<unknown>): TonProvider {
  return {
    network: 'mainnet',
    runGetMethod: () => Promise.reject(new ProviderError('unused')),
    getAccountState: () => Promise.reject(new ProviderError('unused')),
    findTransactionByInMessage: answer as TonProvider['findTransactionByInMessage'],
  };
}

const NEVER_INDEXED = providerAnswering(() => Promise.resolve(null));

describe('pollConfirmation', () => {
  it('refuses to start when the caller has already given up', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      pollConfirmation(NEVER_INDEXED, 'hash', { clock: fastClock(), signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('cuts a pending wait short when the caller aborts', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const provider = providerAnswering(() => {
      attempts += 1;
      return Promise.resolve(null);
    });
    // Aborts while the poll is parked in its one-second gap. The real
    // clock is the point: a fast clock would paper over whether the wait
    // is actually interruptible.
    setTimeout(() => controller.abort(), 5);

    await expect(
      pollConfirmation(provider, 'hash', {
        clock: systemClock,
        pollMs: 1_000,
        timeoutMs: 60_000,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(attempts).toBe(1);
  });

  it('never treats an un-indexed message as a failure', async () => {
    await expect(
      pollConfirmation(NEVER_INDEXED, 'hash', { clock: fastClock(), timeoutMs: 3_000, pollMs: 1_000 }),
    ).resolves.toEqual({ status: 'sent' });
  });
});

describe('createConfirmable', () => {
  it('shares one poll between concurrent callers', async () => {
    let attempts = 0;
    const provider = providerAnswering(() => {
      attempts += 1;
      return Promise.resolve({ txHash: 'abc', success: true });
    });
    const confirmable = createConfirmable(provider, 'hash', { clock: fastClock() });

    const [a, b] = await Promise.all([confirmable.confirm(), confirmable.confirm()]);
    expect(a).toEqual({ status: 'confirmed', txHash: 'abc' });
    expect(b).toEqual(a);
    expect(attempts).toBe(1);
    expect(confirmable.confirmation).toEqual(a);
  });

  it('exposes no settled outcome before it has one', () => {
    expect(createConfirmable(NEVER_INDEXED, 'hash', { clock: fastClock() }).confirmation).toBeUndefined();
  });

  it('replays a failure without re-polling', async () => {
    let attempts = 0;
    const provider = providerAnswering(() => {
      attempts += 1;
      return Promise.resolve({ txHash: 'abc', success: false, exitCode: 37 });
    });
    const confirmable = createConfirmable(provider, 'hash', { clock: fastClock() });

    const first = await confirmable.confirm().catch((error: unknown) => error);
    const second = await confirmable.confirm().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(TransactionAbortedError);
    expect((first as TransactionAbortedError).exitCode).toBe(37);
    expect(second).toBe(first);
    expect(attempts).toBe(1);
  });
});
