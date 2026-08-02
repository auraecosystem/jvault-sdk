import { WalletError } from '../core/errors.js';
import type { WalletErrorReason } from '../core/errors.js';
import type { PartialSend, PartialSendCarrier } from './types.js';

/**
 * Turning whatever TON Connect threw into one machine-readable class.
 *
 * `instanceof` is useless here. Every TON Connect error subclasses
 * `TonConnectError`, which lives in a transitive dependency the SDK
 * refuses to depend on, and production bundles minify the subclass names
 * anyway. Detection is therefore on the message text, which the SDK
 * builds from a stable, human-readable `info` string.
 *
 * The exact format, from @tonconnect/sdk's `TonConnectError` constructor
 * (frontend/node_modules/@tonconnect/sdk/lib/esm/index.mjs:57):
 *
 *   `${prefix} ${this.constructor.name}${info ? ': ' + info : ''}${message ? '\n' + message : ''}`
 *
 * which produces, respectively un-minified and minified:
 *
 *   "[TON_CONNECT_SDK_ERROR] UserRejectsError: User rejects the action in the wallet.\nCanceled by the user"
 *   "[TON_CONNECT_SDK_ERROR] e: User rejects the action in the wallet.\nCanceled by the user"
 *
 * and, for the classes that define no `info` (`UnknownError`,
 * `WalletWrongNetworkError`, `TonConnectUIError`), a bare class name
 * followed by a NEWLINE:
 *
 *   "[TON_CONNECT_SDK_ERROR] TonConnectUIError\nTransaction was not sent"
 *
 * Two things follow. First, the class name is decoration and gets
 * stripped. Second, `info` is always present in un-minified AND minified
 * builds, so the classification below never needs the class name — with
 * one exception noted at `WalletWrongNetworkError`.
 *
 * Nothing here produces end-user copy:
 * an SDK that hard-codes English sentences is an SDK that cannot be
 * localized. Callers branch on `.reason` and write their own strings.
 */

/**
 * Both prefixes the ecosystem has shipped. Current `@tonconnect/ui`
 * inherits the SDK's (its `TonConnectUIError` does not override the
 * static), but older releases stamped their own, and an integrator can
 * be on any version.
 */
const ERROR_PREFIXES = ['[TON_CONNECT_SDK_ERROR]', '[TON_CONNECT_UI_ERROR]'] as const;

/**
 * Ordered most-specific first: the first pattern that matches wins, so a
 * message mentioning several concepts lands on the one that tells the
 * caller what to DO. Tested against the lowercased text.
 */
const REASON_PATTERNS: readonly (readonly [WalletErrorReason, RegExp])[] = [
  // `UserRejectsError`'s info, plus the wallet-supplied tails that ride
  // behind it ("Canceled by the user", "Rejected", "Wallet declined the
  // request"), plus `TonConnectUIError('Transaction was not sent')` —
  // thrown when the user closes the UI modal, i.e. also a rejection
  // (@tonconnect/ui/lib/index.mjs:13618).
  ['rejected', /\breject|\bdeclin|\bdenied\b|\bcancell?ed\b|transaction was not sent/],
  // `WalletNotConnectedError`, and `UnknownAppError` ("...while not
  // connected"), which means the same thing to a caller: connect first.
  ['not-connected', /not connected|walletnotconnected/],
  // `WalletWrongNetworkError('Wallet connected to a wrong network')`.
  // The only class that also sets a non-minified `.name`, checked
  // separately in `classifyWalletError`.
  ['wrong-network', /wrong network|wrongnetwork/],
  // `WalletNotSupportFeatureError` — including the one this adapter
  // exists to avoid: "Wallet is not able to handle such SendTransaction
  // request. Max support messages number is 4, but 6 is required."
  // The apostrophe alternative catches "doesn't support", which a plain
  // `not support` substring test (the frontend's) silently misses.
  [
    'unsupported',
    /\bnot support|n['’]t support|notsupportfeature|not able to handle|missing required features/,
  ],
  ['timeout', /\btimeout\b|timed out|\bdeadline\b|\babort/],
  // `BadRequestError`'s info is "Request to the wallet contains errors.";
  // the manifest errors are the same category — a malformed request the
  // wallet is right to refuse.
  ['bad-request', /bad ?request|contains errors|manifest/],
];

/** The raw message of anything throwable, including non-Errors. */
function rawMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (typeof error !== 'object' || error === null) return '';
  const message: unknown = (error as { message?: unknown }).message;
  return typeof message === 'string' ? message : '';
}

