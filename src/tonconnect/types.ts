import type { InsufficientTonError } from '../core/errors.js';
import type {
  PreparedTransaction,
  SendOptions,
  SendPart,
  SendResult,
  Sender,
  TonConnectAccountLike,
  TonConnectLike,
  TonConnectWalletLike,
  TonMessage,
} from '../core/tx-types.js';
import type { Clock, TonProvider } from '../providers/types.js';

/**
 * The TON Connect adapter's vocabulary — types only, no runtime code.
 *
 * Nothing in this directory imports `@tonconnect/*`, not even as a
 * devDependency. The wallet shapes are structural, so one adapter drives
 * `@tonconnect/ui`, `@tonconnect/ui-react` and the headless
 * `@tonconnect/sdk` at whatever version the integrator already has.
 * `tonconnect-compat.ts` type-checks that claim against a local copy of
 * their published declarations.
 */

/** Anything TON Connect hands an app that might name the connected account. */
export type WalletSource =
  | TonConnectLike
  | TonConnectWalletLike
  | TonConnectAccountLike
  | null
  | undefined;

/**
 * TON Connect's `SendTransactionFeature`, as a wallet advertises it in
 * `wallet.device.features`.
 *
 * The protocol also allows the deprecated bare string `'SendTransaction'`,
 * which carries no cap at all — that spelling is why a default is needed
 * rather than a hard requirement.
 */
export interface SendTransactionFeature {
  name: 'SendTransaction';
  maxMessages: number;
  extraCurrencySupported?: boolean;
}

/** What the TON balance preflight does when the wallet is short. */
export type PreflightMode =
  /** Raise `InsufficientTonError` before prompting the wallet. Default. */
  | 'throw'
  /** Report through `onInsufficientTon` and prompt anyway. */
  | 'warn'
  /** Skip the check, and the RPC round trip it costs, entirely. */
  | 'off';

/** Progress across the wallet prompts one `send()` needs. */
export interface BatchProgress {
  /** Internal messages in the whole transaction. */
  total: number;
  /** Messages whose prompt has completed. */
  done: number;
  /**
   * 0-based index of the batch about to be prompted. On the final call —
   * fired after the last batch — this equals `batchCount`.
   */
  batchIndex: number;
  batchCount: number;
}

/**
 * What survived a send that failed part-way through a batch sequence.
 *
 * A multi-prompt send is not atomic: the user can approve two prompts and
 * dismiss the third. Re-sending the whole transaction would then repeat
 * the first two on-chain — for a claim, that is a second claim; for a
 * stake, a second deposit. This is the record that makes a retry safe,
 * and it is attached to the thrown error rather than returned so that the
 * failure cannot be mistaken for success.
 */
export interface PartialSend {
  /**
   * Prompts the user signed, in order — broadcast, and confirmed too
   * when confirmation was on and it ran to completion (each part's own
   * `confirmation` says which). Re-sending any of these WOULD
   * double-send.
   */
  parts: SendPart[];
  /** Internal messages covered by `parts`. */
  messagesSent: number;
  messagesTotal: number;
  /** 0-based index of the batch the sequence stopped on. */
  failedBatchIndex: number;
  batchCount: number;
  /**
   * Exactly what a retry should re-send, and nothing more.
   *
   * Usually the failed batch onward. The exception is a send whose
   * confirmation was cancelled rather than refused: that batch is
   * already signed and in flight, so it is excluded here even though it
   * is the one the sequence stopped on.
   */
  remaining: TonMessage[];
}

/** Attached to whatever error aborted a multi-prompt send. */
export interface PartialSendCarrier {
  partial?: PartialSend;
}

export interface TonConnectSenderOptions {
  /**
   * Chain reads. Without one the balance preflight is skipped and every
   * confirmation resolves `{ status: 'unknown' }` — the adapter still
   * sends, it just cannot observe anything.
   */
  provider?: TonProvider;
  /**
   * Override the wallet's advertised `SendTransaction.maxMessages`.
   * Raising it above what the wallet supports makes TON Connect itself
   * reject the request, so this is for lowering it.
   */
  maxMessages?: number;
  /** Signing deadline, seconds from now. Default 300. */
  validForSeconds?: number;
  /** Injectable time, for `validUntil` and confirmation polling. */
  clock?: Clock;
  preflight?: PreflightMode;
  /** Called instead of throwing when `preflight` is `'warn'`. */
  onInsufficientTon?: (error: InsufficientTonError) => void;
  /** Batch progress, unless overridden per send. */
  onProgress?: (progress: BatchProgress) => void;
  /** Confirmation poll window. Default 15_000 ms. */
  confirmationTimeoutMs?: number;
  /** Gap between confirmation polls. Default 1_500 ms. */
  confirmationPollMs?: number;
  /**
   * The owner address, for senders where TON Connect cannot report one
   * (a headless signer). A live `ui.account` always wins over this.
   */
  address?: string;
  /**
   * TON Connect CHAIN id pinned on every request. Defaults to mainnet
   * (`'-239'`) because this SDK only knows mainnet contracts; a wallet
   * sitting on testnet must refuse rather than sign against addresses
   * that mean something else there. `null` sends no network field.
   */
  network?: string | null;
}

/** Per-send overrides. Anything omitted falls back to the sender's options. */
export interface TonConnectSendOptions extends SendOptions {
  maxMessages?: number;
  preflight?: PreflightMode;
  onProgress?: (progress: BatchProgress) => void;
}

export interface TonConnectSender extends Sender {
  /** The connected account, read live. `undefined` when disconnected. */
  readonly address: string | undefined;
  /** Messages the connected wallet will sign per prompt, right now. */
  readonly maxMessages: number;
  send(transaction: PreparedTransaction, options?: TonConnectSendOptions): Promise<SendResult>;
}

/** Options for `toTonConnect`. */
export interface ToTonConnectOptions {
  /** Unix SECONDS. Defaults to the transaction's own `validUntil`. */
  validUntil?: number;
  /** CHAIN id; defaults to mainnet. `null` omits the field. */
  network?: string | null;
  /** Sender address; normalized to the raw form the protocol specifies. */
  from?: string;
}
