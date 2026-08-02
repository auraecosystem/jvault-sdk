import { beginCell } from '@ton/core';
import type { Cell } from '@ton/core';
import { assertNonEmptyArray, assertPositive } from '../core/assert.js';
import { LIMITS, OP } from '../core/constants.js';
import { uint32FlagDict } from '../core/dict.js';
import { LimitExceededError } from '../core/errors.js';
import { nextQueryId } from '../core/query-id.js';

/**
 * The three withdrawal messages. All go DIRECTLY to the staker's
 * StakeWallet — there is one StakeWallet per (pool, owner, lock period),
 * and it rejects any sender but its owner (stake_wallet/main.fc:161).
 */

/**
 * File an unstake request: the jettons leave the earning balance now and
 * become withdrawable one `lock_period` later.
 *
 * TL-B, stake_wallet/main.fc:184-190:
 *   unstake_request#0168d4b7 query_id:uint64 amount:(VarUInteger 16)
 *
 * The request is filed under `now()` — not under its unlock time — which
 * is the key `buildCancelUnstakeBody` later cancels by
 * (stake_wallet/main.fc:205).
 */
export function buildUnstakeRequestBody(jettonAmount: bigint, queryId?: bigint): Cell {
  assertPositive(jettonAmount, 'jettonAmount');
  return beginCell()
    .storeUint(OP.UNSTAKE_REQUEST, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .storeCoins(jettonAmount)
    .endCell();
}

/**
 * Withdraw jettons.
 *
 * TL-B, stake_wallet/main.fc:211-216:
 *   unstake_jettons#499a9262 query_id:uint64 amount:(VarUInteger 16)
 *                            force_unstake:uint1
 *
 * `forceUnstake: false` withdraws only matured requests. `true` also
 * breaks the lock on still-locked jettons, and then two things apply that
 * the plain path does not:
 *
 *  - the pool keeps `unstake_commission` basis points of the forced part
 *    (stake_wallet/main.fc:238-241), and
 *  - the message must carry the pool's `unstake_fee` in Gram ON TOP of
 *    the gas (stake_wallet/main.fc:218) — see `instantUnstakeGasNano`.
 */
export function buildUnstakeJettonsBody(
  jettonAmount: bigint,
  forceUnstake = false,
  queryId?: bigint,
): Cell {
  assertPositive(jettonAmount, 'jettonAmount');
  return beginCell()
    .storeUint(OP.UNSTAKE_JETTONS, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .storeCoins(jettonAmount)
    .storeBit(forceUnstake)
    .endCell();
}

/**
 * Cancel pending unstake requests, returning their jettons to the earning
 * balance.
 *
 * TL-B, stake_wallet/main.fc:266-272:
 *   cancel_unstake#a4910f1a query_id:uint64
 *                           requests:(HashmapE 32 Unit)
 *
 * `requestTimes` are the REQUEST times (the `now()` each request was filed
 * at), not the unlock times. The contract walks the dict with
 * `udict_get_min?` / `udict_get_next?` (main.fc:273-280), so the keys must
 * serialize ascending — `uint32FlagDict` guarantees that regardless of the
 * order they are passed in. A key that matches no live request is silently
 * skipped, so a stale list wastes gas instead of failing loudly.
 */
export function buildCancelUnstakeBody(requestTimes: readonly number[], queryId?: bigint): Cell {
  assertNonEmptyArray(requestTimes, 'requestTimes');
  const dict = uint32FlagDict(requestTimes);
  // One StakeWallet can hold at most UNSTAKE_REQUESTS_MAX_COUNT live
  // requests (stake_wallet/main.fc:187), so a longer list is a caller bug.
  if (dict.size > LIMITS.UNSTAKE_REQUESTS) {
    throw new LimitExceededError(
      `A StakeWallet never holds more than ${String(LIMITS.UNSTAKE_REQUESTS)} unstake requests`,
      { limit: LIMITS.UNSTAKE_REQUESTS, actual: dict.size },
    );
  }
  return beginCell()
    .storeUint(OP.CANCEL_UNSTAKE_REQUEST, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .storeDict(dict)
    .endCell();
}
