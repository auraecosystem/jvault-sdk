import { ValidationError } from './errors.js';

/**
 * Integer maths that matches the chain.
 *
 * TVM (and therefore FunC) divides with FLOOR rounding: `-7 / 2 == -4`.
 * JavaScript's BigInt `/` TRUNCATES toward zero: `-7n / 2n === -3n`. Any
 * reward or commission recomputation that uses `/` directly will drift
 * from the contract by one unit on every negative intermediate, so all
 * on-chain-mirroring maths goes through these helpers.
 */

/** Floor division, matching FunC's `/` and TVM `DIV`. */
export function floorDiv(a: bigint, b: bigint): bigint {
  if (b === 0n) {
    throw new ValidationError('Division by zero');
  }
  const quotient = a / b;
  // Truncation and flooring only differ when the result is negative and
  // the division was inexact.
  const negativeResult = a < 0n !== b < 0n;
  return negativeResult && quotient * b !== a ? quotient - 1n : quotient;
}

/**
 * `floor(a * b / c)`, matching FunC's `muldiv` (TVM `MULDIV`, which
 * rounds down). The product is computed at full BigInt width, so it never
 * overflows the way the contract's 257-bit intermediate might.
 */
export function muldiv(a: bigint, b: bigint, c: bigint): bigint {
  return floorDiv(a * b, c);
}

export function bmin(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function bmax(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/**
 * Clamp to zero. Accrual maths subtracts a checkpoint from a running
 * total; a stale checkpoint can make that briefly negative, and a
 * negative balance must never reach `storeCoins`.
 */
export function clampNonNegative(value: bigint): bigint {
  return value > 0n ? value : 0n;
}
