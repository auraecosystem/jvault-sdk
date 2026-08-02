import { describe, expect, it } from 'vitest';
import { Dictionary } from '@ton/core';
import type { DictionaryValue, Slice } from '@ton/core';
import { GAS_CLAIM_REFERRER_REWARDS, GAS_SEND_JETTON, OP } from '../core/constants.js';
import { addressDictKey } from '../core/dict.js';
import { ValidationError } from '../core/errors.js';
import { buildClaimRefRewardsBody } from './referral.js';
import type { ReferralClaimEntry } from './referral.js';

const FLAG: DictionaryValue<boolean> = {
  serialize: (src, builder) => {
    builder.storeBit(src);
  },
  parse: (slice) => slice.loadBit(),
};

/** Read side of `CLAIM_ENTRY_VALUE`, which is write-only in the builder. */
const ENTRY_VALUE: DictionaryValue<{ coins: bigint; wallets: bigint[] }> = {
  serialize: () => {
    throw new Error('read-only');
  },
  parse: (slice: Slice) => ({
    coins: slice.loadCoins(),
    wallets: [...slice.loadDict(Dictionary.Keys.BigUint(267), FLAG).keys()],
  }),
};

const WALLET_A = 'EQCgSL36rB9Rrq4sEQDPXxwdHTFq1OATpAMPfi3ypK3mjUDm';
const WALLET_B = 'EQAphZFHAEY5spxJ9zIrYIX9uMvRGBwLyOaW_NqL_zeMy_d8';
const WALLET_C = 'EQBHNDC01MHD4U-3FIHktw6QISBkXgGpjQkFoOhkgVpeldQ5';

const ENTRIES: ReferralClaimEntry[] = [
  { poolId: 77, poolJettonWallets: [WALLET_C] },
  { poolId: 5, poolJettonWallets: [WALLET_A, WALLET_B] },
  { poolId: 42, poolJettonWallets: [WALLET_A] },
];

function parse(entries: ReferralClaimEntry[]) {
  const s = buildClaimRefRewardsBody(entries, 9n).beginParse();
  const op = s.loadUint(32);
  const queryId = s.loadUintBig(64);
  const pools = s.loadDict(Dictionary.Keys.Uint(32), ENTRY_VALUE);
  s.endParse();
  return { op, queryId, pools };
}

describe('buildClaimRefRewardsBody', () => {
  it('reuses the StakeWallet claim opcode — the recipient disambiguates', () => {
    const { op, queryId } = parse(ENTRIES);
    expect(op).toBe(OP.CLAIM_REWARDS);
    expect(queryId).toBe(9n);
  });

  it('serializes pool ids ascending however they were passed', () => {
    expect([...parse(ENTRIES).pools.keys()]).toEqual([5, 42, 77]);
    expect(
      buildClaimRefRewardsBody(ENTRIES, 9n).equals(
        buildClaimRefRewardsBody([...ENTRIES].reverse(), 9n),
      ),
    ).toBe(true);
  });

  it("stores per-pool Gram sized to that pool's wallet count", () => {
    const { pools } = parse(ENTRIES);
    expect(pools.get(5)?.coins).toBe(GAS_CLAIM_REFERRER_REWARDS + GAS_SEND_JETTON * 2n);
    expect(pools.get(42)?.coins).toBe(GAS_CLAIM_REFERRER_REWARDS + GAS_SEND_JETTON);
  });

  it('keys each pool wallet list the same way as a StakeWallet claim', () => {
    expect(parse(ENTRIES).pools.get(5)?.wallets).toEqual(
      [WALLET_A, WALLET_B].map(addressDictKey).sort((a, b) => (a < b ? -1 : 1)),
    );
  });

  it('refuses an empty claim and a pool with no wallets selected', () => {
    expect(() => buildClaimRefRewardsBody([], 9n)).toThrow(ValidationError);
    expect(() => buildClaimRefRewardsBody([{ poolId: 1, poolJettonWallets: [] }], 9n)).toThrow(
      ValidationError,
    );
  });
});
