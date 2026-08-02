import { beginCell, contractAddress } from '@ton/core';
import type { Cell } from '@ton/core';
import type { AddressLike } from '../core/address.js';
import { addrKey, parseAddress, toFriendly } from '../core/address.js';
import { assertUintInRange } from '../core/assert.js';
import { WORKCHAIN } from '../core/constants.js';
import type { LockPeriod } from '../domain/types.js';
import { inviteeWalletCode, referrerWalletCode } from './codes.js';

/**
 * Contract-address derivation. PURE — nothing in this file performs I/O.
 *
 * This is the single biggest performance win the SDK has. Rendering one
 * pool page for a connected wallet needs the user's StakeWallet address
 * for EVERY lock period the pool offers; asking the chain costs one
 * `get_stake_wallet_address` round trip each, and a pool with three
 * periods across a five-pool dashboard is fifteen calls that all return a
 * hash of data the caller already has. Derived locally they cost nothing.
 *
 * A derivation is only safe if it is byte-identical to the contract's.
 * The authority is `calculate_stake_wallet_state_init`
 * (imports/state_inits.fc:10-24) plus `get_address_by_state_init` (:41-46),
 * and `test/fixtures/derive-vectors.json` pins the result against
 * twelve real `get_stake_wallet_address` answers captured from mainnet
 * across four pools and three distinct StakeWallet codes.
 */

/** uint32 is the width of the on-chain `lock_period` field. */
const MAX_UINT32 = 0xffff_ffff;

/**
 * The 19-bit packed tail of a fresh StakeWallet's data cell
 * (imports/state_inits.fc:19, `store_uint(1, 19)`).
 *
 * It is not a magic number: it is the zero-valued storage tail with
 * `is_active` set. Parsed by stake_wallet/storage.fc:35-40 as
 * `jetton_balance` (coins, 4 bits) + `rewards_dict` (1) +
 * `unstake_requests` (1) + `requests_count` (8) +
 * `total_requested_jettons` (coins, 4) + `is_active` (1) = 19 bits, of
 * which only the last is set. The wallet is born active and un-configured;
 * the pool's first `RECEIVE_JETTONS` writes the rest.
 */
const FRESH_STORAGE_TAIL_BITS = 19;
const FRESH_STORAGE_TAIL_VALUE = 1;

export interface StakeWalletDerivation {
  /** The StakingPool contract. */
  pool: AddressLike;
  /**
   * The lock period's `minter_address` — {@link LockPeriod.minterAddress},
   * NOT the staked jetton's master. Each period has its own, and it is
   * part of the state init (imports/state_inits.fc:14), so using the wrong
   * one silently derives an address nobody will ever deploy to.
   */
  periodMinter: AddressLike;
  /** The staker's main wallet. */
  owner: AddressLike;
  /** On-chain units: SECONDS, not days. */
  lockPeriodSeconds: number;
  /** `stake_wallet_code` from the pool's own storage (slot 4). */
  stakeWalletCode: Cell;
}

/**
 * The StakeWallet's initial data cell.
 *
 * Field order is **pool, MINTER, owner** — the same order
 * `stake_wallet/storage.fc:27-29` loads it in, and deliberately NOT the
 * order the get-method returns it in (that one is pool, owner, …). The two
 * disagree, and following the get-method here would derive a wrong
 * address for every user.
 */
export function stakeWalletData(params: StakeWalletDerivation): Cell {
  assertUintInRange(params.lockPeriodSeconds, MAX_UINT32, 'lockPeriodSeconds');
  return beginCell()
    .storeAddress(coerce(params.pool))
    .storeAddress(coerce(params.periodMinter))
    .storeAddress(coerce(params.owner))
    .storeRef(
      beginCell()
        .storeUint(params.lockPeriodSeconds, 32)
        .storeUint(FRESH_STORAGE_TAIL_VALUE, FRESH_STORAGE_TAIL_BITS)
        .endCell(),
    )
    .endCell();
}

