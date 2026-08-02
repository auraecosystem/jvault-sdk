import { describe, expect, it } from 'vitest';
import { WalletError } from '../core/errors.js';
import type { WalletErrorReason } from '../core/errors.js';
import {
  attachPartialSend,
  classifyWalletError,
  normalizeWalletError,
  partialSendOf,
  stripWalletErrorDecoration,
} from './errors.js';
import type { PartialSend } from './types.js';

/**
 * The table is REAL strings, not invented ones.
 *
 * Each `message` below is what @tonconnect/sdk's `TonConnectError`
 * constructor produces for that class, assembled from the `info` getters
 * in frontend/node_modules/@tonconnect/sdk/lib/esm/index.mjs (lines 65,
 * 108, 118, 128, 146, 159, 169, 185, 197, 209, 246, 259, 271, 285) and
 * the literal messages thrown at its call sites. The `minified` variant
 * of each is the same string with the class name replaced by a
 * one-or-two-character identifier — which is what a production bundle
 * actually shows, since `this.constructor.name` is interpolated into the
 * message and every bundler rewrites it.
 *
 * That is the entire reason this module matches on text: there is no
 * `instanceof` to use, and the class name is gone in exactly the builds
 * where the classification matters.
 */

interface Row {
  label: string;
  /** Verbatim `Error.message`. */
  message: string;
  /** The same message as a minified build produces it. */
  minified: string;
  reason: WalletErrorReason;
  /** What is left after the class-name decoration is stripped. */
  cleaned: string;
}

