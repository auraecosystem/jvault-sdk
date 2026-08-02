import { beginCell } from '@ton/core';
import type { Cell } from '@ton/core';
import { parseAddress } from '../core/address.js';
import { assertNonNegative, assertPositive } from '../core/assert.js';
import { OP } from '../core/constants.js';
import { nextQueryId } from '../core/query-id.js';

/**
 * The TEP-74 jetton transfer body — the envelope for both of JVault's
 * jetton-carried operations (STAKE_JETTONS and ADD_REWARDS).
 *
 * It is sent to the SENDER'S OWN jetton wallet, never to the pool. The
 * wallet moves the jettons to the recipient's wallet, which then notifies
 * the recipient with `forward_payload`. `destination` is therefore the
 * pool ADDRESS, and the payload is what the pool actually acts on.
 */

/**
 * Where the `forward_payload` sits inside the TL-B
 * `Either Cell ^Cell`:
 *
 *   - `'ref'`    — bit 1 followed by a reference. What production has
 *                  always sent.
 *   - `'inline'` — bit 0 followed by the payload's bits and refs copied
 *                  into the transfer body itself.
 *
 * The staking pool accepts either: staking_pool/main.fc:42 reads
 * `in_msg_body~load_int(1) ? in_msg_body~load_ref().begin_parse() : in_msg_body`.
 * `'inline'` saves a cell but only fits while the body has room, so `'ref'`
 * stays the default.
 */
export type ForwardPayloadMode = 'ref' | 'inline';

export interface JettonTransferBodyArgs {
  /** Jetton base units to move. Scale lives on the owning `JettonRef`. */
  amount: bigint;
  /**
   * Who receives the jettons. For a stake or a reward deposit this is the
   * POOL's address — the chain resolves the pool's jetton wallet itself.
   */
  destination: string;
  /** Where the unspent Gram and the excess message go. Normally the sender. */
  responseDestination: string;
  /**
   * Gram passed on to `destination` with the transfer notification. Zero
   * means the recipient is never notified, so any op that rides in
   * `forwardPayload` needs a non-zero amount here.
   */
  forwardTonAmount: bigint;
  /** The op the recipient will execute. Omit for a plain transfer. */
  forwardPayload?: Cell | null;
  /** Default `'ref'`. Ignored when there is no forward payload. */
  forwardPayloadMode?: ForwardPayloadMode;
  /** Almost always absent; no JVault contract reads it. */
  customPayload?: Cell | null;
  /** Defaults to a fresh `nextQueryId()`. Pin it to make output deterministic. */
  queryId?: bigint;
}

/**
 * TL-B (TEP-74):
 *
 *   transfer#0f8a7ea5 query_id:uint64 amount:(VarUInteger 16)
 *     destination:MsgAddress response_destination:MsgAddress
 *     custom_payload:(Maybe ^Cell) forward_ton_amount:(VarUInteger 16)
 *     forward_payload:(Either Cell ^Cell) = InternalMsgBody;
 */
export function buildJettonTransferBody(args: JettonTransferBodyArgs): Cell {
  assertPositive(args.amount, 'amount');
  assertNonNegative(args.forwardTonAmount, 'forwardTonAmount');

  const body = beginCell()
    .storeUint(OP.TRANSFER_JETTON, 32)
    .storeUint(args.queryId ?? nextQueryId(), 64)
    .storeCoins(args.amount)
    .storeAddress(parseAddress(args.destination))
    .storeAddress(parseAddress(args.responseDestination))
    .storeMaybeRef(args.customPayload ?? null)
    .storeCoins(args.forwardTonAmount);

  const payload = args.forwardPayload ?? null;
  if (payload === null) {
    // `Either` left with nothing after it: the canonical "no payload".
    return body.storeBit(0).endCell();
  }
  if ((args.forwardPayloadMode ?? 'ref') === 'ref') {
    return body.storeBit(1).storeRef(payload).endCell();
  }
  // `storeSlice` copies the payload's BITS AND ITS REFS into this builder,
  // which is what makes the inline form equivalent to the ref form for a
  // payload that itself carries references (a stake with a referrer does).
  return body.storeBit(0).storeSlice(payload.beginParse()).endCell();
}
