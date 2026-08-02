/**
 * Deposit maths: what a stake actually credits, and which guard the pool
 * would trip.
 *
 * Authority — staking-v2/src/contracts/staking_pool/main.fc,
 * the `op::STAKE_JETTONS` branch of the TRANSFER_NOTIFICATION handler at
 * :45-99.
 */
import { COMMISSION_DIVIDER, MAX_COINS, SECONDS_PER_DAY } from '../core/constants.js';
import { bmin, muldiv } from '../core/bigint.js';
import type { DepositRejectionReason } from '../core/errors.js';
import type { LockPeriod, Pool } from '../domain/types.js';

/**
 * Is this cap the "no cap" sentinel?
 *
 * A pool with no maximum stores `2**120-1` — the largest value
 * `store_coins` can hold — in `max_deposit` and in a period's
 * `tvl_limit`, because the contract's guards are plain `>` comparisons
 * and it has no way to spell infinity.
 *
 * ── ONE RULE FOR THE SENTINEL ────────────────────────────────────────
 * **A field that mirrors contract storage keeps it; anything DERIVED for
 * a caller reports `null`.**
 *
 * So `Pool.maxDeposit` and `LockPeriod.tvlLimit` are `2**120-1` — they
 * are `storage::max_deposit` and `tvl_limit`, they are what the guards
 * below compare against, and a `null` there would make every money
 * comparison branch on a case the contract does not have. Meanwhile
 * {@link maxAcceptableDeposit}, which exists to hand a caller a bound,
 * returns `null`; and the HTTP directory, which is a presentation layer
 * end to end, publishes `null` in `PoolSummary.maxDeposit` and
 * `LockPeriodInfo.tvlLimit`. `mergePool` keeps the two apart on purpose.
 *
 * Use this wherever a raw cap is about to be SHOWN or divided by:
 * `1.33e36` rendered as a limit, or used as a progress-bar denominator,
 * is nonsense a user cannot interpret.
 */
export function isUnlimited(cap: bigint): boolean {
  return cap >= MAX_COINS;
}

export interface StakeQuote {
  /** Jetton base units that land in `jetton_balance` and in the period's TVL. */
  credited: bigint;
  /** Jetton base units kept by the pool as `collected_commissions`. */
  commission: bigint;
}

/**
 * Split a transfer into credited stake and deposit commission.
 *
 * staking_pool/main.fc:72:
 *     int commission = muldiv(transferred_jettons, deposit_commission, COMMISSION_DIVIDER);
 * and the credited amount is `transferred_jettons - commission`
 * everywhere it is used (:76, :91).
 *
 * `muldiv` floors, so the commission rounds in the pool's favour by at
 * most one base unit — mirrored exactly, since a one-unit optimism here
 * is what makes a "stake your exact balance" flow revert.
 */
export function quoteStake(
  period: Pick<LockPeriod, 'depositCommissionBps'>,
  amount: bigint,
): StakeQuote {
  const commission = muldiv(amount, BigInt(period.depositCommissionBps), COMMISSION_DIVIDER);
  return { credited: amount - commission, commission };
}

/**
 * Why a deposit will not go through.
 *
 * A SUPERSET of {@link DepositRejectionReason}. Every value it inherits
 * names one guard in the pool contract and surfaces as a
 * `DepositRejectedError`; `non-positive-amount` is the SDK's own
 * refusal and surfaces as a `ValidationError`.
 *
 * The chain would ACCEPT a zero transfer — `min_deposit` is checked with
 * `transferred_jettons < storage::min_deposit` (staking_pool/main.fc:73),
 * which 0 passes on a pool whose minimum is 0 — it would simply credit
 * nothing and burn the gas. `stake()` refuses it up front
 * (`assertPositive(params.amount, 'amount')`), so this reports it too:
 * a pre-check that says yes where the action says no is worse than no
 * pre-check at all.
 */
export type DepositRejection = DepositRejectionReason | 'non-positive-amount';

export type DepositValidation =
  | { ok: true; period: LockPeriod; quote: StakeQuote }
  | { ok: false; reason: DepositRejection; period: LockPeriod | null };

/** The pool fields the deposit guards read. {@link Pool} satisfies it. */
export type DepositPoolView = Pick<Pool, 'inited' | 'minDeposit' | 'maxDeposit'> & {
  lockPeriods: readonly LockPeriod[];
};

/**
 * Would the pool accept this stake? Returns a typed reason instead of
 * throwing, because "too small" is an ordinary UI state, not an exception.
 *
 * **The guards run in the contract's order, and the asymmetry between the
 * min and max checks is real:**
 *
 *     int commission = muldiv(transferred_jettons, deposit_commission, COMMISSION_DIVIDER);   ;; :72
 *     throw_if(exc::LESS_THAN_MIN_DEPOSIT, transferred_jettons < storage::min_deposit);        ;; :73
 *     throw_if(exc::MORE_THAN_MAX_DEPOSIT, transferred_jettons - commission > storage::max_deposit);  ;; :74
 *     cur_tvl += transferred_jettons - commission;                                            ;; :76
 *     throw_unless(exc::TVL_LIMIT_EXCEEDED, cur_tvl <= tvl_limit);                            ;; :77
 *
 * `min_deposit` is compared against the RAW transfer — before commission.
 * `max_deposit` and the period's `tvl_limit` are compared against the
 * CREDITED amount — after commission. The contract's own comments on :73
 * and :74 say so. A consequence worth stating out loud: on a pool with a
 * 5% deposit fee, `min_deposit = 1000` and `max_deposit = 10000`, a
 * transfer of exactly 1000 is accepted even though it credits only 950,
 * and a transfer of 10526 is accepted even though 10526 > max_deposit,
 * because it credits exactly 10000.
 *
 * Ordering matters for the reported reason, not just for correctness: an
 * amount that trips both `max_deposit` and `tvl_limit` bounces with 42,
 * not 44, and the UI should say the same thing the chain would.
 *
 * **Not modelled here**, because they need inputs this function does not
 * take: the whitelist check (:51-54, needs the staker address and the
 * dict), the staked-jetton identity check (:50, enforced by which jetton
 * wallet the transfer came from) and the gas floor (:48).
 */
