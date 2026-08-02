/**
 * Message bodies — pure `Cell` builders, one per contract operation.
 *
 * Nothing here performs I/O, reads a clock (beyond `nextQueryId`, which
 * takes an injectable source) or knows about a wallet: every function is
 * arguments in, `Cell` out. Resolving jetton wallets, StakeWallet
 * addresses and gas balances happens a layer up.
 *
 * `Cell` is a `@ton/core` type, so everything exported from this module
 * is low-level surface by definition — the high-level API returns
 * `PreparedTransaction`, never a `Cell`.
 */

export { buildJettonTransferBody } from './jetton.js';
export type { JettonTransferBodyArgs, ForwardPayloadMode } from './jetton.js';

export { buildStakeForwardPayload, buildStakeBody } from './stake.js';
export type { StakeForwardPayloadArgs, StakeBodyArgs } from './stake.js';

export {
  buildUnstakeRequestBody,
  buildUnstakeJettonsBody,
  buildCancelUnstakeBody,
} from './unstake.js';

export { buildClaimRewardsBody } from './claim.js';

export {
  buildAddRewardJettonsBody,
  buildAddRewardsBody,
  buildClaimCommissionsBody,
} from './owner.js';
export type { AddRewardsBodyArgs } from './owner.js';

export { buildClaimRefRewardsBody } from './referral.js';
export type { ReferralClaimEntry } from './referral.js';

export {
  buildDeployPoolPayload,
  buildDeployPoolBody,
  buildSetLockWalletBody,
} from './deploy.js';
export type { DeployPoolBodyArgs, DeployPoolPeriod } from './deploy.js';

export {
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
} from './gas.js';
export type { InstantUnstakeGasArgs } from './gas.js';
