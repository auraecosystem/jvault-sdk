import { describe, expect, it } from 'vitest';
import { Dictionary } from '@ton/core';
import type { DictionaryValue } from '@ton/core';
import { LIMITS, OP } from '../core/constants.js';
import { addressDictKey } from '../core/dict.js';
import { LimitExceededError, ValidationError } from '../core/errors.js';
import { buildClaimRewardsBody } from './claim.js';

const FLAG: DictionaryValue<boolean> = {
  serialize: (src, builder) => {
    builder.storeBit(src);
  },
  parse: (slice) => slice.loadBit(),
};

const WALLETS = [
  'EQCgXfWDJY7vjDUnhdeZOtqflttF_NKmUHMru62zyLDJPmcL',
  'EQCgSL36rB9Rrq4sEQDPXxwdHTFq1OATpAMPfi3ypK3mjUDm',
  'EQAphZFHAEY5spxJ9zIrYIX9uMvRGBwLyOaW_NqL_zeMy_d8',
];

describe('buildClaimRewardsBody', () => {
  it('is op + query_id + a 267-bit-keyed address set', () => {
    const s = buildClaimRewardsBody(WALLETS, 9n).beginParse();
    expect(s.loadUint(32)).toBe(OP.CLAIM_REWARDS);
    expect(s.loadUintBig(64)).toBe(9n);
    const dict = s.loadDict(Dictionary.Keys.BigUint(267), FLAG);
    s.endParse();
    expect([...dict.keys()]).toEqual(
      WALLETS.map(addressDictKey).sort((a, b) => (a < b ? -1 : 1)),
    );
  });

  it('produces identical bytes for any input order', () => {
    expect(
      buildClaimRewardsBody(WALLETS, 9n).equals(buildClaimRewardsBody([...WALLETS].reverse(), 9n)),
    ).toBe(true);
  });

  it('refuses an empty selection — it would burn gas and claim nothing', () => {
    expect(() => buildClaimRewardsBody([], 9n)).toThrow(ValidationError);
  });

  it('refuses more wallets than a pool can register', () => {
    const tooMany = Array.from(
      { length: LIMITS.REWARD_JETTONS + 1 },
      (_, i) => `0:${i.toString(16).padStart(64, '0')}`,
    );
    expect(() => buildClaimRewardsBody(tooMany, 9n)).toThrow(LimitExceededError);
  });

  it('rejects a non-address entry rather than encoding garbage', () => {
    expect(() => buildClaimRewardsBody(['not-an-address'], 9n)).toThrow(ValidationError);
  });
});
