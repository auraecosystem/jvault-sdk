import { addrKey, toFriendly } from '../core/address.js';
import { ContractNotDeployedError } from '../core/errors.js';
import { resolveStakeWalletAddress } from '../chain/derive.js';
import { getJettonMaster, getJettonWalletAddress, readJettonMetadata, readJettonWalletData } from '../chain/jetton.js';
import type { JettonMetadataResult } from '../chain/jetton.js';
import { readPoolStorage } from '../chain/pool.js';
import type { PoolStorage } from '../chain/pool.js';
import { readStakeWallet } from '../chain/stake-wallet.js';
import type { StakeWalletState } from '../chain/stake-wallet.js';
import type { PoolsQuery } from '../api/types.js';
import { mergePool } from '../domain/reconcile.js';
import type {
  JettonInfo,
  JettonRef,
  LockPeriod,
  Pool,
  PoolDetail,
  PoolSummary,
  Position,
  RewardStream,
  RewardStreamInfo,
} from '../domain/types.js';
import { projectPendingRewards } from '../math/rewards.js';
import { splitUnstakeRequests } from '../math/unstake.js';
import { readThrough } from '../providers/cache.js';
import type { AccountState } from '../providers/types.js';
import type { ClientContext, ReadOptions } from './options.js';
import { requestOptions } from './options.js';

/**
 * The read layer: chain state first, the JVault directory second, and
 * never the other way round.
 *
 * Two properties of this file are worth more than everything else in it.
 *
 * **The RPC budget.** `getPositions` costs `1 + 1 + K` round trips for a
 * pool with N lock periods and a user holding K of them, not `1 + N`:
 * one pool read yields every period's `minter_address` AND the
 * `stake_wallet_code`, the N addresses are then derived OFFLINE, and one
 * batched `getAccountStates` says which of them exist. On toncenter's
 * keyless 1 rps the naive version is thirteen seconds and a 429 on a
 * six-period pool. `reads.test.ts` asserts the budget against real HTTP
 * counts so it cannot regress quietly.
 *
 * **What is NOT resolved.** `Position.pendingRewards[].jetton` is filled
 * only from the client's jetton memo — never by a fetch — because
 * labelling a reward token costs a round trip per token and a position
 * read must not pay for display. `getPool` seeds that memo with every
 * label it saw, from the CHAIN and from the DIRECTORY alike, so on a
 * client that has read the pool the join is already done; on one that
 * has not, the honest answer is `null` and the caller joins to
 * `PoolDetail.rewardStreams` on the same `poolJettonWallet` key.
 */

/**
 * TEP-64 fixes the default at 9 when a jetton's metadata omits
 * `decimals`. It is substituted ONLY here, for a token that declared
 * nothing at all — never over a value the token or the directory
 * published. (`#fetchMetadata` in `providers/toncenter.ts` applies the same default to
 * the indexed path.)
 */
const TEP64_DEFAULT_DECIMALS = 9;

/** Jetton metadata is editable on-chain, so the memo has a TTL. */
const JETTON_MEMO_TTL_MS = 6 * 60 * 60 * 1000;

/* ============================================================
 * Directory
 * ============================================================ */

export async function getPools(
  ctx: ClientContext,
  query: PoolsQuery = {},
  options: ReadOptions = {},
): Promise<PoolSummary[]> {
  const page = await ctx.api(options.fresh).getPools(query, options.signal ? { signal: options.signal } : {});
  return page.pools;
}

/* ============================================================
 * Pools
 * ============================================================ */

/**
 * A pool, under both of the names the codebase uses for its staked
 * token. `stakedJetton` is the domain's name; `lockJetton` is the
 * contract's (`storage::lock_wallet_address`). Same object, two stable
 * spellings — pick whichever reads better at your call site.
 */
export interface PoolView extends PoolDetail {
  readonly lockJetton: JettonRef;
}

