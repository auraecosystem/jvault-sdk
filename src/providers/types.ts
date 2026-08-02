import type { TupleItem } from '@ton/core';
import type { TxConfirmation } from '../core/tx-types.js';

/**
 * The provider contract — types only, no runtime code.
 *
 * `TonProvider` is deliberately the smallest surface that can serve the
 * whole SDK: two required methods, three optional fast paths. A third
 * party fronting a private liteserver implements the two required ones in
 * about sixty lines and everything above this layer keeps working, just
 * with more round trips. Every optional method's absence must therefore be
 * survivable — never `provider.getAccountStates!(...)`.
 */

/**
 * One TVM stack slot. Re-exported from `@ton/core` rather than redefined:
 * a structural copy would drift the moment @ton/core adds a variant, and
 * `TupleReader` — which every decoder above this layer uses — only accepts
 * the real thing.
 */
export type StackValue = TupleItem;

export interface GetMethodRequest {
  /** Any parseable spelling; the provider normalizes. */
  address: string;
  method: string;
  /** Arguments, bottom of the stack first. Omit for a no-arg method. */
  stack?: StackValue[];
}

export interface GetMethodResult {
  /** 0 on success. Providers throw rather than return a failing code. */
  exitCode: number;
  stack: StackValue[];
}

/**
 * Account status, in the TON vocabulary.
 *
 * `uninit` and `nonexist` mean the SAME thing to a caller — the account
 * has no code, so no get method will run and any derived contract has yet
 * to be deployed. They are kept distinct only because toncenter v3
 * reports them distinctly; providers built on the v2 API (including
 * `@ton/ton`'s `getContractState`) collapse both into `uninit` and can
 * never produce `nonexist`. Branch on `status === 'active'`, never on
 * `status === 'uninit'`.
 */
export type AccountStatus = 'active' | 'uninit' | 'frozen' | 'nonexist';

export interface AccountState {
  /** Canonical friendly-bounceable mainnet form, whatever was passed in. */
  address: string;
  status: AccountStatus;
  /** Gram, nanoton. */
  balanceNano: bigint;
  /** 0n when the account has never been touched. */
  lastTransactionLt: bigint;
}

export interface RequestOptions {
  /**
   * Aborting rejects this call only. It never cancels work being shared
   * with another caller through in-flight coalescing, and an abort is
   * never retried.
   */
  signal?: AbortSignal;
}

/** TEP-64 off-chain/on-chain jetton content, already parsed. */
export interface JettonMetadata {
  /** The master's canonical friendly address. */
  address: string;
  symbol: string;
  name: string;
  /**
   * Base-unit scale. TEP-64 makes this optional and defines the default
   * as 9, which is what a provider substitutes when the token omits it.
   */
  decimals: number;
  image?: string;
  description?: string;
}

/**
 * Everything the SDK needs from a TON RPC endpoint.
 *
 * Implementations must be safe to call concurrently and must apply their
 * own rate limiting — the layers above fan out freely.
 */
export interface TonProvider {
  readonly network: 'mainnet';

  /**
   * Run a get method. Throws `ContractNotDeployedError` when the account
   * has no code, `GetMethodError` when it ran and exited non-zero.
   */
  runGetMethod(req: GetMethodRequest, opts?: RequestOptions): Promise<GetMethodResult>;

  /** Never throws for a missing account — that is `status: 'nonexist'`. */
  getAccountState(address: string, opts?: RequestOptions): Promise<AccountState>;

  /* ── Optional fast paths ─────────────────────────────────────────
   * Each one exists purely to save round trips. Callers MUST degrade
   * when it is absent, so nothing above this layer may depend on one.
   */

  /**
   * Batch read. Results come back in the order the addresses were given,
   * one entry per input — duplicates included, missing accounts filled in
   * as `nonexist`.
   */
  getAccountStates?(addresses: string[], opts?: RequestOptions): Promise<AccountState[]>;

  /** `null` when the indexer has no content for this master. */
  getJettonMetadata?(master: string, opts?: RequestOptions): Promise<JettonMetadata | null>;

  /**
   * Look up the transaction a broadcast message produced, keyed by the
   * message's cell hash (`bocHashBase64` of what the wallet returned).
   *
   * `null` means "not indexed yet", which is the normal answer for the
   * first few seconds after a send and is NOT a failure. Only a returned
   * `{ success: false }` means the transaction aborted on-chain.
   */
  findTransactionByInMessage?(
    msgHashBase64: string,
    opts?: RequestOptions,
  ): Promise<TxConfirmation | null>;
}

/**
 * Injectable time. Every delay in this package goes through one of these
 * so the tests can assert real rates and backoff windows without sleeping.
 */
export interface Clock {
  /** Milliseconds since the epoch, monotonic enough for rate limiting. */
  now(): number;
  /** Returns a cancel function; calling it must make `fn` never run. */
  setTimeout(fn: () => void, ms: number): () => void;
}

/**
 * Pluggable storage for results that are expensive to re-derive.
 *
 * Async by contract so a React Native `AsyncStorage`, an IndexedDB shim
 * or a Redis client can back it without adapters. The SDK core must never
 * touch `localStorage` itself; this interface is what replaces a
 * browser-only cache.
 *
 * A store may drop anything at any time; every read path must survive a
 * miss.
 */
export interface CacheStore {
  get(key: string): Promise<unknown>;
  /** `ttlMs` absent means "keep until evicted". */
  set(key: string, value: unknown, ttlMs?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * When to try again.
 *
 * Only `NetworkError` and `RateLimitError` are retried: a `GetMethodError`
 * or `ContractNotDeployedError` is a deterministic answer from the chain
 * and would produce the identical result four times while burning the
 * caller's rate budget. Aborts are never retried.
 */
export interface RetryPolicy {
  /** Total attempts, not extra attempts. 1 disables retrying. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /**
   * `'full'` picks uniformly from [0, backoff), which is what keeps a
   * fleet of clients that all got 429'd by the same burst from retrying
   * in lockstep and 429-ing each other again.
   */
  jitter: 'full' | 'none';
  /** Honour a `Retry-After` header in preference to the computed backoff. */
  respectRetryAfter: boolean;
}
