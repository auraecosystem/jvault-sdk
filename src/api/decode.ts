import { toFriendly } from '../core/address.js';
import { ApiError } from '../core/errors.js';
import { SECONDS_PER_DAY } from '../core/constants.js';
import type {
  JettonInfo,
  LockPeriodInfo,
  PoolIndicative,
  PoolRewardJetton,
  PoolSummary,
  RewardJettonInfo,
  RewardStreamInfo,
  RewardStreamStatus,
  StreamIndicative,
} from '../domain/types.js';
import type { PoolsPage, StreamsPage } from './types.js';

/**
 * Wire -> domain, strictly.
 *
 * The whole file exists to make one class of bug impossible: a malformed
 * amount silently becoming a number. `BigInt("")` is `0n`, `Number("1e18")`
 * is a float, and `parseInt("1.5")` is `1` — every one of those turns a
 * server-side glitch into a wrong balance rendered with total confidence.
 * So every scalar is checked against the exact shape the serializer
 * documents, and anything else throws with the **JSON path** of the field
 * that failed, in wire spelling, so the report is actionable against the
 * response you can curl.
 *
 * Two asymmetries are deliberate:
 *
 *  - **Payload objects are strict.** A missing key in a pool or a stream is
 *    an error, not a `null`: the v1 wire contract makes
 *    "never key-omitted" part of the contract, so an absent key means the
 *    serializer changed underneath us and guessing would hide it.
 *  - **Envelope fields are lenient.** `count`, `limit`, `offset`,
 *    `generated_at` and the streams envelope's pool reference are metadata;
 *    a client that hard-fails on their absence cannot survive a harmless
 *    server-side addition. They decode to `null` when missing.
 *
 * Unknown extra fields are ignored everywhere. That is what makes the API
 * extensible without a coordinated SDK release.
 */

/** Thrown internally so every reader can stay a two-argument function. */
class WireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WireError';
  }
}

function preview(value: string): string {
  return value.length > 60 ? `${value.slice(0, 57)}...` : value;
}

function describe(value: unknown): string {
  if (value === undefined) return 'nothing (key absent)';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(preview(value));
  if (Array.isArray(value)) return `an array of ${String(value.length)}`;
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return typeof value;
}

function fail(path: string, expected: string, value: unknown): never {
  throw new WireError(`${path}: expected ${expected}, got ${describe(value)}`);
}

/* ── scalars ───────────────────────────────────────────────────── */

function obj(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'an object', value);
  }
  return value as Record<string, unknown>;
}

function arr(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'an array', value);
  return value;
}

function str(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(path, 'a non-empty string', value);
  return value;
}

/** `null` for both JSON null and an empty string — the API emits `null` for "unknown". */
function optStr(value: unknown, path: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') fail(path, 'a string or null', value);
  return value.length > 0 ? value : null;
}

function int(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(path, 'an integer', value);
  return value;
}

function optInt(value: unknown, path: string): number | null {
  return value === null ? null : int(value, path);
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'a boolean', value);
  return value;
}

/** A float. Only ever valid inside an `indicative` block. */
function float(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'a finite number', value);
  return value;
}

function optFloat(value: unknown, path: string): number | null {
  return value === null ? null : float(value, path);
}

/**
 * Base units, as the decimal string the API publishes them as.
 *
 * The regex is the whole point. `"1e18"`, `"1.5"`, `"-1"`, `""` and a JSON
 * number all parse as *something* under a looser rule, and every one of
 * those somethings is a wrong balance.
 */
const BASE_UNITS = /^\d+$/;

function amount(value: unknown, path: string): bigint {
  if (typeof value !== 'string' || !BASE_UNITS.test(value)) {
    fail(path, 'a decimal string of base units', value);
  }
  return BigInt(value);
}

/** `null` means UNLIMITED or UNKNOWN, depending on the field. Never `0n`. */
function optAmount(value: unknown, path: string): bigint | null {
  return value === null ? null : amount(value, path);
}

function address(value: unknown, path: string): string {
  const raw = str(value, path);
  try {
    return toFriendly(raw);
  } catch {
    fail(path, 'a TON address', value);
  }
}