export interface GetPoolOptions extends ReadOptions {
  /**
   * Fetch `GET /staking/pools/{address}/reward-streams` as well, which
   * is the only source of a stream's ORIGINAL start time — the contract
   * overwrites its own copy on every sweep
   * (staking_pool/functions.fc:63-73). Default `true`; `false` saves one
   * HTTP request and leaves every `originalStartTime` / `totalRewards`
   * at `null`.
   */
  includeStreams?: boolean;
  /**
   * Label reward tokens the directory did not cover by reading them off
   * the chain. Default `true`.
   *
   * Each one costs a `get_wallet_data` to invert wallet -> minter (cached
   * forever) plus a metadata lookup (cached with a TTL), so a pool the
   * directory already describes costs nothing extra and a chain-only
   * read of a seven-token pool costs fourteen round trips — once. Set
   * `false` when rendering a list, where a `null`
   * `RewardStream.jetton` is cheaper than fourteen requests per card.
   */
  resolveRewardJettons?: boolean;
}

export async function getPool(
  ctx: ClientContext,
  address: string,
  options: GetPoolOptions = {},
): Promise<PoolView> {
  const pool = toFriendly(address);
  const [storage, directory] = await Promise.all([
    readPoolStorage(ctx.provider, pool, requestOptions(options)),
    loadDirectory(ctx, pool, options),
  ]);
  const detail = await toPoolDetail(ctx, storage, directory, options);
  return { ...detail, lockJetton: detail.stakedJetton };
}

export async function getLockPeriods(
  ctx: ClientContext,
  address: string,
  options: ReadOptions = {},
): Promise<LockPeriod[]> {
  return (await readPoolStorage(ctx.provider, address, requestOptions(options))).lockPeriods;
}

/** Chain state only — what the actions build their messages from. */
export async function readPool(
  ctx: ClientContext,
  address: string,
  options: ReadOptions = {},
): Promise<PoolStorage> {
  return readPoolStorage(ctx.provider, address, requestOptions(options));
}

interface Directory {
  pool: PoolSummary | null;
  streams: RewardStreamInfo[];
}

/**
 * The directory's view of one pool.
 *
 * A directory failure DEGRADES to `null` rather than propagating: the
 * chain read is complete and money-safe without it, and failing a pool
 * read because a name and a logo could not be fetched would make the
 * SDK less available than the chain it reads. Call `JVaultApi` directly
 * when you need the failure surfaced.
 */
async function loadDirectory(
  ctx: ClientContext,
  pool: string,
  options: GetPoolOptions,
): Promise<Directory> {
  if (!ctx.hasApi) return { pool: null, streams: [] };
  const api = ctx.api(options.fresh);
  const request = options.signal ? { signal: options.signal } : {};

  const [page, streams] = await Promise.all([
    api.getPools({ addresses: [pool], includeUnlisted: true, limit: 1 }, request).catch(() => null),
    options.includeStreams === false
      ? Promise.resolve(null)
      : // The endpoint's `live` default is also its maximum: it does not
        // serve a deposit that has finished but has not been swept out of
        // pool storage yet (staking_pool/functions.fc:66-68), because
        // which of those a pool still holds tracks its recent traffic.
        // Such a deposit is still on chain and still owes its final
        // slice, so it survives here on the chain list alone — see
        // `mergeRewardStreams`, which dates a row it was not given as
        // null rather than dropping it.
        api.getRewardStreams(pool, {}, request).catch(() => null),
  ]);

  return {
    pool: page?.pools.find((entry) => addrKey(entry.address) === addrKey(pool)) ?? null,
    streams: streams?.streams ?? [],
  };
}

