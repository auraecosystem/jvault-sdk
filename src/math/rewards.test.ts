import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  projectPendingReward,
  projectPendingRewards,
  projectReferralPendingReward,
  projectStreamDistributed,
  type RewardStreamView,
} from './rewards.js';
import { DISTRIBUTED_REWARDS_DIVIDER, DISTRIBUTION_SPEED_DIVIDER } from '../core/constants.js';
import type { RewardStream } from '../domain/types.js';

/**
 * Vectors are hand-derived from the FunC source; the arithmetic behind
 * each one is written out in the fixture's `$why`. Loaded through `fs`
 * rather than a JSON import so the package needs no `resolveJsonModule`
 * and the fixture stays a plain data file.
 */
interface DepositVector {
  distributionSpeedPerDay: string;
  cursorTime: number;
  endTime: number;
}
interface StreamVector {
  name: string;
  tvlWithMultipliers: string;
  distributedRewards: string;
  deposits: DepositVector[];
  expected: string;
  rejectedFused?: string;
}
interface PendingVector {
  name: string;
  poolDistributed: string;
  userLastDistributed: string;
  userUnclaimed: string;
  balance?: string;
  inviteesBalance?: string;
  rewardMultiplierPerMille?: number;
  expected: string;
  rejectedFloat?: string;
}
interface Vectors {
  nowSec: number;
  streamProjection: { cases: StreamVector[] };
  pendingReward: { cases: PendingVector[] };
}

const vectors = JSON.parse(
  readFileSync(new URL('../../test/fixtures/rewards-vectors.json', import.meta.url), 'utf8'),
) as Vectors;
const NOW = vectors.nowSec;

function toStream(vector: StreamVector): RewardStreamView {
  return {
    distributedRewards: BigInt(vector.distributedRewards),
    deposits: vector.deposits.map((deposit) => ({
      distributionSpeedPerDay: BigInt(deposit.distributionSpeedPerDay),
      cursorTime: deposit.cursorTime,
      endTime: deposit.endTime,
    })),
  };
}

/**
 * The rejected form: the JVault web app's own reward panel collapses
 * the contract's nested `muldiv`s into one division. Recomputed
 * here rather than read from the fixture so the test proves the two forms
 * really do differ on these inputs.
 */
function fusedStreamDistributed(
  stream: RewardStreamView,
  tvlWithMultipliers: bigint,
  nowSec: number,
): bigint {
  if (tvlWithMultipliers <= 0n) return stream.distributedRewards;
  let distributed = stream.distributedRewards;
  for (const deposit of stream.deposits) {
    if (deposit.cursorTime >= nowSec) continue;
    const span = BigInt(Math.min(nowSec, deposit.endTime) - deposit.cursorTime);
    distributed +=
      (deposit.distributionSpeedPerDay * span * DISTRIBUTED_REWARDS_DIVIDER) /
      (DISTRIBUTION_SPEED_DIVIDER * tvlWithMultipliers);
  }
  return distributed;
}

/**
 * The rejected form, as the JVault web app renders it.
 * `Number()` on a ~130-bit product, a float multiply, and the 10^38
 * division applied LAST — the contract divides first and never leaves the
 * integers.
 */
function floatPendingReward(input: {
  delta: bigint;
  balance: bigint;
  rewardMultiplierPerMille: number;
  userUnclaimed: bigint;
}): bigint {
  const multiplier = input.rewardMultiplierPerMille / 1000;
  const scaled = Math.trunc(Number(input.delta * input.balance) * multiplier);
  return input.userUnclaimed + BigInt(scaled) / DISTRIBUTED_REWARDS_DIVIDER;
}

describe('projectStreamDistributed', () => {
  for (const vector of vectors.streamProjection.cases) {
    it(vector.name, () => {
      expect(
        projectStreamDistributed(toStream(vector), BigInt(vector.tvlWithMultipliers), NOW),
      ).toBe(BigInt(vector.expected));
    });
  }

  const fusedCases = vectors.streamProjection.cases.flatMap((vector) =>
    vector.rejectedFused === undefined ? [] : [{ vector, fused: BigInt(vector.rejectedFused) }],
  );

  // Guard the guard: were the fixture ever to lose these cases, this suite
  // would silently stop testing the correction it exists for.
  it('has vectors that expose the fused/nested divergence', () => {
    expect(fusedCases.length).toBeGreaterThan(0);
  });

  for (const { vector, fused } of fusedCases) {
    it(`${vector.name}: does NOT return the fused single-division result`, () => {
      const stream = toStream(vector);
      const tvl = BigInt(vector.tvlWithMultipliers);
      expect(fusedStreamDistributed(stream, tvl, NOW)).toBe(fused);
      expect(projectStreamDistributed(stream, tvl, NOW)).not.toBe(fused);
    });
  }

  it('includes expired deposits and excludes future ones', () => {
    // Both branches in one stream so a wrong guard cannot pass by accident.
    // speed = 86_400_000/day is exactly 1000 base units per second, and
    // tvl = 10^38 makes one accumulator unit equal one reward unit, so the
    // expected value is readable: 3600 s of the expired window, nothing
    // from the one that starts next second.
    const speed = 86_400_000n;
    const stream: RewardStreamView = {
      distributedRewards: 0n,
      deposits: [
        { distributionSpeedPerDay: speed, cursorTime: NOW - 7200, endTime: NOW - 3600 },
        { distributionSpeedPerDay: speed, cursorTime: NOW + 1, endTime: NOW + 3600 },
      ],
    };
    expect(projectStreamDistributed(stream, DISTRIBUTED_REWARDS_DIVIDER, NOW)).toBe(3_600_000n);
  });
});

