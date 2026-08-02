import { Dictionary } from '@ton/core';
import type { Cell, DictionaryValue, Slice } from '@ton/core';
import type { AddressLike } from '../core/address.js';
import { addrKey, toFriendly } from '../core/address.js';
import { ContractNotDeployedError, ProviderError } from '../core/errors.js';
import type { UnstakeRequest } from '../domain/types.js';
import type { RequestOptions, TonProvider } from '../providers/types.js';
import { openStack } from './stack.js';

/**
 * `StakeWallet` reads — one user's stake in one lock period of one pool.
 *
 * Authority: stake_wallet/get_methods.fc:13-31 (the 15-tuple) and
 * stake_wallet/storage.fc:1-53 (the field semantics and the two data
 * layouts).
 *
 * Three things about this contract routinely produce wrong clients:
 *
 *  1. **`minter_address` is LAST** (slot 14), after a cell, while the
 *     pool address and owner are first. Nothing about the field order
 *     mirrors the pool's tuple.
 *  2. **`is_active` reads back as -1**, because FunC stores it with
 *     `store_int(is_active, 1)` (storage.fc:69). `=== 1` is always false.
 *  3. **Not deployed is the NORMAL state.** Most (pool, period, user)
 *     triples have never been staked, and the address is derivable
 *     regardless — so "no contract here" means "no position", which is
 *     data, not an error.
 */

/** The arity of `stake_wallet::get_storage_data`. */
const STAKE_WALLET_TUPLE_LENGTH = 15;

/** One reward checkpoint the wallet holds, keyed by the pool's reward-jetton wallet. */
export interface StakeWalletRewardCheckpoint {
  /**
   * Joins to `RewardStream.poolJettonWallet` — a WALLET, never a master.
   * The wallet's own dict is keyed the same way the pool's is
   * (staking_pool/functions.fc:84).
   */
  poolJettonWallet: string;
  /** `last_distributed_rewards`, uint256. The holder's accumulator checkpoint. */
  lastDistributed: bigint;
  /** Already-settled rewards not yet claimed. Reward-jetton base units. */
  unclaimed: bigint;
}

/** Decoded `stake_wallet::get_storage_data`. */
export interface StakeWalletState {
  /** Canonical friendly form of the StakeWallet that was read. */
  address: string;

  /** Slot 0. The pool this wallet belongs to. */
  poolAddress: string;
  /** Slot 1. The staker's main wallet. */
  ownerAddress: string;
  /** Slot 2. On-chain units: SECONDS. */
  lockPeriodSeconds: number;

  /**
   * Slot 3, `jetton_balance` — staked and NOT in the unstake queue.
   * Requesting an unstake moves amount OUT of here into the queue
   * (stake_wallet/main.fc:194-195). Staked-jetton base units.
   */
  staked: bigint;
  /** Slot 4, decoded. Ascending by the 267-bit key. */
  rewards: StakeWalletRewardCheckpoint[];
  /** Slot 5, decoded. Ascending by {@link UnstakeRequest.requestedAt}. */
  unstakeRequests: UnstakeRequest[];
  /** Slot 6. The contract's own count; cap is `LIMITS.UNSTAKE_REQUESTS`. */
  requestsCount: number;
  /**
   * Slot 7, `total_requested_jettons` — the whole queue, matured or not.
   * Maintained separately from the dict (main.fc:195, :260, :286), so the
   * two CAN disagree; `math/unstake.ts` caps against this value for
   * exactly that reason.
   */
  totalRequested: bigint;

  /**
   * Slot 8, `is_active`. **`false` means every action reverts with
   * `exc::HAS_PENDING_REQUEST` = 56** — claim (main.fc:165), unstake
   * request (:186), instant unstake (:212), cancel (:268) and transfer
   * (:292) all guard on it. It is cleared while a message to the pool is
   * in flight and restored by the pool's reply, so the remedy is to wait.
   */
  isActive: boolean;

  /**
   * Slot 9. The period's instant-unstake commission, basis points.
   * `0` when {@link configured} is false — see it before using this.
   */
  unstakeCommissionBps: number;
  /**
   * Slot 10 — **nanoGram**, not jetton base units. `0n` when
   * {@link configured} is false.
   */
  unstakeFeeNano: bigint;
  /**
   * Slot 11. Copy of the pool's min deposit at the time of the last
   * credit. `0n` when {@link configured} is false.
   */
  minDeposit: bigint;
  /** Slot 12. Copy of the pool's max deposit. `0n` when {@link configured} is false. */
  maxDeposit: bigint;
  /** Slot 13, decoded to `addrKey()` values. `null` when the pool is open. */
  whitelist: Set<string> | null;
  /**
   * Slot 14. The lock period's TEP-64 minter — kept only for TEP-74
   * compatibility (stake_wallet/storage.fc:20). It is NOT the staked
   * jetton's master, and it IS the `periodMinter` component of this
   * wallet's own state init.
   */
  minterAddress: string;

