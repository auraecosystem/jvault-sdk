import { describe, expect, it, vi } from 'vitest';
import { createMemoryCache, readThrough } from './cache.js';
import { createManualClock } from './manual-clock.js';
import type { CacheStore } from './types.js';

const isString = (value: unknown): value is string => typeof value === 'string';

describe('createMemoryCache', () => {
  it('stores and returns a value', async () => {
    const cache = createMemoryCache();
    await cache.set('a', 1);
    await expect(cache.get('a')).resolves.toBe(1);
    await expect(cache.get('missing')).resolves.toBeUndefined();
  });

  it('deletes', async () => {
    const cache = createMemoryCache();
    await cache.set('a', 1);
    await cache.delete('a');
    await expect(cache.get('a')).resolves.toBeUndefined();
  });

  it('expires a TTL entry, and keeps one without a TTL forever', async () => {
    const clock = createManualClock();
    const cache = createMemoryCache(10, clock);
    await cache.set('ttl', 'x', 1_000);
    await cache.set('forever', 'y');

    clock.advance(999);
    await expect(cache.get('ttl')).resolves.toBe('x');

    clock.advance(2);
    await expect(cache.get('ttl')).resolves.toBeUndefined();
    await expect(cache.get('forever')).resolves.toBe('y');
  });

  it('evicts the least recently USED entry, not the oldest one written', async () => {
    const cache = createMemoryCache(2);
    await cache.set('a', 1);
    await cache.set('b', 2);
    await cache.get('a'); // `a` is now the young end
    await cache.set('c', 3);

    await expect(cache.get('a')).resolves.toBe(1);
    await expect(cache.get('b')).resolves.toBeUndefined();
    await expect(cache.get('c')).resolves.toBe(3);
  });
});

describe('readThrough', () => {
  it('loads once and serves the second call from the store', async () => {
    const cache = createMemoryCache();
    const load = vi.fn(() => Promise.resolve('value'));

    await expect(readThrough(cache, 'k', isString, load)).resolves.toBe('value');
    await expect(readThrough(cache, 'k', isString, load)).resolves.toBe('value');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('treats a mis-shaped cached value as a miss', async () => {
    // A caller-supplied store may be JSON in AsyncStorage written by an
    // older build. Handing that straight back would put a wrong shape
    // into money math; a failed guard must read as "nothing cached".
    const cache = createMemoryCache();
    await cache.set('k', { legacy: true });
    const load = vi.fn(() => Promise.resolve('fresh'));

    await expect(readThrough(cache, 'k', isString, load)).resolves.toBe('fresh');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('still answers when the store throws on read and on write', async () => {
    const hostile: CacheStore = {
      get: () => Promise.reject(new Error('storage disabled')),
      set: () => Promise.reject(new Error('quota exceeded')),
      delete: () => Promise.resolve(),
    };
    await expect(readThrough(hostile, 'k', isString, () => Promise.resolve('value'))).resolves.toBe(
      'value',
    );
  });

  it('passes the TTL through to the store', async () => {
    const clock = createManualClock();
    const cache = createMemoryCache(10, clock);
    const load = vi.fn(() => Promise.resolve('value'));

    await readThrough(cache, 'k', isString, load, 500);
    clock.advance(501);
    await readThrough(cache, 'k', isString, load, 500);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
