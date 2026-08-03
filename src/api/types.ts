import type { FetchLike } from '../providers/http.js';
import type { RetryPolicy } from '../providers/types.js';
import type { PoolSummary, RewardStreamInfo } from '../domain/types.js';

/**
 * The JVault public API's client-facing surface: what you can ask for, and
 * what the envelope around the answer carries.
 *
 * The decoded payload types themselves live in `domain/types.ts` — they
 * are SDK vocabulary, not a transport detail, and `reconcile.ts` consumes
 * them alongside chain state.
 */

/** Production. Serves both jvault.xyz and, with the same shape, test.jvault.xyz. */
export const DEFAULT_API_BASE_URL = 'https://jvault.xyz/api/v1';

/**
 * How long a decoded response stays fresh.
 *
 * The directory is an indexer snapshot that refreshes on the order of a
 * minute, so 30 s costs a caller nothing in accuracy and removes the
 * duplicate fetches a list-then-detail navigation would otherwise make.
 * Anything a transaction depends on comes off the chain, not from here.
 */
export const DEFAULT_CACHE_TTL_MS = 30_000;

export interface JVaultApiOptions {
  /** Default {@link DEFAULT_API_BASE_URL}. A trailing slash is ignored. */
  baseUrl?: string;
  /**
   * Defaults to the global `fetch`. Pass one for Node <18, for a proxy,
   * or to add tracing — the SDK never reaches for a global it was given.
   */
  fetch?: FetchLike;
  /** Default {@link DEFAULT_CACHE_TTL_MS}. `0` disables the fresh window (ETags still apply). */
  cacheTtlMs?: number;
  retry?: Partial<RetryPolicy>;
  /** Injectable wall clock (ms since epoch), for deterministic tests. */
  now?: () => number;
}

/** Sort keys the API accepts. Anything else is a 400, never a silent default. */
export type PoolSort =
  | '-tvl'
  | 'tvl'
  | '-tvl_capped'
  | 'tvl_capped'
  | 'name'
  | '-name'
  | 'created_at'
  | '-created_at'
  | 'apr'
  | '-apr';

export interface PoolsQuery {
  /** Server-clamped to 1..250; default 100. */
  limit?: number;
  offset?: number;
  /** Default `-tvl`. */
  sort?: PoolSort;
  /** Pool name. Matched with `_` and ` ` interchangeable, case-insensitive. */
  name?: string;
  /** Filter to these pool addresses. The API accepts at most 25. */
  addresses?: readonly string[];
  /** Minter address of the staked jetton. */
  stakedJetton?: string;
  /** Minter address of a reward jetton the pool must distribute. */
  rewardJetton?: string;
  hasActiveRewards?: boolean;
  /** Include pools JVault does not list. Default `false`. */
  includeUnlisted?: boolean;
}

/**
 * `live` is exactly `active | scheduled` — everything not yet over, and
 * everything the endpoint has: a stream leaves it the moment
 * `end_time <= now`.
 *
 * There is deliberately no `finished` or `all`. The contract sweeps an
 * expired deposit out of storage only on *staker* code paths
 * (staking_pool/functions.fc:66), so which finished deposits a pool still
 * holds measures its recent traffic, not its reward history. The API
 * declines to publish that; a `getPool` read still sees such a deposit,
 * because the CHAIN list is what decides existence there — it simply
 * arrives with null timings.
 */
export type StreamStatusFilter = 'live' | 'active' | 'scheduled';

export interface StreamsQuery {
  /** Default `live`. */
  status?: StreamStatusFilter;
  /** Minter address; restricts the result to one reward token. */
  rewardJetton?: string;
}

/** One page of `GET /staking/pools`. */
export interface PoolsPage {
  pools: PoolSummary[];
  /**
   * The envelope's `count`. **Not assumed to equal `pools.length`** — to
   * decide whether to page again, compare `pools.length` against the
   * `limit` you asked for. `null` when the envelope omitted it.
   */
  count: number | null;
  /**
   * Every pool matching the query, before `limit`/`offset` — the only field
   * that says whether another page exists. `null` when the envelope omitted it.
   */
  total: number | null;
  limit: number | null;
  offset: number | null;
  /** Unix seconds the server built this response. `null` when omitted. */
  generatedAt: number | null;
}

/** The whole of `GET /staking/pools/{address}/reward-streams`. */
export interface StreamsPage {
  streams: RewardStreamInfo[];
  /**
   * The pool the envelope says these belong to. `null` when the envelope
   * carried no identifiable pool reference.
   */
  poolAddress: string | null;
  /** The status filter the server applied, echoed back. */
  status: string | null;
  count: number | null;
  generatedAt: number | null;
}
