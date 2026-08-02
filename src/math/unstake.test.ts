import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  availableToUnstake,
  instantUnstakeQuote,
  isMatured,
  splitUnstakeRequests,
  summarizeUnstake,
} from './unstake.js';

interface RequestVector {
  requestedAt: number;
  amount: string;
}
interface UnstakeVector {
  name: string;
  lockPeriodSeconds: number;
  totalRequested: string;
  staked: string;
  requests: RequestVector[];
  expectedMatured: string;
  expectedMaturing: string;
  expectedAvailable: string;
  rejectedMaturingByComplement?: string;
  rejectedStrictMatured?: string;
}
interface InstantVector {
  name: string;
  position: {
    staked: string;
    matured: string;
    unstakeCommissionBps: number;
    unstakeFeeNano: string;
  };
  amount: string;
  expected: {
    fromMatured: string;
    forced: string;
    commission: string;
    received: string;
    feeNano: string;
  };
}
interface Vectors {
  nowSec: number;
  unstake: { cases: UnstakeVector[] };
  instantUnstake: { cases: InstantVector[] };
}

const vectors = JSON.parse(
  readFileSync(new URL('../../test/fixtures/rewards-vectors.json', import.meta.url), 'utf8'),
) as Vectors;
const NOW = vectors.nowSec;

function toParams(vector: UnstakeVector) {
  return {
    requests: vector.requests.map((request) => ({
      requestedAt: request.requestedAt,
      amount: BigInt(request.amount),
    })),
    totalRequested: BigInt(vector.totalRequested),
    lockPeriodSeconds: vector.lockPeriodSeconds,
    nowSec: NOW,
    staked: BigInt(vector.staked),
  };
}

describe('splitUnstakeRequests', () => {
  for (const vector of vectors.unstake.cases) {
    it(vector.name, () => {
      const summary = summarizeUnstake(toParams(vector));
      expect(summary.matured).toBe(BigInt(vector.expectedMatured));
      expect(summary.maturing).toBe(BigInt(vector.expectedMaturing));
      expect(summary.available).toBe(BigInt(vector.expectedAvailable));
    });
  }

  const complementCases = vectors.unstake.cases.flatMap((vector) =>
    vector.rejectedMaturingByComplement === undefined
      ? []
      : [{ vector, wrong: BigInt(vector.rejectedMaturingByComplement) }],
  );

  it('has a vector where the min() cap actually binds', () => {
    expect(complementCases.length).toBeGreaterThan(0);
  });

  for (const { vector, wrong } of complementCases) {
    it(`${vector.name}: maturing is summed, never derived as totalRequested - matured`, () => {
      const params = toParams(vector);
      const { matured, maturing } = splitUnstakeRequests(params);
      // The cap has to be doing something, or the case proves nothing.
      const uncapped = params.requests
        .filter((request) => isMatured(request, params.lockPeriodSeconds, NOW))
        .reduce((sum, request) => sum + request.amount, 0n);
      expect(uncapped).toBeGreaterThan(matured);

      expect(params.totalRequested - matured).toBe(wrong);
      expect(maturing).not.toBe(wrong);
      expect(maturing).toBe(BigInt(vector.expectedMaturing));
    });
  }
});

describe('isMatured', () => {
  const strictCases = vectors.unstake.cases.flatMap((vector) =>
    vector.rejectedStrictMatured === undefined
      ? []
      : [{ vector, wrong: BigInt(vector.rejectedStrictMatured) }],
  );

  it('has a vector sitting exactly on the boundary', () => {
    expect(strictCases.length).toBeGreaterThan(0);
  });

  for (const { vector, wrong } of strictCases) {
    it(`${vector.name}: the contract's boundary is INCLUSIVE, unlike the frontend/backend`, () => {
      const params = toParams(vector);
      // What a strict `<` — what the web app and the indexer use — says.
      const strict = params.requests
        .filter((request) => request.requestedAt + params.lockPeriodSeconds < NOW)
        .reduce((sum, request) => sum + request.amount, 0n);
      expect(strict).toBe(wrong);
      expect(splitUnstakeRequests(params).matured).not.toBe(strict);
    });
  }

  it('flips at exactly requestedAt + lockPeriod', () => {
    // udict_get_preveq?(32, now - lock_period), stake_wallet/main.fc:223.
    const request = { requestedAt: NOW - 86_400, amount: 1n };
    expect(isMatured(request, 86_400, NOW - 1)).toBe(false);
    expect(isMatured(request, 86_400, NOW)).toBe(true);
    expect(isMatured(request, 86_400, NOW + 1)).toBe(true);
  });
});

