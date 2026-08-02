/**
 * Gram budgets: how much value each action must attach to its message.
 *
 * The individual constants live in `core/constants.ts`, each carrying the
 * `file:line` it was traced from — this module never restates a number,
 * it only composes them. Nothing else in the package may write a gas
 * literal; if a calculator is missing, add it here.
 *
 * Two different quantities are in play and they are easy to confuse:
 *
 *  - the value attached to the OUTER message (what these functions
 *    return), and
 *  - `forward_ton_amount`, the slice of that value a jetton transfer
 *    passes on to the recipient's notification handler.
 *
 * A stake pays both: `GAS_STAKE_JETTONS` is forwarded to the pool and
 * `GAS_SEND_JETTON` covers the jetton wallets' own hop, so the outer
 * message carries their sum. A direct-to-contract op (unstake, claim,
 * owner ops) pays only its own budget.
 *
 * Every figure is the *attached value*, not TVM gas units. The contract
 * recomputes its own requirement from the current forward fee — e.g.
 * `stake_required_gas(fwd_fee)`, staking_pool/main.fc:48 — and throws
 * `EXIT_CODES.OUT_OF_GAS` when the attached value falls short. The
 * headroom exists so a forward-fee bump does not start reverting sends.
 */
import { assertNonNegative, assertSafeUint } from '../core/assert.js';
import {
  GAS_ADD_REWARDS,
  GAS_ADD_REWARD_JETTONS,
  GAS_CANCEL_UNSTAKE,
  GAS_CLAIM_COMMISSIONS,
  GAS_CLAIM_REFERRAL_BASE,
  GAS_CLAIM_REFERRER_REWARDS,
  GAS_CLAIM_REWARDS,
  GAS_DEPLOY_POOL_V2,
  GAS_HEADROOM,
  GAS_INSTANT_UNSTAKE,
  GAS_REQUEST_UNSTAKE,
  GAS_SEND_JETTON,
  GAS_SET_LOCK_WALLET,
  GAS_STAKE_JETTONS,
} from '../core/constants.js';

/**
 * Stake: `GAS_STAKE_JETTONS` reaches the pool as `forward_ton_amount`,
 * `GAS_SEND_JETTON` is consumed by the two jetton wallets on the way.
 */
export function stakeGasNano(): bigint {
  return GAS_STAKE_JETTONS + GAS_SEND_JETTON + GAS_HEADROOM;
}

/** A deferred unstake request, sent straight to the StakeWallet. */
export function unstakeRequestGasNano(): bigint {
  return GAS_REQUEST_UNSTAKE + GAS_HEADROOM;
}

/**
 * A forced unstake pays the pool's `unstake_fee` ON TOP of the gas —
 * stake_wallet/main.fc:218 checks
 *   `msg_value >= unstake_jettons_required_gas(fwd_fee)
 *                 + force_unstake * storage::unstake_fee`
 * and reverts with OUT_OF_GAS otherwise. The fee is nanoGram and is read
 * from the pool's `get_storage_data()` slot 15; it is NOT the
 * `unstake_commission`, which is a jetton-side basis-point cut.
 *
 * The union makes the fee impossible to forget: there is no way to say
 * `forceUnstake: true` without supplying it.
 */
export type InstantUnstakeGasArgs =
  | { forceUnstake?: false }
  | { forceUnstake: true; unstakeFeeNano: bigint };

/** An instant unstake, plus the pool's `unstake_fee` when forced. */
export function instantUnstakeGasNano(args: InstantUnstakeGasArgs = {}): bigint {
  const fee = args.forceUnstake === true ? assertNonNegative(args.unstakeFeeNano, 'unstakeFeeNano') : 0n;
  return GAS_INSTANT_UNSTAKE + GAS_HEADROOM + fee;
}

/**
 * Claim: one jetton transfer per reward token leaves the pool, so the
 * budget scales with how many were selected.
 */
