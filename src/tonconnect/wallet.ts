import { addrKey, toFriendly } from '../core/address.js';
import { ValidationError } from '../core/errors.js';
import type {
  PreparedTransaction,
  SendTransactionRequest,
  TonMessage,
} from '../core/tx-types.js';
import type { ToTonConnectOptions, WalletSource } from './types.js';

/**
 * Reading a connected wallet, and converting to TON Connect's wire shape.
 *
 * Every function here is pure and defensive: the values come from a
 * third-party wallet over a bridge, so nothing is assumed beyond what has
 * been type-narrowed on the spot.
 */

/**
 * TON Connect CHAIN id for mainnet. Pinned on outgoing requests so a
 * wallet on testnet refuses to sign against addresses that mean something
 * different there. (`CHAIN.MAINNET`, @tonconnect/sdk lib/types/index.d.ts:78.)
 */
export const TON_CONNECT_MAINNET = '-239';

/**
 * The floor every wallet supports, and TON Connect's own documented
 * maximum before the feature advertisement existed ("Messages to send:
 * min is 1, max is 4" — @tonconnect/sdk lib/types/index.d.ts:906).
 *
 * Used when the wallet says nothing, which happens with the deprecated
 * bare-string form of the feature. Real caps observed in the shipped
 * wallets list range from 1 to 255, so guessing high would make the
 * wallet reject the request outright.
 */
export const DEFAULT_MAX_MESSAGES = 4;

/**
 * Every read below goes through this: the values come from a
 * third-party wallet over a bridge, so a field is `unknown` until it has
 * been narrowed on the spot. Nothing branches on WHICH of the three
 * shapes arrived beyond the presence of the fields it needs, and an
 * object matching none of them degrades to a default rather than throwing.
 */
type Fields = Record<string, unknown>;

function view(source: unknown): Fields | undefined {
  return typeof source === 'object' && source !== null ? (source as Fields) : undefined;
}

/**
 * The `Wallet`-shaped object, following a TON Connect instance through
 * `.wallet` when that is what was handed in.
 */
function walletView(source: WalletSource): Fields | undefined {
  const value = view(source);
  if (!value) return undefined;
  // `sendTransaction` is what distinguishes a connector from the plain
  // data objects it exposes.
  return typeof value.sendTransaction === 'function' ? view(value.wallet) : value;
}

function accountView(source: WalletSource): Fields | undefined {
  const value = view(source);
  if (!value) return undefined;
  // An account is the only one of the three shapes carrying an address.
  if (typeof value.address === 'string') return value;
  return view(value.account) ?? view(walletView(source)?.account);
}

/**
 * The connected address in the SDK's canonical friendly-bounceable form.
 *
 * Accepts a TON Connect instance, a `Wallet`, or an `Account` — an app
 * has whichever of the three its framework handed it. `undefined` when
 * nothing is connected, or when the wallet reported an address that does
 * not parse (a hostile bridge peer is not a reason to throw out of a
 * getter).
 */
export function addressOf(source: WalletSource): string | undefined {
  const address = accountView(source)?.address;
  if (typeof address !== 'string' || address.length === 0) return undefined;
  try {
    return toFriendly(address);
  } catch {
    return undefined;
  }
}

/** The TON Connect CHAIN id the wallet reports, if it reports one. */
export function chainOf(source: WalletSource): string | undefined {
  const chain = accountView(source)?.chain;
  return typeof chain === 'string' ? chain : undefined;
}

/**
 * How many internal messages the connected wallet will sign in one
 * prompt.
 *
 * Read from the `SendTransaction` entry of the wallet's feature
 * advertisement — Tonkeeper says 4, MyTonWallet 255, and a few wallets in
 * the shipped list say 1. Falls back to `DEFAULT_MAX_MESSAGES` when the
 * wallet is absent, advertises the deprecated bare string, or reports a
 * value that is not a usable count.
 */
export function maxMessagesOf(source: WalletSource): number {
  const features = view(walletView(source)?.device)?.features;
  if (!Array.isArray(features)) return DEFAULT_MAX_MESSAGES;
  for (const feature of features as unknown[]) {
    const entry = view(feature);
    // The deprecated bare string `'SendTransaction'` lands here as a
    // non-object and is skipped: it advertises support without a cap.
    if (entry?.name !== 'SendTransaction') continue;
    const { maxMessages } = entry;
    if (typeof maxMessages !== 'number' || !Number.isInteger(maxMessages) || maxMessages < 1) {
      continue;
    }
    return maxMessages;
  }
  return DEFAULT_MAX_MESSAGES;
}

/** Guard for the one number that decides how the messages are chunked. */
export function assertMaxMessages(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new ValidationError('maxMessages must be an integer of at least 1', { value });
  }
  return value;
}

/**
 * Build the TON Connect request for a specific list of messages.
 *
 * Split out from `toTonConnect` because a batched send converts one
 * chunk at a time while every other field stays identical.
 */
export function toTonConnectRequest(
  messages: readonly TonMessage[],
  options: { validUntil: number; network?: string | null; from?: string },
): SendTransactionRequest {
  if (messages.length === 0) {
    throw new ValidationError('A TON Connect request needs at least one message');
  }
  const request: SendTransactionRequest = {
    validUntil: options.validUntil,
    messages: messages.map((message) => ({
      address: toFriendly(message.to),
      // nanoton as a DECIMAL STRING: the protocol's own type, and the
      // reason this SDK never lets a bigint amount reach JSON.
      amount: message.valueNano.toString(),
      ...(message.stateInitBoc ? { stateInit: message.stateInitBoc } : {}),
      ...(message.payloadBoc ? { payload: message.payloadBoc } : {}),
    })),
  };
  const network = options.network === undefined ? TON_CONNECT_MAINNET : options.network;
  if (network !== null) request.network = network;
  // "The sender address in '<wc>:<hex>' format" — the protocol asks for
  // the RAW spelling here, unlike every recipient field
  // (@tonconnect/sdk lib/types/index.d.ts:900-903).
  if (options.from) request.from = addrKey(options.from);
  return request;
}

/**
 * Convert a prepared transaction into TON Connect's wire shape without
 * sending it — for apps that own their own wallet plumbing and want only
 * the message construction from this SDK.
 *
 * `validUntil` defaults to the transaction's own, which is a wall-clock
 * deadline fixed when it was BUILT. A transaction that sat in a
 * confirmation dialog for six minutes needs a fresh one; pass it
 * explicitly, or use `tonConnectSender`, which recomputes it at send time.
 */
export function toTonConnect(
  transaction: PreparedTransaction,
  options: ToTonConnectOptions = {},
): SendTransactionRequest {
  return toTonConnectRequest(transaction.messages, {
    validUntil: options.validUntil ?? transaction.validUntil,
    network: options.network,
    ...(options.from ? { from: options.from } : {}),
  });
}
