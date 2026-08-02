import { ValidationError } from './errors.js';

/**
 * Argument validation. Everything here throws `ValidationError` and
 * nothing here touches the chain — these are the guards that turn a
 * programmer mistake into a readable message instead of a `storeUint`
 * range error three layers down.
 */

/** Keeps a hostile or huge input from flooding the error message. */
function preview(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

export function assertDefined<T>(value: T | null | undefined, name: string): T {
  if (value === null || value === undefined) {
    throw new ValidationError(`${name} is required`, { value });
  }
  return value;
}

export function assertNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError(`${name} must be a non-empty string, got ${preview(value)}`, { value });
  }
  return value;
}

/**
 * A count, index, timestamp or decimals value: an integer in
 * [0, Number.MAX_SAFE_INTEGER]. Rejects NaN, Infinity and floats, all of
 * which `BigInt()` would either throw on or silently mangle.
 */
export function assertSafeUint(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(
      `${name} must be a non-negative safe integer, got ${preview(value)}`,
      { value },
    );
  }
  return value;
}

/** As `assertSafeUint`, plus an inclusive upper bound (e.g. a uint32 field). */
export function assertUintInRange(value: number, max: number, name: string): number {
  assertSafeUint(value, name);
  if (value > max) {
    throw new ValidationError(`${name} must be <= ${String(max)}, got ${preview(value)}`, { value });
  }
  return value;
}

export function assertNonNegative(value: bigint, name: string): bigint {
  if (value < 0n) {
    throw new ValidationError(`${name} must not be negative, got ${preview(value)}`, { value });
  }
  return value;
}

export function assertPositive(value: bigint, name: string): bigint {
  if (value <= 0n) {
    throw new ValidationError(`${name} must be greater than zero, got ${preview(value)}`, { value });
  }
  return value;
}

/** Rejects an empty list before it becomes a dict the contract will reject. */
export function assertNonEmptyArray<T>(value: readonly T[], name: string): readonly T[] {
  if (value.length === 0) {
    throw new ValidationError(`${name} must contain at least one entry`);
  }
  return value;
}
