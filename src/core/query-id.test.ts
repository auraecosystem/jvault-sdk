import { describe, expect, it } from 'vitest';
import { beginCell } from '@ton/core';
import { nextQueryId } from './query-id.js';
import { ValidationError } from './errors.js';

const MAX_U64 = (1n << 64n) - 1n;

describe('nextQueryId', () => {
  it('is deterministic under an injected source', () => {
    const id = nextQueryId({ now: () => 0x1234_5678, random: () => 0 });
    expect(id).toBe(0x1234_5678_0000_0000n);
  });

  it('never goes negative when bit 31 of the clock is set', () => {
    // The original bug: `Date.now() & 0xffffffff` is a SIGNED 32-bit op,
    // so any clock with the high bit set produced a negative query id and
    // storeUint(id, 64) threw. Reproduced here on the raw expression.
    const clock = 0xffff_ffff;
    expect(clock & 0xffffffff).toBeLessThan(0);
    const id = nextQueryId({ now: () => clock, random: () => 0.999_999_9 });
    expect(id).toBeGreaterThan(0n);
    expect(id).toBeLessThanOrEqual(MAX_U64);
  });

  it('always fits an unsigned 64-bit field', () => {
    // Extremes of both halves, plus values a hostile injected source
    // could return.
    const clocks = [0, 1, 0x7fff_ffff, 0x8000_0000, 0xffff_ffff, Date.now(), 8.64e15];
    const randoms = [0, 0.5, 0.999_999_999_9, 1, -1, 12345];
    for (const now of clocks) {
      for (const random of randoms) {
        const id = nextQueryId({ now: () => now, random: () => random });
        expect(id, `${String(now)}/${String(random)}`).toBeGreaterThanOrEqual(0n);
        expect(id).toBeLessThanOrEqual(MAX_U64);
        // The real proof: it must survive the store that the bug broke.
        expect(() => beginCell().storeUint(id, 64).endCell()).not.toThrow();
      }
    }
  });

  it('uses the real clock and RNG by default', () => {
    const ids = new Set<bigint>();
    for (let i = 0; i < 200; i++) {
      const id = nextQueryId();
      expect(id).toBeGreaterThanOrEqual(0n);
      expect(id).toBeLessThanOrEqual(MAX_U64);
      ids.add(id);
    }
    // 32 bits of entropy per call: collisions in 200 draws are ~1e-5.
    expect(ids.size).toBe(200);
  });

  it('rejects a source that cannot produce a number', () => {
    expect(() => nextQueryId({ now: () => Number.NaN })).toThrow(ValidationError);
    expect(() => nextQueryId({ now: () => Number.POSITIVE_INFINITY })).toThrow(ValidationError);
    expect(() => nextQueryId({ random: () => Number.NaN })).toThrow(ValidationError);
    expect(() => nextQueryId({ random: () => Number.POSITIVE_INFINITY })).toThrow(ValidationError);
  });
});
