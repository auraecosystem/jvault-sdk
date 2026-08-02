// One specifier for everything the core provides — see the note in
// context.ts and `jvault:share-core-entry` in tsup.config.ts.
import { ValidationError } from '../index.js';
import type {
  GetPoolOptions,
  PoolSummary,
  PoolView,
  PoolsQuery,
  Position,
  ReadOptions,
  ReferralResolution,
  ReferrerAccount,
} from '../index.js';
import { useJVault } from './context.js';
import { useAsync } from './use-async.js';
import type { AsyncState } from './use-async.js';

/**
 * The read hooks. Every one of them is the same three lines — resolve
 * the client, decide whether its arguments are known yet, hand a client
 * method to {@link useAsync} — and that uniformity is the point: there
 * is no fetching, decoding or arithmetic anywhere in this file, so a
 * React consumer and a plain-TypeScript consumer cannot get different
 * answers.
 *
 * **Every hook is disabled until its required arguments are known.**
 * `usePositions(pool, wallet)` with no connected wallet issues no
 * request at all; it reports `loading: false, data: undefined` and
 * starts the moment an address arrives. That is what lets a component
 * call its hooks unconditionally, which is the one rule React itself
 * imposes.
 */

/** Shared by every read hook. */
export interface UseReadOptions {
  /**
   * Run at all. Default `true`. Setting it `false` is the manual form of
   * what a missing argument does automatically.
   */
  enabled?: boolean;
  /**
   * Bypass the SDK's own caches for this read — the jetton metadata memo
   * and the directory's 30 s freshness window. See `ReadOptions.fresh`.
   */
  fresh?: boolean;
}

export interface UsePoolOptions extends UseReadOptions {
  /** See `GetPoolOptions.includeStreams`. Default `true`. */
  includeStreams?: boolean;
  /** See `GetPoolOptions.resolveRewardJettons`. Default `true`. */
  resolveRewardJettons?: boolean;
}

/** `{ signal, fresh }` for the client, built from a hook's options. */
function read(options: UseReadOptions, signal: AbortSignal): ReadOptions {
  return { signal, ...(options.fresh === undefined ? {} : { fresh: options.fresh }) };
}

/** Present enough to make a request with. */
function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/**
 * The argument, or a `ValidationError` naming it.
 *
 * Unreachable while the hook is disabled by the same condition — it is
 * here so the disabled rule is enforced rather than assumed, and so a
 * caller who passes `enabled: true` alongside a missing address gets a
 * sentence instead of a request for `EQ…undefined`.
 */
function demand<T>(value: T | null | undefined, name: string, hook: string): T {
  if (value === null || value === undefined) {
    throw new ValidationError(`${hook} needs \`${name}\`; it was ${String(value)}.`, { value });
  }
  return value;
}

/**
 * The pools JVault publishes. The one hook that needs the directory —
 * it throws a `ValidationError` in `apiBaseUrl: null` mode, exactly as
 * {@link JVault.getPools} does.
 *
 * `query` may be an object literal: dependencies are compared by value,
 * so `usePools({ limit: 10 })` does not refetch every render.
 *
 * The directory keeps a 30 s freshness window of its own, so a
 * `refresh()` inside it answers from memory. Pass `fresh: true` to make
 * every attempt revalidate — an ETag makes an unchanged answer a `304`,
 * so it is cheap.
 */
export function usePools(
  query: PoolsQuery = {},
  options: UseReadOptions = {},
): AsyncState<PoolSummary[]> {
  const client = useJVault();
  return useAsync(
    (signal) => client.getPools(query, read(options, signal)),
    [client, query, options.fresh],
    { enabled: options.enabled !== false },
  );
}

/**
 * One pool's full state: chain truth with the directory's metadata
 * layered on. Idle until `address` is known.
 */
