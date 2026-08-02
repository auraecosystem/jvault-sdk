/**
 * The complete error taxonomy. Every throw the SDK performs lands in one
 * of these classes, so a caller can branch on `error.code` (stable, safe
 * to serialize) or `instanceof` (ergonomic) without string-matching
 * messages.
 *
 * Two structural details are load-bearing:
 *
 *  1. `Object.setPrototypeOf(this, new.target.prototype)` — when a
 *     bundler downlevels `class extends Error` to ES5, the prototype
 *     chain of the subclass is lost and `instanceof ValidationError`
 *     silently returns false. Restoring it in the base constructor fixes
 *     every subclass at once.
 *  2. `name` is assigned a string literal per class rather than derived
 *     from `constructor.name`, which minifiers rewrite.
 */

/** Stable, serializable discriminator. Never change an existing value. */
export type JVaultErrorCode =
  | 'VALIDATION'
  | 'NETWORK'
  | 'RATE_LIMIT'
  | 'PROVIDER'
  | 'CONTRACT_NOT_DEPLOYED'
  | 'GET_METHOD'
  | 'POSITION_BUSY'
  | 'DEPOSIT_REJECTED'
  | 'INSUFFICIENT_BALANCE'
  | 'LIMIT_EXCEEDED'
  | 'API'
  | 'INSUFFICIENT_TON'
  | 'WALLET'
  | 'TX_ABORTED'
  /**
   * Not raised by anything in this file: it belongs to `UnknownError` in
   * `@jvault/sdk/react`, which is where a throw from OUTSIDE the SDK has
   * to be given a code — a hook cannot rethrow, so it must put every
   * failure into state typed `JVaultError`. The member lives in this
   * union because `code` is the discriminator consumers switch on, and a
   * switch that cannot name every value it may receive is not exhaustive.
   */
  | 'UNKNOWN';

export interface JVaultErrorOptions {
  cause?: unknown;
}

export abstract class JVaultError extends Error {
  abstract readonly code: JVaultErrorCode;

