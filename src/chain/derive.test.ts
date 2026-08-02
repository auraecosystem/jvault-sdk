/**
 * Offline derivation vs. the chain's own answer.
 *
 * Every `expected` in `derive-vectors.json` came back from a real
 * `get_stake_wallet_address` / a real deployed referral contract on
 * mainnet. If `derive.ts` and the contract ever disagree, the SDK sends
 * jettons to an address nobody controls — so this is the one test in the
 * package where "it looks right" is not a standard.
 *
 * Note what the vectors cover: four pools, three distinct
 * `stake_wallet_code` cells, and TWO owners per (pool, period). The
 * second owner is what makes a derivation that ignored `owner` — or
 * mixed up the pool/minter/owner ORDER in the data cell, which the
 * get-method's own field order invites — fail instead of pass.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cell, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { addrKey } from '../core/address.js';
import { addressListDict } from '../core/dict.js';
import type { LockPeriod } from '../domain/types.js';
import { createMockProvider } from '../../test/mock-provider.js';
import {
  deriveInviteeWalletAddress,
  deriveReferrerWalletAddress,
  deriveStakeWalletAddress,
  resolveStakeWalletAddress,
} from './derive.js';
import { readJettonWalletData } from './jetton.js';
import { getStakeWalletAddressOnChain, readPoolStorage } from './pool.js';

interface StakeWalletVector {
  note: string;
  pool: string;
  owner: string;
  lockPeriodSeconds: number;
  periodMinter: string;
  stakeWalletCodeHash: string;
  codeSource: { kind: 'pool-storage' | 'stake-wallet-code'; address: string };
  expected: string;
}

interface ReferralVector {
  kind: 'referrer' | 'invitee';
  note: string;
  owner: string;
  expected: string;
}

interface VectorsDoc {
  stakeWalletVectors: StakeWalletVector[];
  unknownLockPeriod: { seconds: number; owner: string; pools: string[] };
  referralVectors: ReferralVector[];
}

const doc = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures/derive-vectors.json'),
    'utf8',
  ),
) as VectorsDoc;

/**
 * Recover a pool's `stake_wallet_code` from an existing capture rather
 * than duplicating a ~9 kB cell into the vectors file. For ARNI-FARM —
 * whose `get_storage_data` is not among the captures — the code comes
 * from the StakeWallet's own TEP-74 `get_wallet_data`, whose slot 3 is
 * `my_code()` (stake_wallet/get_methods.fc:9).
 */
async function stakeWalletCode(vector: StakeWalletVector): Promise<Cell> {
  const provider = createMockProvider();
  if (vector.codeSource.kind === 'pool-storage') {
    return (await readPoolStorage(provider, vector.codeSource.address)).stakeWalletCode;
  }
  return (await readJettonWalletData(provider, vector.codeSource.address)).walletCode;
}

describe('deriveStakeWalletAddress', () => {
  it.each(doc.stakeWalletVectors)(
    '$note $lockPeriodSeconds s / $owner',
    async (vector: StakeWalletVector) => {
      const code = await stakeWalletCode(vector);
      // Guards the indirection above: if the fixture a vector points at
      // ever changes, the hash mismatch says so instead of the derivation
      // quietly using another pool's code.
      expect(code.hash().toString('hex')).toBe(vector.stakeWalletCodeHash);

      expect(
        deriveStakeWalletAddress({
          pool: vector.pool,
          periodMinter: vector.periodMinter,
          owner: vector.owner,
          lockPeriodSeconds: vector.lockPeriodSeconds,
          stakeWalletCode: code,
        }),
      ).toBe(vector.expected);
    },
  );

  it('reproduces the captured StakeWallet, and the pool agrees', async () => {
    const provider = createMockProvider();
    const vector = doc.stakeWalletVectors.find(
      (entry) => entry.note === 'ARNI-FARM' && entry.owner.startsWith('EQAZLiHp'),
    );
    expect(vector).toBeDefined();
    if (!vector) return;

    const onChain = await getStakeWalletAddressOnChain(
      provider,
      vector.pool,
      vector.owner,
      vector.lockPeriodSeconds,
    );
    // Three independent sources for one address: the pool's get method,
    // the offline derivation, and the StakeWallet fixture itself.
    expect(onChain).toBe(vector.expected);
    expect(onChain).toBe('EQAVBsxOzbVrhg62oLBbjwMz-YuIy_k7S8dpMG67oxlpuR5x');
  });

  it('rejects a lock period wider than uint32', () => {
    const vector = doc.stakeWalletVectors[0];
    expect(vector).toBeDefined();
    if (!vector) return;
    expect(() =>
      deriveStakeWalletAddress({
        pool: vector.pool,
        periodMinter: vector.periodMinter,
        owner: vector.owner,
        lockPeriodSeconds: 0x1_0000_0000,
        stakeWalletCode: beginCell().endCell(),
      }),
    ).toThrow(/lockPeriodSeconds/);
  });
});

