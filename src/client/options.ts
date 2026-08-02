import { JVaultApi } from '../api/client.js';
import { DEFAULT_API_BASE_URL } from '../api/types.js';
import { ValidationError } from '../core/errors.js';
import { createMemoryCache } from '../providers/cache.js';
import type { FetchLike } from '../providers/http.js';
import type { CacheStore, RequestOptions, TonProvider } from '../providers/types.js';

/**
 * How a `JVault` client is configured, and the resolved context every
 * read and action is handed.
 *
 * One decision shapes this file: **the JVault directory is optional and
 * the chain is not.** `apiBaseUrl: null` is a first-class mode, not a
 * degraded one — `getPools()` is the only call that needs the directory,
 * and it says so by name when it is missing. Everything else works from
 * chain state alone, because everything else can.
 */

export interface JVaultOptions {
  /**
   * Chain access. `ToncenterProvider` works with no configuration at
   * all; `tonClientProvider` reuses a `@ton/ton` client an app already
   * has; anything satisfying `TonProvider` works.
   */
  provider: TonProvider;
  /**
   * The JVault public API. Defaults to {@link DEFAULT_API_BASE_URL}.
   *
   * **`null` selects CHAIN-ONLY mode**: no HTTP is ever sent to JVault,
   * pool names/logos/prices are `null`, reward deposits carry no original
   * start time and no total size, and {@link JVault.getPools} throws — it
   * is the one thing the chain cannot answer that has no null to degrade
   * into. Every other read and every action still works, on chain state.
   */
  apiBaseUrl?: string | null;
  /** Passed to the directory client. Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** Directory freshness window. See `DEFAULT_CACHE_TTL_MS` (30 s). */
  apiCacheTtlMs?: number;
  /** Injectable wall clock, ms since epoch. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * EXTRA nanoGram added to every message this client builds, on top of
   * the SDK's own gas table (which already carries `GAS_HEADROOM`).
   * Default `0n`. Raise it if you see `EXIT_CODES.OUT_OF_GAS` during a
   * period of high forward fees; excess Gram comes back to the sender.
   */
  gasHeadroomNano?: bigint;
  /**
   * Where derived, immutable results are kept — jetton wallet -> minter
   * above all. Defaults to the provider's own store when it exposes one
   * (`ToncenterProvider.cache`), so one persistent `CacheStore` passed to
   * the provider covers both layers.
   */
  cache?: CacheStore;
}

/** Common options for every read. */
export interface ReadOptions extends RequestOptions {
  /**
   * Bypass the client's own caches for this call: its jetton metadata
   * memo, and the directory's freshness window (which becomes a
   * conditional request, so a `304` still costs nothing).
   *
   * It does NOT reach into the PROVIDER's caches. `ToncenterProvider`
   * keeps its own 6-hour memo of indexed jetton metadata and will still
   * answer from it; construct the provider with a shorter
   * `jettonMetadataTtlMs` if that matters to you.
   *
   * It does NOT bypass the provider's cache of pure address derivations
   * (`get_wallet_address`) — those are hashes of their inputs and cannot
   * go stale.
   */
  fresh?: boolean;
}

/** The resolved configuration, handed to every function in this module. */
export interface ClientContext {
  readonly provider: TonProvider;
  readonly cache: CacheStore;
  /** `false` in chain-only mode. */
  readonly hasApi: boolean;
  readonly gasHeadroomNano: bigint;
  /**
   * The directory client. Throws a `ValidationError` naming `apiBaseUrl`
   * in chain-only mode, so the failure reads as configuration rather
   * than as an outage.
   */
  api(fresh?: boolean): JVaultApi;
  nowMs(): number;
  /** Unix SECONDS — what every contract and every `math/` projection speaks. */
  nowSec(): number;
}

/** `{ signal }` for the provider layer, or `undefined` when there is none. */
export function requestOptions(options: ReadOptions | undefined): RequestOptions | undefined {
  return options?.signal ? { signal: options.signal } : undefined;
}

export function createContext(options: JVaultOptions): ClientContext {
  const provider = options.provider;
  if (!provider || typeof provider.runGetMethod !== 'function') {
    throw new ValidationError(
      'JVault needs a `provider`. Use `new ToncenterProvider({ apiKey })`, ' +
        '`tonClientProvider(client)`, or your own `TonProvider`.',
      { value: provider },
    );
  }

  const now = options.now ?? Date.now;
  const cache = options.cache ?? providerCache(provider) ?? createMemoryCache();
  const chainOnly = options.apiBaseUrl === null;
  const baseUrl = options.apiBaseUrl ?? DEFAULT_API_BASE_URL;

  // Two clients rather than one: `fresh: true` has to actually reach the
  // network, and `JVaultApi` has no per-call cache bypass. The second
  // client is built with a zero freshness window, so it revalidates on
  // every call (cheap 304s) instead of serving its own memory.
  let normal: JVaultApi | undefined;
  let fresh: JVaultApi | undefined;

  const build = (cacheTtlMs?: number): JVaultApi =>
    new JVaultApi({
      baseUrl,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(cacheTtlMs === undefined ? {} : { cacheTtlMs }),
      now,
    });

  return {
    provider,
    cache,
    hasApi: !chainOnly,
    gasHeadroomNano: options.gasHeadroomNano ?? 0n,
    nowMs: now,
    nowSec: () => Math.floor(now() / 1000),
    api(wantsFresh = false) {
      if (chainOnly) {
        throw new ValidationError(
          'This call needs the JVault directory, but the client was created with ' +
            '`apiBaseUrl: null` (chain-only mode). Omit that option to use ' +
            `${DEFAULT_API_BASE_URL}, or point it at your own deployment.`,
        );
      }
      if (wantsFresh) return (fresh ??= build(0));
      return (normal ??= build(options.apiCacheTtlMs));
    },
  };
}

/**
 * The provider's own `CacheStore`, when it has one.
 *
 * `TonProvider` deliberately does not require a cache — a sixty-line
 * liteserver adapter has no reason to implement one — so this duck-types
 * rather than widening the interface. Same store, same lifetime, same
 * caller-supplied backing as the provider's own derivations.
 * (`chain/jetton.ts` reads it the same way.)
 */
function providerCache(provider: TonProvider): CacheStore | null {
  const candidate = (provider as { cache?: unknown }).cache;
  if (typeof candidate !== 'object' || candidate === null) return null;
  const store = candidate as Partial<CacheStore>;
  return typeof store.get === 'function' && typeof store.set === 'function'
    ? (candidate as CacheStore)
    : null;
}