export function validateDepositAmount(
  pool: DepositPoolView,
  lockPeriodDays: number,
  amount: bigint,
): DepositValidation {
  const period = pool.lockPeriods.find((candidate) => candidate.days === lockPeriodDays) ?? null;

  // Not a contract guard, and deliberately ahead of all of them —
  // because it is ahead of all of them in `stake()` too, which opens
  // with `assertPositive(params.amount, 'amount')` before it reads the
  // pool at all. See {@link DepositRejection}.
  if (amount <= 0n) return { ok: false, reason: 'non-positive-amount', period };

  // :49 — `throw_unless(exc::NOT_INITED, storage::init?)`, ahead of every
  // amount check and ahead of the lock-period lookup.
  if (!pool.inited) return { ok: false, reason: 'pool-not-inited', period };

  // :63-64 — the lock_periods lookup, which is what turns a wrong
  // `lockPeriodDays` into exit 47 rather than a silent mis-stake.
  if (period === null) return { ok: false, reason: 'invalid-lock-period', period: null };

  // Defensive: a LockPeriod whose two representations disagree is exactly
  // the days/seconds confusion the type exists to prevent, and it would go
  // on the wire as the dict key. Only assertable for whole-day periods —
  // the chain permits any uint32, and `seconds / 86400` for a sub-day
  // period is not an exact float, so the round-trip would not close.
  if (Number.isInteger(period.days) && period.seconds !== period.days * SECONDS_PER_DAY) {
    return { ok: false, reason: 'invalid-lock-period', period: null };
  }

  const quote = quoteStake(period, amount);

  // :73 — raw amount, BEFORE commission.
  if (amount < pool.minDeposit) return { ok: false, reason: 'below-min-deposit', period };
  // :74 — credited amount, AFTER commission.
  if (quote.credited > pool.maxDeposit) return { ok: false, reason: 'above-max-deposit', period };
  // :76-77 — per-period cap, against the credited amount.
  if (period.curTvl + quote.credited > period.tvlLimit) {
    return { ok: false, reason: 'tvl-limit', period };
  }

  return { ok: true, period, quote };
}

/**
 * The largest transfer this period will still accept.
 *
 *  - a `bigint` — the bound, which `validateDepositAmount` accepts and
 *    `bound + 1n` does not;
 *  - `0n` — the period accepts nothing at all (full, capped below the
 *    pool's own minimum, uninited, or no such period);
 *  - **`null` — there is NO upper bound.**
 *
 * The `null` is the whole reason this does not return a plain `bigint`.
 * An uncapped pool stores `2**120-1` in both ceilings (see
 * {@link isUnlimited}), and answering
 * `1329227995784915872903807060280344575` here would put a 37-digit
 * number in a "Max" button and make any percentage computed against it
 * zero. `null` cannot be mistaken for a bound; the sentinel can.
 *
 * Inverts the two credited-amount guards. `credited = amount -
 * floor(amount * bps / 10000)` is a step function, so the closed-form
 * estimate `creditedCap * 10000 / (10000 - bps)` can in principle land
 * one step off; the two walks below correct it in whichever direction it
 * missed. In practice neither has been observed to iterate — the closed
 * form is exact across every commission from 0 to 9999 bps — so they are
 * a guard, not a loop to budget for. It never returns an amount
 * `validateDepositAmount` would reject.
 */
export function maxAcceptableDeposit(
  pool: DepositPoolView,
  lockPeriodDays: number,
): bigint | null {
  const period = pool.lockPeriods.find((candidate) => candidate.days === lockPeriodDays);
  if (period === undefined || !pool.inited) return 0n;

  // Both ceilings uncapped means no ceiling. Tested on the RAW fields and
  // not on `creditedCap` below, because `tvlLimit - curTvl` is no longer
  // the sentinel once anything at all is staked.
  if (isUnlimited(pool.maxDeposit) && isUnlimited(period.tvlLimit)) return null;

  // The two credited-amount guards (:74 and :77) are both ceilings on the
  // same quantity, so the binding one is simply the lower.
  const creditedCap = bmin(period.tvlLimit - period.curTvl, pool.maxDeposit);
  if (creditedCap <= 0n) return 0n;

  // credited = amount - floor(amount * bps / 10000) >= amount * (10000 - bps) / 10000,
  // so amount <= creditedCap * 10000 / (10000 - bps) is a safe starting point.
  const remainderBps = COMMISSION_DIVIDER - BigInt(period.depositCommissionBps);
  if (remainderBps <= 0n) return 0n; // a 100% deposit fee credits nothing, ever
  let amount = muldiv(creditedCap, COMMISSION_DIVIDER, remainderBps);
  while (quoteStake(period, amount + 1n).credited <= creditedCap) amount += 1n;
  while (amount > 0n && quoteStake(period, amount).credited > creditedCap) amount -= 1n;
  return amount < pool.minDeposit ? 0n : amount;
}
