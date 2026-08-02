import { addrKey } from '../core/address.js';
import { LIMITS } from '../core/constants.js';
import {
  DepositRejectedError,
  InsufficientBalanceError,
  LimitExceededError,
  PositionBusyError,
  ValidationError,
} from '../core/errors.js';
import type { LockPeriod, Position } from '../domain/types.js';
import { validateDepositAmount } from '../math/deposit.js';
import type { StakeQuote } from '../math/deposit.js';

/**
 * Fail before the wallet prompt, not after the revert.
 *
 * Every check here re-runs a guard the frozen contracts run anyway, in
 * the contract's own order, and raises the typed error that names it. The
 * point is not to replace the chain — it cannot — but to spend nothing
 * when the answer is already knowable: a reverted transaction costs the
 * user gas and costs the integrator a support ticket, and both are
 * avoidable from state the SDK already had to read.
 *
 * Contract source root for the citations below — the public staking-v2
 * repository, <https://github.com/JVault-app/staking-v2>:
 *   src/contracts/
 *
 * The one rule this file follows without exception: **a check is only
 * worth making if it is EXACT.** An approximation that rejects a valid
 * transaction is worse than no check at all, so anything that depends on
 * the fee market (the OUT_OF_GAS guards) or on state that moves between
 * the read and the send is deliberately absent.
 */

/**
 * Everything the stake guards read. `PoolStorage` satisfies it as-is —
 * declared structurally so this module never depends on the RPC layer.
 */
export interface StakePoolView {
  address: string;
  inited: boolean;
  minDeposit: bigint;
  maxDeposit: bigint;
  lockPeriods: readonly LockPeriod[];
  /** `null` means the pool is open to everyone. */
  whitelist: ReadonlySet<string> | null;
}

export interface StakeCheck {
  period: LockPeriod;
  quote: StakeQuote;
}

/**
 * The whole `op::STAKE_JETTONS` guard sequence, in source order
 * (staking_pool/main.fc:45-77).
 *
 * `throw_unless(exc::OUT_OF_GAS, …)` at :47 is not modelled: it compares
 * the attached value against a forward fee sampled at execution time, so
 * any local answer would be a guess about the fee market. The gas table
 * carries `GAS_HEADROOM` for exactly that reason.
 *
 * `exc::INCORRECT_JETTON` at :50 is not modelled either — it is enforced
 * by WHICH jetton wallet the transfer came from, and `stake()` derives
 * that wallet from the pool's own `lock_wallet_address`, so it cannot be
 * wrong by construction.
 */
export function checkStake(params: {
  pool: StakePoolView;
  owner: string;
  lockPeriodDays: number;
  amount: bigint;
}): StakeCheck {
  const { pool, amount } = params;

  // :49 — ahead of every other guard, including the lock-period lookup.
  if (!pool.inited) {
    throw new DepositRejectedError(
      `Pool ${pool.address} was deployed but never inited: it is still waiting for its ` +
        'TAKE_WALLET_ADDRESS callback, and every stake reverts with exit 60 until it arrives.',
      { reason: 'pool-not-inited' },
    );
  }

  // :51-54 — the whitelist, checked against the STAKER (`from_address`),
  // not against whoever signs the jetton transfer.
  if (pool.whitelist !== null && !pool.whitelist.has(addrKey(params.owner))) {
    throw new DepositRejectedError(
      `${params.owner} is not on pool ${pool.address}'s whitelist (exit 50)`,
      { reason: 'not-whitelisted' },
    );
  }

  // :63-77 — lock period, then min (RAW amount), then max and the
  // period's TVL cap (CREDITED amount). The asymmetry is the contract's;
  // see `math/deposit.ts`.
  const validation = validateDepositAmount(pool, params.lockPeriodDays, amount);
  if (!validation.ok) {
    // `non-positive-amount` is the SDK's own refusal, not a contract
    // guard — the chain would credit a zero transfer and just waste the
    // gas — so it raises the same `ValidationError` `assertPositive`
    // does in `stake()` rather than pretending the pool rejected it.
    // Everything else names an exit code and stays a DepositRejectedError.
    if (validation.reason === 'non-positive-amount') {
      throw new ValidationError(`amount must be greater than zero, got ${amount.toString()}`, {
        value: amount,
      });
    }
    throw new DepositRejectedError(depositMessage(validation.reason, pool, params, validation.period), {
      reason: validation.reason,
    });
  }
  return { period: validation.period, quote: validation.quote };
}

function depositMessage(
  reason: string,
  pool: StakePoolView,
  params: { lockPeriodDays: number; amount: bigint },
  period: LockPeriod | null,
): string {
  const amount = params.amount.toString();
  switch (reason) {
    case 'invalid-lock-period':
      return (
        `Pool ${pool.address} has no ${String(params.lockPeriodDays)}-day lock period ` +
        `(it offers ${pool.lockPeriods.map((entry) => String(entry.days)).join(', ') || 'none'})`
      );
    case 'below-min-deposit':
      return `${amount} base units is below the pool's minimum deposit of ${pool.minDeposit.toString()} (exit 41)`;
    case 'above-max-deposit':
      return `${amount} base units credits more than the pool's maximum deposit of ${pool.maxDeposit.toString()} (exit 42)`;
    case 'tvl-limit':
      return (
        `${amount} base units would take the ${String(period?.days ?? params.lockPeriodDays)}-day period past its ` +
        `TVL cap of ${(period?.tvlLimit ?? 0n).toString()} (exit 44)`
      );
    /* c8 ignore next 2 -- the remaining reasons are unreachable from checkStake */
    default:
      return `Pool ${pool.address} would reject this deposit (${reason})`;
  }
}

