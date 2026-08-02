/**
 * `@jvault/sdk` — embed JVault staking-v2 (TON) in any app, with no
 * backend of your own.
 *
 * ```ts
 * import { JVault, ToncenterProvider, tonConnectSender, toUnits } from '@jvault/sdk';
 *
 * const jvault = new JVault({ provider: new ToncenterProvider({ apiKey }) });
 *
 * const pools = await jvault.getPools();
 * const pool  = await jvault.getPool(pools[0].address);
 *
 * const tx = await jvault.stake({
 *   pool: pool.address,
 *   owner: myWallet,
 *   amount: toUnits('100', pool.lockJetton.decimals),
 *   lockPeriodDays: pool.lockPeriods[0].days,
 * });
 * const res = await jvault.send(tonConnectSender(tonConnectUI), tx);
 * await res.confirm();
 * ```
 *
 * ── WHAT IS AND IS NOT HERE ──────────────────────────────────────────
 * This barrel is curated by hand, and every name in it is a public API
 * commitment: nothing is re-exported with `export *`, and
 * `client/public-surface.test.ts` snapshots the list so an accidental
 * addition or removal shows up in review rather than in a consumer's
 * bundle.
 *
 * Two conventions decide what made the cut. **`@ton/core` types stay out
 * of the high-level surface** — an integrator who never writes
 * `lowLevel.` never has to install or version-match it — so the
 * `Cell`-returning builders, the gas table, the address derivations and
 * the raw chain reads live behind the {@link lowLevel} namespace.
 * **Amounts are `bigint` base units and addresses are `string`s**, which
 * is why `toUnits`/`fromUnits`/`formatAmount` and `addrKey`/`addrEquals`
 * are here: they are the only correct way to cross those boundaries.
 */

/* ── The facade ────────────────────────────────────────────────── */

export { JVault } from './client/jvault.js';
export type { JVaultSendOptions, ReferralApi } from './client/jvault.js';
export type { JVaultOptions, ReadOptions } from './client/options.js';
export type { GetPoolOptions, PoolView } from './client/reads.js';
export type {
  ActionOptions,
  StakeParams,
  UnstakeParams,
  CancelUnstakeParams,
  ClaimRewardsParams,
  RegisterRewardJettonsParams,
  AddRewardsParams,
  ClaimCommissionsParams,
  DeployPoolParams,
  SetLockWalletParams,
} from './client/actions.js';
export type { DeployPoolBodyArgs, DeployPoolPeriod } from './messages/deploy.js';
export type {
  ReferralInput,
  ReferralResolution,
  ReferralStatus,
  ResolveReferralParams,
  ClaimReferralRewardsParams,
} from './client/referral.js';

/** Everything that speaks `@ton/core`, behind one name. */
export { lowLevel } from './client/low-level.js';
export { DEFAULT_TX_VALID_FOR_SECONDS } from './client/prepared-tx.js';

/* ── Providers ─────────────────────────────────────────────────── */

export { ToncenterProvider, toncenterProvider } from './providers/toncenter.js';
export type { ToncenterProviderOptions } from './providers/toncenter.js';
export { tonClientProvider } from './providers/ton-client.js';
export type { TonClientLike } from './providers/ton-client.js';
export { createMemoryCache } from './providers/cache.js';
export { systemClock } from './providers/clock.js';
export { createManualClock } from './providers/manual-clock.js';
export type { ManualClock } from './providers/manual-clock.js';
export { DEFAULT_RETRY } from './providers/http.js';
export type { FetchLike, HttpRequestInit, HttpResponse } from './providers/http.js';
export type {
  AccountState,
  AccountStatus,
  CacheStore,
  Clock,
  GetMethodRequest,
  GetMethodResult,
  JettonMetadata,
  RequestOptions,
  RetryPolicy,
  StackValue,
  TonProvider,
} from './providers/types.js';

/* ── Wallets ───────────────────────────────────────────────────── */

export {
  tonConnectSender,
  DEFAULT_VALID_FOR_SECONDS,
  FEE_BUFFER_NANO,
} from './tonconnect/sender.js';
export {
  addressOf,
  chainOf,
  maxMessagesOf,
  toTonConnect,
  toTonConnectRequest,
  DEFAULT_MAX_MESSAGES,
  TON_CONNECT_MAINNET,
} from './tonconnect/wallet.js';
export { classifyWalletError, normalizeWalletError, partialSendOf } from './tonconnect/errors.js';
export {
  DEFAULT_CONFIRMATION_POLL_MS,
  DEFAULT_CONFIRMATION_TIMEOUT_MS,
} from './tonconnect/confirm.js';
export type {
  BatchProgress,
  PartialSend,
  PartialSendCarrier,
  PreflightMode,
  SendTransactionFeature,
  ToTonConnectOptions,
  TonConnectSendOptions,
  TonConnectSender,
  TonConnectSenderOptions,
  WalletSource,
} from './tonconnect/types.js';

/* ── The JVault directory (public API v1) ──────────────────────── */

export { JVaultApi, jvaultApi } from './api/client.js';
export { DEFAULT_API_BASE_URL, DEFAULT_CACHE_TTL_MS } from './api/types.js';
export type {
  JVaultApiOptions,
  PoolSort,
  PoolsPage,
  PoolsQuery,
  StreamStatusFilter,
  StreamsPage,
  StreamsQuery,
} from './api/types.js';

