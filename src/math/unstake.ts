/**
 * Unstake maths: what has matured, what is still locked, what can be
 * pulled out right now and what that costs.
 *
 * Authority — staking-v2/src/contracts/stake_wallet/main.fc,
 * the `op::UNSTAKE_JETTONS` handler at :211-264.
 */
import { COMMISSION_DIVIDER } from '../core/constants.js';
import { bmax, bmin, muldiv } from '../core/bigint.js';
import type { Position, UnstakeRequest } from '../domain/types.js';

/** The two request fields the split reads. {@link UnstakeRequest} satisfies it. */
export type UnstakeRequestView = Pick<UnstakeRequest, 'requestedAt' | 'amount'>;

/**
 * Has this request cleared its lock at `nowSec`?
 *
 * **INCLUSIVE**, and that is not a rounding choice — it is what the
 * contract selects. stake_wallet/main.fc:223:
 *
 *     (int request_time, slice s, int success) =
 *         storage::unstake_requests.udict_get_preveq?(32, now() - storage::lock_period);
 *
 * `get_preveq` is "previous or EQUAL", so the walk starts at
 * `request_time <= now - lock_period`, i.e.
 * `requestedAt + lockPeriod <= now`. A request whose unlock instant is
 * exactly `now` is payable this second.
 *
 * The JVault web app and JVault's own indexer both use a STRICT `<`
 * and so under-report by exactly one second — that request shows as
 * locked in the UI while the chain would already pay it out
 * commission-free. (A third helper on that side is inclusive and
 * disagrees with both.) We mirror the contract, because the contract
 * is what pays.
 */
export function isMatured(
  request: UnstakeRequestView,
  lockPeriodSeconds: number,
  nowSec: number,
): boolean {
  return request.requestedAt + lockPeriodSeconds <= nowSec;
}

export interface UnstakeSplit {
  /** Matured and withdrawable with no commission. Capped at `totalRequested`. */
  matured: bigint;
  /** Requested but still locked. */
  maturing: bigint;
}

export interface UnstakeSplitParams {
  requests: readonly UnstakeRequestView[];
  /** `storage::total_requested_jettons` — the contract's own running total. */
  totalRequested: bigint;
  lockPeriodSeconds: number;
  nowSec: number;
}

/**
 * Split the unstake queue into matured and still-maturing.
 *
 *     matured  = min( Σ{ amount : requestedAt + lock <= now }, totalRequested )
 *     maturing = Σ{ amount : requestedAt + lock >  now }
 *
 * Two things here are load-bearing.
 *
 * **The `min()` cap.** `total_requested_jettons` is a separate storage
 * slot maintained alongside the dict (stake_wallet/main.fc:195, :260,
 * :286), so the two can disagree — after a partial instant unstake, or if
 * a snapshot catches the wallet mid-flight. The contract will never send
 * more than it accounts for, so neither do we.
 *
 * **`maturing` is summed independently, never `totalRequested - matured`.**
 * When the cap binds, that subtraction collapses to zero and the user's
 * locked jettons vanish from the UI while still being locked on-chain. The
 * two sums are not complements and must not be derived from each other.
 */
export function splitUnstakeRequests(params: UnstakeSplitParams): UnstakeSplit {
  let maturedRaw = 0n;
  let maturing = 0n;
  for (const request of params.requests) {
    if (isMatured(request, params.lockPeriodSeconds, params.nowSec)) {
      maturedRaw += request.amount;
    } else {
      maturing += request.amount;
    }
  }
  return { matured: bmin(maturedRaw, params.totalRequested), maturing };
}

/**
 * The free balance: the cap on a new unstake REQUEST and the forced half of
 * an instant unstake.
 *
 * It is `staked` — `storage::jetton_balance` — verbatim, and NOT
 * `staked - totalRequested`. The subtracting form is the intuitive answer
 * and it is wrong: the two slots are DISJOINT, not overlapping.
 * `op::UNSTAKE_REQUEST` MOVES the amount from one to the other
 * (stake_wallet/main.fc:194-195):
 *
 *     storage::jetton_balance          -= jettons_to_unstake;
 *     storage::total_requested_jettons += jettons_to_unstake;
 *
 * and `op::CANCEL_UNSTAKE_REQUEST` moves it straight back (:285-286).
 * Subtracting therefore double-counts the queue, and for anyone who has
 * queued most of their position it clamps to zero and hides their entire
 * remaining free balance. The contract's own ceiling agrees: :219 permits
 * `total_requested_jettons + force_unstake * jetton_balance`, i.e. the two
 * buckets ADD.
 *
 * @internal Not exported from the package barrel and not on `lowLevel`:
 * a one-line `max(0, x)` is not an API worth committing to. The public
 * spelling of this quantity is {@link import('../domain/types.js').Position.available},
 * which every read already fills in.
 */
export function availableToUnstake(staked: bigint): bigint {
  return bmax(0n, staked);
}

