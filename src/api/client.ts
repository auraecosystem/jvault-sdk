import { toFriendly } from '../core/address.js';
import { ApiError, ValidationError } from '../core/errors.js';
import { createInFlightMap, withSignal } from '../providers/dedupe.js';
import { systemClock } from '../providers/clock.js';
import { createHttpClient } from '../providers/http.js';
import type { FetchLike, HttpRequestInit, HttpResponse } from '../providers/http.js';
import { createLimiter } from '../providers/limiter.js';
import type { Limiter } from '../providers/limiter.js';
import type { Clock, RequestOptions, RetryPolicy } from '../providers/types.js';
import { decodePoolsPage, decodeStreamsPage } from './decode.js';
import { DEFAULT_API_BASE_URL, DEFAULT_CACHE_TTL_MS } from './types.js';
import type {
  JVaultApiOptions,
  PoolsPage,
  PoolsQuery,
  StreamsPage,
  StreamsQuery,
} from './types.js';

/**
 * A client for the JVault public read-only API.
 *
 * It answers the two questions the chain cannot: which pools exist, and
 * when a reward stream really started. Nothing it returns is authoritative
 * for money — see `domain/reconcile.ts` — and nothing it does is required:
 * an integration that already knows its pool addresses can run without it.
 *
 * Transport-wise it is deliberately thin. The rate limiter, the retry
 * policy, the backoff and the 429 handling are the provider layer's
 * (`providers/http.ts`), so the SDK has exactly one implementation of
 * "talk to an HTTP endpoint without melting it" and this file only adds
 * what is specific to a JSON API served cross-origin: conditional requests
 * and a freshness window.
 *
 * Failures follow the SDK taxonomy: a 429 that outlives the retry policy
 * is a `RateLimitError` (carrying `retryAfterMs`), a request that never
 * produced a response is a `NetworkError`, and everything else — any other
 * non-2xx, and any payload that fails to decode — is an `ApiError` with
 * `.status` and `.endpoint`.
 */

/**
 * The API is JVault's own and is CDN-fronted, so the budget is generous
 * compared to toncenter's. It is not configurable: a caller who needs more
 * than eight requests a second against a directory that changes once a
 * minute has a caching problem, not a rate-limit problem.
 */
const RPS = 8;
const MAX_CONCURRENT = 4;

/**
 * Cached responses. Small on purpose — the working set is "the list, plus
 * the handful of pools on screen", and each entry pins a decoded payload.
 */
const MAX_CACHE_ENTRIES = 64;

interface CacheEntry {
  /** From the response's `ETag`. `null` when the server sent none. */
  etag: string | null;
  /** The DECODED value: re-decoding a hit would defeat most of the point. */
  value: unknown;
  /** Wall-clock ms after which the entry is revalidated, not discarded. */
  freshUntil: number;
}

/** A response, plus the one header this client needs and `RawResponse` drops. */
interface ConditionalResponse {
  status: number;
  ok: boolean;
  body: string;
  etag: string | null;
  /** From `Cache-Control: max-age=N`. `null` when absent or unparseable. */
  maxAgeSeconds: number | null;
}

/**
 * `max-age` out of a `Cache-Control` header, or `null`.
 *
 * Only `max-age` is read. `no-store` / `no-cache` cannot reach this client
 * on a 2xx — the API sends them exclusively on errors, which are never
 * cached here — and treating an unrecognized directive as "cache freely"
 * would be the wrong default, so anything unparseable yields `null` and
 * falls back to the caller's configured TTL.
 */
function parseMaxAge(header: string | null): number | null {
  if (!header) return null;
  if (/(^|,)\s*(no-store|no-cache)\s*(,|$)/i.test(header)) return 0;
  const match = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(header);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
}

export class JVaultApi {
  /** Normalized: no trailing slash. */
  readonly baseUrl: string;

  readonly #fetch: FetchLike | undefined;
  readonly #limiter: Limiter;
  readonly #retry: Partial<RetryPolicy> | undefined;
  readonly #clock: Clock;
  readonly #cacheTtlMs: number;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #inFlight = createInFlightMap();

  constructor(options: JVaultApiOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.#fetch = options.fetch;
    this.#retry = options.retry;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    // Only `now` is injectable, per the public option. Delays still use the
    // real timer: a caller who wants deterministic backoff is testing the
    // provider layer, which takes a full `Clock` of its own.
    this.#clock = options.now
      ? { now: options.now, setTimeout: systemClock.setTimeout.bind(systemClock) }
      : systemClock;
    this.#limiter = createLimiter({ rps: RPS, maxConcurrent: MAX_CONCURRENT, clock: this.#clock });
  }

