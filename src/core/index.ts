/**
 * The pure core: no I/O, no globals, no dependency beyond `@ton/core`.
 * Everything here is deterministic and runs anywhere JavaScript does.
 */

export {
  OP,
  EXIT_CODES,
  LIMITS,
  SECONDS_PER_DAY,
  MAX_COINS,
  MAINNET_POOL_FACTORY,
  WORKCHAIN,
  COMMISSION_DIVIDER,
  REVENUE_SHARE_DIVIDER,
  REWARD_MULTIPLIER_DIVIDER,
  DISTRIBUTION_SPEED_DIVIDER,
  DISTRIBUTED_REWARDS_DIVIDER,
  MIN_EXCESS_NANO,
  GAS_STAKE_JETTONS,
  GAS_SEND_JETTON,
  GAS_REQUEST_UNSTAKE,
  GAS_INSTANT_UNSTAKE,
  GAS_CLAIM_REWARDS,
  GAS_CANCEL_UNSTAKE,
  GAS_ADD_REWARDS,
  GAS_ADD_REWARD_JETTONS,
  GAS_CLAIM_COMMISSIONS,
  GAS_HEADROOM,
  GAS_CREATE_REFERRER_WALLET,
  GAS_UPGRADE_REFERRER_WALLET,
  GAS_CLAIM_REFERRER_REWARDS,
  GAS_CLAIM_REFERRAL_BASE,
} from './constants.js';
export type { OpCode, ExitCode } from './constants.js';

export {
  JVaultError,
  isJVaultError,
  ValidationError,
  NetworkError,
  RateLimitError,
  ProviderError,
  ApiError,
  ContractNotDeployedError,
  GetMethodError,
  PreconditionError,
  PositionBusyError,
  DepositRejectedError,
  InsufficientBalanceError,
  LimitExceededError,
  InsufficientTonError,
  WalletError,
  TransactionAbortedError,
} from './errors.js';
export type {
  JVaultErrorCode,
  JVaultErrorOptions,
  ValidationErrorOptions,
  RateLimitErrorOptions,
  ApiErrorOptions,
  ContractNotDeployedErrorOptions,
  GetMethodErrorOptions,
  DepositRejectionReason,
  InsufficientBalanceErrorOptions,
  LimitExceededErrorOptions,
  InsufficientTonErrorOptions,
  TransactionAbortedErrorOptions,
  WalletErrorReason,
} from './errors.js';

export { parseAddress, toFriendly, addrKey, addrEquals, isAddress } from './address.js';
export type { AddressLike } from './address.js';

export { toUnits, fromUnits, formatAmount, parseBaseUnits } from './units.js';
export type { FormatAmountOptions } from './units.js';

export { floorDiv, muldiv, bmin, bmax, clampNonNegative } from './bigint.js';

export { toBocBase64, fromBocBase64, bocHashBase64 } from './boc.js';

export { nextQueryId } from './query-id.js';
export type { QueryIdSource } from './query-id.js';

export { addressListDict, addressDictKey, uint32FlagDict } from './dict.js';

export {
  assertDefined,
  assertNonEmptyString,
  assertSafeUint,
  assertUintInRange,
  assertNonNegative,
  assertPositive,
  assertNonEmptyArray,
} from './assert.js';

export { assertBufferAvailable } from './env.js';

export type {
  TonMessage,
  TxKind,
  TxSummary,
  PreparedTransaction,
  SendTransactionRequest,
  TonConnectLike,
  Sender,
  SendOptions,
  SendResult,
  TxConfirmation,
} from './tx-types.js';
