/**
 * Reward projection — CONTRACT-EXACT.
 *
 * The chain settles rewards lazily: `distributed_rewards` on the pool and
 * `last_distributed / unclaimed` on the StakeWallet are only advanced when
 * somebody sends a message. Between messages, "what is claimable right
 * now" exists nowhere on-chain and has to be recomputed off-chain. This
 * module is that recomputation, and it is the number a user is about to
 * act on, so it reproduces the FunC arithmetic operation for operation
 * rather than approximating it.
 *
 * Authority — staking-v2/src/contracts/staking_pool/functions.fc:
 *
 *     int get_distributed_rewards(int distribution_speed, int start_time, int time_now) inline {   ;; :1
 *         return (storage::tvl_with_multipliers ?
 *                 muldiv(
 *                     muldiv(distribution_speed, DISTRIBUTED_REWARDS_DIVIDER, DISTRIBUTION_SPEED_DIVIDER),
 *                     time_now - start_time,
 *                     storage::tvl_with_multipliers
 *                 ) : 0);
 *     }
 *
 *     user_unclaimed_rewards += muldiv(muldiv(distributed_rewards - user_distributed_rewards,   ;; :81
 *                                             user_jetton_balance, DISTRIBUTED_REWARDS_DIVIDER),
 *                                      reward_multiplier, REWARD_MULTIPLIER_DIVIDER);
 *
 * `send_rewards` (:138) computes the identical expression against a
 * `distributed_rewards_view` that adds the in-flight partial windows, so
 * the claim path and the accounting path agree — which is why one
 * projection here serves both.
 *
 * ── THIS FILE IS A CORRECTION, NOT A PORT ──────────────────────────────
 * Three existing implementations of this maths disagree with the
 * contract. Each divergence is called out at the line that fixes it:
 *   [1] fused vs nested division   — see `projectStreamDistributed`
 *   [2] float multiply on 2^53+    — see `projectPendingReward`
 *   [3] a third form in a test helper — see the note under [1]
 */
import {
  DISTRIBUTED_REWARDS_DIVIDER,
  DISTRIBUTION_SPEED_DIVIDER,
  REWARD_MULTIPLIER_DIVIDER,
} from '../core/constants.js';
import { muldiv } from '../core/bigint.js';
import type { PendingReward, RewardDeposit, RewardStream } from '../domain/types.js';

/** The three deposit fields the projection reads. {@link RewardDeposit} satisfies it. */
export type RewardDepositView = Pick<
  RewardDeposit,
  'distributionSpeedPerDay' | 'cursorTime' | 'endTime'
>;

/** The two stream fields the projection reads. {@link RewardStream} satisfies it. */
export interface RewardStreamView {
  distributedRewards: bigint;
  deposits: readonly RewardDepositView[];
}

/**
 * Project a stream's `distributed_rewards` accumulator (scaled by 10^38)
 * forward from its last persisted value to `nowSec`.
 *
 * Mirrors the deposit loop of `update_rewards_dict`
 * (staking_pool/functions.fc:60-77), whose three branches are:
 *
 *   - `start_time >= time_now` -> the deposit is skipped entirely (:64).
 *     A future deposit contributes nothing, and one whose cursor was
 *     already advanced to this very second contributes nothing either.
 *   - `end_time <= time_now`   -> the window is over. The contract deletes
 *     the deposit and folds in `get_distributed_rewards(speed, start, END)`
 *     (:66-70). Deletion is LAZY — it only happens when a staker-triggered
 *     message runs the loop — so an expired deposit is routinely still
 *     sitting in storage, still owing its final slice. It MUST be included.
 *   - otherwise                -> accrue to `time_now` and move the cursor (:71-74).
 *
 * Both accruing branches are `min(now, endTime) - cursorTime` seconds, so
 * they collapse into one expression here.
 *
 * `tvlWithMultipliers <= 0` -> the ternary in `get_distributed_rewards`
 * yields 0 for every deposit and the accumulator does not move.
 */