const TABLE: Row[] = [
  {
    label: 'UserRejectsError — the user declined the signing prompt',
    message:
      '[TON_CONNECT_SDK_ERROR] UserRejectsError: User rejects the action in the wallet.\nCanceled by the user',
    minified:
      '[TON_CONNECT_SDK_ERROR] e: User rejects the action in the wallet.\nCanceled by the user',
    reason: 'rejected',
    cleaned: 'User rejects the action in the wallet.\nCanceled by the user',
  },
  {
    label: 'UserRejectsError with no wallet-supplied tail',
    message: '[TON_CONNECT_SDK_ERROR] UserRejectsError: User rejects the action in the wallet.',
    minified: '[TON_CONNECT_SDK_ERROR] e: User rejects the action in the wallet.',
    reason: 'rejected',
    cleaned: 'User rejects the action in the wallet.',
  },
  {
    label: 'TonConnectUIError — user closed the modal (@tonconnect/ui lib/index.mjs:13618)',
    message: '[TON_CONNECT_SDK_ERROR] TonConnectUIError\nTransaction was not sent',
    minified: '[TON_CONNECT_SDK_ERROR] Fe\nTransaction was not sent',
    reason: 'rejected',
    cleaned: 'Transaction was not sent',
  },
  {
    label: 'WalletNotConnectedError',
    message:
      '[TON_CONNECT_SDK_ERROR] WalletNotConnectedError: Send transaction or other protocol methods called while wallet is not connected.',
    minified:
      '[TON_CONNECT_SDK_ERROR] ke: Send transaction or other protocol methods called while wallet is not connected.',
    reason: 'not-connected',
    cleaned: 'Send transaction or other protocol methods called while wallet is not connected.',
  },
  {
    label: 'UnknownAppError — rpc request to an injected wallet that never connected',
    message:
      '[TON_CONNECT_SDK_ERROR] UnknownAppError: App tries to send rpc request to the injected wallet while not connected.',
    minified:
      '[TON_CONNECT_SDK_ERROR] pe: App tries to send rpc request to the injected wallet while not connected.',
    reason: 'not-connected',
    cleaned: 'App tries to send rpc request to the injected wallet while not connected.',
  },
  {
    label: 'WalletWrongNetworkError — testnet wallet, mainnet request',
    message: '[TON_CONNECT_SDK_ERROR] WalletWrongNetworkError\nWallet connected to a wrong network',
    minified: '[TON_CONNECT_SDK_ERROR] be\nWallet connected to a wrong network',
    reason: 'wrong-network',
    cleaned: 'Wallet connected to a wrong network',
  },
  {
    label: 'WalletNotSupportFeatureError — no SendTransaction feature at all',
    message:
      "[TON_CONNECT_SDK_ERROR] WalletNotSupportFeatureError: Wallet doesn't support requested feature method.\nWallet doesn't support SendTransaction feature.",
    minified:
      "[TON_CONNECT_SDK_ERROR] Se: Wallet doesn't support requested feature method.\nWallet doesn't support SendTransaction feature.",
    reason: 'unsupported',
    cleaned:
      "Wallet doesn't support requested feature method.\nWallet doesn't support SendTransaction feature.",
  },
  {
    label: 'WalletNotSupportFeatureError — more messages than maxMessages (what batching prevents)',
    message:
      "[TON_CONNECT_SDK_ERROR] WalletNotSupportFeatureError: Wallet doesn't support requested feature method.\nWallet is not able to handle such SendTransaction request. Max support messages number is 4, but 6 is required.",
    minified:
      "[TON_CONNECT_SDK_ERROR] Se: Wallet doesn't support requested feature method.\nWallet is not able to handle such SendTransaction request. Max support messages number is 4, but 6 is required.",
    reason: 'unsupported',
    cleaned:
      "Wallet doesn't support requested feature method.\nWallet is not able to handle such SendTransaction request. Max support messages number is 4, but 6 is required.",
  },
  {
    label: 'WalletMissingRequiredFeaturesError',
    message:
      '[TON_CONNECT_SDK_ERROR] WalletMissingRequiredFeaturesError: Missing required features. You need to update your wallet.',
    minified:
      '[TON_CONNECT_SDK_ERROR] ve: Missing required features. You need to update your wallet.',
    reason: 'unsupported',
    cleaned: 'Missing required features. You need to update your wallet.',
  },
  {
    label: 'METHOD_NOT_SUPPORTED (code 400) — surfaces as UnknownError with the wallet text',
    message: '[TON_CONNECT_SDK_ERROR] UnknownError\nMethod is not supported by the wallet',
    minified: '[TON_CONNECT_SDK_ERROR] ge\nMethod is not supported by the wallet',
    reason: 'unsupported',
    cleaned: 'Method is not supported by the wallet',
  },
  {
    label: 'BadRequestError',
    message:
      '[TON_CONNECT_SDK_ERROR] BadRequestError: Request to the wallet contains errors.\nInvalid message payload',
    minified:
      '[TON_CONNECT_SDK_ERROR] fe: Request to the wallet contains errors.\nInvalid message payload',
    reason: 'bad-request',
    cleaned: 'Request to the wallet contains errors.\nInvalid message payload',
  },
  {
    label: 'ManifestNotFoundError',
    message:
      '[TON_CONNECT_SDK_ERROR] ManifestNotFoundError: Manifest not found. Make sure you added `tonconnect-manifest.json` to the root of your app or passed correct manifestUrl.',
    minified:
      '[TON_CONNECT_SDK_ERROR] ce: Manifest not found. Make sure you added `tonconnect-manifest.json` to the root of your app or passed correct manifestUrl.',
    reason: 'bad-request',
    cleaned:
      'Manifest not found. Make sure you added `tonconnect-manifest.json` to the root of your app or passed correct manifestUrl.',
  },
  {
    label: 'UnknownError with an opaque wallet message',
    message: '[TON_CONNECT_SDK_ERROR] UnknownError\nSomething went wrong',
    minified: '[TON_CONNECT_SDK_ERROR] ge\nSomething went wrong',
    reason: 'unknown',
    cleaned: 'Something went wrong',
  },
  {
    label: 'Bridge disconnected mid-request',
    message: '[TON_CONNECT_SDK_ERROR] TonConnectUIError\nRequest timeout',
    minified: '[TON_CONNECT_SDK_ERROR] Fe\nRequest timeout',
    reason: 'timeout',
    cleaned: 'Request timeout',
  },
  {
    label: 'Older @tonconnect/ui, which stamped its own prefix',
    message: '[TON_CONNECT_UI_ERROR] TonConnectUIError\nTransaction was not sent',
    minified: '[TON_CONNECT_UI_ERROR] Fe\nTransaction was not sent',
    reason: 'rejected',
    cleaned: 'Transaction was not sent',
  },
];

