import { Dictionary, beginCell } from '@ton/core';
import type { Address, Cell, DictionaryValue, Slice } from '@ton/core';
import type { AddressLike } from '../core/address.js';
import { addrKey, parseAddress, toFriendly } from '../core/address.js';
import { assertUintInRange } from '../core/assert.js';
import { SECONDS_PER_DAY, REWARD_MULTIPLIER_DIVIDER } from '../core/constants.js';
import { ProviderError } from '../core/errors.js';
import type { LockPeriod, RewardDeposit, RewardStream } from '../domain/types.js';
import type { RequestOptions, TonProvider } from '../providers/types.js';
import { openStack } from './stack.js';

/**
 * `StakingPool` reads.
 *
 * The whole of a pool's public state comes back from ONE get method, so
 * this file is mostly careful decoding of one 19-tuple and three nested
 * dictionaries. Authority for every offset below:
 *   staking_pool/get_methods.fc:43-65 (the tuple)
 *   staking_pool/storage.fc:1-26      (the field semantics)
 *
 * Two layout facts are worth stating out loud because a plausible reading
 * of the field NAMES gets both wrong:
 *
 *  - Slot 4 is a CELL (`stake_wallet_code`) sitting between
 *    `creator_address` (3) and `lock_wallet_address` (5). Skipping it
 *    reads the code cell as an address and every later slot shifts.
 *  - Slot 15 (`unstake_fee`) is **nanoGram**, while slots 6-9 and 16 are
 *    base units of the STAKED JETTON. They are all `Coins` on the wire and
 *    nothing distinguishes them but this comment and the `Nano` suffix on
 *    the field name.
 */

/** The arity of `staking_pool::get_storage_data`. */
const POOL_STORAGE_TUPLE_LENGTH = 19;

/** Width of the on-chain `lock_period` field. */
const MAX_UINT32 = 0xffff_ffff;

/** Decoded `staking_pool::get_storage_data`, with every dict parsed. */
export interface PoolStorage {
  /** Canonical friendly form of the pool contract that was read. */
  address: string;

  /**
   * Slot 0, `init?`. `false` means the pool never received its
   * `TAKE_WALLET_ADDRESS` callback and every stake reverts with
   * `exc::NOT_INITED` = 60 (staking_pool/main.fc:49).
   */
  inited: boolean;
  /** Slot 1. Unique per PoolFactory. */
  poolId: number;
  /** Slot 2. Receives JVault's commissions. */
  adminAddress: string;
  /** Slot 3. The pool owner; the only sender the owner ops accept. */
  creatorAddress: string;
  /**
   * Slot 4. The code every StakeWallet of this pool runs, and the input to
   * {@link import('./derive.js').deriveStakeWalletAddress}.
   */
  stakeWalletCode: Cell;
  /** Slot 5. The POOL'S OWN jetton wallet for the staked jetton. */
  lockWalletAddress: string;

  /** Slot 6. Total staked, unweighted. Staked-jetton base units. */
  tvl: bigint;
  /**
   * Slot 7. The denominator of every reward projection
   * (staking_pool/functions.fc:2-7). A running total the pool maintains
   * from staker balance changes (main.fc:351-356) AND referrer
   * invitee-weight changes (:299) — not a sum over `lockPeriods`.
   */
  tvlWithMultipliers: bigint;
  /** Slot 8. Compared against the RAW transfer (staking_pool/main.fc:73). */
  minDeposit: bigint;
  /** Slot 9. Compared against the CREDITED amount, after commission (:74). */
  maxDeposit: bigint;

  /**
   * Slot 10, decoded. Ascending by the 267-bit key, which is the order the
   * contract itself iterates in (`dict_get_min?` /`dict_get_next?`,
   * staking_pool/functions.fc:55, :85).
   *
   * `jetton` and `originalStartTime` are `null` on every entry: neither is
   * recoverable from the chain. Resolve `jetton` from `poolJettonWallet`
   * via `readJettonWalletData`, and `originalStartTime` from the JVault
   * API — the contract overwrites the on-chain start time (see
   * {@link RewardDeposit.cursorTime}).
   */
  rewardStreams: RewardStream[];
  /** Slot 11. The contract's own count; cap is `LIMITS.REWARD_JETTONS`. */
  rewardJettonsCount: number;
  /**
   * Slot 12. The contract's own deposit count, and what
   * `checkRewardDepositSlot` compares against `LIMITS.REWARD_DEPOSITS`.
   *
   * It tracks storage rather than liveness: the sweep deletes a finished
   * deposit and decrements this in the SAME branch
   * (staking_pool/functions.fc:67-68), so it matches the number of
   * deposits in {@link rewardStreams} and, like that list, still counts a
   * deposit whose `endTime` has passed but which nothing has swept yet.
   * Filter on `endTime` if you want the live ones.
   */
  rewardsDepositsCount: number;