/**
 * Where a staker's StakeWallet lives for one pool and one lock period.
 *
 * The address exists whether or not anything is deployed there — that is
 * the point. A user who has never staked has a perfectly well-defined
 * StakeWallet address whose account is simply `nonexist`.
 *
 * This function does NOT apply the pool's whitelist or check that the lock
 * period exists; it is arithmetic, not policy. Use
 * {@link resolveStakeWalletAddress} when you want the contract's answer.
 */
export function deriveStakeWalletAddress(params: StakeWalletDerivation): string {
  return toFriendly(
    contractAddress(WORKCHAIN, {
      code: params.stakeWalletCode,
      data: stakeWalletData(params),
    }),
  );
}

/**
 * A referrer's ReferrerWallet contract.
 *
 * `data = begin_cell().store_slice(referrer_address).end_cell()`
 * (imports/state_inits.fc:36-39). The owner is the referrer's MAIN wallet,
 * which is also their public ref code — the address a `?ref=` link
 * carries.
 */
export function deriveReferrerWalletAddress(owner: AddressLike): string {
  return toFriendly(
    contractAddress(WORKCHAIN, {
      code: referrerWalletCode(),
      data: beginCell().storeAddress(coerce(owner)).endCell(),
    }),
  );
}

/**
 * A staker's InviteeWallet contract — the account that records which
 * referrer they are permanently bound to.
 *
 * Same one-address data cell as the ReferrerWallet, different code
 * (imports/state_inits.fc:31-34).
 */
export function deriveInviteeWalletAddress(owner: AddressLike): string {
  return toFriendly(
    contractAddress(WORKCHAIN, {
      code: inviteeWalletCode(),
      data: beginCell().storeAddress(coerce(owner)).endCell(),
    }),
  );
}

/**
 * The pool state {@link resolveStakeWalletAddress} needs.
 *
 * Declared structurally rather than importing `PoolStorage` so this module
 * stays free of any dependency on the RPC layer — `PoolStorage` from
 * `./pool.js` satisfies it as-is.
 */
export interface StakeWalletResolutionSource {
  /** The pool contract itself. */
  address: string;
  /** Pool storage slot 4. */
  stakeWalletCode: Cell;
  /** Pool storage slot 13, decoded. */
  lockPeriods: readonly LockPeriod[];
  /** Pool storage slot 14, decoded. `null` means the pool is open to everyone. */
  whitelist: ReadonlySet<string> | null;
}

/**
 * The offline equivalent of `get_stake_wallet_address`, guards included.
 *
 * The contract does three things (staking_pool/get_methods.fc:23-41) and
 * this reproduces all three, because a caller that only replicated the
 * arithmetic would hand a user an address the pool would never use:
 *
 *   1. **Whitelist** — if `storage::whitelist` is non-null and the owner
 *      is not in it, return `null_addr()` (:25-30). Staking would revert
 *      with `exc::INCORRECT_SENDER` = 50 (staking_pool/main.fc:53).
 *   2. **Lock period must exist** — a key miss returns `null_addr()`
 *      (:31-34). Staking would revert with `exc::INCORRECT_LOCK_PERIOD` = 47.
 *   3. Otherwise derive from the period's `minter_address` (:35-40).
 *
 * `null` therefore means exactly what the contract's `addr_none` means:
 * "this pool will not accept this owner at this period", not "the wallet
 * is not deployed yet". Those are different states and only the second is
 * normal.
 *
 * Combines the spec's `pool` and `poolStorage` arguments: `PoolStorage`
 * already carries the pool's own address, and taking it twice invites the
 * two to disagree.
 */
export function resolveStakeWalletAddress(
  pool: StakeWalletResolutionSource,
  owner: AddressLike,
  lockPeriodSeconds: number,
): string | null {
  if (pool.whitelist !== null && !pool.whitelist.has(addrKey(owner))) return null;

  const period = pool.lockPeriods.find((entry) => entry.seconds === lockPeriodSeconds);
  if (!period) return null;

  return deriveStakeWalletAddress({
    pool: pool.address,
    periodMinter: period.minterAddress,
    owner,
    lockPeriodSeconds,
    stakeWalletCode: pool.stakeWalletCode,
  });
}

function coerce(value: AddressLike) {
  return typeof value === 'string' ? parseAddress(value) : value;
}