async function toPoolDetail(
  ctx: ClientContext,
  storage: PoolStorage,
  directory: Directory,
  options: GetPoolOptions,
): Promise<PoolDetail> {
  const [stakedJetton, rewardStreams] = await Promise.all([
    resolveStakedJetton(ctx, storage, directory.pool?.stakedJetton ?? null, options),
    resolveStreamJettons(ctx, storage, directory, options),
  ]);

  const chainPool: Pool = {
    address: storage.address,
    poolId: storage.poolId,
    inited: storage.inited,
    adminAddress: storage.adminAddress,
    creatorAddress: storage.creatorAddress,
    lockWalletAddress: storage.lockWalletAddress,
    stakedJetton,
    tvl: storage.tvl,
    tvlWithMultipliers: storage.tvlWithMultipliers,
    minDeposit: storage.minDeposit,
    maxDeposit: storage.maxDeposit,
    unstakeFeeNano: storage.unstakeFeeNano,
    collectedCommissions: storage.collectedCommissions,
    rewardsCommissionBps: storage.rewardsCommissionBps,
    version: storage.version,
    lockPeriods: storage.lockPeriods,
    rewardStreams,
    whitelistEnabled: storage.whitelist !== null,
  };

  // `mergePool` lets the directory win every DISPLAY field, which is
  // right — except when the two disagree about which token this even is.
  // `resolveStakedJetton` already refused to take metadata from a
  // mismatched master; this keeps the merge from putting it back.
  const apiPool = agreesOnStakedJetton(directory.pool, stakedJetton)
    ? directory.pool
    : withUnknownStakedJetton(directory.pool, stakedJetton.address);

  return mergePool(chainPool, apiPool, directory.streams);
}

function agreesOnStakedJetton(api: PoolSummary | null, chain: JettonRef): boolean {
  return api === null || addrKey(api.stakedJetton.address) === addrKey(chain.address);
}

function withUnknownStakedJetton(api: PoolSummary | null, master: string): PoolSummary | null {
  if (api === null) return null;
  return {
    ...api,
    stakedJetton: { address: master, symbol: null, name: null, decimals: null, image: null },
  };
}

/**
 * The staked jetton's MASTER always comes off the chain, never from the
 * directory.
 *
 * It is not metadata: `stake()` derives the staker's own jetton wallet
 * from it, so a wrong master builds a transfer out of the wrong token's
 * wallet. `getJettonMaster` reads it from the pool's `lock_wallet_address`
 * and caches it forever — the projection is written once from the
 * wallet's state init and no TEP-74 op changes it.
 *
 * Only the DISPLAY fields (and `decimals`, when the chain could not
 * produce one) come from the directory, and only when it agrees with the
 * chain about which token this is.
 */
async function resolveStakedJetton(
  ctx: ClientContext,
  storage: PoolStorage,
  api: JettonInfo | null,
  options: ReadOptions,
): Promise<JettonRef> {
  const master = await getJettonMaster(ctx.provider, storage.lockWalletAddress, {
    ...requestOptions(options),
    cache: ctx.cache,
  });
  const trusted = api && addrKey(api.address) === addrKey(master) ? api : null;

  // The directory already knows the scale, so skip the metadata read.
  // Everything the merge would take from the chain here is display text.
  if (trusted?.decimals != null && !options.fresh) {
    return jettonRef(master, trusted.decimals, trusted);
  }

  const chain = await memoizedJetton(ctx, master, options);
  return {
    ...chain,
    ...(trusted?.symbol ? { symbol: trusted.symbol } : {}),
    ...(trusted?.name ? { name: trusted.name } : {}),
    ...(trusted?.image ? { image: trusted.image } : {}),
  };
}

/**
 * Reward-stream jettons, resolved only where the directory could not.
 *
 * Each unresolved stream costs one `get_wallet_data` (cached forever)
 * plus one metadata lookup (cached with a TTL), so a seven-token pool
 * that the directory covers costs nothing and one it does not covers
 * fourteen round trips — once, on the first cold read.
 *
 * `mergeRewardStreams` layers the directory on top afterwards, so a
 * stream left `null` here is not lost; it just has no chain-side answer
 * to merge with.
 */
