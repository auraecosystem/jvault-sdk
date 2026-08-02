import { describe, expect, it } from 'vitest';
import * as messages from './index.js';

/**
 * The barrel is not imported by any other test, so without this it could
 * lose an export — or a `.js` extension, which `nodenext` needs and
 * bundlers silently forgive — and every check would still be green.
 */
describe('messages barrel', () => {
  it('exports every builder and gas calculator, and nothing else', () => {
    expect(Object.keys(messages).sort()).toEqual([
      'addRewardJettonsGasNano',
      'addRewardsGasNano',
      'buildAddRewardJettonsBody',
      'buildAddRewardsBody',
      'buildCancelUnstakeBody',
      'buildClaimCommissionsBody',
      'buildClaimRefRewardsBody',
      'buildClaimRewardsBody',
      'buildDeployPoolBody',
      'buildDeployPoolPayload',
      'buildJettonTransferBody',
      'buildSetLockWalletBody',
      'buildStakeBody',
      'buildStakeForwardPayload',
      'buildUnstakeJettonsBody',
      'buildUnstakeRequestBody',
      'cancelUnstakeGasNano',
      'claimCommissionsGasNano',
      'claimReferralRewardsGasNano',
      'claimRewardsGasNano',
      'deployPoolGasNano',
      'instantUnstakeGasNano',
      'referralClaimPerPoolNano',
      'setLockWalletGasNano',
      'stakeGasNano',
      'unstakeRequestGasNano',
    ]);
  });
});
