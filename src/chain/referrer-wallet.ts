import { Dictionary } from '@ton/core';
import type { Cell, DictionaryValue, Slice } from '@ton/core';
import type { AddressLike } from '../core/address.js';
import { toFriendly } from '../core/address.js';
import { ContractNotDeployedError, ProviderError } from '../core/errors.js';
import type { RequestOptions, TonProvider } from '../providers/types.js';
import { deriveReferrerWalletAddress } from './derive.js';
import { openStack } from './stack.js';

/**
 * `ReferrerWallet` reads.
 *
 * Authority: referrer_wallet/get_methods.fc:1-7 and
 * referrer_wallet/storage.fc:1-19.
 *
 * ── THE UNINITED READ ────────────────────────────────────────────────
 * `get_storage_data` has TWO return shapes:
 *
 *     if (init?) { return (owner, revenue_share, pools_dict, invitee_code); }
 *     return (owner, 0, null(), null());                       ;; :6
 *
 * A ReferrerWallet exists in that second state for real: it is deployed
 * with a data cell holding nothing but the owner address
 * (imports/state_inits.fc:36-39) and only gains the rest when its first
 * message lands. Slots 2 and 3 are then TVM nulls.
 *
 * `staking-v2/src/wrappers/ReferrerWallet.ts:128` reads
 * that slot with `readCell()`, which throws `Not a cell` on exactly the
 * accounts a referral flow has to probe. This module uses the optional
 * reads, which is the whole reason it exists rather than reusing the
 * wrapper.
 *
 * Both "no code at all" and "code but uninited" collapse to
 * `deployed: false` — the domain distinction that matters is "is there
 * anything to link to or claim", and the answer is no either way. That is
 * also what {@link import('../domain/types.js').ReferrerAccount.deployed}
 * documents.
 */

/** The arity of `referrer_wallet::get_storage_data`, in BOTH branches. */
const REFERRER_TUPLE_LENGTH = 4;

/** One reward checkpoint a referrer holds for one pool. */
export interface ReferrerRewardCheckpoint {
  /** Joins to `RewardStream.poolJettonWallet` — a WALLET, not a master. */
  poolJettonWallet: string;
  lastDistributed: bigint;
  unclaimed: bigint;
}

/** One entry of `storage::pools_dict` (referrer_wallet/storage.fc:4). */
export interface ReferrerPoolEntry {
  /** uint32 dict key. Matches `PoolStorage.poolId` — NOT a pool address. */
  poolId: number;
  /**
   * Invitees' multiplier-weighted balances, already scaled by
   * {@link ReferrerWalletState.revenueShareBps} (referrer_wallet/main.fc:59).
   * This is the `balance` term of the referral reward projection.
   */
  inviteesBalance: bigint;
  /**
   * An update to this pool is in flight. Claiming reverts with
   * `exc::HAS_PENDING_REQUEST` = 56 (referrer_wallet/main.fc:134).
   *
   * The contract's test is this bit AND {@link pendingChange} read as one
   * 122-bit signed integer (:133), and the two DO come apart — an upgrade
   * leaves a non-zero `pendingChange` beside a `false` flag (:176-179).
   * Test both.
   */
  hasPendingRequest: boolean;
  /**
   * Balance delta waiting to be applied. **SIGNED int121**
   * (`store_int(pending_change, 121)`, referrer_wallet/functions.fc:5) —
   * an invitee unstaking produces a negative one, and reading it as a
   * uint turns −1 into 2^121−1.
   */
  pendingChange: bigint;
  /** Ascending by the 267-bit key. */
  rewards: ReferrerRewardCheckpoint[];
}

export interface ReferrerWalletState {
  /** The ReferrerWallet contract address (derived, always defined). */
  address: string;
  /**
   * The referrer's MAIN wallet — also their public ref code.
   *
   * `null` only when the account has no code AND the read started from
   * the contract address, in which case the owner is genuinely unknown:
   * the address is a hash and does not reveal it. Reads that started from
   * an owner ({@link readReferrerWalletByOwner}) always fill it in.
   */
  ownerAddress: string | null;
  /**
   * `false` when the account has no code, OR has code but has never been
   * inited. Never write an undeployed referrer into a stake payload: the
   * pool would deploy an InviteeWallet bound to a wallet that cannot
   * accrue (staking_pool/main.fc:56-60).
   */
  deployed: boolean;
  /**
   * uint16, basis points (`REVENUE_SHARE_DIVIDER` = 10000). `0` when not
   * deployed — which the contract itself returns (get_methods.fc:6).
   */
  revenueShareBps: number;
  /** Empty when not deployed. */
  pools: ReferrerPoolEntry[];
  /** The invitee code this referrer deploys with. `null` when not deployed. */
  inviteeWalletCode: Cell | null;
}