async function resolveStreamJettons(
  ctx: ClientContext,
  storage: PoolStorage,
  directory: Directory,
  options: GetPoolOptions,
): Promise<RewardStream[]> {
  // Seeded FIRST, and unconditionally: a position read cannot fetch, so
  // whichever side of this function labelled a token is the only chance
  // the memo gets. This runs even under `resolveRewardJettons: false`,
  // where the directory is the sole source of a label.
  const known = await rememberDirectoryJettons(ctx, directory);

  if (options.resolveRewardJettons === false) {
    return storage.rewardStreams.map((stream) => ({ ...stream }));
  }

  const resolved = await Promise.all(
    storage.rewardStreams.map(async (stream): Promise<JettonRef | null> => {
      if (known.has(addrKey(stream.poolJettonWallet))) return null;
      try {
        const jetton = await resolveJettonForWallet(ctx, stream.poolJettonWallet, options);
        await rememberJettonForWallet(ctx, stream.poolJettonWallet, jetton);
        return jetton;
      } catch {
        // A reward token whose master or metadata is unreadable costs
        // its own label, never the whole pool read.
        return null;
      }
    }),
  );

  return storage.rewardStreams.map((stream, index) => ({
    ...stream,
    jetton: resolved[index] ?? null,
  }));
}

/**
 * Write every reward jetton the directory described into the wallet ->
 * jetton memo, and report which pool wallets it covered.
 *
 * This is the fix for a reward row rendering as
 * "178306615694 base units of EQBHNDC…": the directory publishes the
 * pool's own jetton wallet ALONGSIDE the minter and its decimals
 * (`RewardJettonInfo.poolWallet`), which is exactly the join a position
 * read needs and cannot afford to make itself. Without this, labels only
 * ever existed in chain-only mode — the one configuration where nothing
 * short-circuits the on-chain resolution — so shipping the public API
 * would have silently unlabelled every reward.
 *
 * `poolWallet: null` rows are skipped on purpose. That null is the
 * backend refusing to guess when its wallet -> minter inversion was
 * ambiguous, and an ambiguous join is the one
 * case that could attach the WRONG token's name to a balance.
 *
 * The memo lives under its own key rather than seeding
 * `jv:chain:jw-master:`, and that separation is deliberate: the
 * wallet -> master mapping is what `stake()` builds a jetton transfer
 * out of, so it stays chain-only even for a pool whose staked jetton is
 * also one of its reward jettons (the two wallets are then the SAME
 * address).
 */
async function rememberDirectoryJettons(
  ctx: ClientContext,
  directory: Directory,
): Promise<Set<string>> {
  const known = new Set<string>();
  const rows = [
    ...(directory.pool?.rewardJettons ?? []),
    ...directory.streams.map((row) => row.rewardJetton),
  ];

  for (const entry of rows) {
    if (!entry.poolWallet || entry.decimals === null) continue;
    const key = addrKey(entry.poolWallet);
    if (known.has(key)) continue;
    known.add(key);
    await rememberJettonForWallet(
      ctx,
      entry.poolWallet,
      jettonRef(entry.address, entry.decimals, entry),
    );
  }
  return known;
}

/* ============================================================
 * Jettons
 * ============================================================ */

export async function getJetton(
  ctx: ClientContext,
  master: string,
  options: ReadOptions = {},
): Promise<JettonRef> {
  return memoizedJetton(ctx, toFriendly(master), options);
}

/**
 * A holder's balance of one jetton.
 *
 * `0n` when the holder's jetton wallet has never been deployed, which is
 * what "never held this token" looks like on chain and is not a failure.
 */
export async function getJettonBalance(
  ctx: ClientContext,
  master: string,
  owner: string,
  options: ReadOptions = {},
): Promise<bigint> {
  const wallet = await getJettonWalletAddress(ctx.provider, master, owner, requestOptions(options));
  try {
    return (await readJettonWalletData(ctx.provider, wallet, requestOptions(options))).balance;
  } catch (error) {
    if (error instanceof ContractNotDeployedError) return 0n;
    throw error;
  }
}