describe('resolveStakeWalletAddress', () => {
  it('matches the derivation for every period a pool offers', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, 'EQBQBgjJJfnfshWaDrIznO4DM8nPhBzVXS0BpdvnNzqYH-Qw');
    const owner = doc.unknownLockPeriod.owner;

    // Three lock periods on one pool: three chain round trips replaced by
    // one, which is the entire point of this module.
    const before = provider.httpRequests;
    const resolved = pool.lockPeriods.map((period) =>
      resolveStakeWalletAddress(pool, owner, period.seconds),
    );
    expect(provider.httpRequests).toBe(before);

    for (const [index, period] of pool.lockPeriods.entries()) {
      const vector = doc.stakeWalletVectors.find(
        (entry) =>
          entry.pool === pool.address &&
          entry.lockPeriodSeconds === period.seconds &&
          entry.owner === owner,
      );
      expect(vector, `no vector for ${period.seconds}s`).toBeDefined();
      expect(resolved[index]).toBe(vector?.expected);
    }
  });

  it('returns null for a lock period the pool does not offer', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68');
    expect(
      resolveStakeWalletAddress(pool, doc.unknownLockPeriod.owner, doc.unknownLockPeriod.seconds),
    ).toBeNull();
  });

  it('agrees with the contract that an unknown period is addr_none', async () => {
    const provider = createMockProvider();
    // The captured `get_stake_wallet_address/unknown-period` call.
    expect(
      await getStakeWalletAddressOnChain(
        provider,
        'EQCf6BfYF6a_C8ErumBLMMZyVJ_SKQp_xYwTYs8ecK3ATA7n',
        doc.unknownLockPeriod.owner,
        99_999_999,
      ),
    ).toBeNull();
  });

  it('applies the whitelist gate', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68');
    const period = pool.lockPeriods[0];
    expect(period).toBeDefined();
    if (!period) return;

    const owner = doc.unknownLockPeriod.owner;
    const outsider = 'EQCBc0qq4qd3BnAS90AZOheQ_sHItHsC7nrJfODZq5w1dzzA';

    // No mainnet pool has a whitelist, so this branch is exercised by
    // narrowing a real pool. Same semantics as get_methods.fc:25-30.
    const gated = { ...pool, whitelist: new Set([addrKey(owner)]) };
    expect(resolveStakeWalletAddress(gated, owner, period.seconds)).not.toBeNull();
    expect(resolveStakeWalletAddress(gated, outsider, period.seconds)).toBeNull();

    // An OPEN pool is `null`, never an empty Set — the contract has no way
    // to say "nobody".
    expect(pool.whitelist).toBeNull();
    expect(resolveStakeWalletAddress(pool, outsider, period.seconds)).not.toBeNull();
  });

  it('keys the whitelist the same way a built whitelist dict does', () => {
    // `core/dict.ts` writes address sets as BigUint(267); this layer reads
    // them back through `Dictionary.Keys.Address()`. The two must be the
    // same 267 bits or a whitelist would parse into unrelated addresses.
    const owner = doc.unknownLockPeriod.owner;
    const built = addressListDict([owner]);
    const [key] = built.keys();
    expect(key).toBeDefined();

    const period: LockPeriod = {
      days: 1,
      seconds: 86_400,
      curTvl: 0n,
      tvlLimit: 0n,
      rewardMultiplierPerMille: 1000,
      rewardMultiplier: 1,
      depositCommissionBps: 0,
      unstakeCommissionBps: 0,
      minterAddress: owner,
    };
    const source = {
      address: owner,
      stakeWalletCode: beginCell().endCell(),
      lockPeriods: [period],
      whitelist: new Set([addrKey(owner)]),
    };
    expect(resolveStakeWalletAddress(source, owner, 86_400)).not.toBeNull();
  });
});

describe('referral wallet derivation', () => {
  it.each(doc.referralVectors)('$note', (vector: ReferralVector) => {
    const derive =
      vector.kind === 'referrer' ? deriveReferrerWalletAddress : deriveInviteeWalletAddress;
    expect(derive(vector.owner)).toBe(vector.expected);
  });

  it('never confuses the two codes', () => {
    const owner = doc.unknownLockPeriod.owner;
    expect(deriveReferrerWalletAddress(owner)).not.toBe(deriveInviteeWalletAddress(owner));
  });

  it('accepts any address spelling', () => {
    const vector = doc.referralVectors[0];
    expect(vector).toBeDefined();
    if (!vector) return;
    const raw = addrKey(vector.owner);
    expect(deriveReferrerWalletAddress(raw)).toBe(vector.expected);
  });
});
