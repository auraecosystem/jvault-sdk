import { describe, expect, it } from 'vitest';
import { formatAmount, fromUnits, parseBaseUnits, toUnits } from './units.js';
import { ValidationError } from './errors.js';

describe('toUnits', () => {
  it('scales by decimals without touching floats', () => {
    expect(toUnits('1', 9)).toBe(1_000_000_000n);
    expect(toUnits('1.5', 9)).toBe(1_500_000_000n);
    expect(toUnits('0.000000001', 9)).toBe(1n);
    expect(toUnits('0', 9)).toBe(0n);
    expect(toUnits('123', 0)).toBe(123n);
  });

  it('is exact where a float round-trip is not', () => {
    // Number('0.1') * 1e18 === 100000000000000000 ... 0016 in float64.
    expect(toUnits('0.1', 18)).toBe(100_000_000_000_000_000n);
    expect(toUnits('9007199254740993', 0)).toBe(9_007_199_254_740_993n);
  });

  it('handles signs and zero', () => {
    expect(toUnits('-1.5', 2)).toBe(-150n);
    expect(toUnits('-0', 2)).toBe(0n);
    expect(toUnits('-0.01', 2)).toBe(-1n);
  });

  it('accepts insignificant trailing zeros beyond `decimals`', () => {
    expect(toUnits('1.500', 2)).toBe(150n);
    expect(toUnits('1.000000', 2)).toBe(100n);
  });

  it('rejects a fraction that would silently lose value', () => {
    expect(() => toUnits('1.005', 2)).toThrow(ValidationError);
    expect(() => toUnits('0.0000000001', 9)).toThrow(ValidationError);
  });

  it('accepts abbreviated but unambiguous forms', () => {
    expect(toUnits('.5', 2)).toBe(50n);
    expect(toUnits('5.', 2)).toBe(500n);
  });

  it('rejects anything that is not a plain decimal', () => {
    for (const bad of ['', ' ', '.', '-', '1e9', '1,5', ' 1', '1 ', '+1', 'abc', '0x10', '1.2.3']) {
      expect(() => toUnits(bad, 9), bad).toThrow(ValidationError);
    }
  });

  it('validates decimals', () => {
    expect(() => toUnits('1', -1)).toThrow(ValidationError);
    expect(() => toUnits('1', 1.5)).toThrow(ValidationError);
    expect(() => toUnits('1', 256)).toThrow(ValidationError);
  });
});

describe('fromUnits', () => {
  it('renders exact decimals with no trailing noise', () => {
    expect(fromUnits(1_500_000_000n, 9)).toBe('1.5');
    expect(fromUnits(1_000_000_000n, 9)).toBe('1');
    expect(fromUnits(1n, 9)).toBe('0.000000001');
    expect(fromUnits(0n, 9)).toBe('0');
    expect(fromUnits(123n, 0)).toBe('123');
    expect(fromUnits(-1n, 2)).toBe('-0.01');
    expect(fromUnits(-100n, 2)).toBe('-1');
  });

  it('round-trips through toUnits for every scale', () => {
    const cases: Array<[bigint, number]> = [
      [0n, 0],
      [1n, 9],
      [-1n, 9],
      [123_456_789n, 6],
      [-987_654_321_000n, 12],
      [(1n << 120n) - 1n, 18],
    ];
    for (const [value, decimals] of cases) {
      expect(toUnits(fromUnits(value, decimals), decimals)).toBe(value);
    }
  });
});

describe('formatAmount', () => {
  it('truncates rather than rounding up', () => {
    // 0.999999999 must never display as "1" — it reads as claimable.
    expect(formatAmount(999_999_999n, 9, { maxDecimals: 2 })).toBe('0.99');
    expect(formatAmount(1_999_999_999n, 9, { maxDecimals: 0 })).toBe('1');
  });

  it('pads to minDecimals and groups the integer part', () => {
    expect(formatAmount(1_500_000_000n, 9, { minDecimals: 4, maxDecimals: 4 })).toBe('1.5000');
    expect(formatAmount(1_234_567_000_000_000n, 9, { groupSeparator: ' ' })).toBe('1 234 567');
    expect(formatAmount(1_000_000_000n, 9, { decimalSeparator: ',', minDecimals: 2 })).toBe('1,00');
  });

  it('does not emit a sign for a value that truncated to zero', () => {
    expect(formatAmount(-4n, 9, { maxDecimals: 2 })).toBe('0');
    expect(formatAmount(-1_500_000_000n, 9, { maxDecimals: 2 })).toBe('-1.5');
  });

  it('rejects an inverted decimals range', () => {
    expect(() => formatAmount(1n, 9, { minDecimals: 4, maxDecimals: 2 })).toThrow(ValidationError);
  });
});

describe('parseBaseUnits', () => {
  it('accepts unsigned integer strings only', () => {
    expect(parseBaseUnits('0')).toBe(0n);
    expect(parseBaseUnits('1329227995784915872903807060280344575')).toBe(
      1_329_227_995_784_915_872_903_807_060_280_344_575n,
    );
  });

  it('rejects everything BigInt() would silently accept', () => {
    // BigInt('') === 0n is how an amount field becomes an empty claim.
    for (const bad of ['', ' ', '0x10', ' 12 ', '+1', '-1', '1.0', '1e3', 'NaN']) {
      expect(() => parseBaseUnits(bad), bad).toThrow(ValidationError);
    }
  });
});
