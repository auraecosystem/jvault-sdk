import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  isUnlimited,
  maxAcceptableDeposit,
  quoteStake,
  validateDepositAmount,
  type DepositPoolView,
  type DepositRejection,
} from './deposit.js';
import { assertPositive } from '../core/assert.js';
import { MAX_COINS } from '../core/constants.js';
import { ValidationError } from '../core/errors.js';
import type { LockPeriod } from '../domain/types.js';

interface PeriodVector {
  days: number;
  seconds: number;
  curTvl: string;
  tvlLimit: string;
  rewardMultiplierPerMille: number;
  rewardMultiplier: number;
  depositCommissionBps: number;
  unstakeCommissionBps: number;
  minterAddress: string;
}
interface PoolVector {
  inited: boolean;
  minDeposit: string;
  maxDeposit: string;
  lockPeriods: PeriodVector[];
}
interface DepositCase {
  name: string;
  lockPeriodDays: number;
  amount: string;
  poolOverride?: { inited: boolean };
  expected: { ok: boolean; commission?: string; credited?: string; reason?: string };
}
interface Vectors {
  deposit: { pool: PoolVector; cases: DepositCase[] };
}

const vectors = JSON.parse(
  readFileSync(new URL('../../test/fixtures/rewards-vectors.json', import.meta.url), 'utf8'),
) as Vectors;

function toPeriod(vector: PeriodVector): LockPeriod {
  return {
    days: vector.days,
    seconds: vector.seconds,
    curTvl: BigInt(vector.curTvl),
    tvlLimit: BigInt(vector.tvlLimit),
    rewardMultiplierPerMille: vector.rewardMultiplierPerMille,
    rewardMultiplier: vector.rewardMultiplier,
    depositCommissionBps: vector.depositCommissionBps,
    unstakeCommissionBps: vector.unstakeCommissionBps,
    minterAddress: vector.minterAddress,
  };
}

function toPool(override?: { inited: boolean }): DepositPoolView {
  const pool = vectors.deposit.pool;
  return {
    inited: override?.inited ?? pool.inited,
    minDeposit: BigInt(pool.minDeposit),
    maxDeposit: BigInt(pool.maxDeposit),
    lockPeriods: pool.lockPeriods.map(toPeriod),
  };
}

describe('validateDepositAmount', () => {
  for (const vector of vectors.deposit.cases) {
    it(vector.name, () => {
      const result = validateDepositAmount(
        toPool(vector.poolOverride),
        vector.lockPeriodDays,
        BigInt(vector.amount),
      );
      expect(result.ok).toBe(vector.expected.ok);
      if (result.ok) {
        expect(result.quote.commission).toBe(BigInt(vector.expected.commission ?? '0'));
        expect(result.quote.credited).toBe(BigInt(vector.expected.credited ?? '0'));
      } else {
        expect(result.reason).toBe(vector.expected.reason as DepositRejection);
      }
    });
  }

  it('checks min BEFORE commission and max AFTER it', () => {
    // The asymmetry stated as one assertion pair, on a 5% pool with
    // min 1000 / max 10000 (staking_pool/main.fc:73-74):
    //   1000  -> credits 950,   below min, yet ACCEPTED (raw amount checked)
    //   10526 -> credits 10000, above max, yet ACCEPTED (credited checked)
    const pool = toPool();
    const atMin = validateDepositAmount(pool, 30, 1000n);
    expect(atMin.ok && atMin.quote.credited < pool.minDeposit).toBe(true);
    const overMax = validateDepositAmount(pool, 30, 10_526n);
    expect(overMax.ok && 10_526n > pool.maxDeposit).toBe(true);
  });

  it('reports the FIRST guard the contract would hit, not the worst one', () => {
    // 10527 breaks both max_deposit (credits 10001 > 10000) and the period
    // cap (90000 + 10001 > 100000). main.fc:74 runs before :77, so the
    // chain bounces with exit 42 and so do we.
    const result = validateDepositAmount(toPool(), 30, 10_527n);
    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.reason).toBe('above-max-deposit');
  });

  it('rejects a period whose days/seconds disagree', () => {
    // A hand-built LockPeriod with mismatched units is the days/seconds bug
    // this SDK exists to make impossible; it must not be silently staked.
    const pool = toPool();
    const [period] = pool.lockPeriods;
    expect(period).toBeDefined();
    const broken: DepositPoolView = {
      ...pool,
      lockPeriods: [{ ...(period as LockPeriod), seconds: 30 }],
    };
    const result = validateDepositAmount(broken, 30, 5000n);
    expect(result.ok ? null : result.reason).toBe('invalid-lock-period');
  });
});

