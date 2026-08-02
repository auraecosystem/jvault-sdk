import { beginCell } from '@ton/core';
import type { Cell } from '@ton/core';
import { parseAddress } from '../core/address.js';
import { assertPositive, assertUintInRange } from '../core/assert.js';
import { GAS_STAKE_JETTONS, OP, SECONDS_PER_DAY } from '../core/constants.js';
import { buildJettonTransferBody } from './jetton.js';
import type { ForwardPayloadMode } from './jetton.js';

/** `lock_period` is `store_uint(..., 32)` on-chain. */
const MAX_UINT32 = 0xffff_ffff;

export interface StakeForwardPayloadArgs {
  /**
   * DAYS. The SDK's public surface speaks days; the cell carries
   * `days * SECONDS_PER_DAY`, and the pool looks that up in its
   * `lock_periods` dict (staking_pool/main.fc:56,63). A value that is not
   * a key of that dict reverts with `EXIT_CODES.INCORRECT_LOCK_PERIOD`.
   *
   * Every JVault pool's periods are whole days. A fraction is accepted
   * only when `days * 86400` lands exactly on an integer.
   */
  lockPeriodDays: number;
  /**
   * The referrer's MAIN wallet address — NOT their ReferrerWallet
   * contract. The pool derives the ReferrerWallet from it.
   */
  referrerAddress?: string | null;
}

/**
 * The inner payload a stake rides on, as the `forward_payload` of a
 * jetton transfer.
 *
 * TL-B, staking_pool/main.fc:43-59:
 *
 *   stake#e3a06989 lock_period:uint32 referrer:(Maybe ^MsgAddressStd)
 *
 * There is NO query_id here. The transfer envelope has one and the pool
 * reuses it; adding a second would shift `lock_period` by 64 bits and the
 * pool would read garbage.
 *
 * The `Maybe` bit is written even with no referrer. The contract tolerates
 * its absence (`if (payload.slice_bits())`, main.fc:58) but always writing
 * it keeps the payload one fixed shape.
 */
export function buildStakeForwardPayload(args: StakeForwardPayloadArgs): Cell {
  const lockPeriodSeconds = assertUintInRange(
    args.lockPeriodDays * SECONDS_PER_DAY,
    MAX_UINT32,
    'lockPeriodDays * 86400',
  );
  const payload = beginCell().storeUint(OP.STAKE_JETTONS, 32).storeUint(lockPeriodSeconds, 32);
  if (args.referrerAddress) {
    payload.storeMaybeRef(beginCell().storeAddress(parseAddress(args.referrerAddress)).endCell());
  } else {
    payload.storeBit(0);
  }
  return payload.endCell();
}

export interface StakeBodyArgs extends StakeForwardPayloadArgs {
  /** Base units of the pool's staked jetton. */
  jettonAmount: bigint;
  /** The pool, not the pool's jetton wallet. */
  poolAddress: string;
  /** The staker — receives the excess Gram and owns the resulting position. */
  senderAddress: string;
  /**
   * Default `'ref'`. The pool accepts either — it branches on the
   * maybe-bit at staking_pool/main.fc:42 — and
   * `test/fixtures/staking-v2-golden.json` pins BOTH against the JVault
   * web app's builder (two `stakeBody` vectors each way), so neither is
   * guesswork. What the default decides is which BOC an integrator who
   * passes nothing gets, and changing it would silently move every one
   * of those bytes.
   */
  forwardPayloadMode?: ForwardPayloadMode;
  queryId?: bigint;
}

/**
 * The complete body a staker signs. It is addressed to the STAKER'S OWN
 * jetton wallet for the pool's staked jetton — resolving that wallet is a
 * chain read and lives outside this pure layer.
 */
export function buildStakeBody(args: StakeBodyArgs): Cell {
  assertPositive(args.jettonAmount, 'jettonAmount');
  return buildJettonTransferBody({
    amount: args.jettonAmount,
    destination: args.poolAddress,
    responseDestination: args.senderAddress,
    forwardTonAmount: GAS_STAKE_JETTONS,
    forwardPayload: buildStakeForwardPayload(args),
    forwardPayloadMode: args.forwardPayloadMode,
    queryId: args.queryId,
  });
}
