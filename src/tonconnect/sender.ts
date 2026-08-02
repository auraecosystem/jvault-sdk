import { bocHashBase64 } from '../core/boc.js';
import { InsufficientTonError, TransactionAbortedError, ValidationError } from '../core/errors.js';
import { fromUnits } from '../core/units.js';
import type {
  PreparedTransaction,
  SendPart,
  SendResult,
  TonConnectLike,
  TonMessage,
} from '../core/tx-types.js';
import { abortReason, isAbortError, systemClock } from '../providers/clock.js';
import type { Clock, TonProvider } from '../providers/types.js';
import {
  DEFAULT_CONFIRMATION_POLL_MS,
  DEFAULT_CONFIRMATION_TIMEOUT_MS,
  createConfirmable,
} from './confirm.js';
import { attachPartialSend, normalizeWalletError } from './errors.js';
import { addressOf, assertMaxMessages, maxMessagesOf, toTonConnectRequest } from './wallet.js';
import type {
  PartialSend,
  PreflightMode,
  TonConnectSendOptions,
  TonConnectSender,
  TonConnectSenderOptions,
} from './types.js';

/**
 * The TON Connect `Sender`: prepared transaction in, broadcast out.
 *
 * Four things happen between those two points, and each exists because
 * of a specific way naive code loses money or lies to the user —
 * batching (a wallet will not sign more messages than it advertises),
 * a fresh `validUntil` (the one baked in at build time may be minutes
 * stale), a TON balance preflight (TON Connect represents network fees
 * nowhere), and confirmation (a returned BOC means "signed", not
 * "worked").
 */

/** Signing deadline when the caller does not choose one. */
export const DEFAULT_VALID_FOR_SECONDS = 300;

/**
 * Network-fee headroom on top of the sum of every message's attached
 * value. Gas, forward and storage fees are deducted by the chain and
 * appear nowhere in a TON Connect request, so a wallet holding exactly
 * the attached amount cannot actually pay. A typical jetton op burns
 * ~0.005–0.015 GRAM of real fees; 0.03 catches the obvious shortfall
 * without rejecting transactions that would have succeeded.
 */
export const FEE_BUFFER_NANO = 30_000_000n;

function chunk(messages: readonly TonMessage[], size: number): TonMessage[][] {
  const batches: TonMessage[][] = [];
  for (let i = 0; i < messages.length; i += size) batches.push(messages.slice(i, i + size));
  return batches;
}

/**
 * Wrap a `TonConnectLike` as the SDK's `Sender`.
 *
 * The instance is read live on every send — `ui.account` and
 * `ui.wallet` change when the user connects, disconnects or switches
 * wallets, so nothing about the connection is captured at construction.
 */