describe('validateDepositAmount agrees with what stake() actually does', () => {
  function openPool(): DepositPoolView {
    // `min_deposit = 0` is a live mainnet configuration, and it is the
    // one that makes the disagreement visible: every amount clears the
    // `amount < minDeposit` floor, including zero.
    return { ...toPool(), minDeposit: 0n };
  }

  it('refuses a zero amount that the min-deposit floor would wave through', () => {
    const result = validateDepositAmount(openPool(), 30, 0n);
    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.reason).toBe('non-positive-amount');
  });

  it('refuses a negative amount', () => {
    const result = validateDepositAmount(openPool(), 30, -1n);
    expect(result.ok ? null : result.reason).toBe('non-positive-amount');
  });

  it('gives the same verdict as `stake()`s own guard, which is assertPositive', () => {
    // The whole point of a documented pre-check is that a caller can
    // gate their UI on it and never see the action throw. `stake()`
    // opens with `assertPositive(params.amount, 'amount')`, so anything
    // that guard rejects has to come back `ok: false` here.
    const pool = openPool();
    for (const amount of [-1n, 0n]) {
      expect(() => assertPositive(amount, 'amount')).toThrow(ValidationError);
      expect(validateDepositAmount(pool, 30, amount).ok).toBe(false);
    }
    for (const amount of [1n, 5000n]) {
      expect(assertPositive(amount, 'amount')).toBe(amount);
      expect(validateDepositAmount(pool, 30, amount).ok).toBe(true);
    }
  });

  it('checks the amount before it looks at pool state, exactly as stake() does', () => {
    // `assertPositive` runs before `readPool`, so a zero amount is a
    // zero amount whatever the pool turns out to be.
    const result = validateDepositAmount({ ...openPool(), inited: false }, 30, 0n);
    expect(result.ok ? null : result.reason).toBe('non-positive-amount');
  });
});

describe('the unlimited sentinel', () => {
  const unlimited: DepositPoolView = {
    ...toPool(),
    maxDeposit: MAX_COINS,
    lockPeriods: toPool().lockPeriods.map((period) => ({ ...period, tvlLimit: MAX_COINS })),
  };

  it('recognises 2**120-1 as "no cap"', () => {
    expect(isUnlimited(MAX_COINS)).toBe(true);
    expect(isUnlimited(MAX_COINS - 1n)).toBe(false);
    expect(isUnlimited(0n)).toBe(false);
    expect(isUnlimited(BigInt(toPool().maxDeposit))).toBe(false);
  });

  it('never hands the sentinel back as if it were a real bound', () => {
    // 1329227995784915872903807060280344575 base units is not an amount
    // anyone can stake; a "Max" button filled with it, or a progress bar
    // computed against it, is nonsense. `null` is the only answer a
    // caller cannot misread.
    const max = maxAcceptableDeposit(unlimited, 30);
    expect(max).toBeNull();
    expect(max).not.toBe(MAX_COINS);
  });

  it('still reports a real bound when only one of the two caps is unlimited', () => {
    const cappedByMaxDeposit: DepositPoolView = { ...unlimited, maxDeposit: 10_000n };
    const max = maxAcceptableDeposit(cappedByMaxDeposit, 30);
    expect(max).not.toBeNull();
    expect(max).toBeLessThan(MAX_COINS);
    expect(validateDepositAmount(cappedByMaxDeposit, 30, max ?? 0n).ok).toBe(true);
    expect(validateDepositAmount(cappedByMaxDeposit, 30, (max ?? 0n) + 1n).ok).toBe(false);
  });

  it('accepts arbitrarily large deposits into an uncapped period', () => {
    // The sentinel keeps working as a NUMBER inside the guards — the
    // contract compares against it with a plain `>` — which is why the
    // raw field keeps it instead of going null.
    expect(validateDepositAmount(unlimited, 30, 10n ** 30n).ok).toBe(true);
  });
});

describe('quoteStake', () => {
  it('floors the commission, in the pool\'s favour', () => {
    // 10527 * 500 / 10000 = 526.35 -> 526, so the user is credited the
    // extra 0.35 rather than the pool. Mirrors muldiv at main.fc:72.
    expect(quoteStake({ depositCommissionBps: 500 }, 10_527n)).toEqual({
      commission: 526n,
      credited: 10_001n,
    });
    expect(quoteStake({ depositCommissionBps: 0 }, 10_527n)).toEqual({
      commission: 0n,
      credited: 10_527n,
    });
  });
});

describe('maxAcceptableDeposit', () => {
  it('returns the largest amount validateDepositAmount still accepts', () => {
    const pool = toPool();
    for (const days of [30, 90]) {
      const max = maxAcceptableDeposit(pool, days);
      // This fixture pool is really capped, so `null` would be a bug.
      expect(max, `${String(days)}d is bounded`).not.toBeNull();
      if (max === null) continue;
      expect(validateDepositAmount(pool, days, max).ok, `${String(days)}d at max`).toBe(true);
      expect(validateDepositAmount(pool, days, max + 1n).ok, `${String(days)}d over max`).toBe(
        false,
      );
    }
  });

  it('is zero when the period is full or the pool is not inited', () => {
    const pool = toPool();
    const full: DepositPoolView = {
      ...pool,
      lockPeriods: pool.lockPeriods.map((period) => ({ ...period, curTvl: period.tvlLimit })),
    };
    expect(maxAcceptableDeposit(full, 30)).toBe(0n);
    expect(maxAcceptableDeposit(toPool({ inited: false }), 30)).toBe(0n);
    expect(maxAcceptableDeposit(pool, 60)).toBe(0n);
  });
});
