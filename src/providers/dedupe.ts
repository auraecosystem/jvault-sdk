import { addrKey } from '../core/address.js';
import { ValidationError } from '../core/errors.js';
import { abortReason } from './clock.js';
import type { GetMethodRequest, StackValue } from './types.js';

/**
 * Two independent things that both stop the SDK from doing the same work
 * twice: a stable identity for a get-method call, and in-flight
 * coalescing keyed by it.
 *
 * The identity matters because React renders. Three components mounting
 * at once each ask for the same pool's storage; without coalescing that
 * is three requests against a 1 rps budget, i.e. two seconds of avoidable
 * latency plus a 429 risk, for one answer.
 */

function encodeStackValue(item: StackValue): string {
  switch (item.type) {
    case 'int':
      return `i${item.value.toString(16)}`;
    case 'nan':
      return 'x';
    case 'null':
      return 'n';
    case 'cell':
    case 'slice':
    case 'builder':
      // The cell HASH, not its BOC: two encodings of the same cell must
      // collide (that is the point), and two different cells must not.
      return `c${item.cell.hash().toString('base64')}`;
    case 'tuple':
      return `t(${item.items.map(encodeStackValue).join(',')})`;
  }
}

/**
 * The identity of a get-method call: `<raw address>|<method>|<stack>`.
 *
 * The address is normalized to RAW form first, so the same contract asked
 * for as `EQ…` and as `0:…` share one entry — otherwise the four friendly
 * spellings of one address would each get their own cache slot and their
 * own request.
 */
export function getMethodKey(req: GetMethodRequest): string {
  const stack = (req.stack ?? []).map(encodeStackValue).join(',');
  return `${addrKey(req.address)}|${req.method}|${stack}`;
}

export interface InFlightMap {
  /**
   * Return the promise already running under `key`, or start `factory`
   * under it. The entry is released as soon as the promise settles, so
   * this coalesces concurrent callers and caches nothing.
   */
  run<T>(key: string, factory: () => Promise<T>): Promise<T>;
  /** Currently shared promises. Diagnostics only. */
  readonly size: number;
}

export function createInFlightMap(): InFlightMap {
  const running = new Map<string, Promise<unknown>>();

  return {
    get size() {
      return running.size;
    },
    run<T>(key: string, factory: () => Promise<T>): Promise<T> {
      const existing = running.get(key);
      if (existing) return existing as Promise<T>;

      const promise = factory().finally(() => {
        running.delete(key);
      });
      // A shared promise can outlive every caller that was waiting on it
      // (each of them may have been aborted). Without this no-op handler
      // its rejection would surface as an unhandled rejection and, under
      // Node's default, kill the process.
      promise.catch(() => undefined);
      running.set(key, promise);
      return promise;
    },
  };
}

/**
 * Let one caller walk away from a SHARED promise without cancelling it.
 *
 * The shared fetch deliberately runs without any caller's `AbortSignal`.
 * Threading one in would let whoever unmounted first reject every sibling
 * waiting on the same answer. `getJettonMetadata` therefore takes no
 * caller signal at all.
 *
 * This is strictly better than dropping the signal: the caller's own
 * `await` rejects immediately on abort, while the shared work continues
 * for everybody else.
 */
export function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal) as Error);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal) as Error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error as Error);
      },
    );
  });
}

/** Guard for a required option that must be a non-empty string. */
export function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`${name} must be a non-empty string`, { value });
  }
  return value;
}
