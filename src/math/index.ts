/**
 * Pure maths over pool and position state. No I/O, no clock of its own —
 * every projection takes `nowSec` explicitly so a caller can reproduce a
 * number exactly, and so a test can pin one.
 *
 * `rewards`, `unstake` and `deposit` mirror the frozen contracts operation
 * for operation and are money-critical. `apr` is display-only and says so
 * in its own header.
 */

export {
  projectStreamDistributed,
  projectPendingReward,
  projectPendingRewards,
  projectReferralPendingReward,
} from './rewards.js';
export type {
  RewardDepositView,
  RewardStreamView,
  PendingRewardInput,
  UserRewardCheckpoint,
  ProjectPendingRewardsParams,
} from './rewards.js';

export {
  isMatured,
  splitUnstakeRequests,
  availableToUnstake,
  instantUnstakeQuote,
  summarizeUnstake,
} from './unstake.js';
export type {
  UnstakeRequestView,
  UnstakeSplit,
  UnstakeSplitParams,
  InstantUnstakeView,
  InstantUnstakeQuote,
} from './unstake.js';

export {
  quoteStake,
  validateDepositAmount,
  maxAcceptableDeposit,
  isUnlimited,
} from './deposit.js';
export type {
  StakeQuote,
  DepositValidation,
  DepositPoolView,
  DepositRejection,
} from './deposit.js';

export { estimateAprPercent, activeDistributionSpeed, DAYS_PER_YEAR } from './apr.js';
export type { AprParams, PricedJetton } from './apr.js';