function optAddress(value: unknown, path: string): string | null {
  return value === null ? null : address(value, path);
}

/**
 * An envelope timestamp. Unix seconds is the documented convention, but an
 * ISO-8601 string is what a server most easily produces, so both are
 * accepted rather than making the SDK fail on a cosmetic difference in a
 * field nothing depends on.
 */
function looseTime(value: unknown, path: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return int(value, path);
  if (typeof value === 'string') {
    if (BASE_UNITS.test(value)) return Number(value);
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  fail(path, 'unix seconds or an ISO-8601 timestamp', value);
}

function looseInt(value: unknown, path: string): number | null {
  return value === undefined ? null : optInt(value, path);
}

/* ── payload objects ───────────────────────────────────────────── */

function jetton(value: unknown, path: string): JettonInfo {
  const raw = obj(value, path);
  return {
    address: address(raw.minter_address, `${path}.minter_address`),
    symbol: optStr(raw.symbol, `${path}.symbol`),
    name: optStr(raw.name, `${path}.name`),
    decimals: optInt(raw.decimals, `${path}.decimals`),
    image: optStr(raw.image_url, `${path}.image_url`),
  };
}

function rewardJetton(value: unknown, path: string): RewardJettonInfo {
  const raw = obj(value, path);
  return {
    ...jetton(value, path),
    poolWallet: optAddress(raw.pool_reward_wallet, `${path}.pool_reward_wallet`),
  };
}

function poolRewardJetton(value: unknown, path: string): PoolRewardJetton {
  const raw = obj(value, path);
  return {
    ...rewardJetton(value, path),
    activeStreams: int(raw.active_streams, `${path}.active_streams`),
    liveStreams: int(raw.live_streams, `${path}.live_streams`),
    dailyDistribution: amount(raw.daily_distribution, `${path}.daily_distribution`),
  };
}

function lockPeriod(value: unknown, path: string): LockPeriodInfo {
  const raw = obj(value, path);
  const seconds = int(raw.lock_period, `${path}.lock_period`);
  return {
    seconds,
    days: seconds / SECONDS_PER_DAY,
    rewardMultiplierPerMille: int(raw.reward_multiplier_x1000, `${path}.reward_multiplier_x1000`),
    depositCommissionBps: int(raw.deposit_commission_bp, `${path}.deposit_commission_bp`),
    instantUnstakeCommissionBps: int(
      raw.instant_unstake_commission_bp,
      `${path}.instant_unstake_commission_bp`,
    ),
    stJettonMinter: address(raw.st_jetton_minter, `${path}.st_jetton_minter`),
    tvl: amount(raw.tvl, `${path}.tvl`),
    tvlLimit: optAmount(raw.tvl_limit, `${path}.tvl_limit`),
    tvlAvailable: optAmount(raw.tvl_available, `${path}.tvl_available`),
  };
}

function aprByPeriod(value: unknown, path: string): Map<number, number> | null {
  if (value === null) return null;
  const raw = obj(value, path);
  const byPeriod = new Map<number, number>();
  for (const [key, bps] of Object.entries(raw)) {
    // Keys are the lock period in SECONDS, stringified by JSON.
    if (!BASE_UNITS.test(key)) fail(`${path}["${key}"]`, 'a lock period in seconds as the key', key);
    byPeriod.set(Number(key), int(bps, `${path}["${key}"]`));
  }
  return byPeriod;
}

function poolIndicative(value: unknown, path: string): PoolIndicative | null {
  if (value === null) return null;
  const raw = obj(value, path);
  return {
    asOf: int(raw.as_of, `${path}.as_of`),
    pricesAsOf: int(raw.prices_as_of, `${path}.prices_as_of`),
    stakedJettonPriceTon: float(raw.staked_jetton_price_ton, `${path}.staked_jetton_price_ton`),
    tonPriceUsd: optFloat(raw.ton_price_usd, `${path}.ton_price_usd`),
    tvlTon: float(raw.tvl_ton, `${path}.tvl_ton`),
    tvlUsd: optFloat(raw.tvl_usd, `${path}.tvl_usd`),
    dailyDistributionTon: float(raw.daily_distribution_ton, `${path}.daily_distribution_ton`),
    baseAprBps: optInt(raw.base_apr_bp, `${path}.base_apr_bp`),
    aprBpsByLockPeriodSeconds: aprByPeriod(
      raw.apr_bp_by_lock_period,
      `${path}.apr_bp_by_lock_period`,
    ),
  };
}

function pool(value: unknown, path: string): PoolSummary {
  const raw = obj(value, path);
  return {
    address: address(raw.address, `${path}.address`),
    name: str(raw.name, `${path}.name`),
    poolId: int(raw.pool_id, `${path}.pool_id`),
    factoryAddress: address(raw.factory_address, `${path}.factory_address`),
    url: str(raw.url, `${path}.url`),
    image: optStr(raw.image_url, `${path}.image_url`),
    creatorAddress: address(raw.creator_address, `${path}.creator_address`),
    indexedAt: optInt(raw.indexed_at, `${path}.indexed_at`),
    contractVersion: int(raw.contract_version, `${path}.contract_version`),
    isInited: bool(raw.is_inited, `${path}.is_inited`),
    isListed: bool(raw.is_listed, `${path}.is_listed`),
    isFeatured: bool(raw.is_featured, `${path}.is_featured`),
    hasActiveRewards: bool(raw.has_active_rewards, `${path}.has_active_rewards`),
    hasWhitelist: bool(raw.has_whitelist, `${path}.has_whitelist`),
    chainStateAsOf: optInt(raw.chain_state_as_of, `${path}.chain_state_as_of`),
    stakedJetton: jetton(raw.staked_jetton, `${path}.staked_jetton`),
    minDeposit: amount(raw.min_deposit, `${path}.min_deposit`),
    maxDeposit: optAmount(raw.max_deposit, `${path}.max_deposit`),
    tvl: amount(raw.tvl, `${path}.tvl`),
    tvlWeighted: amount(raw.tvl_weighted, `${path}.tvl_weighted`),
    rewardsCommissionBps: int(raw.rewards_commission_bp, `${path}.rewards_commission_bp`),
    lockPeriods: arr(raw.lock_periods, `${path}.lock_periods`).map((entry, i) =>
      lockPeriod(entry, `${path}.lock_periods[${String(i)}]`),
    ),
    rewardJettons: arr(raw.reward_jettons, `${path}.reward_jettons`).map((entry, i) =>
      poolRewardJetton(entry, `${path}.reward_jettons[${String(i)}]`),
    ),
    indicative: poolIndicative(raw.indicative, `${path}.indicative`),
  };
}

const STREAM_STATUSES: readonly RewardStreamStatus[] = ['active', 'scheduled'];

function streamStatus(value: unknown, path: string): RewardStreamStatus {
  // Strict, unlike the envelope's echoed filter: consumers branch on this
  // to decide what to render, and coercing an unrecognised state into one
  // of these would misreport a reward programme. `finished` is not here —
  // the endpoint drops those rows rather than labelling them — so a body
  // carrying one is a server contract break and says so.
  const raw = str(value, path);
  const known = STREAM_STATUSES.find((status) => status === raw);
  if (!known) fail(path, `one of ${STREAM_STATUSES.join(', ')}`, value);
  return known;
}

function streamIndicative(value: unknown, path: string): StreamIndicative | null {
  if (value === null) return null;
  const raw = obj(value, path);
  return {
    asOf: int(raw.as_of, `${path}.as_of`),
    rewardJettonPriceTon: float(raw.reward_jetton_price_ton, `${path}.reward_jetton_price_ton`),
    dailyDistributionTon: float(raw.daily_distribution_ton, `${path}.daily_distribution_ton`),
    remainingRewardsTon: float(raw.remaining_rewards_ton, `${path}.remaining_rewards_ton`),
  };
}

function rewardStream(value: unknown, path: string): RewardStreamInfo {
  const raw = obj(value, path);
  return {
    id: int(raw.id, `${path}.id`),
    rewardJetton: rewardJetton(raw.reward_jetton, `${path}.reward_jetton`),
    status: streamStatus(raw.status, `${path}.status`),
    // Always the creator's intended start — the value their `ADD_REWARDS`
    // message carried — never the contract's cursor, which arrives under
    // its own name as `last_processed_at`. Nullable because the server
    // publishes an admission rather than an estimate when it could not
    // establish the original.
    startTime: optInt(raw.start_time, `${path}.start_time`),
    endTime: int(raw.end_time, `${path}.end_time`),
    lastProcessedAt: int(raw.last_processed_at, `${path}.last_processed_at`),
    distributionSpeedPerDay: amount(
      raw.distribution_speed_per_day,
      `${path}.distribution_speed_per_day`,
    ),
    // `null` exactly when `start_time` is `null`: the lifetime total is a
    // function of the original start, and computing it from the cursor
    // instead would look reasonable and under-report by however long the
    // stream has been running. Kept as it arrives — the server owns the
    // rule, and the SDK does not second-guess a field it cannot re-derive.
    totalRewards: optAmount(raw.total_rewards, `${path}.total_rewards`),
    remainingRewards: amount(raw.remaining_rewards, `${path}.remaining_rewards`),
    indicative: streamIndicative(raw.indicative, `${path}.indicative`),
  };
}

/* ── envelopes ─────────────────────────────────────────────────── */

/**
 * Turn a decode failure into the SDK's `ApiError`.
 *
 * `status` is 200: the transport succeeded and the server said OK. What
 * failed is the payload, and saying otherwise would send an integrator
 * looking at their network layer.
 */
function decoded<T>(endpoint: string, decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof WireError) {
      throw new ApiError(`Malformed response from ${endpoint} — ${error.message}`, {
        status: 200,
        endpoint,
        cause: error,
      });
    }
    throw error;
  }
}