export interface InstantUnstakeView {
  /** `storage::jetton_balance`. */
  staked: bigint;
  /** Matured queue, already capped — see {@link splitUnstakeRequests}. */
  matured: bigint;
  unstakeCommissionBps: number;
  /** **nanoGram.** The pool's flat TON fee. */
  unstakeFeeNano: bigint;
}

export interface InstantUnstakeQuote {
  /** Jetton base units the user actually receives. */
  received: bigint;
  /** Jetton base units kept by the pool. Charged on {@link forced} only. */
  commission: bigint;
  /**
   * **nanoGram** that must ride along on top of gas — see below. It is
   * the pool's whole `unstake_fee` for any positive `amount`, INCLUDING
   * one served entirely from matured requests.
   */
  feeNano: bigint;
  /** Portion served from matured requests — free of commission. */
  fromMatured: bigint;
  /** Portion taken from the free balance ahead of schedule — pays the commission. */
  forced: bigint;
}

/**
 * Quote an instant (`force = 1`) unstake of `amount` base units.
 *
 * The contract serves matured requests FIRST and free of charge, then
 * charges only the shortfall. stake_wallet/main.fc:221-242:
 *
 *     int forced_jettons = jettons_to_unstake;
 *     … walk matured requests, moving them into jettons_to_send …   ;; :224-236
 *     if (forced_jettons) {
 *         commission = muldiv(forced_jettons, storage::unstake_commission, COMMISSION_DIVIDER);
 *         jettons_to_send += forced_jettons - commission;           ;; :241
 *     }
 *
 * so `received = fromMatured + forced - commission`.
 *
 * **`feeNano` is charged on the CALL, not on the commission.** Three
 * rules govern it and none of them coincide:
 *
 *  - the wallet REQUIRES it in the message value —
 *    `msg_value >= unstake_jettons_required_gas(…) + force_unstake * storage::unstake_fee`
 *    (stake_wallet/main.fc:218) — for every `force_unstake = 1` call,
 *    whatever the commission turns out to be, and reverts with
 *    `exc::OUT_OF_GAS` = 13 when it is short;
 *  - the pool only FORWARDS it to the admin when the commission came out
 *    non-zero (staking_pool/main.fc:362-363);
 *  - and `unstakeInstantly` always sets `force_unstake = 1`, because that
 *    bit is what widens the contract's own ceiling to
 *    `total_requested + jetton_balance` (:219).
 *
 * So this quote reports the pool's whole `unstake_fee` for ANY positive
 * amount, including one that `matured` covers completely and that
 * therefore pays no commission at all. It is what must be ATTACHED; what
 * is not spent comes back as excess.
 *
 * A staker whose amount is fully matured should be steered to
 * `withdrawUnstaked` instead — that path sends `force_unstake = 0`, so
 * :218 asks for nothing beyond gas and this fee is never fronted.
 *
 * Callers should keep `amount <= matured + staked` — on a `Position`,
 * `matured + available`. The contract does permit more (its guard is
 * `amount <= total_requested + jetton_balance`, :219) by cancelling the
 * NEWEST pending requests to cover the gap (:244-256); that path is
 * deliberately not quoted here, because it silently destroys unstake
 * requests the user is still waiting on.
 */
export function instantUnstakeQuote(
  position: InstantUnstakeView,
  amount: bigint,
): InstantUnstakeQuote {
  if (amount <= 0n) {
    return { received: 0n, commission: 0n, feeNano: 0n, fromMatured: 0n, forced: 0n };
  }
  const fromMatured = bmin(amount, position.matured);
  const forced = amount - fromMatured;
  const commission =
    forced > 0n ? muldiv(forced, BigInt(position.unstakeCommissionBps), COMMISSION_DIVIDER) : 0n;
  return {
    received: fromMatured + forced - commission,
    commission,
    // NOT `forced > 0n ? … : 0n`. main.fc:218 keys the requirement off
    // `force_unstake`, which this SDK always sets, and never off the
    // commission — so an all-matured instant unstake still has to front
    // the fee, and quoting 0 there under-funds the message into exit 13.
    feeNano: position.unstakeFeeNano,
    fromMatured,
    forced,
  };
}

/**
 * The full derived view of a queue, in the shape {@link Position} carries.
 * Convenience over {@link splitUnstakeRequests} + {@link availableToUnstake}.
 *
 * `total` is the staker's WHOLE holding — the two disjoint storage slots
 * added, `jetton_balance + total_requested_jettons`. It is the only one
 * of these four that answers "how much is staked here"; `available`
 * equals the free slot alone and reads 0 for anyone who queued
 * everything.
 *
 * @internal Not on the package barrel or `lowLevel`. Every read already
 * returns these four fields on a {@link Position}; this exists so
 * `client/reads.ts` and the tests compute them one way.
 */
export function summarizeUnstake(
  params: UnstakeSplitParams & { staked: bigint },
): Pick<Position, 'matured' | 'maturing' | 'available' | 'total'> {
  const { matured, maturing } = splitUnstakeRequests(params);
  return {
    matured,
    maturing,
    available: availableToUnstake(params.staked),
    total: params.staked + params.totalRequested,
  };
}