export function tonConnectSender(
  ui: TonConnectLike,
  options: TonConnectSenderOptions = {},
): TonConnectSender {
  if (typeof ui?.sendTransaction !== 'function') {
    throw new ValidationError('tonConnectSender needs a TON Connect instance with sendTransaction');
  }

  const clock: Clock = options.clock ?? systemClock;
  const provider: TonProvider | undefined = options.provider;

  /** The account to bill and to name as `from`; live value wins. */
  const owner = (): string | undefined => addressOf(ui) ?? options.address;

  /**
   * FAIL OPEN, everywhere. A preflight exists to give a better error
   * than the wallet's, never to become a new reason a valid transaction
   * cannot be sent — so an unreadable balance, an absent provider and an
   * unknown owner all mean "proceed".
   */
  async function preflight(
    transaction: PreparedTransaction,
    mode: PreflightMode,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (mode === 'off' || !provider) return;
    const address = owner();
    if (!address) return;

    // Recomputed from the messages rather than trusting
    // `totalValueNano`, which a hand-built PreparedTransaction can get
    // wrong — and this is the number a user's balance is checked against.
    const requiredNano =
      transaction.messages.reduce((sum, message) => sum + message.valueNano, 0n) + FEE_BUFFER_NANO;

    let balanceNano: bigint;
    try {
      ({ balanceNano } = await provider.getAccountState(address, signal ? { signal } : undefined));
    } catch (error) {
      if (isAbortError(error)) throw error;
      return;
    }
    if (balanceNano >= requiredNano) return;

    const error = new InsufficientTonError(
      `This transaction needs about ${fromUnits(requiredNano, 9)} GRAM including network fees, ` +
        `but ${address} holds ${fromUnits(balanceNano, 9)} GRAM`,
      { requiredNano, balanceNano },
    );
    if (mode === 'warn') {
      options.onInsufficientTon?.(error);
      return;
    }
    throw error;
  }

  async function send(
    transaction: PreparedTransaction,
    sendOptions: TonConnectSendOptions = {},
  ): Promise<SendResult> {
    const messages = transaction.messages;
    if (messages.length === 0) {
      throw new ValidationError('PreparedTransaction has no messages to send');
    }

    const signal = sendOptions.signal;
    const onProgress = sendOptions.onProgress ?? options.onProgress;
    const maxMessages = assertMaxMessages(
      sendOptions.maxMessages ?? options.maxMessages ?? maxMessagesOf(ui),
    );
    const waitForConfirmation = sendOptions.waitForConfirmation !== false;
    const confirmDefaults = {
      clock,
      timeoutMs:
        sendOptions.confirmationTimeoutMs ??
        options.confirmationTimeoutMs ??
        DEFAULT_CONFIRMATION_TIMEOUT_MS,
      pollMs:
        sendOptions.confirmationPollMs ?? options.confirmationPollMs ?? DEFAULT_CONFIRMATION_POLL_MS,
      ...(signal ? { signal } : {}),
    };

    await preflight(transaction, sendOptions.preflight ?? options.preflight ?? 'throw', signal);

    // Recomputed here, not taken from `transaction.validUntil`: that
    // deadline was fixed when the transaction was BUILT, and a user who
    // spent four minutes in a confirmation dialog would otherwise hand
    // the wallet a window that has almost closed.
    const validForSeconds =
      sendOptions.validForSeconds ?? options.validForSeconds ?? DEFAULT_VALID_FOR_SECONDS;
    const validUntil = Math.floor(clock.now() / 1000) + validForSeconds;

    const batches = chunk(messages, maxMessages);
    const parts: SendPart[] = [];
    let done = 0;

    /**
     * What a retry needs to know, built fresh at the point of failure.
     * `remainingFrom` is separate from `failedBatchIndex` for the one
     * case where they differ — see the confirmation catch below.
     */
    const partial = (failedBatchIndex: number, remainingFrom = failedBatchIndex): PartialSend => ({
      parts: [...parts],
      messagesSent: done,
      messagesTotal: messages.length,
      failedBatchIndex,
      batchCount: batches.length,
      remaining: batches.slice(remainingFrom).flat(),
    });

    for (const [index, batch] of batches.entries()) {
      if (signal?.aborted) {
        throw attachPartialSend(abortReason(signal) as Error, partial(index));
      }
      onProgress?.({ total: messages.length, done, batchIndex: index, batchCount: batches.length });

      const from = owner();
      let boc: string;
      try {
        // Awaited one at a time on purpose: a wallet shows one prompt at
        // a time, so a second request issued before the user has
        // answered the first is either dropped or races the modal.
        const response: { boc?: unknown } | null | undefined = await ui.sendTransaction(
          toTonConnectRequest(batch, {
            validUntil,
            network: options.network,
            ...(from ? { from } : {}),
          }),
        );
        const returned = response?.boc;
        if (typeof returned !== 'string' || returned.length === 0) {
          throw new ValidationError('The wallet returned no signed BOC', { value: response });
        }
        boc = returned;
      } catch (error) {
        if (isAbortError(error)) throw attachPartialSend(error, partial(index));
        throw attachPartialSend(normalizeWalletError(error), partial(index));
      }

      // The BOC's root cell IS the signed external-in message, so its
      // hash is what indexers key the resulting transaction by.
      const messageHash = bocHashBase64(boc);
      const confirmable = createConfirmable(provider, messageHash, confirmDefaults);
      const part: SendPart = {
        boc,
        messageHash,
        messageCount: batch.length,
        confirm: (confirmOptions) => confirmable.confirm(confirmOptions),
        get confirmation() {
          return confirmable.confirmation;
        },
      };

      if (waitForConfirmation) {
        try {
          await part.confirm();
        } catch (error) {
          // An on-chain abort means this batch had no effect, so it goes
          // back into `remaining` and a retry may safely resend it.
          // Anything else that interrupts the WAIT — the caller
          // cancelling — leaves a signed message in flight that will
          // most likely land, so it counts as sent and must never be
          // handed back for a retry.
          const hadNoEffect = error instanceof TransactionAbortedError;
          if (!hadNoEffect) {
            parts.push(part);
            done += batch.length;
          }
          throw attachPartialSend(error, partial(index, hadNoEffect ? index : index + 1));
        }
      }

      parts.push(part);
      done += batch.length;
    }

    onProgress?.({
      total: messages.length,
      done,
      batchIndex: batches.length,
      batchCount: batches.length,
    });

    // A single-prompt send is the overwhelming majority; `parts` is
    // omitted there so the common result shape stays flat.
    const last = parts[parts.length - 1];
    /* c8 ignore next */
    if (!last) throw new ValidationError('No batch was sent');
    const result: SendResult = {
      boc: last.boc,
      messageHash: last.messageHash,
      summary: transaction.summary,
      confirm: (confirmOptions) => last.confirm(confirmOptions),
      get confirmation() {
        return last.confirmation;
      },
      ...(parts.length > 1 ? { parts } : {}),
    };
    return result;
  }

  return {
    get address() {
      return owner();
    },
    get maxMessages() {
      return options.maxMessages ?? maxMessagesOf(ui);
    },
    send,
  };
}
