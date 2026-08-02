import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// See context.ts: one specifier for the whole core, so the two published
// bundles share one copy of it.
import { ValidationError, tonConnectSender } from '../index.js';
import type {
  JVaultError,
  JVaultSendOptions,
  PreparedTransaction,
  SendResult,
  SendTransactionRequest,
  TonConnectLike,
} from '../index.js';
// Identity-free predicate the barrel does not export; see use-async.ts.
import { isAbortError } from '../providers/clock.js';
import { useJVault } from './context.js';
import { asJVaultError } from './errors.js';

/**
 * Broadcasting, with the four states a wallet button actually has.
 *
 * This hook adds NO transaction logic: it is `jvault.send(tonConnectSender(ui), …)`
 * — the exact call the README shows — with the phases React needs in
 * order to render a button, and nothing else. Batching, the `validUntil`
 * refresh, the Gram preflight and the confirmation poll all stay where
 * they are already tested.
 */

/**
 * - `idle`    — nothing in flight. Also where a cancelled send lands.
 * - `signing` — the wallet has been asked and has not answered yet.
 * - `pending` — signed and broadcast; waiting for the chain to include it.
 * - `done`    — every transaction was sent (and confirmed, unless
 *               `waitForConfirmation: false` was passed).
 * - `error`   — see {@link UseSendResult.error}.
 *
 * A multi-prompt send moves `signing -> pending -> signing` again: each
 * batch is its own wallet prompt.
 */
export type SendStatus = 'idle' | 'signing' | 'pending' | 'done' | 'error';

/**
 * Internal MESSAGES, not prompts and not transactions — the unit the
 * wallet's own batching is measured in, so a claim split across two
 * prompts reports `4/7` rather than `0/1`.
 */
export interface SendProgress {
  sent: number;
  total: number;
}

/**
 * `send` mirrors {@link JVault.send}'s two shapes: one transaction in,
 * one result out; an array in, an array of results out, signed in order.
 */
export interface SendFn {
  (transaction: PreparedTransaction, options?: JVaultSendOptions): Promise<SendResult>;
  (
    transactions: readonly PreparedTransaction[],
    options?: JVaultSendOptions,
  ): Promise<SendResult[]>;
}

export interface UseSendResult {
  /**
   * Sign and broadcast. RESOLVES with the send result and REJECTS on
   * failure, so `try`/`catch` works — the same failure is also mirrored
   * into {@link error} for rendering. Attach a `.catch()` (or `await` it
   * inside a handler that catches) so a user dismissing their wallet does
   * not surface as an unhandled rejection.
   */
  send: SendFn;
  status: SendStatus;
  /** The last failure, cleared when the next send starts. */
  error: JVaultError | undefined;
  /** `null` until a send starts. Never rewinds within one send. */
  progress: SendProgress | null;
  /** Back to `idle`, dropping `error` and `progress`. Stable identity. */
  reset: () => void;
}

export interface UseSendOptions {
  /**
   * Lower the wallet's advertised `SendTransaction.maxMessages`. The
   * default reads the connected wallet's own advertisement, which is
   * what you want; this exists for wallets that overstate it.
   */
  maxMessages?: number;
  /** Signing deadline, seconds from now. Default 300. */
  validForSeconds?: number;
}

interface Snapshot {
  status: SendStatus;
  error: JVaultError | undefined;
  progress: SendProgress | null;
}

const IDLE: Snapshot = { status: 'idle', error: undefined, progress: null };

/**
 * Sign and broadcast prepared transactions through a TON Connect UI.
 *
 * ```tsx
 * const { send, status, error } = useSend(tonConnectUI);
 * const stake = async () => {
 *   const tx = await jvault.stake({ pool, owner, amount, lockPeriodDays });
 *   await send(tx).catch(() => {});   // `error` already has it
 * };
 * ```
 *
 * `ui` is duck-typed — `TonConnectUI`, the headless `TonConnect`, or any
 * object with `sendTransaction` — so this package never depends on
 * `@tonconnect/*` and never pins your version of it.
 */
