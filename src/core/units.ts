import { assertSafeUint } from './assert.js';
import { ValidationError } from './errors.js';

/**
 * Decimal string <-> base units. Every conversion here is exact string
 * arithmetic: a `Number` round-trip loses precision above 2^53 (a jetton
 * with 18 decimals passes that at 0.01 tokens) and `parseFloat('0.1') *
 * 1e18` is already wrong in the last three digits.
 *
 * The only accepted input type is `string`. Taking `number` would make
 * the lossy path the convenient one.
 */

/** Optional sign, then either `123`, `123.`, `123.45` or `.45`. */
const DECIMAL_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Base units on the wire are unsigned integers, and nothing else. */
const BASE_UNITS_RE = /^\d+$/;

function preview(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function assertDecimals(decimals: number): number {
  // 255 is TL-B's ceiling for a jetton `decimals` metadata field; nothing
  // real goes past ~24.
  assertSafeUint(decimals, 'decimals');
  if (decimals > 255) {
    throw new ValidationError(`decimals must be <= 255, got ${String(decimals)}`, {
      value: decimals,
    });
  }
  return decimals;
}

/**
 * `toUnits('1.5', 9) === 1_500_000_000n`.
 *
 * Trailing zeros in the fraction are insignificant and are dropped before
 * the precision check, so `toUnits('1.500', 2)` is fine while
 * `toUnits('1.005', 2)` throws rather than silently truncating a user's
 * amount.
 */
export function toUnits(value: string, decimals: number): bigint {
  assertDecimals(decimals);
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) {
    throw new ValidationError(`Not a decimal number: ${preview(value)}`, { value });
  }

  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf('.');
  const whole = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const rawFraction = dot === -1 ? '' : unsigned.slice(dot + 1);

  const fraction = rawFraction.replace(/0+$/, '');
  if (fraction.length > decimals) {
    throw new ValidationError(
      `${preview(value)} has ${String(fraction.length)} significant fraction digits but this token has only ${String(decimals)} decimals`,
      { value },
    );
  }

  const digits = (whole === '' ? '0' : whole) + fraction.padEnd(decimals, '0');
  const magnitude = BigInt(digits);
  return negative ? -magnitude : magnitude;
}

/**
 * `fromUnits(1_500_000_000n, 9) === '1.5'`. Exact inverse of `toUnits`
 * for every input `toUnits` accepts. Insignificant trailing zeros are
 * dropped; the result never ends in `.`.
 */
export function fromUnits(value: bigint, decimals: number): string {
  assertDecimals(decimals);
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals === 0 ? '' : digits.slice(digits.length - decimals).replace(/0+$/, '');
  const text = fraction === '' ? whole : `${whole}.${fraction}`;
  // '-0' is never a useful output.
  return negative && value !== 0n ? `-${text}` : text;
}

export interface FormatAmountOptions {
  /**
   * Fraction digits to show. Extra digits are TRUNCATED, never rounded:
   * a displayed balance that rounds up reads as claimable and is not.
   * Default: `decimals`.
   */
  maxDecimals?: number;
  /** Pad the fraction to this many digits. Default: 0. */
  minDecimals?: number;
  /** Thousands separator for the integer part. Default: `''` (off). */
  groupSeparator?: string;
  /** Default: `'.'`. */
  decimalSeparator?: string;
}

/**
 * Display formatting. Purely presentational — never feed the result back
 * into `toUnits`, since truncation and grouping are both lossy.
 */
export function formatAmount(
  value: bigint,
  decimals: number,
  options: FormatAmountOptions = {},
): string {
  const {
    maxDecimals = decimals,
    minDecimals = 0,
    groupSeparator = '',
    decimalSeparator = '.',
  } = options;
  assertSafeUint(maxDecimals, 'maxDecimals');
  assertSafeUint(minDecimals, 'minDecimals');
  if (minDecimals > maxDecimals) {
    throw new ValidationError(
      `minDecimals (${String(minDecimals)}) must not exceed maxDecimals (${String(maxDecimals)})`,
    );
  }

  const exact = fromUnits(value, decimals);
  const negative = exact.startsWith('-');
  const unsigned = negative ? exact.slice(1) : exact;
  const [whole = '0', fraction = ''] = unsigned.split('.');

  // Truncate, then drop the trailing zeros truncation exposed, then pad
  // back up to the caller's floor.
  const shown = fraction.slice(0, maxDecimals).replace(/0+$/, '').padEnd(minDecimals, '0');
  const grouped =
    groupSeparator === '' ? whole : whole.replace(/\B(?=(\d{3})+(?!\d))/g, groupSeparator);
  const body = shown === '' ? grouped : `${grouped}${decimalSeparator}${shown}`;
  // Truncation can turn -0.004 into -0; drop a sign that means nothing.
  return negative && /[1-9]/.test(body) ? `-${body}` : body;
}

/**
 * Parse a base-unit integer that arrived as a string (JSON has no bigint,
 * so every API and RPC sends them this way).
 *
 * Deliberately stricter than `BigInt()`: that accepts `''`, `'0x10'`,
 * `' 12 '` and `'+1'`, and turns the empty string into `0n`. An amount
 * field that silently becomes zero is how a claim ships with nothing in
 * it and no error anywhere.
 */
export function parseBaseUnits(value: string): bigint {
  if (typeof value !== 'string' || !BASE_UNITS_RE.test(value)) {
    throw new ValidationError(`Not an unsigned integer: ${preview(value)}`, { value });
  }
  return BigInt(value);
}
