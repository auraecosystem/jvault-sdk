// @vitest-environment jsdom
/**
 * The async primitive every read hook is built on.
 *
 * Each test here is one way a hand-rolled
 * `useEffect(() => { fetch().then(setData) })` misleads a user: a
 * cancelled request rendered as an error, a stale response overwriting a
 * newer one, a fetch fired with an argument that does not exist yet, a
 * refetch on every render because the query object is a new literal.
 * They are behaviours, not implementation details — this file is where
 * they are pinned.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { NetworkError } from '../core/errors.js';
import { UnknownError } from './errors.js';
import { useAsync } from './use-async.js';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(cleanup);

interface Gate<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function gate<T>(): Gate<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every pending microtask settle inside `act`, so React commits. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('the happy path', () => {
  it('goes loading -> data', async () => {
    const { result } = renderHook(() => useAsync(() => Promise.resolve('pool'), ['k']));

    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBeUndefined();

    await waitFor(() => {
      expect(result.current.data).toBe('pool');
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeUndefined();
  });

  it('reports a failure as the SDK error it already was', async () => {
    const thrown = new NetworkError('offline');
    const { result } = renderHook(() => useAsync(() => Promise.reject(thrown), ['k']));

    await waitFor(() => {
      expect(result.current.error).toBe(thrown);
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it('wraps a foreign throw rather than dropping it', async () => {
    const { result } = renderHook(() =>
      useAsync(() => {
        // Synchronous, from inside `run` — an argument guard, say. It has
        // to reach state, not escape from an effect and take the tree down.
        throw new TypeError('boom');
      }, ['k']),
    );

    await waitFor(() => {
      // `UnknownError`, not `ProviderError`: nothing about a `TypeError`
      // from the caller's own code implicates their RPC endpoint.
      expect(result.current.error).toBeInstanceOf(UnknownError);
    });
    expect(result.current.error?.code).toBe('UNKNOWN');
    expect(result.current.error?.message).toBe('boom');
    expect(result.current.error?.cause).toBeInstanceOf(TypeError);
  });
});

describe('disabled', () => {
  it('issues no request at all, and starts when it is enabled', async () => {
    let calls = 0;
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useAsync(
          () => {
            calls += 1;
            return Promise.resolve(1);
          },
          ['k'],
          { enabled },
        ),
      { initialProps: { enabled: false } },
    );

    expect(calls).toBe(0);
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBeUndefined();

    rerender({ enabled: true });
    await waitFor(() => {
      expect(result.current.data).toBe(1);
    });
    expect(calls).toBe(1);
  });

  it('drops data it can no longer stand behind when it is disabled again', async () => {
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useAsync(() => Promise.resolve(1), ['k'], { enabled }),
      { initialProps: { enabled: true } },
    );

    await waitFor(() => {
      expect(result.current.data).toBe(1);
    });

    rerender({ enabled: false });
    expect(result.current.data).toBeUndefined();
    expect(result.current.loading).toBe(false);
  });
});

describe('dependencies', () => {
  it('compares by VALUE, so an inline query object does not refetch', async () => {
    let calls = 0;
    const { result, rerender } = renderHook(() =>
      useAsync(
        () => {
          calls += 1;
          return Promise.resolve(calls);
        },
        // Fresh object and fresh array on every render — the exact
        // shapes `usePools({ limit: 10 })` and `addresses: [...]` produce.
        [{ limit: 10, addresses: ['EQAA', 'EQBB'] }, 90],
      ),
    );

    await waitFor(() => {
      expect(result.current.data).toBe(1);
    });
    rerender();
    rerender();
    await flush();
    expect(calls).toBe(1);
  });

  it('refetches when a value inside that object actually changes', async () => {
    let calls = 0;
    const { result, rerender } = renderHook(
      ({ limit }: { limit: number }) =>
        useAsync(
          () => {
            calls += 1;
            return Promise.resolve(limit);
          },
          [{ limit }],
        ),
      { initialProps: { limit: 10 } },
    );

    await waitFor(() => {
      expect(result.current.data).toBe(10);
    });
    rerender({ limit: 25 });
    await waitFor(() => {
      expect(result.current.data).toBe(25);
    });
    expect(calls).toBe(2);
  });

  it('holds a client-shaped dependency by identity, not by its contents', async () => {
    // A `JVault` client is cyclic and full of functions; serializing it
    // would be meaningless. Same instance -> same key.
    class Client {
      readonly self = this;
    }
    const one = new Client();
    let calls = 0;
    const { rerender } = renderHook(
      ({ dep }: { dep: Client }) =>
        useAsync(
          () => {
            calls += 1;
            return Promise.resolve(1);
          },
          [dep],
        ),
      { initialProps: { dep: one } },
    );

    await flush();
    rerender({ dep: one });
    await flush();
    expect(calls).toBe(1);

    rerender({ dep: new Client() });
    await flush();
    expect(calls).toBe(2);
  });
});

describe('refresh()', () => {
  it('refetches, keeps the current data on screen, and never changes identity', async () => {
    let calls = 0;
    const gates = [gate<number>(), gate<number>()];
    const { result } = renderHook(() =>
      useAsync(() => {
        const pending = gates[calls];
        calls += 1;
        return pending?.promise ?? Promise.resolve(-1);
      }, ['k']),
    );

    gates[0]?.resolve(1);
    await waitFor(() => {
      expect(result.current.data).toBe(1);
    });
    const refresh = result.current.refresh;

    act(() => {
      result.current.refresh();
    });
    await flush();

    // Refreshing is not a reason to blank the screen.
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBe(1);

    gates[1]?.resolve(2);
    await waitFor(() => {
      expect(result.current.data).toBe(2);
    });
    expect(calls).toBe(2);
    expect(result.current.refresh).toBe(refresh);
  });
});

describe('cancellation', () => {
  it('aborts on unmount, swallows the abort, and writes no state after it', async () => {
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });

    const pending = gate<string>();
    let signal: AbortSignal | undefined;
    const { unmount } = renderHook(() =>
      useAsync((incoming) => {
        signal = incoming;
        return pending.promise;
      }, ['k']),
    );

    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);

    // Whatever the transport does after the abort — resolve late, or
    // reject with an AbortError — nothing may reach a dead component,
    // and React must not have warned about anything.
    pending.resolve('late');
    await flush();
    expect(errors).toEqual([]);
    spy.mockRestore();
  });

  it('aborts the previous request when the dependencies change', async () => {
    const signals: AbortSignal[] = [];
    const { rerender } = renderHook(
      ({ id }: { id: string }) =>
        useAsync(
          (signal) => {
            signals.push(signal);
            return new Promise<string>(() => undefined);
          },
          [id],
        ),
      { initialProps: { id: 'a' } },
    );

    rerender({ id: 'b' });
    await flush();
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it('never renders an abort as an error', async () => {
    const pending = gate<string>();
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) =>
        useAsync(
          (signal) => {
            // What a real transport does: reject with an AbortError.
            signal.addEventListener('abort', () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              pending.reject(error);
            });
            return id === 'a' ? pending.promise : Promise.resolve('b');
          },
          [id],
        ),
      { initialProps: { id: 'a' } },
    );

    rerender({ id: 'b' });
    await waitFor(() => {
      expect(result.current.data).toBe('b');
    });
    expect(result.current.error).toBeUndefined();
  });

  it('stops the spinner when something ELSE aborts the request', async () => {
    // Nobody unmounted and no dependency changed, so this hook did not do
    // the aborting — a caller's own signal inside `run` did, or an
    // upstream timeout. Rendering it as an error would be wrong; leaving
    // `loading: true` forever would be worse.
    const pending = gate<string>();
    const { result } = renderHook(() => useAsync(() => pending.promise, ['k']));

    expect(result.current.loading).toBe(true);
    const aborted = new Error('cancelled');
    aborted.name = 'AbortError';
    pending.reject(aborted);

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.error).toBeUndefined();
    expect(result.current.data).toBeUndefined();
  });

  it('lets the NEWER request win when a stale one resolves last', async () => {
    const gates = [gate<string>(), gate<string>()];
    let index = 0;
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) =>
        useAsync(
          () => {
            const pending = gates[index];
            index += 1;
            return pending?.promise ?? Promise.resolve('?');
          },
          [id],
        ),
      { initialProps: { id: 'a' } },
    );

    rerender({ id: 'b' });
    await flush();

    // The second pool answers first; the first pool's answer arrives
    // afterwards and must NOT land on screen.
    gates[1]?.resolve('B');
    await waitFor(() => {
      expect(result.current.data).toBe('B');
    });
    gates[0]?.resolve('A');
    await flush();

    expect(result.current.data).toBe('B');
    expect(result.current.loading).toBe(false);
  });
});