  /**
   * Has the pool ever credited this wallet?
   *
   * A StakeWallet is deployed with a SHORT data cell — `lock_period`
   * plus a 19-bit tail whose only set bit is `is_active`
   * (imports/state_inits.fc:16-21). `load_data` then finds no bits left
   * and leaves slots 9-13 unset (stake_wallet/storage.fc:42-50), so
   * `get_storage_data` returns four **TVM Nulls** and a null cell there
   * — an unassigned FunC global is `GETGLOB` on a short c7 tuple. This
   * reader normalizes those Nulls to `0/0n/0n/0n/null`, which is also
   * what an RPC that flattens them would give.
   *
   * That state is reachable: a StakeWallet-to-StakeWallet transfer
   * (`op::TRANSFER_JETTON`, main.fc:291-336) checks the SENDER'S balance
   * and min deposit but not the recipient's `max_deposit`, so a transfer
   * over the cap trips the recipient's guard at :47, which sends
   * `CANCEL_STAKE` back and returns WITHOUT `save_data()` — leaving an
   * account that is `active`, has code, and still carries state-init
   * storage.
   *
   * `get_storage_data` does not return `init?`, so this is inferred from
   * `max_deposit`: the pool copies its own `max_deposit` into every
   * credit (staking_pool/main.fc:87), and a pool whose `max_deposit` is 0
   * rejects every possible deposit
   * (`throw_if(MORE_THAN_MAX_DEPOSIT, transferred - commission > max)`,
   * main.fc:74). A configured wallet therefore always has a non-zero cap.
   *
   * **When this is `false`, {@link unstakeCommissionBps} and
   * {@link unstakeFeeNano} are zeros that mean "unknown", not "free".**
   * Take those from the pool instead, or an instant-unstake quote will
   * under-charge.
   */
  configured: boolean;
}

/* ── Dictionary codecs ─────────────────────────────────────────── */

function readOnly(what: string): never {
  throw new ProviderError(`${what} is decoded read-only; the SDK never writes wallet storage`);
}

/**
 * Value of `rewards_dict`: `last_distributed_rewards (uint256),
 * unclaimed_rewards (Coins)` — stake_wallet/storage.fc:6, written by the
 * pool at staking_pool/functions.fc:84.
 */
const REWARD_CHECKPOINT_VALUE: DictionaryValue<Omit<StakeWalletRewardCheckpoint, 'poolJettonWallet'>> =
  {
    serialize: () => readOnly('rewards_dict'),
    parse: (cs: Slice) => ({
      lastDistributed: cs.loadUintBig(256),
      unclaimed: cs.loadCoins(),
    }),
  };

/**
 * Value of `unstake_requests`: just the queued amount
 * (stake_wallet/storage.fc:8, written at main.fc:205). The KEY carries the
 * time.
 */
const REQUEST_AMOUNT_VALUE: DictionaryValue<bigint> = {
  serialize: () => readOnly('unstake_requests'),
  parse: (cs: Slice) => cs.loadCoins(),
};

const FLAG_VALUE: DictionaryValue<boolean> = {
  serialize: () => readOnly('whitelist'),
  parse: (cs: Slice) => cs.loadBit(),
};

/* ── Read ──────────────────────────────────────────────────────── */

/**
 * Read one StakeWallet, or `null` when nothing is deployed at `address`.
 *
 * `null` is the answer for "this user has never staked in this pool at
 * this lock period", which is the overwhelmingly common case and is not a
 * failure. It arrives as `ContractNotDeployedError` — which for toncenter
 * v3 is an HTTP **200** carrying `exit_code: -13` — not an HTTP error
 * status, so a provider that only inspects `response.ok` will miss it.
 *
 * Only that one error is swallowed. A `GetMethodError`, a `NetworkError`
 * or a malformed stack propagates, because collapsing those into "no
 * position" would show a staker an empty balance during an outage.
 */
