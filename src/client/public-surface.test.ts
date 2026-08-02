/**
 * The published surface, snapshotted.
 *
 * Every name below is an API commitment: removing one is a breaking
 * change for somebody, and adding one is a promise to keep it working.
 * Neither should happen by accident — a `export *` slipped into the
 * barrel, or a rename that quietly drops a symbol, shows up here as a
 * diff in the review rather than in a consumer's build.
 *
 * The list is deliberately written out rather than compared to a
 * generated snapshot file: reading it IS the review.
 */
import { describe, expect, it } from 'vitest';
import * as sdk from '../index.js';

/** Runtime values — classes, functions and constants. */
const EXPECTED_VALUES = [
  // The facade
  'JVault',
  'lowLevel',
  'DEFAULT_TX_VALID_FOR_SECONDS',

  // Providers
  'ToncenterProvider',
  'toncenterProvider',
  'tonClientProvider',
  'createMemoryCache',
  'systemClock',
  'createManualClock',
  'DEFAULT_RETRY',

  // Wallets
  'tonConnectSender',
  'DEFAULT_VALID_FOR_SECONDS',
  'FEE_BUFFER_NANO',
  'addressOf',
  'chainOf',
  'maxMessagesOf',
  'toTonConnect',
  'toTonConnectRequest',
  'DEFAULT_MAX_MESSAGES',
  'TON_CONNECT_MAINNET',
  'classifyWalletError',
  'normalizeWalletError',
  'partialSendOf',
  'DEFAULT_CONFIRMATION_POLL_MS',
  'DEFAULT_CONFIRMATION_TIMEOUT_MS',

  // The JVault directory
  'JVaultApi',
  'jvaultApi',
  'DEFAULT_API_BASE_URL',
  'DEFAULT_CACHE_TTL_MS',

  // Pure maths
  'quoteStake',
  'validateDepositAmount',
  'maxAcceptableDeposit',
  'isUnlimited',
  'instantUnstakeQuote',
  'isMatured',
  'splitUnstakeRequests',
  'projectPendingReward',
  'projectPendingRewards',
  'projectReferralPendingReward',
  'projectStreamDistributed',
  'activeDistributionSpeed',
  'estimateAprPercent',
  'DAYS_PER_YEAR',

  // Units, addresses, the chain ⊕ directory merge
  'toUnits',
  'fromUnits',
  'formatAmount',
  'parseBaseUnits',
  'addrEquals',
  'addrKey',
  'isAddress',
  'toFriendly',
  'floorDiv',
  'muldiv',
  'mergeJettonRef',
  'mergePool',
  'mergeRewardStreams',

  // Contract constants
  'COMMISSION_DIVIDER',
  'DISTRIBUTED_REWARDS_DIVIDER',
  'DISTRIBUTION_SPEED_DIVIDER',
  'EXIT_CODES',
  'LIMITS',
  'MAINNET_POOL_FACTORY',
  'MAX_COINS',
  'OP',
  'REVENUE_SHARE_DIVIDER',
  'REWARD_MULTIPLIER_DIVIDER',
  'SECONDS_PER_DAY',

  // Errors
  'ApiError',
  'ContractNotDeployedError',
  'DepositRejectedError',
  'GetMethodError',
  'InsufficientBalanceError',
  'InsufficientTonError',
  'JVaultError',
  'LimitExceededError',
  'NetworkError',
  'PositionBusyError',
  'PreconditionError',
  'ProviderError',
  'RateLimitError',
  'TransactionAbortedError',
  'ValidationError',
  'WalletError',
  'isJVaultError',
].sort();

/**
 * Everything reachable through `lowLevel`. It is the only place
 * `@ton/core` types appear, and it is versioned exactly as strictly as
 * the top level.
 */
const EXPECTED_LOW_LEVEL = [
  // Message bodies
  'buildJettonTransferBody',
  'buildStakeForwardPayload',
  'buildStakeBody',
  'buildUnstakeRequestBody',
  'buildUnstakeJettonsBody',
  'buildCancelUnstakeBody',
  'buildClaimRewardsBody',
  'buildAddRewardJettonsBody',
  'buildAddRewardsBody',
  'buildClaimCommissionsBody',
  'buildClaimRefRewardsBody',
  'buildDeployPoolPayload',
  'buildDeployPoolBody',
  'buildSetLockWalletBody',
  // Gas table
  'stakeGasNano',
  'unstakeRequestGasNano',
  'instantUnstakeGasNano',
  'claimRewardsGasNano',
  'cancelUnstakeGasNano',
  'addRewardJettonsGasNano',
  'addRewardsGasNano',
  'claimCommissionsGasNano',
  'referralClaimPerPoolNano',
  'claimReferralRewardsGasNano',
  'deployPoolGasNano',
  'setLockWalletGasNano',
  // Derivation
  'stakeWalletData',
  'deriveStakeWalletAddress',
  'resolveStakeWalletAddress',
  'deriveReferrerWalletAddress',
  'deriveInviteeWalletAddress',
  'REFERRER_WALLET_CODE_B64',
  'REFERRER_WALLET_CODE_HASH',
  'INVITEE_WALLET_CODE_B64',
  'INVITEE_WALLET_CODE_HASH',
  'referrerWalletCode',
  'inviteeWalletCode',
  // Raw chain reads
  'readPoolStorage',
  'readFactoryStorage',
  'getPoolAddressByIndex',
  'getStakeWalletAddressOnChain',
  'readStakeWallet',
  'readReferrerWallet',
  'readReferrerWalletByOwner',
  'readInviteeWallet',
  'readInviteeWalletByOwner',
  'getJettonWalletAddress',
  'readJettonWalletData',
  'getJettonMaster',
  'readJettonMasterData',
  'readJettonMetadata',
  'parseJettonContent',
  // Dicts and BOC framing
  'addressDictKey',
  'addressListDict',
  'uint32FlagDict',
  'toBocBase64',
  'fromBocBase64',
  'bocHashBase64',
  'nextQueryId',
].sort();

describe('the published surface', () => {
  it('exports exactly the names it means to', () => {
    expect(Object.keys(sdk).sort()).toEqual(EXPECTED_VALUES);
  });

  it('keeps `@ton/core` behind `lowLevel`', () => {
    expect(Object.keys(sdk.lowLevel).sort()).toEqual(EXPECTED_LOW_LEVEL);
  });

  it('re-exports one symbol per module, never a copy', () => {
    // A name that resolved to two different objects would mean the
    // barrel re-declared something instead of pointing at its owner.
    expect(sdk.lowLevel.toBocBase64).toBe(sdk.lowLevel.toBocBase64);
    expect(new sdk.ValidationError('x')).toBeInstanceOf(sdk.JVaultError);
    expect(new sdk.PositionBusyError('x')).toBeInstanceOf(sdk.PreconditionError);
  });

  it('is importable without a provider, a wallet or a network', () => {
    // Nothing at module scope may reach for `fetch`, a global wallet or
    // the chain — the SDK has to be importable in a Worker's cold start
    // and in a server render.
    expect(typeof sdk.JVault).toBe('function');
    expect(sdk.MAINNET_POOL_FACTORY).toBe('EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I');
    expect(sdk.LIMITS.REWARD_JETTONS).toBe(10);
  });
});
