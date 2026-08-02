/**
 * ReferrerWallet decoding.
 *
 * Three real mainnet referrers cover the shapes that matter: one with
 * eighteen pools and live unclaimed rewards, one small, and one whose
 * `pools_dict` is NULL because nobody has staked through their link yet —
 * that last one is deployed and must NOT be mistaken for uninited.
 *
 * The uninited-but-deployed shape `(owner, 0, null, null)` is synthesized:
 * it is the branch at referrer_wallet/get_methods.fc:6, and it is exactly
 * where `staking-v2/src/wrappers/ReferrerWallet.ts:128` throws.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, Dictionary, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { toBocBase64 } from '../core/boc.js';
import { ProviderError } from '../core/errors.js';
import { projectReferralPendingReward } from '../math/rewards.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider } from '../../test/mock-provider.js';
import { inviteeWalletCode } from './codes.js';
import { deriveReferrerWalletAddress } from './derive.js';
import { readReferrerWallet, readReferrerWalletByOwner } from './referrer-wallet.js';

const RICH = 'EQCoKuGCu6bh8AK1l67iGxqQhDrxplzycWK6cEZHjxkq1ghE';
const RICH_OWNER = 'EQCovSj8c8Ik1I-RZt7dbIOEulYe-MfJ2SN5eMhxwfACvsM0';
const NO_INVITEES = 'EQDjTbjXACnnQEqvg9wNJCV1ofbowFG4t5ux7FZDsEHaYlHt';
const NO_INVITEES_OWNER = 'EQC8jM7hrU-TldFavx76UAJa5pjhDzYnj0bGymJDiV3bvwVv';
/** A staker who has never touched referrals — their wallet has no code. */
const UNUSED_OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
const SYNTHETIC = `0:${'33'.repeat(32)}`;

const overrides = (
  JSON.parse(
    readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures/derive-vectors.json'),
      'utf8',
    ),
  ) as { calls: FixtureCall[] }
).calls;

const addressSlot = (value: string) => ({
  type: 'cell',
  value: toBocBase64(beginCell().storeAddress(Address.parse(value)).endCell()),
});

function synthetic(label: string, why: string, stack: unknown[]): FixtureCall {
  return {
    label,
    why,
    request: { kind: 'runGetMethod', address: SYNTHETIC, method: 'get_storage_data', stack: [] },
    response: { status: 200, body: { gas_used: 1104, exit_code: 0, stack } },
  };
}

describe('readReferrerWallet — deployed', () => {
  it('decodes a referrer with eighteen pools', async () => {
    const provider = createMockProvider({ overrides });
    const referrer = await readReferrerWallet(provider, RICH);

    expect(referrer.deployed).toBe(true);
    expect(referrer.ownerAddress).toBe(RICH_OWNER);
    expect(referrer.revenueShareBps).toBe(2000);
    expect(referrer.inviteeWalletCode?.hash().toString('hex')).toBe(
      inviteeWalletCode().hash().toString('hex'),
    );
    expect(referrer.pools).toHaveLength(18);
    // Ascending by pool id, which is a uint32 dict KEY and not an address.
    expect(referrer.pools.map((pool) => pool.poolId).slice(0, 5)).toEqual([1, 2, 11, 22, 23]);
  });

  it('decodes one pool entry, rewards included', async () => {
    const provider = createMockProvider({ overrides });
    const referrer = await readReferrerWallet(provider, RICH);

    const pool11 = referrer.pools.find((pool) => pool.poolId === 11);
    expect(pool11).toBeDefined();
    if (!pool11) return;

    expect(pool11.hasPendingRequest).toBe(false);
    expect(pool11.pendingChange).toBe(0n);
    expect(pool11.rewards).toHaveLength(3);
    expect(pool11.rewards[0]).toEqual({
      poolJettonWallet: 'EQAEnenUSK9tfajgwpOG5mChHI9NbhcGRN0JVOcUeVp3l9fe',
      lastDistributed: 16_158_019_414_821_945_744_382_291_755_308_941_312n,
      unclaimed: 226_801_962_349n,
    });

    const pool51 = referrer.pools.find((pool) => pool.poolId === 51);
    // `invitees_balance` is already scaled by revenueShareBps on-chain.
    expect(pool51?.inviteesBalance).toBe(4_763_784_400_000n);
  });

  it('feeds the referral reward projection', async () => {
    const provider = createMockProvider({ overrides });
    const referrer = await readReferrerWallet(provider, RICH);
    const pool = referrer.pools.find((entry) => entry.poolId === 11);
    const checkpoint = pool?.rewards[0];
    expect(checkpoint).toBeDefined();
    if (!checkpoint || !pool) return;

    // With the accumulator unchanged, the projection is exactly what is
    // already settled — a referrer earns at a flat 1.0x.
    expect(
      projectReferralPendingReward({
        poolDistributed: checkpoint.lastDistributed,
        userLastDistributed: checkpoint.lastDistributed,
        userUnclaimed: checkpoint.unclaimed,
        inviteesBalance: pool.inviteesBalance,
      }),
    ).toBe(checkpoint.unclaimed);
  });

  it('treats a null pools_dict as deployed-with-no-invitees', async () => {
    const provider = createMockProvider({ overrides });
    const referrer = await readReferrerWallet(provider, NO_INVITEES);

    // The discriminator is the invitee CODE, not the pools dict: this
    // contract is live and can be linked to, it just has no invitees.
    expect(referrer.deployed).toBe(true);
    expect(referrer.ownerAddress).toBe(NO_INVITEES_OWNER);
    expect(referrer.revenueShareBps).toBe(1000);
    expect(referrer.pools).toEqual([]);
  });

  it('resolves by owner through the offline derivation', async () => {
    const provider = createMockProvider({ overrides });
    expect(deriveReferrerWalletAddress(RICH_OWNER)).toBe(RICH);
    const referrer = await readReferrerWalletByOwner(provider, RICH_OWNER);
    expect(referrer.address).toBe(RICH);
    expect(referrer.deployed).toBe(true);
  });
});