describe('normalizeWalletError, against real TON Connect messages', () => {
  for (const row of TABLE) {
    it(`classifies ${row.label}`, () => {
      for (const message of [row.message, row.minified]) {
        const error = normalizeWalletError(new Error(message));
        expect(error).toBeInstanceOf(WalletError);
        expect(error.reason, message).toBe(row.reason);
        expect(error.message, message).toBe(row.cleaned);
      }
    });
  }

  it('reads the same whether the newline survived transport or became a space', () => {
    // Loggers, toasts and structured-error serializers flatten newlines;
    // the frontend observed exactly this form in production.
    expect(classifyWalletError(new Error('[TON_CONNECT_SDK_ERROR] e Transaction was not sent'))).toBe(
      'rejected',
    );
    expect(
      normalizeWalletError(new Error('[TON_CONNECT_SDK_ERROR] e Transaction was not sent')).message,
    ).toBe('Transaction was not sent');
  });

  it('trusts the one class name that survives minification', () => {
    // `WalletWrongNetworkError` assigns `this.name` as a literal after
    // super(), so it is readable even when the message is not.
    const error = Object.assign(new Error('connection failed'), {
      name: 'WalletWrongNetworkError',
    });
    expect(normalizeWalletError(error).reason).toBe('wrong-network');
  });

  it('treats an AbortError as a timeout without needing a message', () => {
    expect(classifyWalletError(Object.assign(new Error(''), { name: 'AbortError' }))).toBe('timeout');
  });

  it('never swallows an unrecognized message', () => {
    const cause = new Error('ECONNRESET while posting to the bridge');
    const error = normalizeWalletError(cause);
    expect(error.reason).toBe('unknown');
    expect(error.message).toBe('ECONNRESET while posting to the bridge');
    expect(error.cause).toBe(cause);
  });

  it('preserves the original as `cause` in every case', () => {
    const cause = new Error(TABLE[0]?.message);
    expect(normalizeWalletError(cause).cause).toBe(cause);
  });

  it('handles throwables that are not Errors', () => {
    expect(normalizeWalletError('User rejects the action in the wallet.').reason).toBe('rejected');
    const empty = normalizeWalletError(undefined);
    expect(empty.reason).toBe('unknown');
    // Never an empty message — a caller must always have something to log.
    expect(empty.message.length).toBeGreaterThan(0);
  });

  it('is idempotent', () => {
    const once = normalizeWalletError(new Error(TABLE[0]?.message));
    expect(normalizeWalletError(once)).toBe(once);
  });
});

describe('stripWalletErrorDecoration', () => {
  it('leaves messages that carry no TON Connect prefix alone', () => {
    // Guessing at the structure of a foreign error is how a real first
    // word gets eaten.
    expect(stripWalletErrorDecoration('Failed to fetch')).toBe('Failed to fetch');
    expect(stripWalletErrorDecoration('e: something')).toBe('e: something');
    expect(stripWalletErrorDecoration('Wallet connected to a wrong network')).toBe(
      'Wallet connected to a wrong network',
    );
  });

  it('does not mistake a colon inside the message for the decoration', () => {
    expect(
      stripWalletErrorDecoration('[TON_CONNECT_SDK_ERROR] ge\nsend failed: bridge closed'),
    ).toBe('send failed: bridge closed');
  });

  it('survives a prefix with nothing after it', () => {
    expect(stripWalletErrorDecoration('[TON_CONNECT_SDK_ERROR]')).toBe('');
  });
});

describe('partial-send bookkeeping', () => {
  const partial: PartialSend = {
    parts: [],
    messagesSent: 2,
    messagesTotal: 6,
    failedBatchIndex: 1,
    batchCount: 3,
    remaining: [],
  };

  it('round-trips through the error it is attached to', () => {
    const error = attachPartialSend(new Error('rejected'), partial);
    expect(partialSendOf(error)).toBe(partial);
  });

  it('is invisible to enumeration, so it cannot bloat an error log', () => {
    const error = attachPartialSend(new Error('rejected'), partial);
    expect(Object.keys(error)).not.toContain('partial');
  });

  it('is undefined for anything that never carried one', () => {
    expect(partialSendOf(new Error('rejected'))).toBeUndefined();
    expect(partialSendOf(undefined)).toBeUndefined();
    expect(partialSendOf('rejected')).toBeUndefined();
    expect(partialSendOf({ partial: 'not a partial send' })).toBeUndefined();
  });

  it('passes a non-object throwable through untouched', () => {
    expect(attachPartialSend('rejected', partial)).toBe('rejected');
  });
});
