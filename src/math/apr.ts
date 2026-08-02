/**
 * APR estimation — DISPLAY ONLY.
 *
 * Unlike everything else under `math/`, this is not a mirror of anything
 * on-chain. The contracts have no concept of an APR: they stream a fixed
 * number of reward base units per day into a pool whose weighted TVL moves
 * every block. Turning that into a percentage requires prices, which are
 * off-chain, mutable and frequently wrong, plus the assumption that both
 * the current TVL and the current stream rate hold for a year — which is
 * false the moment anyone stakes, unstakes or funds a new reward deposit.
 *
 * So: fine for a card, never for a decision. Nothing in this module feeds
 * a message body.
 *
 * It returns `null` — never `0` — whenever the denominator is missing or
 * zero. Zero is a legitimate APR (a pool whose streams have all ended);
 * "we cannot compute this" is not the same statement, and collapsing the
 * two is how a UI ends up advertising 0% on a pool that is simply missing
 * a price feed.
 */
import { fromUnits } from '../core/units.js';
import type { RewardDeposit, RewardStream } from '../domain/types.js';

/** Compounding is not modelled; a plain 365-day year is the convention here. */
export const DAYS_PER_YEAR = 365;

/**
 * Reward base units per day flowing out of a stream at `nowSec`.
 *
 * Counts only deposits that are actually streaming: started
 * (`cursorTime < now`, staking_pool/functions.fc:64) and not yet finished
 * (`endTime > now`, :66). A deposit funded for next week contributes
 * nothing today, and an expired one contributes nothing either even though
 * the contract has not swept it out of storage yet.
 */
export function activeDistributionSpeed(
  stream: { deposits: readonly Pick<RewardDeposit, 'cursorTime' | 'endTime' | 'distributionSpeedPerDay'>[] },
  nowSec: number,
): bigint {
  let speed = 0n;
  for (const deposit of stream.deposits) {
    if (deposit.cursorTime < nowSec && deposit.endTime > nowSec) {
      speed += deposit.distributionSpeedPerDay;
    }
  }
  return speed;
}

/** Price of ONE WHOLE token, in whatever currency the caller is using. */
export interface PricedJetton {
  decimals: number;
  /** Must be in the same currency as every other price passed in the same call. */
  price: number;
}

export interface AprParams {
  streams: readonly RewardStream[];
  /**
   * Price lookup for a stream, keyed however the caller likes — most
   * callers key on `RewardStream.poolJettonWallet` via `addrKey()`.
   * Return `null` for an unpriced token; it is then EXCLUDED from the
   * numerator, which makes the result an under-estimate rather than a
   * wrong one.
   */
  priceOf: (stream: RewardStream) => PricedJetton | null;
  /** `Pool.tvlWithMultipliers` — the denominator the contract itself divides by. */
  tvlWithMultipliers: bigint;
  /** The staked jetton's decimals and price. */
  staked: PricedJetton;
  nowSec: number;
}

/**
 * Estimated APR for a **1.0x lock period**, as a percentage (`12.5` = 12.5%).
 *
 * Multiply by a period's `LockPeriod.rewardMultiplier` for that period's
 * headline rate: a holder's reward is proportional to
 * `balance * multiplier / tvlWithMultipliers`
 * (staking_pool/functions.fc:81), so weighting the numerator is exactly
 * the same operation as weighting one holder's share.
 *
 * `null` when the weighted TVL is zero (a brand-new pool: every reward
 * would go to the first staker, so no finite rate describes it) or when
 * the staked jetton has no usable price.
 */
export function estimateAprPercent(params: AprParams): number | null {
  if (params.tvlWithMultipliers <= 0n) return null;
  if (!Number.isFinite(params.staked.price) || params.staked.price <= 0) return null;

  const stakedValue = toWholeTokens(params.tvlWithMultipliers, params.staked.decimals) * params.staked.price;
  if (!(stakedValue > 0)) return null;

  let yearlyRewardValue = 0;
  for (const stream of params.streams) {
    const priced = params.priceOf(stream);
    if (priced === null || !Number.isFinite(priced.price) || priced.price <= 0) continue;
    const perDay = activeDistributionSpeed(stream, params.nowSec);
    if (perDay <= 0n) continue;
    yearlyRewardValue += toWholeTokens(perDay, priced.decimals) * priced.price * DAYS_PER_YEAR;
  }

  return (yearlyRewardValue / stakedValue) * 100;
}

/**
 * Base units -> whole tokens as a float, for the ratio above.
 *
 * Goes through `fromUnits` rather than `Number(units) / 10 ** decimals`:
 * the latter rounds the numerator to a double BEFORE dividing, so any TVL
 * past 2^53 base units gets two chained roundings and lands an ulp off.
 * `10 ** decimals` is itself inexact once decimals exceeds 22. Exact
 * decimal string first, one correctly-rounded conversion at the end.
 */
function toWholeTokens(units: bigint, decimals: number): number {
  return Number(fromUnits(units, decimals));
}
