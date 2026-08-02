import type { Clock } from './types.js';

/**
 * The one place the package reads wall time or schedules a delay.
 *
 * Everything that waits — the token bucket, the concurrency semaphore,
 * retry backoff — takes a `Clock`, so a test can drive a hundred
 * simulated seconds in a millisecond and assert the ACTUAL request rate
 * rather than trusting that a `setTimeout` was probably called.
 */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    // Deliberately NOT `unref`ed. Un-refing looks like good hygiene — it
    // stops an abandoned backoff timer holding a CLI open — but every wait
    // in this package is one somebody is awaiting, not a stray background
    // job: the rate limiter's spacing timer, the semaphore, retry backoff.
    // Node exits when the loop has only unref'd timers left, so un-refing
    // makes a plain script vanish mid-await with status 13 and no error
    // (reproduced with three sequential `getAccountState` calls at the
    // default 1 rps). Cancellation is what stops a timer here: every call
    // site invokes the returned canceller, including on abort (`delay`).
    const handle = setTimeout(fn, ms);
    return () => {
      clearTimeout(handle);
    };
  },
};

/** Rejects with the signal's reason instead of resolving, if aborted. */
export function delay(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal) as Error);
      return;
    }
    const cancel = clock.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      cancel();
      reject(abortReason(signal) as Error);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The value an aborted operation should reject with.
 *
 * `AbortSignal.reason` is the modern spelling and carries whatever the
 * caller passed to `abort(reason)`; the fallback covers runtimes (and
 * hand-rolled test doubles) that predate it. Kept as a plain `DOMException`
 * / unknown rather than a `JVaultError` on purpose: an abort is the
 * caller's own decision, not a failure the SDK should reclassify.
 */
export function abortReason(signal: AbortSignal | undefined): unknown {
  const reason: unknown = signal?.reason;
  if (reason !== undefined) return reason;
  // `DOMException` is missing on some React Native and older embedded
  // runtimes; what actually matters downstream is `name === 'AbortError'`.
  if (typeof DOMException === 'function') {
    return new DOMException('This operation was aborted', 'AbortError');
  }
  const error = new Error('This operation was aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * True for "the caller cancelled", in any of its spellings. Used to keep
 * an abort from being swallowed by a retry loop or reclassified as a
 * transport failure.
 */
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name: unknown = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}