function errorName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const name: unknown = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : '';
}

/**
 * Remove the `[PREFIX] ClassName:` / `[PREFIX] ClassName\n` decoration,
 * leaving the sentence a human wrote.
 *
 * Only touches text that actually carries a TON Connect prefix — a
 * network error or a wallet-extension error is returned untouched, since
 * guessing at its structure would eat real words.
 */
export function stripWalletErrorDecoration(message: string): string {
  let text = message.trim();
  const prefix = ERROR_PREFIXES.find((candidate) => text.startsWith(candidate));
  if (!prefix) return text;
  text = text.slice(prefix.length).trim();

  // Form 1 — `ClassName: info...`. The class name is one token, so a
  // colon preceded by a space means the colon belongs to the message
  // itself, not to the decoration.
  const colon = text.indexOf(':');
  if (colon !== -1 && colon <= 40 && !text.slice(0, colon).includes(' ')) {
    return text.slice(colon + 1).trim();
  }

  // Form 2 — `ClassName\nmessage`, produced by every class that defines
  // no `info`. The first line being a single space-free token is exactly
  // the format's signature, so this is safe at any class-name length,
  // minified or not.
  const newline = text.indexOf('\n');
  if (newline !== -1 && !/\s/.test(text.slice(0, newline))) {
    return text.slice(newline + 1).trim();
  }

  // Form 3 — the same thing after something has collapsed the newline
  // into a space (a logger, a toast, a serialized error). Only a short
  // token can be stripped here, and only when a capitalized word starts
  // right after, so a genuine first word is never eaten.
  const minified = /^[A-Za-z$_][\w$]{0,2}\s+(?=[A-Z])/.exec(text);
  return minified ? text.slice(minified[0].length).trim() : text;
}

/** The machine-readable reason, without building an error object. */
export function classifyWalletError(error: unknown): WalletErrorReason {
  // `WalletWrongNetworkError` assigns `this.name` as a literal after
  // `super()`, so unlike every other class its name survives
  // minification (@tonconnect/sdk/lib/esm/index.mjs:172).
  if (errorName(error) === 'WalletWrongNetworkError') return 'wrong-network';
  // An abort is a cancellation, and its message is often empty.
  if (errorName(error) === 'AbortError' || errorName(error) === 'TimeoutError') return 'timeout';

  const text = rawMessage(error).toLowerCase();
  if (!text) return 'unknown';
  for (const [reason, pattern] of REASON_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  return 'unknown';
}

/**
 * Normalize anything a TON Connect implementation threw into a
 * `WalletError`.
 *
 * The original is always preserved as `.cause`, and an unrecognized
 * message is carried through verbatim rather than replaced with a
 * generic one — a reason of `'unknown'` must still leave the caller
 * something to log.
 */
export function normalizeWalletError(error: unknown): WalletError {
  // Idempotent: re-normalizing must not bury a reason we already know,
  // nor detach a `.partial` already attached to it.
  if (error instanceof WalletError) return error;

  const reason = classifyWalletError(error);
  const message =
    stripWalletErrorDecoration(rawMessage(error)) ||
    `The wallet did not sign the transaction (${reason})`;
  return new WalletError(message, { reason, cause: error });
}

/**
 * Record the batches that already went through onto the error that
 * stopped the rest.
 *
 * Defined rather than assigned so the property does not show up in
 * `JSON.stringify` output of the error's own enumerable fields being
 * logged elsewhere, and non-throwable primitives pass through untouched
 * rather than crashing the failure path.
 */
export function attachPartialSend<E>(error: E, partial: PartialSend): E {
  if (typeof error !== 'object' || error === null) return error;
  Object.defineProperty(error, 'partial', {
    value: partial,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return error;
}

/**
 * Read back what a failed send had already completed.
 *
 * `undefined` for any error that did not come out of `tonConnectSender`.
 * Otherwise a {@link PartialSend} — including on a SINGLE-prompt failure,
 * where `parts` is empty and `remaining` is the whole message list. Both
 * cases are answered the same way, and correctly: re-send
 * `partial.remaining` and nothing else.
 */
export function partialSendOf(error: unknown): PartialSend | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { partial } = error as PartialSendCarrier;
  return partial && Array.isArray(partial.parts) ? partial : undefined;
}