describe('projectPendingReward', () => {
  const stakerCases = vectors.pendingReward.cases.flatMap((vector) => {
    const { balance, rewardMultiplierPerMille } = vector;
    return balance === undefined || rewardMultiplierPerMille === undefined
      ? []
      : [{ vector, balance: BigInt(balance), rewardMultiplierPerMille }];
  });

  for (const { vector, balance, rewardMultiplierPerMille } of stakerCases) {
    it(vector.name, () => {
      expect(
        projectPendingReward({
          poolDistributed: BigInt(vector.poolDistributed),
          userLastDistributed: BigInt(vector.userLastDistributed),
          userUnclaimed: BigInt(vector.userUnclaimed),
          balance,
          rewardMultiplierPerMille,
        }),
      ).toBe(BigInt(vector.expected));
    });
  }

  const floatCases = stakerCases.flatMap(({ vector, balance, rewardMultiplierPerMille }) =>
    vector.rejectedFloat === undefined
      ? []
      : [{ vector, balance, rewardMultiplierPerMille, wrong: BigInt(vector.rejectedFloat) }],
  );

  it('has vectors that expose the float-multiply divergence', () => {
    expect(floatCases.length).toBeGreaterThan(0);
  });

  for (const { vector, balance, rewardMultiplierPerMille, wrong } of floatCases) {
    it(`${vector.name}: does NOT return the float-multiply result`, () => {
      const computed = floatPendingReward({
        delta: BigInt(vector.poolDistributed) - BigInt(vector.userLastDistributed),
        balance,
        rewardMultiplierPerMille,
        userUnclaimed: BigInt(vector.userUnclaimed),
      });
      expect(computed).toBe(wrong);
      expect(BigInt(vector.expected)).not.toBe(wrong);
      // It over-reports, which is the dangerous direction: a UI promising
      // more than the chain will pay.
      expect(wrong > BigInt(vector.expected)).toBe(true);
    });
  }

  it('weights AFTER the 10^38 division, not before', () => {
    // delta * balance / DRD = 2.75 exactly, at 2.0x.
    //   contract: floor(2.75) = 2, then 2 * 2000/1000 = 4
    //   reversed: 2.75 * 2 = 5.5, then floor = 5
    expect(
      projectPendingReward({
        poolDistributed: (DISTRIBUTED_REWARDS_DIVIDER * 11n) / 4n,
        userLastDistributed: 0n,
        userUnclaimed: 0n,
        balance: 1n,
        rewardMultiplierPerMille: 2000,
      }),
    ).toBe(4n);
  });
});

describe('projectReferralPendingReward', () => {
  const referralCases = vectors.pendingReward.cases.flatMap((vector) =>
    vector.inviteesBalance === undefined
      ? []
      : [{ vector, inviteesBalance: BigInt(vector.inviteesBalance) }],
  );

  it('has a referral vector', () => {
    expect(referralCases.length).toBeGreaterThan(0);
  });

  for (const { vector, inviteesBalance } of referralCases) {
    it(`${vector.name}: is the staker formula pinned at a flat 1.0x (staking_pool/main.fc:298)`, () => {
      const base = {
        poolDistributed: BigInt(vector.poolDistributed),
        userLastDistributed: BigInt(vector.userLastDistributed),
        userUnclaimed: BigInt(vector.userUnclaimed),
      };
      const referral = projectReferralPendingReward({ ...base, inviteesBalance });
      expect(referral).toBe(BigInt(vector.expected));
      // Identical to the staker call at 1000 per mille — that identity is the point.
      expect(referral).toBe(
        projectPendingReward({ ...base, balance: inviteesBalance, rewardMultiplierPerMille: 1000 }),
      );
    });
  }
});

describe('projectPendingRewards', () => {
  const stream = (poolJettonWallet: string, distributed: bigint): RewardStream => ({
    poolJettonWallet,
    jetton: null,
    distributedRewards: distributed,
    deposits: [],
    originalStartTime: null,
  });

  it('treats a missing checkpoint as (0, 0), matching functions.fc:80', () => {
    const rows = projectPendingRewards({
      streams: [stream('WALLET_A', DISTRIBUTED_REWARDS_DIVIDER * 3n)],
      checkpoints: new Map(),
      tvlWithMultipliers: 1n,
      balance: 1n,
      rewardMultiplierPerMille: 1000,
      nowSec: NOW,
    });
    expect(rows).toEqual([{ poolJettonWallet: 'WALLET_A', jetton: null, amount: 3n }]);
  });

  it('emits a zero row rather than dropping a stream', () => {
    const rows = projectPendingRewards({
      streams: [stream('WALLET_A', 0n)],
      checkpoints: new Map(),
      tvlWithMultipliers: 1n,
      balance: 10n ** 20n,
      rewardMultiplierPerMille: 2500,
      nowSec: NOW,
    });
    expect(rows).toEqual([{ poolJettonWallet: 'WALLET_A', jetton: null, amount: 0n }]);
  });

  it('normalizes checkpoint keys through keyOf', () => {
    // The real hazard: chain reads hand back raw addresses while a caller's
    // map may be keyed friendly. Without a normalizer the lookup misses and
    // the holder's entire settled history is re-reported as claimable.
    const rows = projectPendingRewards({
      streams: [stream('Friendly_A', DISTRIBUTED_REWARDS_DIVIDER * 5n)],
      checkpoints: new Map([
        ['raw_a', { lastDistributed: DISTRIBUTED_REWARDS_DIVIDER * 4n, unclaimed: 7n }],
      ]),
      tvlWithMultipliers: 1n,
      balance: 1n,
      rewardMultiplierPerMille: 1000,
      nowSec: NOW,
      keyOf: (value) => value.toLowerCase().replace('friendly_', 'raw_'),
    });
    expect(rows[0]?.amount).toBe(8n); // 7 carried + 1 newly accrued
  });
});
