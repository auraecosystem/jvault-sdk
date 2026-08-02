/**
 * The client layer: one class, `JVault`, and the types its methods
 * speak.
 *
 * Everything below this directory is a building block — `chain/` decodes,
 * `messages/` serializes, `math/` projects, `providers/` transports. This
 * is where they become an API somebody can use in fourteen lines.
 */

export { JVault } from './jvault.js';
export type { JVaultSendOptions, ReferralApi } from './jvault.js';

export type { JVaultOptions, ReadOptions } from './options.js';

export type { GetPoolOptions, PoolView } from './reads.js';

export type {
  ActionOptions,
  StakeParams,
  UnstakeParams,
  CancelUnstakeParams,
  ClaimRewardsParams,
  RegisterRewardJettonsParams,
  AddRewardsParams,
  ClaimCommissionsParams,
} from './actions.js';

export type {
  ReferralInput,
  ReferralResolution,
  ReferralStatus,
  ResolveReferralParams,
  ClaimReferralRewardsParams,
} from './referral.js';

export { lowLevel } from './low-level.js';

export { DEFAULT_TX_VALID_FOR_SECONDS } from './prepared-tx.js';