export async function getTonBalance(
  ctx: ClientContext,
  owner: string,
  options: ReadOptions = {},
): Promise<bigint> {
  return (await ctx.provider.getAccountState(toFriendly(owner), requestOptions(options))).balanceNano;
}

/** The MASTER a pool's reward-jetton wallet belongs to. Cached forever. */
export async function jettonMasterOf(
  ctx: ClientContext,
  wallet: string,
  options: ReadOptions = {},
): Promise<string> {
  return getJettonMaster(ctx.provider, wallet, { ...requestOptions(options), cache: ctx.cache });
}

async function resolveJettonForWallet(
  ctx: ClientContext,
  wallet: string,
  options: ReadOptions,
): Promise<JettonRef> {
  return memoizedJetton(ctx, await jettonMasterOf(ctx, wallet, options), options);
}

function jettonRef(
  address: string,
  decimals: number,
  display: { symbol?: string | null; name?: string | null; image?: string | null },
): JettonRef {
  return {
    address,
    decimals,
    ...(display.symbol ? { symbol: display.symbol } : {}),
    ...(display.name ? { name: display.name } : {}),
    ...(display.image ? { image: display.image } : {}),
  };
}

function isJettonRef(value: unknown): value is JettonRef {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as JettonRef;
  return typeof candidate.address === 'string' && typeof candidate.decimals === 'number';
}

async function memoizedJetton(
  ctx: ClientContext,
  master: string,
  options: ReadOptions,
): Promise<JettonRef> {
  const key = `jv:client:jetton:${addrKey(master)}`;
  const load = async (): Promise<JettonRef> =>
    fromMetadata(await readJettonMetadata(ctx.provider, master, requestOptions(options)));

  if (options.fresh) {
    const value = await load();
    await ctx.cache.set(key, value, JETTON_MEMO_TTL_MS).catch(() => undefined);
    return value;
  }
  return readThrough(ctx.cache, key, isJettonRef, load, JETTON_MEMO_TTL_MS);
}

function fromMetadata(meta: JettonMetadataResult): JettonRef {
  return jettonRef(meta.address, meta.decimals ?? TEP64_DEFAULT_DECIMALS, meta);
}

/** `pool jetton wallet -> the reward token it holds`, as `getPool` learnt it. */
function rewardJettonKey(wallet: string): string {
  return `jv:client:reward-jetton:${addrKey(wallet)}`;
}

/**
 * Record that `wallet` — a POOL's jetton wallet — holds `jetton`.
 *
 * Best-effort by design: a cache that refuses the write costs a label,
 * never a read, so the failure is swallowed rather than propagated into
 * a `getPool` that otherwise succeeded.
 */
async function rememberJettonForWallet(
  ctx: ClientContext,
  wallet: string,
  jetton: JettonRef,
): Promise<void> {
  await ctx.cache.set(rewardJettonKey(wallet), jetton, JETTON_MEMO_TTL_MS).catch(() => undefined);
}

/**
 * The memo, read-only. Returns whatever a previous `getPool` already
 * resolved — from the chain or from the directory — and never issues a
 * request, so a position read can label its rewards for free or honestly
 * report `null`.
 *
 * The fallback path reassembles the answer from two OTHER modules' keys:
 * `chain/jetton.ts::getJettonMaster`'s wallet -> master memo and this
 * module's master -> metadata memo. Reading them is deliberate coupling
 * with a safe failure mode — if either key ever changes, this silently
 * answers `null` and a reward row loses its label; it cannot produce a
 * WRONG one.
 */