describe('readReferrerWallet — not usable', () => {
  it('reports a wallet with no code as not deployed, keeping the owner', async () => {
    const provider = createMockProvider({ overrides });
    const referrer = await readReferrerWalletByOwner(provider, UNUSED_OWNER);

    expect(referrer.deployed).toBe(false);
    expect(referrer.address).toBe(deriveReferrerWalletAddress(UNUSED_OWNER));
    // Known because the read started from the owner.
    expect(referrer.ownerAddress).toBe(UNUSED_OWNER);
    expect(referrer.revenueShareBps).toBe(0);
    expect(referrer.pools).toEqual([]);
    expect(referrer.inviteeWalletCode).toBeNull();
  });

  it('leaves the owner null when only the contract address was known', async () => {
    const provider = createMockProvider({ overrides });
    const referrer = await readReferrerWallet(
      provider,
      deriveReferrerWalletAddress(UNUSED_OWNER),
    );
    expect(referrer.deployed).toBe(false);
    // The address is a hash; it does not reveal its owner, and guessing
    // one would be worse than saying so.
    expect(referrer.ownerAddress).toBeNull();
  });

  it('survives the uninited (owner, 0, null, null) shape', async () => {
    const provider = createMockProvider({
      overrides: [
        synthetic(
          'referrer/uninited',
          'referrer_wallet/get_methods.fc:6 — deployed, never inited. `readCell()` on slot 3 throws here, ' +
            'which is the defect in staking-v2/src/wrappers/ReferrerWallet.ts:128.',
          [
            addressSlot(RICH_OWNER),
            { type: 'num', value: '0x0' },
            { type: 'list', value: [] },
            { type: 'list', value: [] },
          ],
        ),
      ],
    });

    const referrer = await readReferrerWallet(provider, SYNTHETIC);
    expect(referrer.deployed).toBe(false);
    // The contract DOES return the owner in this branch, so it is known
    // even though nothing else is.
    expect(referrer.ownerAddress).toBe(RICH_OWNER);
    expect(referrer.revenueShareBps).toBe(0);
    expect(referrer.pools).toEqual([]);
  });

  it('reads pending_change as a SIGNED int121', async () => {
    // An invitee unstaking produces a negative delta. Read as a uint,
    // −1 becomes 2^121−1 and the referrer's balance projection explodes.
    const value = Dictionary.empty(Dictionary.Keys.Uint(32), {
      serialize: (src: bigint, builder) => {
        builder.storeCoins(1_000n).storeBit(true).storeInt(src, 121).storeDict(null);
      },
      parse: () => 0n,
    });
    value.set(7, -12_345n);

    const provider = createMockProvider({
      overrides: [
        synthetic('referrer/negative-pending-change', 'No mainnet referrer currently holds one.', [
          addressSlot(RICH_OWNER),
          { type: 'num', value: '0x3e8' },
          {
            type: 'cell',
            value: toBocBase64(beginCell().storeDictDirect(value).endCell()),
          },
          { type: 'cell', value: toBocBase64(inviteeWalletCode()) },
        ]),
      ],
    });

    const referrer = await readReferrerWallet(provider, SYNTHETIC);
    expect(referrer.deployed).toBe(true);
    expect(referrer.pools).toEqual([
      {
        poolId: 7,
        inviteesBalance: 1_000n,
        hasPendingRequest: true,
        pendingChange: -12_345n,
        rewards: [],
      },
    ]);
  });

  it('rejects a wrong-length tuple', async () => {
    const provider = createMockProvider({
      overrides: [
        synthetic('referrer/short-tuple', 'Arity guard.', [
          addressSlot(RICH_OWNER),
          { type: 'num', value: '0x0' },
        ]),
      ],
    });
    await expect(readReferrerWallet(provider, SYNTHETIC)).rejects.toThrow(ProviderError);
  });
});