export function projectStreamDistributed(
  stream: RewardStreamView,
  tvlWithMultipliers: bigint,
  nowSec: number,
): bigint {
  if (tvlWithMultipliers <= 0n) return stream.distributedRewards;

  let distributed = stream.distributedRewards;
  for (const deposit of stream.deposits) {
    // functions.fc:64 — `if (start_time < time_now)`, i.e. skip on `>=`.
    if (deposit.cursorTime >= nowSec) continue;
    const elapsed = BigInt(Math.min(nowSec, deposit.endTime) - deposit.cursorTime);

    // DIVERGENCE [1] — the contract floors TWICE, and we must too.
    //
    // functions.fc:3-7 is `muldiv(muldiv(speed, 10^38, 86400), dt, tvl)`:
    // the inner `muldiv` truncates the per-second rate before the outer one
    // ever sees it. 10^38 / 86400 is not an integer (86400 = 2^7·3^3·5^2 and
    // 10^38 = 2^38·5^38 carries no factor of 3), so that inner truncation
    // always discards a remainder and the two forms are NOT equal.
    //
    // Corrects the form the JVault web app renders, which fuses them
    // into one division:
    //     floorDivBig(speed * span * DRD, DISTRIBUTION_DIVIDER_V2 * tvl)
    // and therefore over-reports by up to ~(dt / tvl) + 1 accumulator ulps.
    //
    // [3] staking-v2/src/wrappers/StakeWallet.ts:245
    // (inside `getAvailableRewards`, declared at :227) uses a third,
    // also-fused form — `speed * dt * DRD / (DSD * tvl)`. It is a test
    // helper with a known-defective sibling (ReferrerWallet.ts:128); it is
    // not authority and is deliberately not followed.
    distributed += muldiv(
      muldiv(deposit.distributionSpeedPerDay, DISTRIBUTED_REWARDS_DIVIDER, DISTRIBUTION_SPEED_DIVIDER),
      elapsed,
      tvlWithMultipliers,
    );
  }
  return distributed;
}

export interface PendingRewardInput {
  /** The stream accumulator projected to `now` — {@link projectStreamDistributed}. */
  poolDistributed: bigint;
  /** The holder's checkpoint (`last_distributed_rewards`, uint256). */
  userLastDistributed: bigint;
  /** Already-settled rewards the holder has not claimed yet (coins). */
  userUnclaimed: bigint;
  /**
   * The balance the reward accrues on: `jetton_balance` for a staker
   * (staking_pool/main.fc:337), `invitees_balance` for a referrer (:293).
   */
  balance: bigint;
  /** Raw uint16 weight, denominator 1000. 1000 = 1.0x. */
  rewardMultiplierPerMille: number;
}

/**
 * Claimable base units for one holder against one reward stream.
 *
 * Exactly staking_pool/functions.fc:81 (and :138 on the claim path):
 *
 *     unclaimed + muldiv(muldiv(delta, balance, 10^38), multiplier, 1000)
 *
 * The nesting is the whole point: the 10^38 division happens FIRST, on the
 * unweighted product, and only the truncated result is weighted. Reordering
 * changes the answer by up to `multiplier/1000` base units.
 */
export function projectPendingReward(input: PendingRewardInput): bigint {
  const delta = input.poolDistributed - input.userLastDistributed;

  // DIVERGENCE [2] — integer `muldiv`, never a float multiply.
  //
  // Corrects the form the JVault web app renders:
  //     const deltaTimesBal = (poolDistributed - userDistributed) * jettonBalance;
  //     const scaled = Math.trunc(Number(deltaTimesBal) * multiplier);
  //     const unclaimed = base + floorDivBig(BigInt(scaled), DRD);
  // Two defects in three lines. `Number(deltaTimesBal)` is routinely a
  // 130-bit integer — well past 2^53 — so the conversion is already lossy
  // before the float multiply. And it applies the multiplier BEFORE the
  // 10^38 division, whereas the contract divides first; that reordering
  // alone shifts the result by up to `multiplier` base units. Both are
  // payout-visible: our vectors show a 2-unit gap at 2.5x on ordinary
  // inputs (see test/fixtures/rewards-vectors.json).
  return (
    input.userUnclaimed +
    muldiv(
      muldiv(delta, input.balance, DISTRIBUTED_REWARDS_DIVIDER),
      BigInt(input.rewardMultiplierPerMille),
      REWARD_MULTIPLIER_DIVIDER,
    )
  );
}