export async function peekJettonForWallet(
  ctx: ClientContext,
  wallet: string,
): Promise<JettonRef | null> {
  try {
    const direct: unknown = await ctx.cache.get(rewardJettonKey(wallet));
    if (isJettonRef(direct)) return direct;

    const master: unknown = await ctx.cache.get(`jv:chain:jw-master:${addrKey(wallet)}`);
    if (typeof master !== 'string' || master.length === 0) return null;
    const jetton: unknown = await ctx.cache.get(`jv:client:jetton:${addrKey(master)}`);
    return isJettonRef(jetton) ? jetton : null;
  } catch {
    return null;
  }
}

/* ============================================================
 * Positions
 * ============================================================ */

export async function getPositions(
  ctx: ClientContext,
  pool: string,
  owner: string,
  options: ReadOptions = {},
): Promise<Position[]> {
  const storage = await readPool(ctx, pool, options);
  const staker = toFriendly(owner);

  // Derived offline from data the ONE pool read already returned:
  // `stake_wallet_code` (slot 4) plus every period's `minter_address`.
  // `resolveStakeWalletAddress` also applies the contract's own two
  // `addr_none` conditions — whitelist and unknown period — so a period
  // this pool would never accept from this owner is dropped here rather
  // than probed.
  const candidates: { period: LockPeriod; address: string }[] = [];
  for (const period of storage.lockPeriods) {
    const address = resolveStakeWalletAddress(storage, staker, period.seconds);
    if (address) candidates.push({ period, address });
  }
  if (candidates.length === 0) return [];

  const states = await accountStates(
    ctx,
    candidates.map((candidate) => candidate.address),
    options,
  );

  // Only `active` accounts have code to run a get method. `uninit`,
  // `nonexist` and `frozen` all mean "no position here", which is the
  // overwhelmingly common case and not a failure.
  const live = candidates.filter((_, index) => states[index]?.status === 'active');
  if (live.length === 0) return [];

  const settled = await Promise.allSettled(
    live.map((candidate) => readStakeWallet(ctx.provider, candidate.address, requestOptions(options))),
  );

  const positions: Position[] = [];
  let firstFailure: unknown;
  for (const [index, outcome] of settled.entries()) {
    const candidate = live[index];
    /* c8 ignore next */
    if (!candidate) continue;
    if (outcome.status === 'rejected') {
      firstFailure ??= outcome.reason;
      continue;
    }
    if (!outcome.value) continue;
    positions.push(await toPosition(ctx, storage, candidate.period, candidate.address, staker, outcome.value));
  }

  // One flaky read must not blank the rest — but every read failing is
  // an outage, and returning "you have no positions" during one is how a
  // UI tells a staker their money is gone.
  //
  // Rethrown VERBATIM: the reason is already one of the SDK's error
  // classes and callers branch on it, so wrapping it would trade a
  // `RateLimitError` for a generic failure.
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  if (positions.length === 0 && firstFailure !== undefined) throw firstFailure;
  return positions;
}

/**
 * One position, or `null` when the staker has none at this lock period.
 *
 * `null` means one of three ordinary states — the pool offers no such
 * lock period, the pool's whitelist excludes this owner, or (the
 * overwhelmingly common one) the StakeWallet has no code because they
 * have never staked here. It is never an error signal: anything else — a
 * malformed stack, a network failure, a non-zero exit code — propagates.
 */
export async function getPosition(
  ctx: ClientContext,
  pool: string,
  owner: string,
  lockPeriodDays: number,
  options: ReadOptions = {},
): Promise<Position | null> {
  const storage = await readPool(ctx, pool, options);
  const period = findPeriod(storage.lockPeriods, lockPeriodDays);
  if (!period) return null;

  const staker = toFriendly(owner);
  const address = resolveStakeWalletAddress(storage, staker, period.seconds);
  if (!address) return null;

  const wallet = await readStakeWallet(ctx.provider, address, requestOptions(options));
  if (!wallet) return null;
  return toPosition(ctx, storage, period, address, staker, wallet);
}

