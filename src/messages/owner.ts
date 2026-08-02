import { beginCell } from '@ton/core';
import type { Cell } from '@ton/core';
import { assertNonEmptyArray, assertPositive, assertUintInRange } from '../core/assert.js';
import { GAS_ADD_REWARDS, LIMITS, OP } from '../core/constants.js';
import { addressListDict } from '../core/dict.js';
import { LimitExceededError, ValidationError } from '../core/errors.js';
import { nextQueryId } from '../core/query-id.js';
import { buildJettonTransferBody } from './jetton.js';

/**
 * Pool-owner operations — but only TWO of the three are actually gated on
 * the creator.
 *
 * `ADD_REWARD_JETTONS` (staking_pool/main.fc:147) and `CLAIM_COMMISSIONS`
 * (:177) both open with
 * `throw_unless(exc::INCORRECT_SENDER, equal_slices(sender_address, storage::creator_address))`,
 * so for those two a UI that hides them is a convenience and the contract
 * is the guard.
 *
 * **`ADD_REWARDS` is NOT gated.** The creator check is commented out in
 * the frozen source (main.fc:105), and the branch's only sender test is
 * `throw_unless(exc::INCORRECT_JETTON, …)` against the pool's registered
 * reward-jetton wallets (:106-107). Anyone holding a registered reward
 * jetton can open a stream on any pool; the pool skims its commission
 * either way (:111-112). Do not rely on the chain to keep a
 * non-creator out of `buildAddRewardsBody` — it will not.
 */

/** Timestamps are `store_uint(..., 32)`. */
const MAX_UINT32 = 0xffff_ffff;

/**
 * Register reward tokens the pool will accept.
 *
 * TL-B, staking_pool/main.fc:146-152:
 *   add_reward_jettons#10676ae7 query_id:uint64
 *                               wallets:(HashmapE 267 Unit)
 *
 * The keys are the POOL'S OWN JETTON WALLET for each reward token. The
 * contract stores them verbatim (`dict_add_builder?(267, reward_jetton,
 * ...)`, main.fc:153) and later matches incoming reward deposits against
 * them by `sender_address` (main.fc:106) — which IS the pool's wallet for
 * that token. Registering masters produces a pool that accepts no rewards
 * at all and cannot be un-registered.
 */
export function buildAddRewardJettonsBody(
  poolJettonWallets: readonly string[],
  queryId?: bigint,
): Cell {
  assertNonEmptyArray(poolJettonWallets, 'poolJettonWallets');
  const dict = addressListDict(poolJettonWallets);
  // main.fc:155 throws HASHMAP_OVERFLOW past this, AFTER partially
  // applying the dict — so refuse locally rather than half-register.
  if (dict.size > LIMITS.REWARD_JETTONS) {
    throw new LimitExceededError(
      `A pool accepts at most ${String(LIMITS.REWARD_JETTONS)} reward jettons`,
      { limit: LIMITS.REWARD_JETTONS, actual: dict.size },
    );
  }
  return beginCell()
    .storeUint(OP.ADD_REWARD_JETTONS, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .storeDict(dict)
    .endCell();
}

export interface AddRewardsBodyArgs {
  /** Base units of the reward jetton, commission INCLUSIVE. */
  jettonAmount: bigint;
  /** The pool. The reward jetton must already be registered on it. */
  poolAddress: string;
  /** The creator's wallet — receives the excess Gram. */
  senderAddress: string;
  /** Unix SECONDS. Must not be in the past when the message lands. */
  startTime: number;
  /** Unix SECONDS, strictly after `startTime`. */
  endTime: number;
  queryId?: bigint;
}

/**
 * Fund a linear reward stream.
 *
 * The creator sends reward jettons to the pool; the forward payload
 * carries the distribution window. TL-B, staking_pool/main.fc:102-114:
 *
 *   add_rewards#db16ac95 start_time:uint32 end_time:uint32
 *
 * As with a stake there is no query_id in the payload, and the pool
 * requires `now() <= start_time < end_time` (main.fc:116) or it bounces
 * the jettons back with `EXIT_CODES.INCORRECT_DISTRIBUTION_PERIOD`. It
 * also skims `rewards_commission` off the top (main.fc:111-112), so the
 * amount that actually streams is less than `jettonAmount`.
 *
 * The payload is stored as a REFERENCE. Production's own comment calls
 * this "the inline forward payload" while its code emits
 * `storeBit(1).storeRef(...)` —
 * the code is what is deployed, so the ref form is what is pinned here.
 */
export function buildAddRewardsBody(args: AddRewardsBodyArgs): Cell {
  assertPositive(args.jettonAmount, 'jettonAmount');
  assertUintInRange(args.startTime, MAX_UINT32, 'startTime');
  assertUintInRange(args.endTime, MAX_UINT32, 'endTime');
  if (args.endTime <= args.startTime) {
    throw new ValidationError(
      `endTime (${String(args.endTime)}) must be after startTime (${String(args.startTime)})`,
      { value: args.endTime },
    );
  }
  return buildJettonTransferBody({
    amount: args.jettonAmount,
    destination: args.poolAddress,
    responseDestination: args.senderAddress,
    forwardTonAmount: GAS_ADD_REWARDS,
    forwardPayload: beginCell()
      .storeUint(OP.ADD_REWARDS, 32)
      .storeUint(args.startTime, 32)
      .storeUint(args.endTime, 32)
      .endCell(),
    queryId: args.queryId,
  });
}

/**
 * Withdraw the deposit + unstake commissions the pool has accrued.
 *
 * TL-B, staking_pool/main.fc:174-178:
 *   claim_commissions#bca8f067 query_id:uint64
 *
 * Body-less beyond the header: the contract sends `collected_commissions`
 * in full to the creator and zeroes the counter (main.fc:180-183).
 */
export function buildClaimCommissionsBody(queryId?: bigint): Cell {
  return beginCell()
    .storeUint(OP.CLAIM_COMMISSIONS, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .endCell();
}
