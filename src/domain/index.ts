/**
 * The SDK's vocabulary, and the one place two sources of truth meet.
 *
 * `types.ts` declares every shape the layers above `core/` speak — chain
 * state, the JVault directory's view of it, and the merge of the two.
 * `reconcile.ts` performs that merge, under a single rule: the chain wins
 * every field a transaction depends on.
 */

export type {
  JettonRef,
  LockPeriod,
  RewardStream,
  RewardDeposit,
  Pool,
  JettonInfo,
  RewardJettonInfo,
  PoolRewardJetton,
  LockPeriodInfo,
  PoolIndicative,
  PoolSummary,
  RewardStreamStatus,
  StreamIndicative,
  RewardStreamInfo,
  StreamJoin,
  RewardDepositDetail,
  RewardStreamDetail,
  PoolListing,
  PoolDetail,
  UnstakeRequest,
  PendingReward,
  Position,
  ReferralContext,
  ReferrerPoolShare,
  ReferrerAccount,
} from './types.js';

export { mergePool, mergeRewardStreams, mergeJettonRef } from './reconcile.js';