export function findPeriod(
  periods: readonly LockPeriod[],
  lockPeriodDays: number,
): LockPeriod | undefined {
  return periods.find((period) => period.days === lockPeriodDays);
}

/** Ask for N account states in ONE round trip when the provider can. */
async function accountStates(
  ctx: ClientContext,
  addresses: string[],
  options: ReadOptions,
): Promise<AccountState[]> {
  const request = requestOptions(options);
  // Optional fast path: a minimal provider over a private liteserver is
  // allowed not to have it, and degrades to one request per address
  // rather than failing.
  if (ctx.provider.getAccountStates) {
    return ctx.provider.getAccountStates(addresses, request);
  }
  return Promise.all(addresses.map((address) => ctx.provider.getAccountState(address, request)));
}

async function toPosition(
  ctx: ClientContext,
  storage: PoolStorage,
  period: LockPeriod,
  stakeWalletAddress: string,
  owner: string,
  wallet: StakeWalletState,
): Promise<Position> {
  const nowSec = ctx.nowSec();

  const { matured, maturing } = splitUnstakeRequests({
    requests: wallet.unstakeRequests,
    totalRequested: wallet.totalRequested,
    lockPeriodSeconds: wallet.lockPeriodSeconds,
    nowSec,
  });

  // Labels come free from the memo when a `getPool` already ran; nothing
  // here is allowed to fetch.
  const streams: RewardStream[] = await Promise.all(
    storage.rewardStreams.map(async (stream) => ({
      ...stream,
      jetton: stream.jetton ?? (await peekJettonForWallet(ctx, stream.poolJettonWallet)),
    })),
  );

  const checkpoints = new Map(
    wallet.rewards.map((checkpoint) => [
      addrKey(checkpoint.poolJettonWallet),
      { lastDistributed: checkpoint.lastDistributed, unclaimed: checkpoint.unclaimed },
    ]),
  );

  return {
    poolAddress: storage.address,
    ownerAddress: owner,
    stakeWalletAddress,
    lockPeriod: period,
    staked: wallet.staked,
    requested: wallet.totalRequested,
    // The two storage slots ADD: nothing on chain holds the sum, and
    // without it the only "how much is mine" field a caller can reach is
    // `jetton_balance`, which reads 0 for anyone who queued their whole
    // position.
    total: wallet.staked + wallet.totalRequested,
    matured,
    maturing,
    // `jetton_balance` and `total_requested_jettons` are DISJOINT
    // buckets: an unstake request moves the amount out of the first and
    // into the second (stake_wallet/main.fc:194-195), a cancel moves it
    // back (:285-286), and a withdrawal takes from whichever bucket it
    // came from (:260-261). The free balance is therefore `staked`
    // itself — subtracting `requested` from it would double-count every
    // pending request and hide the whole free balance of any staker who
    // has queued most of their position.
    available: wallet.staked,
    unstakeRequests: wallet.unstakeRequests,
    pendingRewards: projectPendingRewards({
      streams,
      checkpoints,
      tvlWithMultipliers: storage.tvlWithMultipliers,
      balance: wallet.staked,
      rewardMultiplierPerMille: period.rewardMultiplierPerMille,
      nowSec,
      keyOf: addrKey,
    }),
    isActive: wallet.isActive,
    // An un-credited StakeWallet leaves both of these unset — the chain
    // returns TVM Nulls that `readStakeWallet` normalizes to zeros
    // (stake_wallet/storage.fc:43-50). Those zeros mean "unknown", not
    // "free". The pool's own values are what the next credit will write
    // into it, so they are what an instant-unstake quote must charge
    // against.
    unstakeCommissionBps: wallet.configured
      ? wallet.unstakeCommissionBps
      : period.unstakeCommissionBps,
    unstakeFeeNano: wallet.configured ? wallet.unstakeFeeNano : storage.unstakeFeeNano,
  };
}
