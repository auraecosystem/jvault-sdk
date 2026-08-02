import { ValidationError } from './errors.js';

/** Injectable clock/entropy, so tests can pin a query id. */
export interface QueryIdSource {
  /** Defaults to `Date.now`. */
  now?: () => number;
  /** Defaults to `Math.random`; must return `[0, 1)`. */
  random?: () => number;
}

const U32 = 0xffffffffn;

/**
 * A 64-bit query id: `(millisecond clock << 32) | random`.
 *
 * The contracts never check uniqueness — the id exists so a transaction
 * can be found in a trace explorer — but it MUST be a valid unsigned
 * 64-bit integer or `storeUint(id, 64)` throws and the whole message
 * fails to build.
 *
 * The masking is done in BigInt space on purpose. `Date.now() &
 * 0xffffffff` is a 32-bit SIGNED JavaScript bitwise operation: whenever
 * bit 31 of the low word is set it yields a NEGATIVE number, the shifted
 * result goes negative, and `storeUint` rejects it. That is not a
 * theoretical bug: it has shipped in production TON code before.
 */
export function nextQueryId(source: QueryIdSource = {}): bigint {
  const nowMs = source.now?.() ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new ValidationError(`QueryIdSource.now returned ${String(nowMs)}`, { value: nowMs });
  }
  const random = source.random?.() ?? Math.random();
  const scaled = Math.trunc(random * 0x1_0000_0000);
  if (!Number.isFinite(scaled)) {
    throw new ValidationError(`QueryIdSource.random returned ${String(random)}`, { value: random });
  }

  // Both halves are masked after the conversion, so an injected clock or
  // RNG that returns something out of range still yields a valid uint64.
  const upper = BigInt(Math.trunc(nowMs)) & U32;
  const lower = BigInt(scaled) & U32;
  return (upper << 32n) | lower;
}