describe('availableToUnstake', () => {
  it('is the free balance itself, not the difference', () => {
    expect(availableToUnstake(5000n)).toBe(5000n);
    expect(availableToUnstake(0n)).toBe(0n);
  });

  it('does not shrink as the queue grows — the buckets are disjoint', () => {
    // stake_wallet/main.fc:194-195 moves the amount OUT of jetton_balance,
    // so a growing queue never encumbers what is left behind. Subtracting
    // would report 0 free here and hide 1000 base units the user can still
    // force-unstake (the ceiling at :219 is total_requested + jetton_balance).
    const staked = 1000n;
    for (const totalRequested of [0n, 1500n, 10n ** 18n]) {
      const summary = summarizeUnstake({
        requests: [{ requestedAt: NOW - 86_400, amount: totalRequested }],
        totalRequested,
        lockPeriodSeconds: 86_400,
        nowSec: NOW,
        staked,
      });
      expect(summary.available).toBe(staked);
    }
  });
});

describe('instantUnstakeQuote', () => {
  for (const vector of vectors.instantUnstake.cases) {
    it(vector.name, () => {
      expect(
        instantUnstakeQuote(
          {
            staked: BigInt(vector.position.staked),
            matured: BigInt(vector.position.matured),
            unstakeCommissionBps: vector.position.unstakeCommissionBps,
            unstakeFeeNano: BigInt(vector.position.unstakeFeeNano),
          },
          BigInt(vector.amount),
        ),
      ).toEqual({
        fromMatured: BigInt(vector.expected.fromMatured),
        forced: BigInt(vector.expected.forced),
        commission: BigInt(vector.expected.commission),
        received: BigInt(vector.expected.received),
        feeNano: BigInt(vector.expected.feeNano),
      });
    });
  }

  it('demands the Gram fee even when the whole amount is already matured', () => {
    // The SDK's instant unstake ALWAYS sends `force_unstake = 1`
    // (client/actions.ts, `buildUnstakeJettonsBody(amount, true, …)`), and
    // stake_wallet/main.fc:218 requires
    //   msg_value >= unstake_jettons_required_gas + force_unstake * unstake_fee
    // with no reference to whether a commission was charged. A `0n` quote
    // here under-funds the message by the whole fee and the wallet reverts
    // with exit 13, so the quote must report what has to be ATTACHED.
    const quote = instantUnstakeQuote(
      { staked: 5000n, matured: 1000n, unstakeCommissionBps: 250, unstakeFeeNano: 100_000_000n },
      600n,
    );
    expect(quote.forced).toBe(0n);
    expect(quote.commission).toBe(0n);
    expect(quote.feeNano).toBe(100_000_000n);
  });

  it('never charges commission on the matured portion', () => {
    // Same 1500 out, split two ways. The all-matured call must cost nothing
    // extra; charging the whole amount would lose 37 base units here.
    const position = { staked: 5000n, unstakeCommissionBps: 250, unstakeFeeNano: 100_000_000n };
    expect(instantUnstakeQuote({ ...position, matured: 1500n }, 1500n).received).toBe(1500n);
    expect(instantUnstakeQuote({ ...position, matured: 0n }, 1500n).received).toBe(1463n);
  });
});
