/**
 * The TON Connect adapter.
 *
 * `tonConnectSender` is the whole public story: hand it the
 * `TonConnectUI` (or headless `TonConnect`) the app already has, and it
 * becomes a `Sender` the rest of the SDK can broadcast through. Every
 * other export is either a piece of that for apps doing their own wallet
 * plumbing, or a type.
 *
 * There is no `@tonconnect/*` dependency here, or anywhere in this
 * package — see `tonconnect-compat.ts`.
 */

export { tonConnectSender, DEFAULT_VALID_FOR_SECONDS, FEE_BUFFER_NANO } from './sender.js';

export {
  addressOf,
  chainOf,
  maxMessagesOf,
  toTonConnect,
  toTonConnectRequest,
  DEFAULT_MAX_MESSAGES,
  TON_CONNECT_MAINNET,
} from './wallet.js';

export {
  normalizeWalletError,
  classifyWalletError,
  stripWalletErrorDecoration,
  partialSendOf,
} from './errors.js';

export {
  pollConfirmation,
  DEFAULT_CONFIRMATION_TIMEOUT_MS,
  DEFAULT_CONFIRMATION_POLL_MS,
} from './confirm.js';

export type {
  WalletSource,
  SendTransactionFeature,
  PreflightMode,
  BatchProgress,
  PartialSend,
  PartialSendCarrier,
  TonConnectSenderOptions,
  TonConnectSendOptions,
  TonConnectSender,
  ToTonConnectOptions,
} from './types.js';

/**
 * Re-exported from `core/tx-types.ts` because these shapes are what the
 * adapter hands back and `core/index.ts` — owned elsewhere — does not
 * list them yet. Re-exporting the same declarations through two barrels
 * is not an `export *` conflict; it resolves to one symbol either way.
 */
export type {
  ConfirmOptions,
  ConfirmationResult,
  SendPart,
  TonConnectAccountLike,
  TonConnectWalletLike,
} from '../core/tx-types.js';
