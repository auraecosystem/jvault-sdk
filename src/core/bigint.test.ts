import { describe, expect, it } from 'vitest';
import { bmax, bmin, clampNonNegative, floorDiv, muldiv } from './bigint.js';
import { ValidationError } from './errors.js';

describe('floorDiv', () => {
  it('agrees with BigInt division when both operands are positive', () => {
    expect(floorDiv(7n, 2n)).toBe(3n);
    expect(floorDiv(6n, 2n)).toBe(3n);
    expect(floorDiv(0n, 5n)).toBe(0n);
  });

  it('FLOORS negatives where BigInt "/" truncates', () => {
    // This is the whole reason the helper exists: -7n / 2n === -3n in JS,
    // but FunC's `/` (TVM DIV) yields -4.
    expect(-7n / 2n).toBe(-3n);
    expect(floorDiv(-7n, 2n)).toBe(-4n);
    expect(floorDiv(7n, -2n)).toBe(-4n);
    expect(floorDiv(-7n, -2n)).toBe(3n);
    // Exact division never shifts.
    expect(floorDiv(-6n, 2n)).toBe(-3n);
    expect(floorDiv(6n, -2n)).toBe(-3n);
  });

  it('matches Math.floor across a dense grid of signs', () => {
    // Math.floor on doubles is an independent oracle at this magnitude.
    for (let a = -25; a <= 25; a++) {
      for (let b = -7; b <= 7; b++) {
        if (b === 0) continue;
        expect(floorDiv(BigInt(a), BigInt(b)), `${String(a)}/${String(b)}`).toBe(
          BigInt(Math.floor(a / b)),
        );
      }
    }
  });

  it('rejects division by zero instead of throwing RangeError', () => {
    expect(() => floorDiv(1n, 0n)).toThrow(ValidationError);
  });
});

describe('muldiv', () => {
  it('computes the product at full width before dividing', () => {
    const huge = 2n ** 200n;
    expect(muldiv(huge, huge, huge)).toBe(huge);
    // Rounding down applies to the whole expression, not per operation.
    expect(muldiv(7n, 3n, 2n)).toBe(10n);
    expect(muldiv(-7n, 3n, 2n)).toBe(-11n);
  });

  it('matches a commission calculation done against COMMISSION_DIVIDER', () => {
    // 3.75% of 1_000_000_003 base units, rounded down as the pool does.
    expect(muldiv(1_000_000_003n, 375n, 10_000n)).toBe(37_500_000n);
  });
});

describe('bmin / bmax / clampNonNegative', () => {
  it('picks the right operand', () => {
    expect(bmin(1n, 2n)).toBe(1n);
    expect(bmin(-1n, -2n)).toBe(-2n);
    expect(bmax(1n, 2n)).toBe(2n);
    expect(bmax(-1n, -2n)).toBe(-1n);
  });

  it('never lets a negative reach storeCoins', () => {
    expect(clampNonNegative(-1n)).toBe(0n);
    expect(clampNonNegative(0n)).toBe(0n);
    expect(clampNonNegative(5n)).toBe(5n);
  });
});
