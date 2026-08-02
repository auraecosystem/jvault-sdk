import type { Cell } from '@ton/core';
import { toFriendly } from '../core/address.js';
import { toBocBase64 } from '../core/boc.js';
import type { PreparedTransaction, TonMessage, TxSummary } from '../core/tx-types.js';

/**
 * Turning message bodies into something a wallet can sign.
 *
 * Every action in this package ends here, and nowhere else in the client
 * constructs a `TonMessage`. That is what makes two invariants checkable
 * in one place: `totalValueNano` really is the sum of the messages, and
 * the extra `gasHeadroomNano` a caller configured is applied exactly
 * once, to every message, rather than being forgotten on whichever
 * action was written last.
 */

/**
 * How long a built transaction stays signable.
 *
 * Five minutes is the same window `tonConnectSender` uses — and the
 * sender RECOMPUTES it at send time, so this value only matters for a
 * caller that hands `PreparedTransaction.validUntil` to a wallet itself.
 */
export const DEFAULT_TX_VALID_FOR_SECONDS = 300;

export interface MessageParams {
  /** Recipient. Any parseable spelling; stored canonical. */
  to: string;
  /** Gram attached, before {@link PrepareParams.gasHeadroomNano}. */
  valueNano: bigint;
  /** Message body. Omitted for a bare value transfer. */
  body?: Cell;
}

export interface PrepareParams<S extends TxSummary = TxSummary> {
  messages: readonly MessageParams[];
  summary: S;
  /** Unix SECONDS, from the client's clock. */
  nowSec: number;
  /** Default {@link DEFAULT_TX_VALID_FOR_SECONDS}. */
  validForSeconds?: number;
  /** Added to EVERY message's attached value. Default `0n`. */
  gasHeadroomNano?: bigint;
}

/**
 * `S` flows straight through from the summary the caller passed, so each
 * action's return type names its own summary member without restating
 * it.
 */
export function prepareTransaction<S extends TxSummary>(
  params: PrepareParams<S>,
): PreparedTransaction<S> {
  const headroom = params.gasHeadroomNano ?? 0n;
  const messages: TonMessage[] = params.messages.map((message) => ({
    to: toFriendly(message.to),
    valueNano: message.valueNano + headroom,
    ...(message.body ? { payloadBoc: toBocBase64(message.body) } : {}),
  }));

  return {
    messages,
    validUntil: params.nowSec + (params.validForSeconds ?? DEFAULT_TX_VALID_FOR_SECONDS),
    summary: params.summary,
    // Recomputed from the messages rather than from the inputs: this is
    // the number a balance preflight is checked against, and it must
    // describe what is actually on the wire.
    totalValueNano: messages.reduce((sum, message) => sum + message.valueNano, 0n),
  };
}