export async function readStakeWallet(
  provider: TonProvider,
  address: AddressLike,
  opts?: RequestOptions,
): Promise<StakeWalletState | null> {
  const wallet = toFriendly(address);
  const method = 'get_storage_data';

  let result;
  try {
    result = await provider.runGetMethod({ address: wallet, method }, opts);
  } catch (error) {
    if (error instanceof ContractNotDeployedError) return null;
    throw error;
  }

  const stack = openStack(result, {
    method,
    address: wallet,
    length: STAKE_WALLET_TUPLE_LENGTH,
  });

  const poolAddress = stack.address('staking_pool_address');
  const ownerAddress = stack.address('owner_address');
  const lockPeriodSeconds = stack.uint('lock_period');
  const staked = stack.int('jetton_balance');
  const rewardsDict = stack.cellOpt('rewards_dict');
  const requestsDict = stack.cellOpt('unstake_requests');
  const requestsCount = stack.uint('requests_count');
  const totalRequested = stack.int('total_requested_jettons');
  const isActive = stack.boolInt('is_active');

  // Slots 9-12 are OPTIONAL on the wire. `load_data` skips all four (and
  // the whitelist) when the data cell ran out of bits
  // (stake_wallet/storage.fc:43-50), leaving them as FunC globals that
  // were never assigned — and an unassigned global is `GETGLOB` on a
  // short c7 tuple, i.e. **Null**, not 0. Reading them strictly turns
  // every deployed-but-never-credited wallet into a decode failure that
  // takes the staker's whole position list with it.
  const unstakeCommissionBps = stack.uintOpt('unstake_commission');
  const unstakeFeeNano = stack.intOpt('unstake_fee');
  const minDeposit = stack.intOpt('min_deposit');
  const maxDeposit = stack.intOpt('max_deposit');
  const whitelist = stack.cellOpt('whitelist');
  const minterAddress = stack.address('minter_address');

  // All four or none: `load_data` has exactly one branch. A tuple that
  // is Null in some of them is an RPC or a decoder that has drifted, and
  // "half a configuration" would be quoted as if it were real.
  const late = [unstakeCommissionBps, unstakeFeeNano, minDeposit, maxDeposit];
  const missing = late.filter((value) => value === null).length;
  if (missing !== 0 && missing !== late.length) {
    throw new ProviderError(
      `\`${method}\` on ${wallet} returned ${String(missing)} of 4 late slots ` +
        '(unstake_commission, unstake_fee, min_deposit, max_deposit) as null; ' +
        'stake_wallet/storage.fc:43-50 loads all four or none of them',
    );
  }

  return {
    address: wallet,
    poolAddress,
    ownerAddress,
    lockPeriodSeconds,
    staked,
    rewards: decodeRewards(rewardsDict),
    unstakeRequests: decodeRequests(requestsDict, lockPeriodSeconds),
    requestsCount,
    totalRequested,
    isActive,
    // A Null reads back as the same 0 an RPC that normalizes them would
    // produce, and `configured` — not the zero — is what says "unknown".
    unstakeCommissionBps: unstakeCommissionBps ?? 0,
    unstakeFeeNano: unstakeFeeNano ?? 0n,
    minDeposit: minDeposit ?? 0n,
    maxDeposit: maxDeposit ?? 0n,
    whitelist: decodeWhitelist(whitelist),
    minterAddress,
    configured: (maxDeposit ?? 0n) > 0n,
  };
}

/* ── Decoding ──────────────────────────────────────────────────── */

function decodeRewards(root: Cell | null): StakeWalletRewardCheckpoint[] {
  if (!root) return [];
  const dict = Dictionary.loadDirect(Dictionary.Keys.Address(), REWARD_CHECKPOINT_VALUE, root);
  return [...dict].map(([wallet, value]) => ({
    poolJettonWallet: toFriendly(wallet),
    lastDistributed: value.lastDistributed,
    unclaimed: value.unclaimed,
  }));
}

function decodeRequests(root: Cell | null, lockPeriodSeconds: number): UnstakeRequest[] {
  if (!root) return [];
  const dict = Dictionary.loadDirect(Dictionary.Keys.Uint(32), REQUEST_AMOUNT_VALUE, root);
  return [...dict]
    .map(([requestedAt, amount]) => ({
      requestedAt,
      amount,
      // The key is when the request was FILED (main.fc:205); the lock runs
      // from there. Maturity is INCLUSIVE of this instant — see
      // `isMatured` in math/unstake.ts and the `udict_get_preveq?` it
      // mirrors (main.fc:223).
      unlocksAt: requestedAt + lockPeriodSeconds,
    }))
    .sort((a, b) => a.requestedAt - b.requestedAt);
}

function decodeWhitelist(root: Cell | null): Set<string> | null {
  if (!root) return null;
  const dict = Dictionary.loadDirect(Dictionary.Keys.Address(), FLAG_VALUE, root);
  return new Set(dict.keys().map((address) => addrKey(address)));
}