  /** Slot 13, decoded. Ascending by {@link LockPeriod.seconds}. */
  lockPeriods: LockPeriod[];
  /**
   * Slot 14, decoded to `addrKey()` values. **`null` means the pool is
   * open to everyone** — an empty Set would mean "nobody may stake", which
   * is a state the contract cannot express.
   *
   * No mainnet pool has ever had one (all 240 pools in JVault's directory
   * report an empty whitelist, checked 2026-07-31), so
   * this branch is covered by a synthesized fixture rather than a capture.
   */
  whitelist: Set<string> | null;

  /**
   * Slot 15 — **nanoGram**, not jetton base units. The flat fee forwarded
   * to the admin on a commissioned instant unstake
   * (staking_pool/main.fc:363).
   */
  unstakeFeeNano: bigint;
  /** Slot 16. Awaiting `CLAIM_COMMISSIONS`. Staked-jetton base units. */
  collectedCommissions: bigint;
  /**
   * Slot 17. JVault's cut of every reward deposit, basis points:
   * `rewards_to_add = muldiv(sent, 10000, 10000 + this)`
   * (staking_pool/main.fc:111).
   */
  rewardsCommissionBps: number;
  /** Slot 18. Pool code version. */
  version: number;
}

/* ── Dictionary codecs ─────────────────────────────────────────────
 *
 * All three top-level dicts arrive DICT-DIRECT: `get_storage_data`
 * returns the hashmap root cell itself, not a maybe-ref wrapper, so they
 * are read with `Dictionary.loadDirect`. The dicts NESTED inside a value
 * were written with `store_dict` and are maybe-refs, so those are read
 * with `Slice.loadDict` — which yields an empty Dictionary rather than
 * null when the bit is clear, and that is exactly the "empty inner
 * deposits dict" case a real ARNI_STONFI reward jetton is in.
 *
 * Keys are `Dictionary.Keys.Address()`: the full 267-bit MsgAddressStd
 * slice, bit-identical to the `BigUint(267)` encoding `core/dict.ts` uses
 * on the write side (`addressDictKey` is literally `storeAddress` read
 * back as a 267-bit uint). Decoding to an `Address` here rather than
 * leaving an integer is what lets every key go straight through
 * `toFriendly`/`addrKey`; `derive.test.ts` round-trips a dict built by
 * `addressListDict` through this reader to pin the two encodings
 * against each other.
 */

/** Reading only. Serializing pool storage is not something an SDK should offer. */
function readOnly(what: string): never {
  throw new ProviderError(`${what} is decoded read-only; the SDK never writes pool storage`);
}

/**
 * Inner value of `reward_jettons`: one funded window.
 * `distribution_speed (Coins), start_time (uint32), end_time (uint32)`
 * — staking_pool/storage.fc:14, written at staking_pool/main.fc:123 and
 * rewritten at functions.fc:72.
 */
const REWARD_DEPOSIT_VALUE: DictionaryValue<Omit<RewardDeposit, 'index'>> = {
  serialize: () => readOnly('rewards_deposits'),
  parse: (cs: Slice) => ({
    distributionSpeedPerDay: cs.loadCoins(),
    // NOT the stream's start: the contract re-stores this slot as `now()`
    // on every pass over a live deposit (functions.fc:72), which makes it
    // an accrual cursor. See RewardDeposit.cursorTime.
    cursorTime: cs.loadUint(32),
    endTime: cs.loadUint(32),
  }),
};

interface RewardJettonValue {
  distributedRewards: bigint;
  deposits: RewardDeposit[];
}

/**
 * Outer value of `reward_jettons`:
 * `distributed_rewards (uint256), rewards_deposits (HashmapE uint32 -> …)`
 * — staking_pool/storage.fc:14, written at functions.fc:83.
 *
 * `uint256`, not coins: it is the cumulative per-weighted-unit accumulator
 * scaled by 10^38, and it routinely exceeds what `Coins` could hold.
 */
