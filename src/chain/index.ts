/**
 * The chain layer: a `TonProvider` in, typed domain data out.
 *
 * Everything here depends on the provider INTERFACE only — never on
 * `ToncenterProvider` concretely — so an integrator fronting a private
 * liteserver gets the whole decoding layer for free.
 *
 * The layer has one organising idea: **derive, don't ask.** Every JVault
 * address except the two referral-code roots is a hash of data the caller
 * already holds, so `derive.ts` replaces what would otherwise be one
 * round trip per lock period per pool per user. The on-chain equivalents
 * are kept beside it, but only as cross-checks: for one pool, owner and
 * lock period, `get_stake_wallet_address` must return byte for byte what
 * `resolveStakeWalletAddress` derives.
 */

export { expectLength, openStack } from './stack.js';
export type { StackCursor, StackSource } from './stack.js';

export {
  REFERRER_WALLET_CODE_B64,
  REFERRER_WALLET_CODE_HASH,
  INVITEE_WALLET_CODE_B64,
  INVITEE_WALLET_CODE_HASH,
  referrerWalletCode,
  inviteeWalletCode,
} from './codes.js';

export {
  stakeWalletData,
  deriveStakeWalletAddress,
  deriveReferrerWalletAddress,
  deriveInviteeWalletAddress,
  resolveStakeWalletAddress,
} from './derive.js';
export type { StakeWalletDerivation, StakeWalletResolutionSource } from './derive.js';

export { readPoolStorage, getStakeWalletAddressOnChain } from './pool.js';
export type { PoolStorage } from './pool.js';

export { readFactoryStorage, getPoolAddressByIndex } from './factory.js';
export type { FactoryStorage } from './factory.js';

export { readStakeWallet } from './stake-wallet.js';
export type { StakeWalletState, StakeWalletRewardCheckpoint } from './stake-wallet.js';

export {
  getJettonWalletAddress,
  readJettonWalletData,
  getJettonMaster,
  readJettonMasterData,
  readJettonMetadata,
  parseJettonContent,
} from './jetton.js';
export type {
  JettonWalletData,
  JettonMasterData,
  JettonMetadataResult,
  JettonMasterLookupOptions,
} from './jetton.js';

export { readReferrerWallet, readReferrerWalletByOwner } from './referrer-wallet.js';
export type {
  ReferrerWalletState,
  ReferrerPoolEntry,
  ReferrerRewardCheckpoint,
} from './referrer-wallet.js';

export { readInviteeWallet, readInviteeWalletByOwner } from './invitee-wallet.js';
export type { InviteeWalletState } from './invitee-wallet.js';
