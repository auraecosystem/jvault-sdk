import { describe, expect, it } from 'vitest';
import { Dictionary } from '@ton/core';
import type { DictionaryValue } from '@ton/core';
import { LIMITS, OP } from '../core/constants.js';
import { LimitExceededError, ValidationError } from '../core/errors.js';
import {
  buildCancelUnstakeBody,
  buildUnstakeJettonsBody,
  buildUnstakeRequestBody,
} from './unstake.js';

const FLAG: DictionaryValue<boolean> = {
  serialize: (src, builder) => {
    builder.storeBit(src);
  },
  parse: (slice) => slice.loadBit(),
};

describe('buildUnstakeRequestBody', () => {
  it('is op + query_id + amount and nothing else', () => {
    const s = buildUnstakeRequestBody(25n, 9n).beginParse();
    expect(s.loadUint(32)).toBe(OP.UNSTAKE_REQUEST);
    expect(s.loadUintBig(64)).toBe(9n);
    expect(s.loadCoins()).toBe(25n);
    s.endParse();
  });

  it('rejects a zero amount', () => {
    expect(() => buildUnstakeRequestBody(0n)).toThrow(ValidationError);
  });
});

describe('buildUnstakeJettonsBody', () => {
  it('appends the force flag as a single bit', () => {
    const plain = buildUnstakeJettonsBody(25n, false, 9n);
    const forced = buildUnstakeJettonsBody(25n, true, 9n);
    expect(plain.bits.length).toBe(forced.bits.length);
    expect(plain.equals(forced)).toBe(false);

    const s = forced.beginParse();
    expect(s.loadUint(32)).toBe(OP.UNSTAKE_JETTONS);
    expect(s.loadUintBig(64)).toBe(9n);
    expect(s.loadCoins()).toBe(25n);
    expect(s.loadBit()).toBe(true);
    s.endParse();
  });

  it('defaults to a non-forced unstake', () => {
    expect(buildUnstakeJettonsBody(25n, undefined, 9n).equals(buildUnstakeJettonsBody(25n, false, 9n))).toBe(true);
  });

  it('accepts the full uint64 query-id range', () => {
    const max = (1n << 64n) - 1n;
    const s = buildUnstakeJettonsBody(1n, false, max).beginParse();
    s.skip(32);
    expect(s.loadUintBig(64)).toBe(max);
  });
});

describe('buildCancelUnstakeBody', () => {
  const times = [1_753_000_900, 1_700_000_000, 1_753_000_000, 1_752_000_000];

  it('serializes request times ascending regardless of input order', () => {
    const s = buildCancelUnstakeBody(times, 9n).beginParse();
    expect(s.loadUint(32)).toBe(OP.CANCEL_UNSTAKE_REQUEST);
    s.skip(64);
    const dict = s.loadDict(Dictionary.Keys.Uint(32), FLAG);
    // The contract walks with udict_get_min?/udict_get_next?
    // (stake_wallet/main.fc:273-280), so tree order is what it sees.
    expect([...dict.keys()]).toEqual([...times].sort((a, b) => a - b));
  });

  it('produces identical bytes for any input order', () => {
    expect(
      buildCancelUnstakeBody(times, 9n).equals(buildCancelUnstakeBody([...times].reverse(), 9n)),
    ).toBe(true);
  });

  it('refuses an empty list and a list past the contract cap', () => {
    expect(() => buildCancelUnstakeBody([], 9n)).toThrow(ValidationError);
    const tooMany = Array.from({ length: LIMITS.UNSTAKE_REQUESTS + 1 }, (_, i) => 1_700_000_000 + i);
    expect(() => buildCancelUnstakeBody(tooMany, 9n)).toThrow(LimitExceededError);
  });
});