  protected constructor(message: string, options?: JVaultErrorOptions) {
    super(message, options);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isJVaultError(value: unknown): value is JVaultError {
  return value instanceof JVaultError;
}

/* ── Input / programmer errors ─────────────────────────────────── */

export interface ValidationErrorOptions extends JVaultErrorOptions {
  /** The rejected input, kept for logging. Never re-thrown into a message verbatim. */
  value?: unknown;
}

/** A caller-supplied argument or the host environment is unusable. */
export class ValidationError extends JVaultError {
  readonly code = 'VALIDATION';
  readonly value: unknown;

  constructor(message: string, options?: ValidationErrorOptions) {
    super(message, options);
    this.name = 'ValidationError';
    this.value = options?.value;
  }
}

/* ── Transport ─────────────────────────────────────────────────── */

/** The request never produced a usable response (DNS, TLS, offline, abort). */
export class NetworkError extends JVaultError {
  readonly code = 'NETWORK';

  constructor(message: string, options?: JVaultErrorOptions) {
    super(message, options);
    this.name = 'NetworkError';
  }
}

export interface RateLimitErrorOptions extends JVaultErrorOptions {
  /** Parsed from `Retry-After` when the server sent one. */
  retryAfterMs?: number;
}

/** HTTP 429 from any upstream (toncenter, tonapi, the JVault public API). */
export class RateLimitError extends JVaultError {
  readonly code = 'RATE_LIMIT';
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options?: RateLimitErrorOptions) {
    super(message, options);
    this.name = 'RateLimitError';
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/** An RPC provider answered, but the answer was malformed or an error object. */
export class ProviderError extends JVaultError {
  readonly code = 'PROVIDER';

  constructor(message: string, options?: JVaultErrorOptions) {
    super(message, options);
    this.name = 'ProviderError';
  }
}

export interface ApiErrorOptions extends JVaultErrorOptions {
  status: number;
  endpoint: string;
}

/** A non-2xx, non-429 response from the JVault public API. */
export class ApiError extends JVaultError {
  readonly code = 'API';
  readonly status: number;
  readonly endpoint: string;

  constructor(message: string, options: ApiErrorOptions) {
    super(message, options);
    this.name = 'ApiError';
    this.status = options.status;
    this.endpoint = options.endpoint;
  }
}

/* ── Chain reads ───────────────────────────────────────────────── */

export interface ContractNotDeployedErrorOptions extends JVaultErrorOptions {
  address: string;
}

/**
 * The account has no code on-chain. For a StakeWallet this is the normal
 * "user has never staked here" state, not a failure — callers should
 * treat it as an empty position rather than surfacing it.
 */
export class ContractNotDeployedError extends JVaultError {
  readonly code = 'CONTRACT_NOT_DEPLOYED';
  readonly address: string;

  constructor(message: string, options: ContractNotDeployedErrorOptions) {
    super(message, options);
    this.name = 'ContractNotDeployedError';
    this.address = options.address;
  }
}

export interface GetMethodErrorOptions extends JVaultErrorOptions {
  /** TVM exit code. See `EXIT_CODES` in constants.ts for the named ones. */
  exitCode: number;
  method: string;
  address: string;
}

/** A get-method ran but exited non-zero, or returned an unexpected stack. */
export class GetMethodError extends JVaultError {
  readonly code = 'GET_METHOD';
  readonly exitCode: number;
  readonly method: string;
  readonly address: string;

  constructor(message: string, options: GetMethodErrorOptions) {
    super(message, options);
    this.name = 'GetMethodError';
    this.exitCode = options.exitCode;
    this.method = options.method;
    this.address = options.address;
  }
}

/* ── Preconditions: the chain would reject this transaction ────── */

/**
 * Base class for "we simulated the contract's guards locally and this
 * message would throw". Catching `PreconditionError` catches every
 * avoidable on-chain revert.
 */
export abstract class PreconditionError extends JVaultError {}

/**
 * The StakeWallet already has a pending unstake request, so it will
 * reject a second one (exc::HAS_PENDING_REQUEST = 56,
 * imports/constants.fc:16).
 *
 * Contract citations in this file, as everywhere in the package, are
 * paths under `src/contracts/` of the public staking-v2 repository,
 * <https://github.com/JVault-app/staking-v2>.
 */
export class PositionBusyError extends PreconditionError {
  readonly code = 'POSITION_BUSY';

  constructor(message: string, options?: JVaultErrorOptions) {
    super(message, options);
    this.name = 'PositionBusyError';
  }
}

/**
 * Why the pool would refuse this deposit.
 *
 * Six of the nine members name a guard the SDK actually raises, all of
 * them in the `op::STAKE_JETTONS` branch of the TRANSFER_NOTIFICATION
 * handler (staking_pool/main.fc:45-77). The other three are marked
 * NEVER RAISED below and are kept only so an exhaustive `switch` over
 * this union stays exhaustive; do not build UI for them.
 */
export type DepositRejectionReason =
  /** exc::LESS_THAN_MIN_DEPOSIT = 41 — main.fc:73, against the RAW transfer. */
  | 'below-min-deposit'
  /** exc::MORE_THAN_MAX_DEPOSIT = 42 — main.fc:74, against the CREDITED amount. */
  | 'above-max-deposit'
  /**
   * exc::INCORRECT_JETTON = 43 — wrong jetton for this pool.
   *
   * **NEVER RAISED.** On the deposit path the guard is main.fc:50, which
   * compares the transfer's sender against the pool's own
   * `lock_wallet_address` — and every SDK-built stake derives the
   * staker's jetton wallet from that same slot, so it cannot be wrong by
   * construction. (The chain throws 43 elsewhere — main.fc:107, an
   * unregistered reward token on `addRewards` — but `addRewards`
   * pre-checks that and raises a `ValidationError`.)
   */
  | 'wrong-jetton'
  /** exc::TVL_LIMIT_EXCEEDED = 44 — main.fc:76-77, the period's TVL cap is full. */
  | 'tvl-limit'
  /** exc::INCORRECT_LOCK_PERIOD = 47 — main.fc:63-64, not a key of `lock_periods`. */
  | 'invalid-lock-period'
  /**
   * exc::STAKING_NOT_STARTED = 48.
   *
   * **NEVER RAISED — and no contract throws it either.** The constant is
   * declared at imports/constants.fc:13 and referenced by zero live FunC
   * anywhere in the frozen tree.
   */
  | 'not-started'
  /**
   * exc::PREMINT_CLOSED = 52.
   *
   * **NEVER RAISED**, for the same reason as `not-started`: declared at
   * imports/constants.fc:15, referenced nowhere.
   */
  | 'premint-closed'
  /** exc::INCORRECT_SENDER = 50 — main.fc:51-54, the whitelist check. */
  | 'not-whitelisted'
  /** exc::NOT_INITED = 60 — main.fc:49, pool deployed but never initialised. */
  | 'pool-not-inited';

/** A stake would revert. `reason` says which contract guard would fire. */
export class DepositRejectedError extends PreconditionError {
  readonly code = 'DEPOSIT_REJECTED';
  readonly reason: DepositRejectionReason;

  constructor(
    message: string,
    options: JVaultErrorOptions & { reason: DepositRejectionReason },
  ) {
    super(message, options);
    this.name = 'DepositRejectedError';
    this.reason = options.reason;
  }
}

export interface InsufficientBalanceErrorOptions extends JVaultErrorOptions {
  /** Jetton base units (see the owning JettonRef for `decimals`). */
  required: bigint;
  available: bigint;
}

/** Not enough of the jetton being staked / unstaked / distributed. */
export class InsufficientBalanceError extends PreconditionError {
  readonly code = 'INSUFFICIENT_BALANCE';
  readonly required: bigint;
  readonly available: bigint;

  constructor(message: string, options: InsufficientBalanceErrorOptions) {
    super(message, options);
    this.name = 'InsufficientBalanceError';
    this.required = options.required;
    this.available = options.available;
  }
}

export interface LimitExceededErrorOptions extends JVaultErrorOptions {
  /** The contract's hard cap (`LIMITS` in constants.ts). */
  limit: number;
  actual: number;
}

/** A dict would exceed a contract cap (reward jettons / deposits / requests). */
export class LimitExceededError extends PreconditionError {
  readonly code = 'LIMIT_EXCEEDED';
  readonly limit: number;
  readonly actual: number;

  constructor(message: string, options: LimitExceededErrorOptions) {
    super(message, options);
    this.name = 'LimitExceededError';
    this.limit = options.limit;
    this.actual = options.actual;
  }
}

export interface InsufficientTonErrorOptions extends JVaultErrorOptions {
  requiredNano: bigint;
  balanceNano: bigint;
}

/**
 * The wallet cannot cover the gas envelope. Separate from
 * `InsufficientBalanceError` because the shortfall is in Gram, not in the
 * staked jetton — the two have completely different remedies.
 */
export class InsufficientTonError extends PreconditionError {
  readonly code = 'INSUFFICIENT_TON';
  readonly requiredNano: bigint;
  readonly balanceNano: bigint;

  constructor(message: string, options: InsufficientTonErrorOptions) {
    super(message, options);
    this.name = 'InsufficientTonError';
    this.requiredNano = options.requiredNano;
    this.balanceNano = options.balanceNano;
  }
}

/* ── Wallet / broadcast ────────────────────────────────────────── */

export type WalletErrorReason =
  /** The user dismissed or declined the signing prompt. */
  | 'rejected'
  | 'not-connected'
  /** Connected to testnet while the SDK is pinned to mainnet, or vice versa. */
  | 'wrong-network'
  /** The wallet does not implement a feature the message needs (e.g. stateInit). */
  | 'unsupported'
  | 'timeout'
  /** The wallet refused the payload as malformed. */
  | 'bad-request'
  | 'unknown';

/** The wallet refused, could not, or was never asked to sign. */
export class WalletError extends JVaultError {
  readonly code = 'WALLET';
  readonly reason: WalletErrorReason;

  constructor(message: string, options: JVaultErrorOptions & { reason: WalletErrorReason }) {
    super(message, options);
    this.name = 'WalletError';
    this.reason = options.reason;
  }
}

export interface TransactionAbortedErrorOptions extends JVaultErrorOptions {
  /** Wallet transaction hash, base64. Present once the tx has been indexed. */
  txHash: string;
  exitCode?: number;
}

/**
 * The transaction was signed and broadcast, but aborted on-chain. This is
 * the only failure mode that costs the user gas, so it is deliberately a
 * distinct class from every "we stopped you before signing" error.
 */
export class TransactionAbortedError extends JVaultError {
  readonly code = 'TX_ABORTED';
  readonly txHash: string;
  readonly exitCode: number | undefined;

  constructor(message: string, options: TransactionAbortedErrorOptions) {
    super(message, options);
    this.name = 'TransactionAbortedError';
    this.txHash = options.txHash;
    this.exitCode = options.exitCode;
  }
}
