import { TransactionAbortedError } from '../core/errors.js';
import type { ConfirmOptions, ConfirmationResult, TxConfirmation } from '../core/tx-types.js';
import { abortReason, delay, isAbortError } from '../providers/clock.js';
import type { Clock, TonProvider } from '../providers/types.js';

/**
 * Waiting for a broadcast message to show up on-chain.
 *
 * The wallet returns the signed external message and nothing else — no
 * transaction hash, no receipt. The BOC's ROOT CELL *is* that external
 * message, so its hash is the key indexers file the resulting transaction
 * under, and polling for it is the only way to learn how the transaction
 * landed. `bocHashBase64` does that hashing; this module does the waiting.
 *
 * The design rule is that only ONE outcome here is a failure. An
 * un-indexed message is the normal answer for the first seconds after a
 * send and is not evidence of anything, so it resolves rather than
 * throws. Collapsing it into an error is how a UI tells a user their
 * stake was rejected while it is still being included in a block.
 */

export const DEFAULT_CONFIRMATION_TIMEOUT_MS = 15_000;
export const DEFAULT_CONFIRMATION_POLL_MS = 1_500;

export interface ConfirmationPollOptions extends ConfirmOptions {
  clock: Clock;
}

/**
 * Poll until the message is indexed, the window closes, or it aborts.
 *
 * Provider failures during the loop are swallowed and retried: the
 * transaction is already broadcast and its fate does not depend on our
 * ability to read it, so an RPC hiccup must degrade to `'sent'` rather
 * than manufacture a failure. An abort from the caller is the one thing
 * that propagates.
 */
export async function pollConfirmation(
  provider: TonProvider | undefined,
  messageHash: string,
  options: ConfirmationPollOptions,
): Promise<ConfirmationResult> {
  // Optional fast path — a minimal provider over a private liteserver is
  // allowed not to have it, and must not be punished for that with an
  // error. See providers/types.ts.
  if (!provider?.findTransactionByInMessage) return { status: 'unknown' };

  const { clock, signal } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONFIRMATION_TIMEOUT_MS;
  const pollMs = Math.max(1, options.pollMs ?? DEFAULT_CONFIRMATION_POLL_MS);
  const deadline = clock.now() + timeoutMs;

  for (;;) {
    if (signal?.aborted) throw abortReason(signal);

    let found: TxConfirmation | null = null;
    try {
      found = await provider.findTransactionByInMessage(
        messageHash,
        signal ? { signal } : undefined,
      );
    } catch (error) {
      if (isAbortError(error)) throw error;
      found = null;
    }

    if (found) {
      if (found.success) return { status: 'confirmed', txHash: found.txHash };
      // Included and reverted. The only outcome that cost the user gas,
      // and the only one that is genuinely an error.
      throw new TransactionAbortedError(
        `Transaction ${found.txHash} aborted on-chain` +
          (found.exitCode === undefined ? '' : ` with exit code ${String(found.exitCode)}`),
        {
          txHash: found.txHash,
          ...(found.exitCode === undefined ? {} : { exitCode: found.exitCode }),
        },
      );
    }

    // Checked after a poll, never before, so a zero timeout still makes
    // exactly one attempt instead of none.
    if (clock.now() >= deadline) return { status: 'sent' };
    await delay(clock, pollMs, signal);
  }
}

export interface Confirmable {
  confirm(options?: ConfirmOptions): Promise<ConfirmationResult>;
  /** The settled outcome, once there is one. */
  readonly confirmation: ConfirmationResult | undefined;
}

/**
 * A memoized `confirm()` for one broadcast message.
 *
 * Memoization is what lets `confirm()` be both what `send()` awaits
 * internally and what the caller awaits afterwards: the second call
 * returns the first call's answer — including its `TransactionAbortedError`
 * — without re-polling. Concurrent calls share one poll; the first
 * caller's options win.
 */
export function createConfirmable(
  provider: TonProvider | undefined,
  messageHash: string,
  defaults: ConfirmationPollOptions,
): Confirmable {
  let settled: ConfirmationResult | undefined;
  // Boxed so that "it failed" stays distinguishable from "nothing has
  // happened yet" no matter what was thrown, undefined included.
  let failure: { reason: unknown } | undefined;
  let inFlight: Promise<ConfirmationResult> | undefined;

  return {
    get confirmation() {
      return settled;
    },
    async confirm(options: ConfirmOptions = {}): Promise<ConfirmationResult> {
      if (failure) throw failure.reason;
      if (settled) return settled;
      // Merged field by field, not by spread: an explicitly-`undefined`
      // key in `options` would otherwise erase the default it should
      // fall back to.
      const merged: ConfirmationPollOptions = {
        clock: defaults.clock,
        timeoutMs: options.timeoutMs ?? defaults.timeoutMs,
        pollMs: options.pollMs ?? defaults.pollMs,
        signal: options.signal ?? defaults.signal,
      };
      inFlight ??= pollConfirmation(provider, messageHash, merged).then(
        (result) => {
          settled = result;
          inFlight = undefined;
          return result;
        },
        (error: unknown) => {
          failure = { reason: error };
          inFlight = undefined;
          throw error;
        },
      );
      return inFlight;
    },
  };
}