/* ── Dictionary codecs ─────────────────────────────────────────── */

function readOnly(what: string): never {
  throw new ProviderError(`${what} is decoded read-only; the SDK never writes referrer storage`);
}

const REWARD_CHECKPOINT_VALUE: DictionaryValue<Omit<ReferrerRewardCheckpoint, 'poolJettonWallet'>> =
  {
    serialize: () => readOnly('rewards_dict'),
    parse: (cs: Slice) => ({
      lastDistributed: cs.loadUintBig(256),
      unclaimed: cs.loadCoins(),
    }),
  };

/**
 * Value of `pools_dict`:
 * `invitees_balance (Coins), has_pending_request (int1),
 *  pending_change (int121, SIGNED), rewards_dict (HashmapE)`
 * — referrer_wallet/storage.fc:4, written at functions.fc:5 and :14.
 */
const POOL_ENTRY_VALUE: DictionaryValue<Omit<ReferrerPoolEntry, 'poolId'>> = {
  serialize: () => readOnly('pools_dict'),
  parse: (cs: Slice) => ({
    inviteesBalance: cs.loadCoins(),
    hasPendingRequest: cs.loadBit(),
    pendingChange: cs.loadIntBig(121),
    rewards: [...cs.loadDict(Dictionary.Keys.Address(), REWARD_CHECKPOINT_VALUE)].map(
      ([wallet, value]) => ({
        poolJettonWallet: toFriendly(wallet),
        lastDistributed: value.lastDistributed,
        unclaimed: value.unclaimed,
      }),
    ),
  }),
};

/* ── Reads ─────────────────────────────────────────────────────── */

/**
 * Read a referrer's ReferrerWallet by its OWNER (main wallet / ref code).
 *
 * Derives the contract address offline — that derivation is the only way
 * to find it, since a `?ref=` link carries the main wallet — then reads
 * it. Never throws for a missing or uninited contract; that is
 * `deployed: false`.
 */
export async function readReferrerWalletByOwner(
  provider: TonProvider,
  owner: AddressLike,
  opts?: RequestOptions,
): Promise<ReferrerWalletState> {
  return read(provider, deriveReferrerWalletAddress(owner), toFriendly(owner), opts);
}

/**
 * Read a ReferrerWallet by its own contract address.
 *
 * `ownerAddress` comes back from the contract in BOTH return branches, so
 * it is authoritative even for an uninited (but deployed) account. It is
 * only unknown when there is no code at all.
 */
export async function readReferrerWallet(
  provider: TonProvider,
  address: AddressLike,
  opts?: RequestOptions,
): Promise<ReferrerWalletState> {
  return read(provider, toFriendly(address), null, opts);
}

async function read(
  provider: TonProvider,
  wallet: string,
  knownOwner: string | null,
  opts?: RequestOptions,
): Promise<ReferrerWalletState> {
  const method = 'get_storage_data';

  let result;
  try {
    result = await provider.runGetMethod({ address: wallet, method }, opts);
  } catch (error) {
    if (error instanceof ContractNotDeployedError) {
      return notDeployed(wallet, knownOwner);
    }
    throw error;
  }

  const stack = openStack(result, { method, address: wallet, length: REFERRER_TUPLE_LENGTH });

  const ownerAddress = stack.address('owner_address');
  const revenueShareBps = stack.uint('revenue_share');
  const poolsDict = stack.cellOpt('pools_dict');
  const inviteeWalletCode = stack.cellOpt('invitee_wallet_code');

  // The uninited branch returns `(owner, 0, null(), null())`. The invitee
  // code is the discriminator: a live ReferrerWallet always stores one
  // (referrer_wallet/storage.fc:17 `load_ref`, which cannot be null),
  // whereas a null pools_dict on its own is just a referrer with no
  // invitees yet — captured on mainnet, and very much deployed.
  if (inviteeWalletCode === null) return notDeployed(wallet, ownerAddress);

  return {
    address: wallet,
    ownerAddress,
    deployed: true,
    revenueShareBps,
    pools: decodePools(poolsDict),
    inviteeWalletCode,
  };
}

function notDeployed(address: string, ownerAddress: string | null): ReferrerWalletState {
  return {
    address,
    ownerAddress,
    deployed: false,
    revenueShareBps: 0,
    pools: [],
    inviteeWalletCode: null,
  };
}

function decodePools(root: Cell | null): ReferrerPoolEntry[] {
  if (!root) return [];
  const dict = Dictionary.loadDirect(Dictionary.Keys.Uint(32), POOL_ENTRY_VALUE, root);
  return [...dict]
    .map(([poolId, value]) => ({ poolId, ...value }))
    .sort((a, b) => a.poolId - b.poolId);
}