/**
 * `storage::is_active` is false while a message to the pool is in flight,
 * and EVERY user operation guards on it: claim (stake_wallet/main.fc:165),
 * unstake request (:186), instant unstake (:212), cancel (:268) and
 * transfer (:292). The remedy is to wait a few seconds for the pool's
 * `UPDATE_REWARDS` reply, not to retry immediately.
 */
export function checkActive(position: Pick<Position, 'isActive' | 'stakeWalletAddress'>): void {
  if (position.isActive) return;
  throw new PositionBusyError(
    `Position ${position.stakeWalletAddress} has a pool round-trip in flight ` +
      '(`is_active` is false); every operation on it reverts with exit 56 until the pool replies.',
  );
}

/**
 * A new unstake request needs a free slot:
 * `throw_unless(exc::HASHMAP_OVERFLOW, requests_count < UNSTAKE_REQUESTS_MAX_COUNT)`
 * (stake_wallet/main.fc:187). Requests filed in the SAME SECOND merge
 * into one entry (:198-205), so the count is of distinct seconds.
 */
export function checkUnstakeRequestSlot(requestCount: number): void {
  if (requestCount < LIMITS.UNSTAKE_REQUESTS) return;
  throw new LimitExceededError(
    `This position already holds ${String(requestCount)} unstake requests, the contract's maximum ` +
      `(${String(LIMITS.UNSTAKE_REQUESTS)}). Withdraw or cancel one first.`,
    { limit: LIMITS.UNSTAKE_REQUESTS, actual: requestCount },
  );
}

/**
 * Registering reward tokens:
 * `throw_if(exc::HASHMAP_OVERFLOW, reward_jettons_count > REWARD_JETTONS_MAX_COUNT)`
 * (staking_pool/main.fc:155) — and the check runs AFTER the dict has been
 * partially applied, so refusing locally is what keeps a pool from being
 * half-registered.
 */
export function checkRewardJettonSlots(current: number, adding: number): void {
  const total = current + adding;
  if (total <= LIMITS.REWARD_JETTONS) return;
  throw new LimitExceededError(
    `Registering ${String(adding)} more reward jettons would take the pool to ${String(total)}, ` +
      `past the contract's maximum of ${String(LIMITS.REWARD_JETTONS)}.`,
    { limit: LIMITS.REWARD_JETTONS, actual: total },
  );
}

/**
 * Funding a new reward stream:
 * `throw_unless(exc::HASHMAP_OVERFLOW, rewards_deposits_count < REWARDS_DEPOSITS_MAX_COUNT)`
 * (staking_pool/main.fc:109).
 *
 * The counter is the contract's own and is decremented when an expired
 * deposit is lazily swept (functions.fc:68), so it can be well below the
 * number of deposits visible in storage.
 */
export function checkRewardDepositSlot(current: number): void {
  if (current < LIMITS.REWARD_DEPOSITS) return;
  throw new LimitExceededError(
    `The pool already holds ${String(current)} live reward deposits, the contract's maximum ` +
      `(${String(LIMITS.REWARD_DEPOSITS)}).`,
    { limit: LIMITS.REWARD_DEPOSITS, actual: current },
  );
}

/**
 * A jetton amount that must come out of somewhere the caller already
 * holds. `what` names the bucket so the message says which one.
 */
export function checkSufficient(params: {
  required: bigint;
  available: bigint;
  what: string;
}): void {
  if (params.required <= params.available) return;
  throw new InsufficientBalanceError(
    `${params.what}: ${params.required.toString()} base units requested, ${params.available.toString()} available`,
    { required: params.required, available: params.available },
  );
}

/**
 * `now() <= start_time < end_time`, or the pool bounces the jettons back
 * with `exc::INCORRECT_DISTRIBUTION_PERIOD` (staking_pool/main.fc:116).
 *
 * `nowSec` is the SDK's clock, and the contract's is the block's — a
 * `start_time` set to "now" will therefore always have passed by the
 * time the message lands. That is a `ValidationError` rather than a
 * precondition: it is a caller mistake with a mechanical fix (schedule
 * the stream a minute out), not a state the chain is in.
 */
export function checkDistributionWindow(startTime: number, endTime: number, nowSec: number): void {
  if (!Number.isInteger(startTime) || !Number.isInteger(endTime)) {
    throw new ValidationError('startTime and endTime must be whole unix seconds', {
      value: { startTime, endTime },
    });
  }
  if (endTime <= startTime) {
    throw new ValidationError(
      `endTime (${String(endTime)}) must be after startTime (${String(startTime)})`,
      { value: endTime },
    );
  }
  if (startTime < nowSec) {
    throw new ValidationError(
      `startTime (${String(startTime)}) is already in the past; the pool requires ` +
        `now() <= start_time when the message lands (it is now ${String(nowSec)}). ` +
        'Schedule the stream far enough ahead to cover the send.',
      { value: startTime },
    );
  }
}
