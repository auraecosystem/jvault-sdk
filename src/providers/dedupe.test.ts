import { beginCell } from '@ton/core';
import { describe, expect, it, vi } from 'vitest';
import { parseAddress } from '../core/address.js';
import { createInFlightMap, getMethodKey, withSignal } from './dedupe.js';

const POOL = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';

const addressSlice = (value: string) =>
  ({ type: 'slice', cell: beginCell().storeAddress(parseAddress(value)).endCell() }) as const;

describe('getMethodKey', () => {
  it('collapses the spellings of one address onto one key', () => {
    // The four friendly forms plus the raw one all name the same account.
    // Keying on the string would give each its own cache slot and its own
    // request — which is exactly how a "cached" client ends up making
    // five calls for one answer.
    const raw = parseAddress(POOL).toRawString();
    const nonBounceable = parseAddress(POOL).toString({ urlSafe: true, bounceable: false });
    expect(getMethodKey({ address: raw, method: 'get_storage_data' })).toBe(
      getMethodKey({ address: POOL, method: 'get_storage_data' }),
    );
    expect(getMethodKey({ address: nonBounceable, method: 'get_storage_data' })).toBe(
      getMethodKey({ address: POOL, method: 'get_storage_data' }),
    );
  });

  it('separates different methods, arguments and argument order', () => {
    const base = { address: POOL, method: 'get_stake_wallet_address' };
    const a = getMethodKey({ ...base, stack: [addressSlice(OWNER), { type: 'int', value: 86400n }] });
    const b = getMethodKey({ ...base, stack: [addressSlice(OWNER), { type: 'int', value: 172800n }] });
    const swapped = getMethodKey({
      ...base,
      stack: [{ type: 'int', value: 86400n }, addressSlice(OWNER)],
    });
    expect(new Set([a, b, swapped, getMethodKey(base)]).size).toBe(4);
  });

  it('keys cells by hash, so an equal cell reaching us two ways collides', () => {
    const one = beginCell().storeUint(7, 32).endCell();
    const other = beginCell().storeUint(7, 32).endCell();
    expect(getMethodKey({ address: POOL, method: 'm', stack: [{ type: 'cell', cell: one }] })).toBe(
      getMethodKey({ address: POOL, method: 'm', stack: [{ type: 'cell', cell: other }] }),
    );
  });

  it('encodes nested tuples and null slots', () => {
    const key = getMethodKey({
      address: POOL,
      method: 'm',
      stack: [{ type: 'tuple', items: [{ type: 'null' }, { type: 'int', value: -1n }] }],
    });
    expect(key).toContain('t(n,i-1)');
  });
});

describe('createInFlightMap', () => {
  it('serves concurrent callers from one request', async () => {
    const inFlight = createInFlightMap();
    const load = vi.fn(() => Promise.resolve('answer'));

    const [a, b, c] = await Promise.all([
      inFlight.run('k', load),
      inFlight.run('k', load),
      inFlight.run('k', load),
    ]);

    expect(load).toHaveBeenCalledTimes(1);
    expect([a, b, c]).toEqual(['answer', 'answer', 'answer']);
  });

  it('caches nothing: the next call after settling starts fresh', async () => {
    const inFlight = createInFlightMap();
    const load = vi.fn(() => Promise.resolve(1));
    await inFlight.run('k', load);
    await inFlight.run('k', load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(inFlight.size).toBe(0);
  });

  it('shares a rejection with every waiter and then releases the key', async () => {
    const inFlight = createInFlightMap();
    const boom = new Error('boom');
    const load = vi.fn(() => Promise.reject(boom));

    const first = inFlight.run('k', load);
    const second = inFlight.run('k', load);
    await expect(first).rejects.toBe(boom);
    await expect(second).rejects.toBe(boom);
    expect(load).toHaveBeenCalledTimes(1);

    await expect(inFlight.run('k', () => Promise.resolve('recovered'))).resolves.toBe('recovered');
  });

  it('does not emit an unhandled rejection when every caller walks away', async () => {
    const inFlight = createInFlightMap();
    const controller = new AbortController();
    const shared = inFlight.run('k', () =>
      Promise.reject(new Error('nobody is listening any more')),
    );
    const detached = withSignal(shared, controller.signal);
    controller.abort();
    await expect(detached).rejects.toThrow();
    // If the shared promise had no internal handler, this turn of the
    // event loop is where Node would report an unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe('withSignal', () => {
  it('rejects the aborting caller while the shared work keeps running', async () => {
    // The trap: threading one caller's signal into the shared fetch
    // rejects everyone waiting on it.
    let settle: (value: string) => void = () => undefined;
    const shared = new Promise<string>((resolve) => {
      settle = resolve;
    });
    const controller = new AbortController();

    const leaving = withSignal(shared, controller.signal);
    const staying = withSignal(shared, undefined);

    controller.abort();
    await expect(leaving).rejects.toThrow();

    settle('answer');
    await expect(staying).resolves.toBe('answer');
  });

  it('rejects straight away for an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(withSignal(Promise.resolve(1), controller.signal)).rejects.toThrow();
  });

  it('passes the value through untouched when no signal is given', async () => {
    await expect(withSignal(Promise.resolve('x'))).resolves.toBe('x');
  });
});