export function usePool(
  address: string | undefined | null,
  options: UsePoolOptions = {},
): AsyncState<PoolView> {
  const client = useJVault();
  const enabled = options.enabled !== false && isSet(address);
  return useAsync(
    (signal) => {
      const pool = demand(address, 'address', 'usePool()');
      const poolOptions: GetPoolOptions = {
        ...read(options, signal),
        ...(options.includeStreams === undefined ? {} : { includeStreams: options.includeStreams }),
        ...(options.resolveRewardJettons === undefined
          ? {}
          : { resolveRewardJettons: options.resolveRewardJettons }),
      };
      return client.getPool(pool, poolOptions);
    },
    [client, address, options.fresh, options.includeStreams, options.resolveRewardJettons],
    { enabled },
  );
}

/**
 * Every position one staker holds in one pool — one entry per lock
 * period with on-chain state, and an empty array when they hold none.
 * Idle until both addresses are known.
 */
export function usePositions(
  pool: string | undefined | null,
  owner: string | undefined | null,
  options: UseReadOptions = {},
): AsyncState<Position[]> {
  const client = useJVault();
  const enabled = options.enabled !== false && isSet(pool) && isSet(owner);
  return useAsync(
    (signal) =>
      client.getPositions(
        demand(pool, 'pool', 'usePositions()'),
        demand(owner, 'owner', 'usePositions()'),
        read(options, signal),
      ),
    [client, pool, owner, options.fresh],
    { enabled },
  );
}

/**
 * One position, or `null` when the staker has none at this lock period —
 * which is the normal state for almost every (pool, period, staker)
 * triple, and is why `null` here is data rather than an error.
 */
export function usePosition(
  pool: string | undefined | null,
  owner: string | undefined | null,
  lockPeriodDays: number | undefined | null,
  options: UseReadOptions = {},
): AsyncState<Position | null> {
  const client = useJVault();
  const enabled =
    options.enabled !== false &&
    isSet(pool) &&
    isSet(owner) &&
    typeof lockPeriodDays === 'number' &&
    Number.isFinite(lockPeriodDays);
  return useAsync(
    (signal) =>
      client.getPosition(
        demand(pool, 'pool', 'usePosition()'),
        demand(owner, 'owner', 'usePosition()'),
        demand(lockPeriodDays, 'lockPeriodDays', 'usePosition()'),
        read(options, signal),
      ),
    [client, pool, owner, lockPeriodDays, options.fresh],
    { enabled },
  );
}

/**
 * Whether a `?ref=` code applies to this staker, in the website's own
 * order — `none`, `valid`, `invalid`, `self` or `locked`.
 *
 * Unlike the other read hooks this one runs even before a wallet
 * connects, because `resolve()` is defined for every combination of its
 * arguments and costs ZERO round trips when there is no code. Passing
 * `owner` as soon as it exists is still what you want: the `self` and
 * `locked` verdicts are unreachable without it, and the verdict is
 * recomputed when it arrives.
 *
 * `code` is a referrer's MAIN wallet address — your own, or one your app
 * read out of its own link format.
 */
export function useReferral(
  owner: string | undefined | null,
  code?: string | null,
  options: UseReadOptions = {},
): AsyncState<ReferralResolution> {
  const client = useJVault();
  return useAsync(
    (signal) =>
      client.referral.resolve({
        ...read(options, signal),
        ...(code === undefined ? {} : { code }),
        ...(owner === undefined ? {} : { owner }),
      }),
    [client, owner, code, options.fresh],
    { enabled: options.enabled !== false },
  );
}

/**
 * A referrer's own on-chain account: revenue share, invitee balances and
 * SETTLED unclaimed rewards per pool. One round trip; idle until `owner`
 * is known.
 *
 * `deployed: false` is the answer for a referrer who has never been
 * used — it is data, not an error.
 */
export function useReferrerAccount(
  owner: string | undefined | null,
  options: UseReadOptions = {},
): AsyncState<ReferrerAccount> {
  const client = useJVault();
  const enabled = options.enabled !== false && isSet(owner);
  return useAsync(
    (signal) =>
      client.referral.getAccount(
        demand(owner, 'owner', 'useReferrerAccount()'),
        read(options, signal),
      ),
    [client, owner, options.fresh],
    { enabled },
  );
}