  /** The staking pools JVault knows about. */
  async getPools(query: PoolsQuery = {}, opts: RequestOptions = {}): Promise<PoolsPage> {
    const params = new URLSearchParams();
    // Fixed order, so two callers spelling the same filter differently
    // share one cache entry and one in-flight request.
    put(params, 'limit', query.limit);
    put(params, 'offset', query.offset);
    put(params, 'sort', query.sort);
    put(params, 'name', query.name);
    const addresses = (query.addresses ?? [])
      .map((value) => addressArg(value, 'addresses'))
      .filter((value): value is string => value !== undefined)
      // Sorted for the same reason the server sorts them into its cache
      // signature: the filter is a set match, so the
      // order the caller happened to list them in must not fork the cache.
      .sort();
    put(params, 'addresses', addresses.join(','));
    put(params, 'staked_jetton', addressArg(query.stakedJetton, 'stakedJetton'));
    put(params, 'reward_jetton', addressArg(query.rewardJetton, 'rewardJetton'));
    put(params, 'has_active_rewards', query.hasActiveRewards);
    put(params, 'include_unlisted', query.includeUnlisted);

    return this.#get(withQuery('/staking/pools', params), decodePoolsPage, opts);
  }

  /**
   * A pool's reward distributions that are not over yet.
   *
   * The endpoint never serves a finished stream under any `status`, so a
   * deposit whose `endTime` has passed is absent here even while it sits
   * unswept in pool storage — `getPool` still shows it, from the chain.
   *
   * This is the endpoint that exists for the ORIGINAL start time: the
   * contract overwrites its own copy of a stream's start with `now()` on
   * every sweep, because that slot doubles as the distribution cursor, so
   * the creator's intended start — and therefore the stream's lifetime
   * total — is not recoverable from chain state at all.
   */
  async getRewardStreams(
    pool: string,
    query: StreamsQuery = {},
    opts: RequestOptions = {},
  ): Promise<StreamsPage> {
    const address = addressArg(pool, 'pool');
    if (!address) throw new ValidationError('getRewardStreams: pool address is required', { value: pool });

    const params = new URLSearchParams();
    put(params, 'status', query.status);
    put(params, 'reward_jetton', addressArg(query.rewardJetton, 'rewardJetton'));

    const path = `/staking/pools/${encodeURIComponent(address)}/reward-streams`;
    return this.#get(withQuery(path, params), decodeStreamsPage, opts);
  }

  /**
   * One cached, coalesced, conditional GET.
   *
   * The shared request runs WITHOUT the caller's signal, and each caller
   * awaits it through `withSignal`. Threading the signal in would let
   * whichever component unmounted first cancel the answer every one of its
   * siblings is waiting for — the trap documented at
   * `withSignal` in `providers/dedupe.ts`.
   */
  async #get<T>(path: string, decode: (raw: unknown, endpoint: string) => T, opts: RequestOptions): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const cached = this.#read(url);
    if (cached && this.#clock.now() < cached.freshUntil) return cached.value as T;

    const shared = this.#inFlight.run(url, () => this.#fetchAndDecode(url, path, cached, decode));
    return withSignal(shared, opts.signal);
  }

