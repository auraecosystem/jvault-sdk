import { describe, expect, it } from 'vitest';
import { Dictionary } from '@ton/core';
import type { DictionaryValue } from '@ton/core';
import { addrKey } from '../core/address.js';
import { GAS_ADD_REWARDS, LIMITS, OP } from '../core/constants.js';
import { addressDictKey } from '../core/dict.js';
import { LimitExceededError, ValidationError } from '../core/errors.js';
import {
  buildAddRewardJettonsBody,
  buildAddRewardsBody,
  buildClaimCommissionsBody,
} from './owner.js';

const FLAG: DictionaryValue<boolean> = {
  serialize: (src, builder) => {
    builder.storeBit(src);
  },
  parse: (slice) => slice.loadBit(),
};

const POOL = 'EQCqXC2ctGm-y4dDEseavJ2mwuZMksEI_jGi8msA2BNM19Br';
const SENDER = 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N';
const WALLETS = [
  'EQCgSL36rB9Rrq4sEQDPXxwdHTFq1OATpAMPfi3ypK3mjUDm',
  'EQAphZFHAEY5spxJ9zIrYIX9uMvRGBwLyOaW_NqL_zeMy_d8',
];

const rewards = {
  jettonAmount: 5_000n,
  poolAddress: POOL,
  senderAddress: SENDER,
  startTime: 1_753_000_000,
  endTime: 1_755_592_000,
  queryId: 9n,
};

describe('buildAddRewardJettonsBody', () => {
  it('is op + query_id + the pool-wallet address set', () => {
    const s = buildAddRewardJettonsBody(WALLETS, 9n).beginParse();
    expect(s.loadUint(32)).toBe(OP.ADD_REWARD_JETTONS);
    expect(s.loadUintBig(64)).toBe(9n);
    const dict = s.loadDict(Dictionary.Keys.BigUint(267), FLAG);
    s.endParse();
    expect([...dict.keys()]).toEqual(WALLETS.map(addressDictKey).sort((a, b) => (a < b ? -1 : 1)));
  });

  it('refuses an empty list and more than the pool can hold', () => {
    expect(() => buildAddRewardJettonsBody([], 9n)).toThrow(ValidationError);
    const tooMany = Array.from(
      { length: LIMITS.REWARD_JETTONS + 1 },
      (_, i) => `0:${i.toString(16).padStart(64, '0')}`,
    );
    expect(() => buildAddRewardJettonsBody(tooMany, 9n)).toThrow(LimitExceededError);
  });
});

describe('buildAddRewardsBody', () => {
  it('wraps the window in a jetton transfer with a REF forward payload', () => {
    const body = buildAddRewardsBody(rewards);
    const s = body.beginParse();
    expect(s.loadUint(32)).toBe(OP.TRANSFER_JETTON);
    expect(s.loadUintBig(64)).toBe(9n);
    expect(s.loadCoins()).toBe(5_000n);
    expect(addrKey(s.loadAddress())).toBe(addrKey(POOL));
    expect(addrKey(s.loadAddress())).toBe(addrKey(SENDER));
    expect(s.loadMaybeRef()).toBeNull();
    expect(s.loadCoins()).toBe(GAS_ADD_REWARDS);
    // The web app's comment says "inline"; its code — and therefore the
    // deployed behaviour — is the ref form.
    expect(s.loadBit()).toBe(true);

    const payload = s.loadRef().beginParse();
    s.endParse();
    expect(payload.loadUint(32)).toBe(OP.ADD_REWARDS);
    expect(payload.loadUint(32)).toBe(rewards.startTime);
    expect(payload.loadUint(32)).toBe(rewards.endTime);
    payload.endParse();
  });

  it('carries no query_id inside the forward payload', () => {
    // op + start + end == 96 bits. staking_pool/main.fc:113-114 reads the
    // two timestamps straight after the op.
    expect(buildAddRewardsBody(rewards).refs[0]?.bits.length).toBe(96);
  });

  it('rejects an empty or inverted distribution window', () => {
    expect(() => buildAddRewardsBody({ ...rewards, endTime: rewards.startTime })).toThrow(
      ValidationError,
    );
    expect(() => buildAddRewardsBody({ ...rewards, endTime: rewards.startTime - 1 })).toThrow(
      ValidationError,
    );
    expect(() => buildAddRewardsBody({ ...rewards, endTime: 2 ** 32 })).toThrow(ValidationError);
  });
});

describe('buildClaimCommissionsBody', () => {
  it('is nothing but the header', () => {
    const s = buildClaimCommissionsBody(9n).beginParse();
    expect(s.loadUint(32)).toBe(OP.CLAIM_COMMISSIONS);
    expect(s.loadUintBig(64)).toBe(9n);
    s.endParse();
  });
});