const REWARD_JETTON_VALUE: DictionaryValue<RewardJettonValue> = {
  serialize: () => readOnly('reward_jettons'),
  parse: (cs: Slice) => {
    const distributedRewards = cs.loadUintBig(256);
    const inner = cs.loadDict(Dictionary.Keys.Uint(32), REWARD_DEPOSIT_VALUE);
    const deposits = [...inner]
      .map(([index, deposit]) => ({ index, ...deposit }))
      .sort((a, b) => a.index - b.index);
    return { distributedRewards, deposits };
  },
};

/**
 * Value of `lock_periods` — staking_pool/storage.fc:18.
 *
 * The layout is confirmed by the contract PARSING it rather than by the
 * comment: `get_stake_wallet_address` does
 * `load_coins(); load_coins(); skip_bits(48); load_msg_addr()`
 * (staking_pool/get_methods.fc:35-38), and the stake handler reads the
 * skipped 48 bits as three uint16s in the order multiplier, deposit
 * commission, unstake commission (staking_pool/main.fc:66-69).
 */
interface LockPeriodValue {
  curTvl: bigint;
  tvlLimit: bigint;
  rewardMultiplierPerMille: number;
  depositCommissionBps: number;
  unstakeCommissionBps: number;
  minterAddress: Address;
}

const LOCK_PERIOD_VALUE: DictionaryValue<LockPeriodValue> = {
  serialize: () => readOnly('lock_periods'),
  parse: (cs: Slice) => ({
    curTvl: cs.loadCoins(),
    tvlLimit: cs.loadCoins(),
    rewardMultiplierPerMille: cs.loadUint(16),
    depositCommissionBps: cs.loadUint(16),
    unstakeCommissionBps: cs.loadUint(16),
    minterAddress: cs.loadAddress(),
  }),
};

/**
 * Value of `whitelist` — one throwaway bit (staking_pool/storage.fc:20).
 * The contract only ever tests key presence (`dict_get?`,
 * get_methods.fc:26), so the bit carries no meaning.
 */
const FLAG_VALUE: DictionaryValue<boolean> = {
  serialize: () => readOnly('whitelist'),
  parse: (cs: Slice) => cs.loadBit(),
};

/* ── Reads ─────────────────────────────────────────────────────── */

/**
 * Read and decode a pool's whole public state.
 *
 * Throws `ContractNotDeployedError` when there is no pool at `address` —
 * unlike a StakeWallet, an absent pool is an error and not a normal state,
 * so it is deliberately NOT swallowed here.
 */
export async function readPoolStorage(
  provider: TonProvider,
  address: AddressLike,
  opts?: RequestOptions,
): Promise<PoolStorage> {
  const pool = toFriendly(address);
  const method = 'get_storage_data';
  const result = await provider.runGetMethod({ address: pool, method }, opts);
  const stack = openStack(result, {
    method,
    address: pool,
    length: POOL_STORAGE_TUPLE_LENGTH,
  });

  const inited = stack.boolInt('init?');
  const poolId = stack.uint('pool_id');
  const adminAddress = stack.address('admin_address');
  const creatorAddress = stack.address('creator_address');
  const stakeWalletCode = stack.cell('stake_wallet_code');
  const lockWalletAddress = stack.address('lock_wallet_address');
  const tvl = stack.int('tvl');
  const tvlWithMultipliers = stack.int('tvl_with_multipliers');
  const minDeposit = stack.int('min_deposit');
  const maxDeposit = stack.int('max_deposit');
  const rewardJettons = stack.cellOpt('reward_jettons');
  const rewardJettonsCount = stack.uint('reward_jettons_count');
  const rewardsDepositsCount = stack.uint('rewards_deposits_count');
  const lockPeriods = stack.cellOpt('lock_periods');
  const whitelist = stack.cellOpt('whitelist');
  const unstakeFeeNano = stack.int('unstake_fee');
  const collectedCommissions = stack.int('collected_commissions');
  const rewardsCommissionBps = stack.uint('rewards_commission');
  const version = stack.uint('version');

  return {
    address: pool,
    inited,
    poolId,
    adminAddress,
    creatorAddress,
    stakeWalletCode,
    lockWalletAddress,
    tvl,
    tvlWithMultipliers,
    minDeposit,
    maxDeposit,
    rewardStreams: decodeRewardStreams(rewardJettons),
    rewardJettonsCount,
    rewardsDepositsCount,
    lockPeriods: decodeLockPeriods(lockPeriods),
    whitelist: decodeWhitelist(whitelist),
    unstakeFeeNano,
    collectedCommissions,
    rewardsCommissionBps,
    version,
  };
}

