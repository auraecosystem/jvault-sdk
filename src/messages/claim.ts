import { beginCell } from '@ton/core';
import type { Cell } from '@ton/core';
import { assertNonEmptyArray } from '../core/assert.js';
import { LIMITS, OP } from '../core/constants.js';
import { addressListDict } from '../core/dict.js';
import { LimitExceededError } from '../core/errors.js';
import { nextQueryId } from '../core/query-id.js';

/**
 * Claim accrued rewards from a position.
 *
 * TL-B, stake_wallet/main.fc:163-176:
 *   claim_rewards#78d9f109 query_id:uint64
 *                          reward_jettons:(HashmapE 267 Unit)
 *
 * The StakeWallet does not read the dict at all — it splices the remaining
 * body straight into the message it forwards to the pool
 * (`store_slice(in_msg_body)`, stake_wallet/main.fc:173), and the POOL
 * looks each key up in its `storage::reward_jettons`.
 *
 * ── The trap ──────────────────────────────────────────────────────
 * `storage::reward_jettons` is keyed by the POOL'S OWN JETTON WALLET for
 * each reward token, never by the jetton master. That key is what the pool
 * sees as `sender_address` when reward jettons arrive
 * (staking_pool/main.fc:106), and it is what ADD_REWARD_JETTONS registered
 * (main.fc:153). A dict of masters is a perfectly valid message that
 * matches nothing: the claim succeeds, sends zero jettons, and burns the
 * gas. Hence the parameter name.
 */
export function buildClaimRewardsBody(
  poolJettonWallets: readonly string[],
  queryId?: bigint,
): Cell {
  assertNonEmptyArray(poolJettonWallets, 'poolJettonWallets');
  const dict = addressListDict(poolJettonWallets);
  // A pool can register at most REWARD_JETTONS_MAX_COUNT reward tokens
  // (staking_pool/main.fc:155), so a longer selection cannot match.
  if (dict.size > LIMITS.REWARD_JETTONS) {
    throw new LimitExceededError(
      `A pool holds at most ${String(LIMITS.REWARD_JETTONS)} reward jettons`,
      { limit: LIMITS.REWARD_JETTONS, actual: dict.size },
    );
  }
  return beginCell()
    .storeUint(OP.CLAIM_REWARDS, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .storeDict(dict)
    .endCell();
}