export function decodePoolsPage(raw: unknown, endpoint: string): PoolsPage {
  return decoded(endpoint, () => {
    const body = obj(raw, '$');
    return {
      pools: arr(body.pools, 'pools').map((entry, i) => pool(entry, `pools[${String(i)}]`)),
      count: looseInt(body.count, 'count'),
      // `count` is this page; `total` is every match before paging, and is
      // the only way to know whether another offset exists. Optional so a
      // server that predates it still decodes.
      total: body.total === undefined ? null : looseInt(body.total, 'total'),
      limit: looseInt(body.limit, 'limit'),
      offset: looseInt(body.offset, 'offset'),
      generatedAt: looseTime(body.generated_at, 'generated_at'),
    };
  });
}

export function decodeStreamsPage(raw: unknown, endpoint: string): StreamsPage {
  return decoded(endpoint, () => {
    const body = obj(raw, '$');
    return {
      // The wire name is `reward_streams`. `streams` is accepted as a
      // fallback only because both spellings existed while the endpoint and
      // this decoder were written in parallel; it is not a documented
      // alias and should not grow into one.
      streams: arr(body.reward_streams ?? body.streams, 'reward_streams').map((entry, i) =>
        rewardStream(entry, `reward_streams[${String(i)}]`),
      ),
      poolAddress: poolReference(body.pool),
      // Echoed back, so it is validated only for type: a server that grows
      // a new filter value must not break a client that never asked for it.
      status: body.status === undefined ? null : optStr(body.status, 'status'),
      // No net-of-commission flag is read: every amount here is what
      // stakers receive, unconditionally. The pool's cut comes off the
      // transfer before the distribution speed is derived
      // (staking_pool/main.fc:111,117), so storage cannot express a gross
      // figure for anyone to publish, and a field saying so could only
      // ever be `true` — the server stopped sending one.
      count: looseInt(body.count, 'count'),
      generatedAt: looseTime(body.generated_at, 'generated_at'),
    };
  });
}

/**
 * The streams envelope names its pool, but the shape of that reference is
 * the view layer's choice: a bare address or an object carrying one. Both
 * are read; anything else yields `null`, because the pool is already known
 * to whoever made the request.
 */
function poolReference(value: unknown): string | null {
  if (typeof value === 'string') return address(value, 'pool');
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const nested = (value as Record<string, unknown>).address;
    if (nested !== undefined) return address(nested, 'pool.address');
  }
  return null;
}
