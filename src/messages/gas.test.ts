import { describe, expect, it } from 'vitest';
import {
  GAS_ADD_REWARDS,
  GAS_ADD_REWARD_JETTONS,
  GAS_CANCEL_UNSTAKE,
  GAS_CLAIM_COMMISSIONS,
  GAS_CLAIM_REFERRAL_BASE,
  GAS_CLAIM_REFERRER_REWARDS,
  GAS_CLAIM_REWARDS,
  GAS_HEADROOM,
  GAS_INSTANT_UNSTAKE,
  GAS_REQUEST_UNSTAKE,
  GAS_SEND_JETTON,
  GAS_STAKE_JETTONS,
} from '../core/constants.js';
import { ValidationError } from '../core/errors.js';
import {
  addRewardJettonsGasNano,
  addRewardsGasNano,
  cancelUnstakeGasNano,
  claimReferralRewardsGasNano,
  claimRewardsGasNano,
  claimCommissionsGasNano,
  instantUnstakeGasNano,
  referralClaimPerPoolNano,
  stakeGasNano,
  unstakeRequestGasNano,
} from './gas.js';

describe('gas calculators', () => {
  it('match the production envelopes', () => {
    expect(stakeGasNano()).toBe(GAS_STAKE_JETTONS + GAS_SEND_JETTON + GAS_HEADROOM);
    expect(unstakeRequestGasNano()).toBe(GAS_REQUEST_UNSTAKE + GAS_HEADROOM);
    expect(cancelUnstakeGasNano()).toBe(GAS_CANCEL_UNSTAKE + GAS_HEADROOM);
    expect(addRewardJettonsGasNano()).toBe(GAS_ADD_REWARD_JETTONS + GAS_HEADROOM);
    expect(addRewardsGasNano()).toBe(GAS_ADD_REWARDS + GAS_SEND_JETTON + GAS_HEADROOM);
    expect(claimCommissionsGasNano()).toBe(GAS_CLAIM_COMMISSIONS + GAS_HEADROOM);
  });

  it('scales the claim budget with the number of reward jettons', () => {
    expect(claimRewardsGasNano(0)).toBe(GAS_CLAIM_REWARDS + GAS_HEADROOM);
    expect(claimRewardsGasNano(3)).toBe(GAS_CLAIM_REWARDS + GAS_SEND_JETTON * 3n + GAS_HEADROOM);
    expect(() => claimRewardsGasNano(-1)).toThrow(ValidationError);
  });

  it('adds the pool unstake fee only when the unstake is forced', () => {
    const fee = 250_000_000n;
    expect(instantUnstakeGasNano()).toBe(GAS_INSTANT_UNSTAKE + GAS_HEADROOM);
    expect(instantUnstakeGasNano({ forceUnstake: false })).toBe(GAS_INSTANT_UNSTAKE + GAS_HEADROOM);
    // stake_wallet/main.fc:218 — without this term the contract reverts
    // with OUT_OF_GAS and the user pays for nothing.
    expect(instantUnstakeGasNano({ forceUnstake: true, unstakeFeeNano: fee })).toBe(
      GAS_INSTANT_UNSTAKE + GAS_HEADROOM + fee,
    );
    expect(() => instantUnstakeGasNano({ forceUnstake: true, unstakeFeeNano: -1n })).toThrow(
      ValidationError,
    );
  });

  it('sums the referral claim as base + per-pool legs', () => {
    expect(referralClaimPerPoolNano(2)).toBe(GAS_CLAIM_REFERRER_REWARDS + GAS_SEND_JETTON * 2n);
    expect(claimReferralRewardsGasNano([1, 2])).toBe(
      GAS_CLAIM_REFERRAL_BASE +
        (GAS_CLAIM_REFERRER_REWARDS + GAS_SEND_JETTON) +
        (GAS_CLAIM_REFERRER_REWARDS + GAS_SEND_JETTON * 2n),
    );
    expect(claimReferralRewardsGasNano([])).toBe(GAS_CLAIM_REFERRAL_BASE);
  });
});