export function useSend(ui: TonConnectLike, options: UseSendOptions = {}): UseSendResult {
  const client = useJVault();
  const [state, setState] = useState<Snapshot>(IDLE);

  // A send outlives the component that started it — the user still has a
  // wallet modal open. Nothing is written back to a component that has
  // gone away; the transaction itself is unaffected.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const update = useCallback((patch: Partial<Snapshot>) => {
    if (!mounted.current) return;
    setState((previous) => ({ ...previous, ...patch }));
  }, []);

  const reset = useCallback(() => {
    if (!mounted.current) return;
    setState(IDLE);
  }, []);

  const { maxMessages, validForSeconds } = options;

  const send = useMemo(() => {
    // Overloads, declared here rather than cast onto a `useCallback`:
    // this is the one way to give the returned function the same two
    // shapes `JVault.send` has without an `as unknown as` in the middle.
    function send(
      transaction: PreparedTransaction,
      sendOptions?: JVaultSendOptions,
    ): Promise<SendResult>;
    function send(
      transactions: readonly PreparedTransaction[],
      sendOptions?: JVaultSendOptions,
    ): Promise<SendResult[]>;
    async function send(
      input: PreparedTransaction | readonly PreparedTransaction[],
      sendOptions: JVaultSendOptions = {},
    ): Promise<SendResult | SendResult[]> {
      if (typeof (ui as { sendTransaction?: unknown } | null)?.sendTransaction !== 'function') {
        throw new ValidationError(
          'useSend() needs a TON Connect instance with sendTransaction — pass the ' +
            '`tonConnectUI` from `useTonConnectUI()`.',
          { value: ui },
        );
      }

      const batch: readonly PreparedTransaction[] = Array.isArray(input)
        ? (input as readonly PreparedTransaction[])
        : [input as PreparedTransaction];
      const total = batch.reduce((sum, transaction) => sum + transaction.messages.length, 0);

      if (mounted.current) setState({ status: 'signing', error: undefined, progress: { sent: 0, total } });

      // Messages completed by transactions BEFORE the one in flight:
      // `onProgress` reports per transaction and restarts its count at
      // zero for each, while this hook reports one figure for the batch.
      let done = 0;
      const sender = tonConnectSender(observe(ui, update), {
        ...(maxMessages === undefined ? {} : { maxMessages }),
        ...(validForSeconds === undefined ? {} : { validForSeconds }),
        onProgress: (progress) => {
          update({ progress: { sent: done + progress.done, total } });
          // The final call of a transaction has `batchIndex === batchCount`.
          if (progress.batchIndex === progress.batchCount) done += progress.total;
        },
      });

      try {
        const results = Array.isArray(input)
          ? await client.send(sender, input as readonly PreparedTransaction[], sendOptions)
          : await client.send(sender, input as PreparedTransaction, sendOptions);
        update({ status: 'done', progress: { sent: total, total } });
        return results;
      } catch (error) {
        // A cancelled send is the caller's own decision, not a failure to
        // render — the same rule the read hooks apply to an abort.
        if (isAbortError(error)) {
          update({ status: 'idle' });
          throw error;
        }
        update({ status: 'error', error: asJVaultError(error) });
        throw error;
      }
    }
    return send;
  }, [client, ui, update, maxMessages, validForSeconds]);

  return useMemo(
    () => ({ send, status: state.status, error: state.error, progress: state.progress, reset }),
    [send, state, reset],
  );
}

/**
 * The same TON Connect instance, reporting when a prompt opens and when
 * the user answers it.
 *
 * This is a pure observer: every member of `TonConnectLike` is delegated
 * live (`account` and `wallet` change when the user switches wallets
 * mid-session, so they are getters, not copies) and the request and
 * response pass through untouched. A member added to `TonConnectLike`
 * later has to be added here too, or the adapter would read it as
 * `undefined` through the wrapper — the compiler only enforces the
 * required ones. Wrapping is what separates `signing` from `pending` without
 * changing how the send behaves — the alternative, turning
 * `waitForConfirmation` off and confirming from here, would silently
 * change the batching semantics of a multi-prompt send.
 */
function observe(ui: TonConnectLike, update: (patch: Partial<Snapshot>) => void): TonConnectLike {
  return {
    async sendTransaction(request: SendTransactionRequest): Promise<{ boc: string }> {
      update({ status: 'signing' });
      const response = await ui.sendTransaction(request);
      update({ status: 'pending' });
      return response;
    },
    get account() {
      return ui.account;
    },
    get wallet() {
      return ui.wallet;
    },
  };
}
