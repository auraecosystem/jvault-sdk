import { describe, expect, it } from 'vitest';
import { DAYS_PER_YEAR, activeDistributionSpeed, estimateAprPercent } from './apr.js';
import type { RewardDeposit, RewardStream } from '../domain/types.js';

const NOW = 1_800_000_000;

function deposit(partial: Partial<RewardDeposit> & { distributionSpeedPerDay: bigint }): RewardDeposit {
  return {
    index: 0,
    cursorTime: NOW - 3600,
    endTime: NOW + 3600,
    ...partial,
  };
}

function stream(deposits: RewardDeposit[]): RewardStream {
  return {
    poolJettonWallet: 'WALLET_R',
    jetton: null,
    distributedRewards: 0n,
    deposits,
    originalStartTime: null,
  };
}

describe('activeDistributionSpeed', () => {
  it('counts only deposits that are streaming right now', () => {
    const speed = activeDistributionSpeed(
      stream([
        deposit({ distributionSpeedPerDay: 100n }), // live
        deposit({ distributionSpeedPerDay: 999n, cursorTime: NOW + 60, endTime: NOW + 7200 }), // future
        deposit({ distributionSpeedPerDay: 999n, cursorTime: NOW - 7200, endTime: NOW - 60 }), // over
        deposit({ distributionSpeedPerDay: 999n, cursorTime: NOW, endTime: NOW + 7200 }), // starts this second
        deposit({ distributionSpeedPerDay: 7n, cursorTime: NOW - 1, endTime: NOW + 1 }), // live
      ]),
      NOW,
    );
    expect(speed).toBe(107n);
  });
});

describe('estimateAprPercent', () => {
  // 1000 reward tokens/day at $2 against 100 000 staked tokens at $1:
  //   yearly = 1000 * 2 * 365 = 730 000
  //   staked = 100 000
  //   APR    = 730%
  const params = {
    streams: [stream([deposit({ distributionSpeedPerDay: 1000n * 10n ** 9n })])],
    priceOf: () => ({ decimals: 9, price: 2 }),
    tvlWithMultipliers: 100_000n * 10n ** 9n,
    staked: { decimals: 9, price: 1 },
    nowSec: NOW,
  };

  it('computes the 1.0x rate', () => {
    expect(estimateAprPercent(params)).toBeCloseTo(730, 9);
    expect(DAYS_PER_YEAR).toBe(365);
  });

  it('returns null — not 0 — when the denominator is unusable', () => {
    // "cannot compute" and "genuinely 0%" are different statements, and a
    // pool with no price feed must not be advertised as 0%.
    expect(estimateAprPercent({ ...params, tvlWithMultipliers: 0n })).toBeNull();
    expect(estimateAprPercent({ ...params, staked: { decimals: 9, price: 0 } })).toBeNull();
    expect(estimateAprPercent({ ...params, staked: { decimals: 9, price: Number.NaN } })).toBeNull();
  });

  it('returns 0 when every stream has ended', () => {
    const ended = stream([
      deposit({ distributionSpeedPerDay: 10n ** 12n, cursorTime: NOW - 7200, endTime: NOW - 60 }),
    ]);
    expect(estimateAprPercent({ ...params, streams: [ended] })).toBe(0);
  });

  it('skips unpriced reward tokens instead of guessing', () => {
    // Under-estimating is recoverable; inventing a price is not.
    expect(estimateAprPercent({ ...params, priceOf: () => null })).toBe(0);
  });

  it('converts through an exact decimal string, not Number(units) / 10 ** decimals', () => {
    // A 6-decimal jetton (USDT's scale) with a TVL past 2^53 in base units.
    // Rounding the numerator to a double and THEN dividing lands one ulp
    // away from rounding the exact quotient once:
    //   Number(288968691255817512n) / 1e6 -> 288968691255.81757
    //   Number('288968691255.8175')       -> 288968691255.8175
    const tvl = 288_968_691_255_817_512n;
    expect(Number(tvl) / 1e6).not.toBe(288_968_691_255.8175);

    const apr = estimateAprPercent({
      streams: [stream([deposit({ distributionSpeedPerDay: 1_000_000n })])], // 1 token/day
      priceOf: () => ({ decimals: 6, price: 1 }),
      tvlWithMultipliers: tvl,
      staked: { decimals: 6, price: 1 },
      nowSec: NOW,
    });
    expect(apr).toBe((DAYS_PER_YEAR / 288_968_691_255.8175) * 100);
  });
});