/**
 * `get_stake_wallet_address` — the chain's own answer, kept as the
 * cross-check for the offline derivation in `derive.ts`.
 *
 * Returns `null` for the contract's `null_addr()`, which means either
 * "not whitelisted" or "no such lock period"
 * (staking_pool/get_methods.fc:25-34) — never "not deployed yet".
 *
 * **Deliberately not cached, and not in the provider's
 * `IMMUTABLE_GET_METHODS` set.** Both of those `null` conditions can flip
 * to a real address later: the pool owner can add a lock period, and a
 * whitelist can gain an entry. A cached `null` would hide a user's
 * position for the rest of the session, and there is no event that would
 * invalidate it. Prefer `derive.ts`, which costs nothing at all.
 */
export async function getStakeWalletAddressOnChain(
  provider: TonProvider,
  pool: AddressLike,
  owner: AddressLike,
  lockPeriodSeconds: number,
  opts?: RequestOptions,
): Promise<string | null> {
  const address = toFriendly(pool);
  const method = 'get_stake_wallet_address';
  // Rejected here rather than at `BigInt()`, which turns a float into an
  // opaque RangeError from deep inside the encoder.
  assertUintInRange(lockPeriodSeconds, MAX_UINT32, 'lockPeriodSeconds');

  const result = await provider.runGetMethod(
    {
      address,
      method,
      stack: [
        {
          type: 'slice',
          cell: beginCell().storeAddress(coerce(owner)).endCell(),
        },
        { type: 'int', value: BigInt(lockPeriodSeconds) },
      ],
    },
    opts,
  );
  return openStack(result, { method, address, length: 1 }).addressOpt('stake_wallet_address');
}

/* ── Decoding ──────────────────────────────────────────────────── */

function decodeRewardStreams(root: Cell | null): RewardStream[] {
  if (!root) return [];
  const dict = Dictionary.loadDirect(Dictionary.Keys.Address(), REWARD_JETTON_VALUE, root);
  return [...dict].map(([wallet, value]) => ({
    // The key is the pool's OWN jetton wallet for this reward token, never
    // the jetton master — the pool keys the dict by the jetton-transfer
    // `sender_address` (staking_pool/main.fc:106).
    poolJettonWallet: toFriendly(wallet),
    jetton: null,
    distributedRewards: value.distributedRewards,
    deposits: value.deposits,
    originalStartTime: null,
  }));
}

function decodeLockPeriods(root: Cell | null): LockPeriod[] {
  if (!root) return [];
  const dict = Dictionary.loadDirect(Dictionary.Keys.Uint(32), LOCK_PERIOD_VALUE, root);
  return [...dict]
    .map(([seconds, value]) => ({
      // Not rounded: every mainnet period is a whole number of days, but a
      // pool CAN be created with any uint32, and silently rounding an
      // 18-hour period to "1 day" would misprice it in the UI.
      days: seconds / SECONDS_PER_DAY,
      seconds,
      curTvl: value.curTvl,
      tvlLimit: value.tvlLimit,
      rewardMultiplierPerMille: value.rewardMultiplierPerMille,
      rewardMultiplier: value.rewardMultiplierPerMille / Number(REWARD_MULTIPLIER_DIVIDER),
      depositCommissionBps: value.depositCommissionBps,
      unstakeCommissionBps: value.unstakeCommissionBps,
      minterAddress: toFriendly(value.minterAddress),
    }))
    .sort((a, b) => a.seconds - b.seconds);
}

function decodeWhitelist(root: Cell | null): Set<string> | null {
  // A null slot is an OPEN pool. An empty Set would say "nobody may
  // stake", which the contract cannot express — `ifnot (null?(whitelist))`
  // is the only gate (staking_pool/get_methods.fc:25).
  if (!root) return null;
  const dict = Dictionary.loadDirect(Dictionary.Keys.Address(), FLAG_VALUE, root);
  return new Set(dict.keys().map((address) => addrKey(address)));
}

function coerce(value: AddressLike): Address {
  return typeof value === 'string' ? parseAddress(value) : value;
}
