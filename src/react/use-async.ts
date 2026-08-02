import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JVaultError } from '../index.js';
// `isAbortError` is a two-line predicate that the public barrel does not
// export, so this one import is inlined into the react bundle rather than
// shared. It carries no identity — nothing compares against a class or a
// module instance — which is exactly why it is safe to duplicate and the
// error taxonomy is not.
import { isAbortError } from '../providers/clock.js';
import { stableKey } from './deps.js';
import { asJVaultError } from './errors.js';

/**
 * The one asynchronous primitive every read hook in this entry point is
 * built on.
 *
 * It contains no fetching, no decoding and no arithmetic — `run` is
 * always a `JVault` method — and that is deliberate: a second
 * implementation of anything the client already does would be invisible
 * to the suite that covers the client. What lives here is the part
 * React actually makes hard, and each of the five behaviours below is
 * one way a hand-rolled `useEffect(() => { fetch().then(setData) })`
 * misleads a user:
 *
 *  1. **Abort on unmount and on a dependency change.** The `AbortSignal`
 *     is threaded all the way down, and the caller's `await` stops
 *     immediately. Whether the HTTP request itself is cancelled depends
 *     on the layer underneath: a request that is being SHARED with
 *     another caller deliberately runs without any one caller's signal
 *     (see `withSignal` in `providers/dedupe.ts`), so leaving a page
 *     ends your wait, not necessarily the fetch.
 *  2. **An abort is never an error.** The rejection a cancelled request
 *     produces is swallowed, because "you left the page" is not
 *     something to render in red.
 *  3. **No state updates after unmount**, and none from a superseded
 *     request either — see 4.
 *  4. **Stale responses lose.** If the deps change mid-flight, the older
 *     resolution is dropped. Without this, switching pools twice on a
 *     slow connection leaves whichever request happens to finish last on
 *     screen, which may be the one the user did not ask for.
 *  5. **Disabled sits idle.** A hook whose required argument is
 *     `undefined` — a position before the wallet connects — issues NO
 *     request and reports `loading: false`, rather than fetching
 *     garbage or throwing.
 *
 * `refresh()` has a stable identity, so it is safe in your own
 * dependency arrays and event handlers.
 */
export interface AsyncState<T> {
  /**
   * The most recent successful value, or `undefined` before the first one
   * — and `undefined` again after any FAILED attempt: a rejected refetch
   * clears `data` rather than leaving a stale value on screen beside an
   * error. Render `error` when it is set; do not assume `data` survives.
   */
  readonly data: T | undefined;
  /** The last failure. Cleared when a new attempt starts. */
  readonly error: JVaultError | undefined;
  /** A request is in flight. `false` while disabled. */
  readonly loading: boolean;
  /**
   * Run it again. Stable identity for the life of the component, so it
   * is safe in a dependency array or an event handler.
   *
   * The current `data` is kept on screen while the refetch runs; a
   * dependency CHANGE clears it instead, because that data described
   * different arguments.
   */
  readonly refresh: () => void;
}

export interface UseAsyncOptions {
  /**
   * Run at all. Default `true`. `false` issues no request, aborts one in
   * flight, and resets to the idle state — which is what a read whose
   * argument is not known yet should look like.
   */
  enabled?: boolean;
}

interface Snapshot<T> {
  data: T | undefined;
  error: JVaultError | undefined;
  loading: boolean;
}

const IDLE: Snapshot<never> = { data: undefined, error: undefined, loading: false };

function idleFrom<T>(previous: Snapshot<T>): Snapshot<T> {
  if (previous.data === undefined && previous.error === undefined && !previous.loading) {
    return previous;
  }
  return IDLE;
}

function loadingFrom<T>(previous: Snapshot<T>, keepData: boolean): Snapshot<T> {
  const data = keepData ? previous.data : undefined;
  // Returning the same object lets React bail out of the re-render, which
  // matters on mount: the initial state is already `loading` and this
  // effect would otherwise render twice for every hook on the page.
  if (previous.loading && previous.error === undefined && previous.data === data) return previous;
  return { data, error: undefined, loading: true };
}

/**
 * @param run   Given an `AbortSignal`, the promise to track. Called
 *              again whenever `deps` change by VALUE or `refresh()` is
 *              invoked; the latest closure is always the one used, so it
 *              does not need to be memoized.
 * @param deps  Compared with {@link stableKey}: plain data by value,
 *              clients and other class instances by identity.
 */
export function useAsync<T>(
  run: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  options: UseAsyncOptions = {},
): AsyncState<T> {
  const enabled = options.enabled !== false;
  const key = stableKey(deps);

  const [state, setState] = useState<Snapshot<T>>(() => ({
    data: undefined,
    error: undefined,
    loading: enabled,
  }));
  const [nonce, setNonce] = useState(0);

  // `run` closes over this render's arguments and is a new function every
  // render. Keeping it in a ref — refreshed by an effect declared FIRST,
  // so it commits before the effect below reads it — means the request is
  // driven by `key` alone. A `run` in the dependency array instead would
  // refetch on every render, forever.
  const runRef = useRef(run);
  useEffect(() => {
    runRef.current = run;
  });

  /** The key the current request was issued for; `null` while idle. */
  const issuedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      issuedFor.current = null;
      setState(idleFrom);
      return;
    }

    const sameKey = issuedFor.current === key;
    issuedFor.current = key;

    const controller = new AbortController();
    // Not `controller.signal.aborted`: React runs the cleanup on unmount
    // AND on every dependency change, and this flag is what makes a
    // superseded response lose to the newer one that replaced it.
    let live = true;

    setState((previous) => loadingFrom(previous, sameKey));

    // A `run` that throws SYNCHRONOUSLY — an argument guard, a bad
    // address — must land in `error` like any other failure. Uncaught, it
    // would escape from inside an effect and take the tree down.
    let started: Promise<T>;
    try {
      started = runRef.current(controller.signal);
    } catch (error) {
      started = Promise.reject(error as Error);
    }

    void started.then(
      (data) => {
        if (!live) return;
        setState({ data, error: undefined, loading: false });
      },
      (error: unknown) => {
        // The cleanup below already fired: this hook aborted its own
        // request, and neither the rejection nor anything else about it
        // may reach a screen that has moved on.
        if (!live) return;
        if (isAbortError(error)) {
          // Aborted by something OTHER than this hook — a signal the
          // caller aborted inside `run`, or an upstream timeout. Still
          // not an error to render, but the spinner has to stop, or the
          // component waits for a request that will never answer.
          setState((previous) => ({ ...previous, loading: false }));
          return;
        }
        setState({ data: undefined, error: asJVaultError(error), loading: false });
      },
    );

    return () => {
      live = false;
      controller.abort();
    };
  }, [key, enabled, nonce]);

  const refresh = useCallback(() => {
    setNonce((value) => value + 1);
  }, []);

  return useMemo(
    () => ({ data: state.data, error: state.error, loading: state.loading, refresh }),
    [state, refresh],
  );
}