/* ── Pure maths: quotes, projections, display ──────────────────── */

export { quoteStake, validateDepositAmount, maxAcceptableDeposit, isUnlimited } from './math/deposit.js';
export type {
  StakeQuote,
  DepositValidation,
  DepositPoolView,
  DepositRejection,
} from './math/deposit.js';
export { instantUnstakeQuote, isMatured, splitUnstakeRequests } from './math/unstake.js';
export type {
  InstantUnstakeQuote,
  InstantUnstakeView,
  UnstakeRequestView,
  UnstakeSplit,
  UnstakeSplitParams,
} from './math/unstake.js';
export {
  projectPendingReward,
  projectPendingRewards,
  projectReferralPendingReward,
  projectStreamDistributed,
} from './math/rewards.js';
export type {
  PendingRewardInput,
  ProjectPendingRewardsParams,
  RewardDepositView,
  RewardStreamView,
  UserRewardCheckpoint,
} from './math/rewards.js';
export { activeDistributionSpeed, estimateAprPercent, DAYS_PER_YEAR } from './math/apr.js';
export type { AprParams, PricedJetton } from './math/apr.js';

/* ── Units, addresses and the chain ⊕ directory merge ──────────── */

export { toUnits, fromUnits, formatAmount, parseBaseUnits } from './core/units.js';
export type { FormatAmountOptions } from './core/units.js';
export { addrEquals, addrKey, isAddress, toFriendly } from './core/address.js';
/** TVM divides with FLOOR rounding; JavaScript's BigInt `/` truncates. */
export { floorDiv, muldiv } from './core/bigint.js';
export { mergeJettonRef, mergePool, mergeRewardStreams } from './domain/reconcile.js';

/* ── Contract constants ────────────────────────────────────────── */

export {
  COMMISSION_DIVIDER,
  DISTRIBUTED_REWARDS_DIVIDER,
  DISTRIBUTION_SPEED_DIVIDER,
  EXIT_CODES,
  LIMITS,
  MAINNET_POOL_FACTORY,
  MAX_COINS,
  OP,
  REVENUE_SHARE_DIVIDER,
  REWARD_MULTIPLIER_DIVIDER,
  SECONDS_PER_DAY,
} from './core/constants.js';
export type { ExitCode, OpCode } from './core/constants.js';

/* ── Errors ────────────────────────────────────────────────────── */

export {
  ApiError,
  ContractNotDeployedError,
  DepositRejectedError,
  GetMethodError,
  InsufficientBalanceError,
  InsufficientTonError,
  JVaultError,
  LimitExceededError,
  NetworkError,
  PositionBusyError,
  PreconditionError,
  ProviderError,
  RateLimitError,
  TransactionAbortedError,
  ValidationError,
  WalletError,
  isJVaultError,
} from './core/errors.js';
export type {
  ApiErrorOptions,
  ContractNotDeployedErrorOptions,
  DepositRejectionReason,
  GetMethodErrorOptions,
  InsufficientBalanceErrorOptions,
  InsufficientTonErrorOptions,
  JVaultErrorCode,
  JVaultErrorOptions,
  LimitExceededErrorOptions,
  RateLimitErrorOptions,
  TransactionAbortedErrorOptions,
  ValidationErrorOptions,
  WalletErrorReason,
} from './core/errors.js';

/* ── Domain types ──────────────────────────────────────────────── */

export type {
  JettonInfo,
  JettonRef,
  LockPeriod,
  LockPeriodInfo,
  PendingReward,
  Pool,
  PoolDetail,
  PoolIndicative,
  PoolListing,
  PoolRewardJetton,
  PoolSummary,
  Position,
  ReferralContext,
  ReferrerAccount,
  ReferrerPoolShare,
  RewardDeposit,
  RewardDepositDetail,
  RewardJettonInfo,
  RewardStream,
  RewardStreamDetail,
  RewardStreamInfo,
  RewardStreamStatus,
  StreamIndicative,
  StreamJoin,
  UnstakeRequest,
} from './domain/types.js';

/* ── Transaction types ─────────────────────────────────────────── */

export type {
  ConfirmOptions,
  ConfirmationResult,
  PreparedTransaction,
  SendOptions,
  SendPart,
  SendResult,
  SendTransactionRequest,
  Sender,
  TonConnectAccountLike,
  TonConnectLike,
  TonConnectWalletLike,
  TonMessage,
  TxConfirmation,
  TxKind,
  TxSummary,
  TxSummaryOf,
} from './core/tx-types.js';

/* ── Chain-layer result types: the shapes `lowLevel` returns ───── */

export type { PoolStorage } from './chain/pool.js';
export type { FactoryStorage } from './chain/factory.js';
export type { StakeWalletRewardCheckpoint, StakeWalletState } from './chain/stake-wallet.js';
export type {
  ReferrerPoolEntry,
  ReferrerRewardCheckpoint,
  ReferrerWalletState,
} from './chain/referrer-wallet.js';
export type { InviteeWalletState } from './chain/invitee-wallet.js';
export type {
  JettonMasterData,
  JettonMasterLookupOptions,
  JettonMetadataResult,
  JettonWalletData,
} from './chain/jetton.js';
export type { StakeWalletDerivation, StakeWalletResolutionSource } from './chain/derive.js';
export type { QueryIdSource } from './core/query-id.js';
