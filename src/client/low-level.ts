import { bocHashBase64, fromBocBase64, toBocBase64 } from '../core/boc.js';
import { addressDictKey, addressListDict, uint32FlagDict } from '../core/dict.js';
import { nextQueryId } from '../core/query-id.js';
import {
  INVITEE_WALLET_CODE_B64,
  INVITEE_WALLET_CODE_HASH,
  REFERRER_WALLET_CODE_B64,
  REFERRER_WALLET_CODE_HASH,
  inviteeWalletCode,
  referrerWalletCode,
} from '../chain/codes.js';
import {
  deriveInviteeWalletAddress,
  deriveReferrerWalletAddress,
  deriveStakeWalletAddress,
  resolveStakeWalletAddress,
  stakeWalletData,
} from '../chain/derive.js';
import { readInviteeWallet, readInviteeWalletByOwner } from '../chain/invitee-wallet.js';
import {
  getJettonMaster,
  getJettonWalletAddress,
  parseJettonContent,
  readJettonMasterData,
  readJettonMetadata,
  readJettonWalletData,
} from '../chain/jetton.js';
import { getPoolAddressByIndex, readFactoryStorage } from '../chain/factory.js';
import { getStakeWalletAddressOnChain, readPoolStorage } from '../chain/pool.js';
import { readReferrerWallet, readReferrerWalletByOwner } from '../chain/referrer-wallet.js';
import { readStakeWallet } from '../chain/stake-wallet.js';
import {
  addRewardJettonsGasNano,
  addRewardsGasNano,
  buildAddRewardJettonsBody,
  buildAddRewardsBody,
  buildCancelUnstakeBody,
  buildClaimCommissionsBody,
  buildClaimRefRewardsBody,
  buildClaimRewardsBody,
  buildDeployPoolBody,
  buildDeployPoolPayload,
  buildJettonTransferBody,
  buildSetLockWalletBody,
  buildStakeBody,
  buildStakeForwardPayload,
  buildUnstakeJettonsBody,
  buildUnstakeRequestBody,
  cancelUnstakeGasNano,
  claimCommissionsGasNano,
  claimReferralRewardsGasNano,
  claimRewardsGasNano,
  deployPoolGasNano,
  instantUnstakeGasNano,
  referralClaimPerPoolNano,
  setLockWalletGasNano,
  stakeGasNano,
  unstakeRequestGasNano,
} from '../messages/index.js';

/**
 * The escape hatch: `Cell`-returning body builders, the gas table, the
 * address derivations and the BOC codec, gathered under one name.
 *
 * It is a separate namespace rather than top-level exports for a
 * deliberate reason. Everything in here speaks `@ton/core` types, and the
 * high-level surface promises not to — a caller who never writes
 * `lowLevel.` never has to install, import or version-match `@ton/core`
 * at all. Reaching in is supported and stable; it just marks the call
 * site as one that has taken on the job of getting the wire format right,
 * which every one of these functions documents in detail.
 *
 * Typical reasons to be here: building a message for a wallet stack the
 * SDK's `Sender` does not cover, embedding a JVault operation inside a
 * larger batch, or pricing an action without a chain read.
 */
export const lowLevel = {
  /* Message bodies — one per contract operation. */
  buildJettonTransferBody,
  buildStakeForwardPayload,
  buildStakeBody,
  buildUnstakeRequestBody,
  buildUnstakeJettonsBody,
  buildCancelUnstakeBody,
  buildClaimRewardsBody,
  buildAddRewardJettonsBody,
  buildAddRewardsBody,
  buildClaimCommissionsBody,
  buildClaimRefRewardsBody,
  /**
   * Pool creation. `buildDeployPoolPayload` is the inner cell the factory
   * parses; `buildDeployPoolBody` wraps it in the fee transfer that is
   * actually signed. Reach for the payload only to embed a deploy in a
   * transfer you are building yourself.
   */
  buildDeployPoolPayload,
  buildDeployPoolBody,
  buildSetLockWalletBody,

  /* Gas table — the Gram each action must attach. */
  stakeGasNano,
  unstakeRequestGasNano,
  instantUnstakeGasNano,
  claimRewardsGasNano,
  cancelUnstakeGasNano,
  addRewardJettonsGasNano,
  addRewardsGasNano,
  claimCommissionsGasNano,
  referralClaimPerPoolNano,
  claimReferralRewardsGasNano,
  deployPoolGasNano,
  setLockWalletGasNano,

  /* Address derivation — pure, and the SDK's biggest RPC saving. */
  stakeWalletData,
  deriveStakeWalletAddress,
  resolveStakeWalletAddress,
  deriveReferrerWalletAddress,
  deriveInviteeWalletAddress,

  /**
   * The two contract codes the package must carry itself, because a
   * referral contract's address is the input to finding out whether it
   * exists. Each carries its cell hash beside it; parse and compare.
   */
  REFERRER_WALLET_CODE_B64,
  REFERRER_WALLET_CODE_HASH,
  INVITEE_WALLET_CODE_B64,
  INVITEE_WALLET_CODE_HASH,
  referrerWalletCode,
  inviteeWalletCode,

  /**
   * Raw chain reads: a `TonProvider` in, decoded storage out. These are
   * what `JVault`'s own reads are built from — reach for one when you
   * want a contract's state without the domain layer's merging.
   */
  readPoolStorage,
  readFactoryStorage,
  getPoolAddressByIndex,
  getStakeWalletAddressOnChain,
  readStakeWallet,
  readReferrerWallet,
  readReferrerWalletByOwner,
  readInviteeWallet,
  readInviteeWalletByOwner,
  getJettonWalletAddress,
  readJettonWalletData,
  getJettonMaster,
  readJettonMasterData,
  readJettonMetadata,
  parseJettonContent,

  /* Dicts and BOC framing, pinned to `{ idx: false, crc32: false }`. */
  addressDictKey,
  addressListDict,
  uint32FlagDict,
  toBocBase64,
  fromBocBase64,
  bocHashBase64,
  nextQueryId,
} as const;