export function claimRewardsGasNano(rewardJettonCount: number): bigint {
  assertSafeUint(rewardJettonCount, 'rewardJettonCount');
  return GAS_CLAIM_REWARDS + GAS_SEND_JETTON * BigInt(rewardJettonCount) + GAS_HEADROOM;
}

/** Cancelling queued unstake requests, straight to the StakeWallet. */
export function cancelUnstakeGasNano(): bigint {
  return GAS_CANCEL_UNSTAKE + GAS_HEADROOM;
}

/** Owner op, sent straight to the pool. */
export function addRewardJettonsGasNano(): bigint {
  return GAS_ADD_REWARD_JETTONS + GAS_HEADROOM;
}

/**
 * Owner op carried by a jetton transfer, so it pays the transfer hop too.
 */
export function addRewardsGasNano(): bigint {
  return GAS_ADD_REWARDS + GAS_SEND_JETTON + GAS_HEADROOM;
}

/** Owner op, sent straight to the pool. */
export function claimCommissionsGasNano(): bigint {
  return GAS_CLAIM_COMMISSIONS + GAS_HEADROOM;
}

/**
 * Pool creation. `GAS_DEPLOY_POOL_V2` is forwarded to the factory (it is
 * a MESSAGE FIELD — `forward_ton_amount` — so it is part of the BOC and
 * cannot be tuned without breaking parity), `GAS_SEND_JETTON` pays the
 * two jetton wallets on the way.
 *
 * The forwarded 0.15 Gram is a FLAT figure while the factory's own
 * requirement grows with the number of lock periods — it deploys one
 * st-jetton minter per period at `tons::DEPLOY_MINTER` = 0.01 Gram each
 * and re-checks `gas_required <= msg_value` at the end
 * (pool_factory/main.fc:64-65). The forwarded budget is therefore a
 * ceiling on how many periods one deploy can afford, and this package
 * does not compute where that ceiling falls — the factory's figure
 * includes a `get_compute_fee` term sampled at execution time
 * (main.fc:64), which is not knowable locally. A caller creating an
 * unusually many-period pool should raise
 * `JVaultOptions.gasHeadroomNano`, which adds to the outer value without
 * touching the signed payload.
 */
export function deployPoolGasNano(): bigint {
  return GAS_DEPLOY_POOL_V2 + GAS_SEND_JETTON + GAS_HEADROOM;
}

/**
 * `set_lock_wallet`, straight to the pool. No `GAS_HEADROOM` term: the
 * requirement is `10**7 + 10**7` and only the difference goes on the
 * wire, the other half being the wallet's own stipend.
 */
export function setLockWalletGasNano(): bigint {
  return GAS_SET_LOCK_WALLET;
}

/**
 * The per-pool Gram the referral claim dict stores as its VALUE, next to
 * that pool's wallet list. The ReferrerWallet forwards exactly this much
 * to the pool, which then pays one jetton transfer per selected wallet.
 *
 * This is a MESSAGE FIELD, not just a budget: it is serialized into the
 * body by `buildClaimRefRewardsBody`, so changing it changes the BOC.
 */
export function referralClaimPerPoolNano(rewardJettonCount: number): bigint {
  assertSafeUint(rewardJettonCount, 'rewardJettonCount');
  return GAS_CLAIM_REFERRER_REWARDS + GAS_SEND_JETTON * BigInt(rewardJettonCount);
}

/**
 * Total attached to a referral claim: a flat base plus every pool's
 * per-pool value. The requirement is `10**7 + 0.1 Gram + Sum(...)` and
 * only `required - 10**7` goes on the wire, the stipend being the
 * wallet's own contribution — hence no `GAS_HEADROOM` term here.
 */
export function claimReferralRewardsGasNano(
  rewardJettonCountsPerPool: readonly number[],
): bigint {
  let total = GAS_CLAIM_REFERRAL_BASE;
  for (const count of rewardJettonCountsPerPool) {
    total += referralClaimPerPoolNano(count);
  }
  return total;
}