/**
 * The referral projection is this same function with
 * `rewardMultiplierPerMille = 1000` and `balance = inviteesBalance`.
 *
 * Confirmed at staking_pool/main.fc:298 —
 *   `update_rewards_dict(REWARD_MULTIPLIER_DIVIDER, invitees_balance, …)`
 * — and on the claim path at main.fc:281,
 *   `send_rewards(in_msg_body, referrer_address, REWARD_MULTIPLIER_DIVIDER, …)`.
 *
 * Passing the divider itself as the multiplier makes the weighting a no-op:
 * a referrer earns at a flat 1.0x regardless of which lock periods their
 * invitees chose. The lock-period weighting is already baked into
 * `invitees_balance`, which the ReferrerWallet accumulates from
 * multiplier-scaled `balance_change` deltas (staking_pool/main.fc:351-358).
 */
export function projectReferralPendingReward(
  input: Omit<PendingRewardInput, 'balance' | 'rewardMultiplierPerMille'> & {
    inviteesBalance: bigint;
  },
): bigint {
  return projectPendingReward({
    poolDistributed: input.poolDistributed,
    userLastDistributed: input.userLastDistributed,
    userUnclaimed: input.userUnclaimed,
    balance: input.inviteesBalance,
    rewardMultiplierPerMille: Number(REWARD_MULTIPLIER_DIVIDER),
  });
}

/** A holder's checkpoint for one stream, keyed by the stream's `poolJettonWallet`. */
export interface UserRewardCheckpoint {
  lastDistributed: bigint;
  unclaimed: bigint;
}

export interface ProjectPendingRewardsParams {
  streams: readonly RewardStream[];
  /**
   * Keyed by {@link RewardStream.poolJettonWallet}. Use `addrKey()` from
   * `core/address.ts` on BOTH sides — a friendly-vs-raw key mismatch here
   * reads as "no checkpoint", which silently over-reports the reward by
   * the holder's entire history.
   */
  checkpoints: ReadonlyMap<string, UserRewardCheckpoint>;
  /** `Pool.tvlWithMultipliers`, the denominator of every stream. */
  tvlWithMultipliers: bigint;
  balance: bigint;
  rewardMultiplierPerMille: number;
  nowSec: number;
  /** Applied to `poolJettonWallet` before the map lookup. Defaults to identity. */
  keyOf?: (poolJettonWallet: string) => string;
}

/**
 * Project every stream of a pool for one holder. A missing checkpoint means
 * the holder has never been settled against that stream, which the contract
 * reads as `(0, 0)` (staking_pool/functions.fc:80).
 *
 * Emits a row per stream including zero-amount ones — a caller filtering
 * for display should do so explicitly, because "0 right now" and "not a
 * reward token of this pool" are different states and only the first is
 * worth showing.
 */
export function projectPendingRewards(params: ProjectPendingRewardsParams): PendingReward[] {
  const keyOf = params.keyOf ?? ((value: string) => value);
  return params.streams.map((stream) => {
    const checkpoint = params.checkpoints.get(keyOf(stream.poolJettonWallet));
    return {
      poolJettonWallet: stream.poolJettonWallet,
      jetton: stream.jetton,
      amount: projectPendingReward({
        poolDistributed: projectStreamDistributed(stream, params.tvlWithMultipliers, params.nowSec),
        userLastDistributed: checkpoint?.lastDistributed ?? 0n,
        userUnclaimed: checkpoint?.unclaimed ?? 0n,
        balance: params.balance,
        rewardMultiplierPerMille: params.rewardMultiplierPerMille,
      }),
    };
  });
}
