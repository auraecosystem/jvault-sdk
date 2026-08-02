import type { SendTransactionRequest, TonConnectLike } from '../core/tx-types.js';
import type { SendTransactionFeature } from './types.js';

/**
 * Proof that `TonConnectLike` really is satisfied by the real thing.
 *
 * This file is type-checked and NEVER executed — every declaration in it
 * is a type, so it compiles to nothing. It exists because the duck typing
 * this package relies on is only as good as its last check: a change to
 * `TonConnectLike` that no longer accepts a `TonConnectUI` would still
 * pass every runtime test in the suite, since the tests use stubs, and
 * would only surface in an integrator's build.
 *
 * The shapes below are a hand-copied MINIMAL subset of
 * `@tonconnect/sdk@3` and `@tonconnect/ui@2`, transcribed from
 * `frontend/node_modules/@tonconnect/{sdk,ui}/lib/types/index.d.ts` and
 * `lib/index.d.ts`. Copied rather than imported on purpose: importing
 * would mean a devDependency, a devDependency means a version pin, and a
 * version pin is exactly the coupling this SDK promises not to impose.
 * Refresh this file against those declarations when bumping the
 * ecosystem, not by installing the package.
 */

/**
 * `ChainId` (@tonconnect/sdk lib/types/index.d.ts:82) is declared
 * `CHAIN | string`, where `CHAIN` is the string enum `'-239' | '-3'`.
 * That union collapses to plain `string` — which is precisely why our
 * `network?: string` is accepted in both directions — so it is
 * transcribed here already collapsed.
 */
type ChainId = string;

/** `Account` (@tonconnect/sdk lib/types/index.d.ts:1-19). */
interface TonConnectAccount {
  /** "<wc>:<hex>". */
  address: string;
  chain: ChainId;
  walletStateInit: string;
  publicKey?: string;
}

/** `Feature` (@tonconnect/sdk lib/types/index.d.ts:532). */
type TonConnectFeature =
  | 'SendTransaction'
  | SendTransactionFeature
  | { name: 'SignData'; types: string[] };

/** `DeviceInfo` (@tonconnect/sdk lib/types/index.d.ts:476-482). */
interface TonConnectDeviceInfo {
  platform: 'iphone' | 'ipad' | 'android' | 'windows' | 'mac' | 'linux' | 'browser';
  appName: string;
  appVersion: string;
  maxProtocolVersion: number;
  features: TonConnectFeature[];
}

/** `Wallet` (@tonconnect/sdk lib/types/index.d.ts:1453-1472). */
interface TonConnectWallet {
  device: TonConnectDeviceInfo;
  provider: 'http' | 'injected';
  account: TonConnectAccount;
  connectItems?: { tonProof?: unknown };
}

/** `SendTransactionRequest` (@tonconnect/sdk lib/types/index.d.ts:893-933). */
interface TonConnectSendTransactionRequest {
  validUntil: number;
  network?: ChainId;
  from?: string;
  messages: {
    address: string;
    amount: string;
    stateInit?: string;
    payload?: string;
    extraCurrency?: { [k: number]: string };
  }[];
}

/** `SendTransactionResponse` (@tonconnect/sdk lib/types/index.d.ts:935-940). */
interface TonConnectSendTransactionResponse {
  boc: string;
}

/**
 * `TonConnectUI` (@tonconnect/ui lib/index.d.ts:347-483), reduced to the
 * three members `TonConnectLike` names. `sendTransaction` keeps its
 * second, optional parameter and its `OptionalTraceable<…>` return, since
 * both are the things most likely to break assignability.
 */
interface TonConnectUiShape {
  get account(): TonConnectAccount | null;
  get wallet(): TonConnectWallet | null;
  sendTransaction(
    tx: TonConnectSendTransactionRequest,
    options?: { modals?: string[]; onRequestSent?: () => void; traceId?: string },
  ): Promise<TonConnectSendTransactionResponse & { traceId?: string }>;
}

/** `ITonConnect` (@tonconnect/sdk), the headless connector. */
interface TonConnectShape {
  readonly account: TonConnectAccount | null;
  readonly wallet: TonConnectWallet | null;
  sendTransaction(
    tx: TonConnectSendTransactionRequest,
    options?: { onRequestSent?: () => void; signal?: AbortSignal },
  ): Promise<TonConnectSendTransactionResponse>;
}

/**
 * The assertions. A generic CONSTRAINT is real assignability checking —
 * if either implementation stops fitting `TonConnectLike`, `tsc` fails
 * here — and a type alias emits no JavaScript at all.
 */
type AssertAssignable<Source extends Target, Target> = Source;

/** `@tonconnect/ui` and `@tonconnect/ui-react` hand callers this one. */
export type TonConnectUiIsTonConnectLike = AssertAssignable<TonConnectUiShape, TonConnectLike>;

/** The headless `@tonconnect/sdk` connector. */
export type TonConnectIsTonConnectLike = AssertAssignable<TonConnectShape, TonConnectLike>;

/**
 * And the other direction for the request: what this SDK puts on the
 * wire must be something TON Connect's own type accepts, or a
 * TypeScript integrator calling `ui.sendTransaction(toTonConnect(tx))`
 * gets a compile error even though the payload is correct.
 */
export type RequestIsAcceptedByTonConnect = AssertAssignable<
  SendTransactionRequest,
  TonConnectSendTransactionRequest
>;