  async #fetchAndDecode<T>(
    url: string,
    path: string,
    cached: CacheEntry | undefined,
    decode: (raw: unknown, endpoint: string) => T,
  ): Promise<T> {
    const headers = cached?.etag ? { 'If-None-Match': cached.etag } : undefined;
    const response = await this.#send(path, headers);

    if (response.status === 304) {
      // `cached` is captured before the request, so an LRU eviction in the
      // meantime cannot turn a valid 304 into a failure.
      if (!cached) {
        throw new ApiError(
          `${url} answered 304 Not Modified without a conditional request — an intermediary is caching incorrectly`,
          { status: 304, endpoint: url },
        );
      }
      this.#write(url, { ...cached, freshUntil: this.#freshUntil(response) });
      return cached.value as T;
    }

    if (!response.ok) throw this.#error(url, response);

    const value = decode(parse(url, response.body), url);
    this.#write(url, {
      etag: response.etag,
      value,
      freshUntil: this.#freshUntil(response),
    });
    return value;
  }

  /**
   * How long this response may be reused, in clock time.
   *
   * The server's `max-age` wins when it sent one, and it is deliberately
   * NOT the endpoint's full TTL — it is what is LEFT of the body's window
   * (the service sends `max_age = max(0, ttl - age)`), so
   * honouring it keeps this cache from stacking on top of the server's and
   * holding a body for up to twice as long as intended.
   *
   * Reading it also stops the two sides drifting: the endpoints do not
   * share one TTL (pools and reward-streams differ, and the streams window
   * is the shorter because `remainingRewards` decays continuously), and
   * either can be retuned server-side without a client release.
   *
   * {@link JVaultApiOptions.cacheTtlMs} is the fallback for a response with
   * no `Cache-Control`, and a caller-supplied value caps the server's —
   * asking for a shorter window must always be honoured.
   */
  #freshUntil(response: ConditionalResponse): number {
    const serverMs = response.maxAgeSeconds === null ? null : response.maxAgeSeconds * 1000;
    const ttl = serverMs === null ? this.#cacheTtlMs : Math.min(serverMs, this.#cacheTtlMs);
    return this.#clock.now() + ttl;
  }

  /**
   * `RawResponse` deliberately carries no headers, and `ETag` is the whole
   * point of a cross-origin read-only API exposing it. So the client is
   * built per request around a fetch wrapper that captures the header —
   * the shared limiter is passed in, which is what actually needs to
   * outlive one call.
   */
  async #send(path: string, headers: Record<string, string> | undefined): Promise<ConditionalResponse> {
    let etag: string | null = null;
    let maxAgeSeconds: number | null = null;
    const capture: FetchLike = async (url: string, init?: HttpRequestInit) => {
      const response: HttpResponse = await (this.#fetch ?? globalFetch())(url, init);
      etag = response.headers.get('etag');
      maxAgeSeconds = parseMaxAge(response.headers.get('cache-control'));
      return response;
    };

    const raw = await createHttpClient({
      baseUrl: this.baseUrl,
      fetch: capture,
      limiter: this.#limiter,
      retry: this.#retry,
      clock: this.#clock,
    }).request(path, headers ? { headers } : undefined);

    return { status: raw.status, ok: raw.ok, body: raw.body, etag, maxAgeSeconds };
  }

  /**
   * The server's own envelope wins the message when it sent one:
   * `{"error": {"code", "message", "field"}}` — the v1 error envelope.
   * `code` is the stable half of that contract, so it is preserved
   * verbatim in the message and, as an object, on `cause`.
   */
  #error(url: string, response: ConditionalResponse): ApiError {
    const body: unknown = tryParse(response.body);
    const envelope =
      typeof body === 'object' && body !== null
        ? (body as { error?: { code?: unknown; message?: unknown; field?: unknown } }).error
        : undefined;

    if (envelope && typeof envelope.code === 'string') {
      const detail = typeof envelope.message === 'string' ? envelope.message : 'no message';
      const field = typeof envelope.field === 'string' ? ` (field: ${envelope.field})` : '';
      return new ApiError(`${url} failed: ${envelope.code} — ${detail}${field}`, {
        status: response.status,
        endpoint: url,
        cause: envelope,
      });
    }
    return new ApiError(
      `${url} failed with HTTP ${String(response.status)}: ${clip(response.body)}`,
      { status: response.status, endpoint: url },
    );
  }

  /* ── cache ─────────────────────────────────────────────────────
   * Bounded LRU. Entries are kept past `freshUntil` on purpose: an
   * expired entry still holds an ETag, which turns the next fetch into a
   * 304 the server can answer without rebuilding the payload.
   */

  #read(url: string): CacheEntry | undefined {
    const entry = this.#cache.get(url);
    if (!entry) return undefined;
    this.#cache.delete(url);
    this.#cache.set(url, entry);
    return entry;
  }

  #write(url: string, entry: CacheEntry): void {
    this.#cache.delete(url);
    this.#cache.set(url, entry);
    while (this.#cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next();
      /* c8 ignore next */
      if (oldest.done) break;
      this.#cache.delete(oldest.value);
    }
  }
}

/** Convenience factory, for callers who would rather not write `new`. */
export function jvaultApi(options: JVaultApiOptions = {}): JVaultApi {
  return new JVaultApi(options);
}

/* ── helpers ───────────────────────────────────────────────────── */

function globalFetch(): FetchLike {
  const injected = (globalThis as { fetch?: FetchLike }).fetch;
  if (!injected) {
    throw new ValidationError(
      'No global `fetch`. Pass one explicitly (`{ fetch }`) — Node 18+, browsers, Workers ' +
        'and React Native all have one; older Node needs `undici` or `node-fetch`.',
    );
  }
  return injected;
}

/** Omits empty values entirely, so a default never lands in the cache key. */
function put(params: URLSearchParams, key: string, value: string | number | boolean | undefined): void {
  if (value === undefined || value === '') return;
  params.set(key, typeof value === 'boolean' ? String(Number(value)) : String(value));
}

function withQuery(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/**
 * Normalized client-side so that the four spellings of one address hit one
 * cache entry, and so a typo is a `ValidationError` naming the argument
 * rather than an opaque 400 after a round trip.
 */
function addressArg(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  try {
    return toFriendly(value);
  } catch (cause) {
    throw new ValidationError(`${name} is not a TON address`, { value, cause });
  }
}

function parse(url: string, body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch (cause) {
    throw new ApiError(`${url} returned unparseable JSON: ${clip(body)}`, {
      status: 200,
      endpoint: url,
      cause,
    });
  }
}

function tryParse(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function clip(body: string): string {
  return body.length > 200 ? `${body.slice(0, 197)}...` : body;
}
