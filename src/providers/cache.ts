import { systemClock } from './clock.js';
import type { CacheStore, Clock } from './types.js';

/**
 * The default `CacheStore`: a bounded, in-process LRU.
 *
 * What goes in here is deliberately narrow — results the chain cannot
 * change under us, above all address DERIVATIONS. `get_wallet_address`
 * costs a full round trip and is needed before almost every jetton
 * operation, so caching it turns a three-call flow into a one-call flow
 * on every repeat visit.
 *
 * Bounded because an unbounded Map in a long-lived tab or a server
 * process is a leak with extra steps; `Map` iterates in insertion order,
 * which is all an LRU needs once every hit re-inserts.
 */
export function createMemoryCache(maxEntries = 512, clock: Clock = systemClock): CacheStore {
  interface Entry {
    value: unknown;
    /** undefined = never expires. */
    expiresAt: number | undefined;
  }
  const entries = new Map<string, Entry>();

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return Promise.resolve(undefined);
      if (entry.expiresAt !== undefined && entry.expiresAt <= clock.now()) {
        entries.delete(key);
        return Promise.resolve(undefined);
      }
      // Re-insert to move this key to the young end of the iteration order.
      entries.delete(key);
      entries.set(key, entry);
      return Promise.resolve(entry.value);
    },

    set(key, value, ttlMs) {
      entries.delete(key);
      entries.set(key, {
        value,
        expiresAt: ttlMs === undefined ? undefined : clock.now() + ttlMs,
      });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      return Promise.resolve();
    },

    delete(key) {
      entries.delete(key);
      return Promise.resolve();
    },
  };
}

/**
 * Read-through cache access.
 *
 * `isValid` is not paranoia: a `CacheStore` is caller-supplied and may be
 * backed by JSON in `AsyncStorage` written by an older version of the
 * app, so anything can come back. A failed guard is treated as a miss —
 * the SDK must never hand a caller a mis-shaped value that it then does
 * money math on.
 *
 * A store that throws (quota exceeded, storage disabled in private mode)
 * degrades to no caching rather than failing the request.
 */
export async function readThrough<T>(
  store: CacheStore,
  key: string,
  isValid: (value: unknown) => value is T,
  load: () => Promise<T>,
  ttlMs?: number,
): Promise<T> {
  try {
    const hit = await store.get(key);
    if (isValid(hit)) return hit;
  } catch {
    /* unreadable store — fall through to the network */
  }
  const value = await load();
  try {
    await store.set(key, value, ttlMs);
  } catch {
    /* unwritable store — the value is still correct, just not kept */
  }
  return value;
}
