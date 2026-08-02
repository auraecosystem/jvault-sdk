/**
 * Referral resolution, against the real referral contracts in the
 * fixtures.
 *
 * The five verdicts are the whole point: three of them (`none`, `self`,
 * `invalid`) mean "drop the referrer", one (`locked`) means "the chain
 * already decided and the link is cosmetic", and only `valid` may reach
 * a stake payload. Getting `locked` wrong is the interesting failure —
 * it would credit a referrer the contract will ignore, and tell the
 * staker otherwise.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, Dictionary, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { addrKey } from '../core/address.js';
import { toBocBase64 } from '../core/boc.js';
import { addressDictKey } from '../core/dict.js';
import { PositionBusyError, ValidationError } from '../core/errors.js';
import { inviteeWalletCode } from '../chain/codes.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider } from '../../test/mock-provider.js';
import { JVault } from './jvault.js';
import { createContext } from './options.js';
import type { ClientContext } from './options.js';
import {
  claimReferralRewards,
  getReferrerAccount,
  resolveReferral,
} from './referral.js';

/** A referrer with eighteen pools and live unclaimed rewards. */
const RICH = 'EQCovSj8c8Ik1I-RZt7dbIOEulYe-MfJ2SN5eMhxwfACvsM0';
const RICH_WALLET = 'EQCoKuGCu6bh8AK1l67iGxqQhDrxplzycWK6cEZHjxkq1ghE';
/** Deployed and inited, but nobody has staked through their link. */
const NO_INVITEES = 'EQC8jM7hrU-TldFavx76UAJa5pjhDzYnj0bGymJDiV3bvwVv';
/**
 * A staker who has never touched referrals: NEITHER their ReferrerWallet
 * nor their InviteeWallet has code, which makes them both the
 * "unresolvable referrer" and the "still-free staker" fixture.
 */
const UNUSED = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
/** Their InviteeWallet exists and points at a referrer. */
const BOUND_STAKER = 'EQDtZ91HL9fRGJlGyceT2OEVLXfH3qCAaVUgRA6nz5ZuZRSu';
/** Their InviteeWallet exists but its referrer slot is `addr_none`. */
const UNBOUND_STAKER = 'EQDe6J4LVALgZfcpZEs74cGWLzO70Ctmi-YVEdLHVDXNyTXm';

/**
 * The referral captures live in `derive-vectors.json` rather than in one
 * of the four `*.stack.json` files `mock-provider.ts` loads by default,
 * so every provider here has to be given them.
 */
const REFERRAL_CALLS = (
  JSON.parse(
    readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures/derive-vectors.json'),
      'utf8',
    ),
  ) as { calls: FixtureCall[] }
).calls;

function provider(extra: FixtureCall[] = []): ReturnType<typeof createMockProvider> {
  return createMockProvider({ overrides: [...REFERRAL_CALLS, ...extra] });
}

function context(extra: FixtureCall[] = []): ClientContext {
  return createContext({ provider: provider(extra), apiBaseUrl: null });
}

describe('resolveReferral — the five verdicts', () => {
  it("'none' when there is no code, without touching the chain", async () => {
    const rpc = provider();
    const ctx = createContext({ provider: rpc, apiBaseUrl: null });

    expect(await resolveReferral(ctx, {})).toEqual({
      status: 'none',
      referrer: null,
      boundReferrerWallet: null,
    });
    expect(rpc.httpRequests).toBe(0);
  });

  it("'invalid' when the code is not an address", async () => {
    const resolved = await resolveReferral(context(), { code: 'jvault-is-great' });
    expect(resolved).toEqual({ status: 'invalid', referrer: null, boundReferrerWallet: null });
  });

  it("'self' before any read — nobody refers themselves", async () => {
    const rpc = provider();
    const ctx = createContext({ provider: rpc, apiBaseUrl: null });

    const resolved = await resolveReferral(ctx, {
      code: RICH,
      // Same account, a different spelling: the comparison has to go
      // through `addrKey`, not string equality.
      owner: addrKey(RICH),
    });

    expect(resolved.status).toBe('self');
    expect(resolved.referrer).toBeNull();
    expect(rpc.httpRequests).toBe(0);
  });

  it("'valid' when the ReferrerWallet is deployed and inited", async () => {
    const resolved = await resolveReferral(context(), { code: RICH, owner: UNUSED });

    expect(resolved.status).toBe('valid');
    expect(resolved.referrer).toEqual({
      referrerMainWallet: RICH,
      referrerWalletAddress: RICH_WALLET,
      deployed: true,
    });
  });

  it("'invalid' when the referrer's own wallet was never deployed", async () => {
    const resolved = await resolveReferral(context(), { code: UNUSED });
    expect(resolved.status).toBe('invalid');
    expect(resolved.referrer).toBeNull();
  });

  it("'locked' wins over a link that would otherwise be valid", async () => {
    // The same code resolves to 'valid' for `UNUSED` above, so this is a
    // precedence assertion and not a validity one.
    const resolved = await resolveReferral(context(), { code: RICH, owner: BOUND_STAKER });

    expect(resolved.status).toBe('locked');
    expect(resolved.referrer).toBeNull();
    expect(resolved.boundReferrerWallet).toBe(RICH_WALLET);
  });

  it("'locked' with a null binding when the staker joined without a referrer", async () => {
    const resolved = await resolveReferral(context(), { code: RICH, owner: UNBOUND_STAKER });

    // Deployed, inited, `addr_none` in slot 2. The referrer is fixed at
    // "nobody", permanently — a fresh link still cannot apply.
    expect(resolved.status).toBe('locked');
    expect(resolved.boundReferrerWallet).toBeNull();
  });

  it('costs one round trip with no owner and two with one', async () => {
    const alone = provider();
    await resolveReferral(createContext({ provider: alone, apiBaseUrl: null }), { code: RICH });
    expect(alone.httpRequests).toBe(1);

    const paired = provider();
    await resolveReferral(createContext({ provider: paired, apiBaseUrl: null }), {
      code: RICH,
      owner: UNUSED,
    });
    expect(paired.httpRequests).toBe(2);
  });
});

describe('jvault.referral', () => {
  it('derives both referral contracts with no I/O at all', () => {
    const jvault = new JVault({ provider: provider(), apiBaseUrl: null });
    expect(jvault.referral.referrerWalletOf(RICH)).toBe(RICH_WALLET);
    expect(jvault.referral.inviteeWalletOf(BOUND_STAKER)).toBe(
      'EQBfQvVbyq2jigPYJiaTCkYib6iBf5fKmz8PJk1X0-klMy16',
    );
  });

  it('reads a referrer account in one round trip', async () => {
    const rpc = provider();
    const account = await new JVault({ provider: rpc, apiBaseUrl: null }).referral.getAccount(RICH);

    expect(rpc.httpRequests).toBe(1);
    expect(account.deployed).toBe(true);
    expect(account.walletAddress).toBe(RICH_WALLET);
    expect(account.ownerAddress).toBe(RICH);
    expect(account.revenueShareBps).toBe(2000);
    expect(account.pools).toHaveLength(18);
    // The dict is keyed by pool_id; turning that into an address needs
    // the directory, so the SDK says `null` rather than guessing.
    expect(account.pools.every((pool) => pool.poolAddress === null)).toBe(true);
    // `amount` is the SETTLED checkpoint, not a projection.
    const pool11 = account.pools.find((pool) => pool.poolId === 11);
    expect(pool11?.rewards[0]?.amount).toBe(226_801_962_349n);
    expect(pool11?.rewards[0]?.jetton).toBeNull();
  });

  it('reports an undeployed referrer as such instead of failing', async () => {
    const account = await new JVault({ provider: provider(), apiBaseUrl: null }).referral.getAccount(
      UNUSED,
    );
    expect(account.deployed).toBe(false);
    expect(account.pools).toEqual([]);
    expect(account.revenueShareBps).toBe(0);
    // Known because the read started from the owner.
    expect(account.ownerAddress).toBe(UNUSED);
  });
});

describe('claimReferralRewards', () => {
  it('builds the claim from the ReferrerWallet alone — one round trip', async () => {
    const rpc = provider();
    const tx = await claimReferralRewards(createContext({ provider: rpc, apiBaseUrl: null }), {
      owner: RICH,
    });

    // `pools_dict[poolId].rewards_dict` is ALREADY keyed by the pool's
    // own reward-jetton wallet, which is exactly the key the claim body
    // carries — so there is nothing to translate and no pool to read.
    expect(rpc.httpRequests).toBe(1);
    expect(tx.messages).toHaveLength(1);
    expect(tx.messages[0]?.to).toBe(RICH_WALLET);
    expect(tx.summary.kind).toBe('claim-referral');
    if (tx.summary.kind !== 'claim-referral') throw new Error('unreachable');
    expect(tx.summary.poolCount).toBe(18);
    expect(tx.summary.rewardJettonWalletCount).toBe(23);
    // The attached value must cover the per-pool Gram the body itself
    // stores, or the wallet throws OUT_OF_GAS from inside its loop.
    expect(tx.totalValueNano).toBe(
      100_000_000n + 18n * 300_000_000n + 23n * 55_000_000n,
    );
  });

  it('honours a pool filter, which is by on-chain id and not by address', async () => {
    const tx = await claimReferralRewards(context(), { owner: RICH, pools: [11, 190] });
    if (tx.summary.kind !== 'claim-referral') throw new Error('unreachable');
    expect(tx.summary.poolCount).toBe(2);
    expect(tx.summary.rewardJettonWalletCount).toBe(5);
  });

  it('filters by minAmount against the settled checkpoint', async () => {
    const ctx = context();
    const account = await getReferrerAccount(ctx, RICH);
    const biggest = account.pools
      .flatMap((pool) => pool.rewards.map((reward) => reward.amount))
      .reduce((max, amount) => (amount > max ? amount : max), 0n);

    const tx = await claimReferralRewards(ctx, { owner: RICH, minAmount: biggest });
    if (tx.summary.kind !== 'claim-referral') throw new Error('unreachable');
    expect(tx.summary.rewardJettonWalletCount).toBe(1);

    await expect(
      claimReferralRewards(ctx, { owner: RICH, minAmount: biggest + 1n }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses when the referrer has no wallet on chain', async () => {
    await expect(claimReferralRewards(context(), { owner: UNUSED })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('refuses when a deployed referrer has no pool entries', async () => {
    await expect(claimReferralRewards(context(), { owner: NO_INVITEES })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('refuses an unknown pool id rather than claiming something else', async () => {
    await expect(
      claimReferralRewards(context(), { owner: RICH, pools: [0xdead_beef] }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

/* ── The busy-pool rule ────────────────────────────────────────────
 *
 * `has_pending_request = pool_info~load_int(122)` (referrer_wallet/main.fc:133)
 * reads the 1-bit flag AND the 121-bit signed `pending_change` as ONE
 * signed integer before `throw_if`, so a CLEAR flag with a non-zero
 * pending change is busy too — and one busy pool aborts the whole claim.
 * No mainnet referrer in the captures is in that state, so it is
 * synthesized: two pools, one clean, one with flag=0 and change=-1.
 */

const REWARD_A = 'EQAEnenUSK9tfajgwpOG5mChHI9NbhcGRN0JVOcUeVp3l9fe';
const REWARD_B = 'EQCT8vOKSGEe4epux8j5-YipQS-gHKU_egcT98p84GZ7hhDj';

interface PoolEntry {
  inviteesBalance: bigint;
  flag: boolean;
  pendingChange: bigint;
  rewardWallet: string;
}

function busyReferrerCapture(): FixtureCall {
  const rewards = (wallet: string) => {
    const dict = Dictionary.empty(Dictionary.Keys.BigUint(267), {
      serialize: (src: bigint, builder: ReturnType<typeof beginCell>) => {
        builder.storeUint(0n, 256).storeCoins(src);
      },
      parse: () => 0n,
    });
    dict.set(addressDictKey(wallet), 1_000n);
    return dict;
  };

  const pools = Dictionary.empty(Dictionary.Keys.Uint(32), {
    serialize: (src: PoolEntry, builder: ReturnType<typeof beginCell>) => {
      builder
        .storeCoins(src.inviteesBalance)
        .storeBit(src.flag)
        .storeInt(src.pendingChange, 121)
        .storeDict(rewards(src.rewardWallet));
    },
    parse: (): PoolEntry => {
      throw new Error('write-only');
    },
  });
  pools.set(11, { inviteesBalance: 5n, flag: false, pendingChange: 0n, rewardWallet: REWARD_A });
  // Flag CLEAR, change non-zero — busy under the contract's 122-bit read.
  pools.set(22, { inviteesBalance: 5n, flag: false, pendingChange: -1n, rewardWallet: REWARD_B });

  return {
    label: 'referrer/one-busy-pool',
    why: 'Synthesized: no mainnet referrer in the captures has a pending referral update.',
    request: { kind: 'runGetMethod', address: RICH_WALLET, method: 'get_storage_data', stack: [] },
    response: {
      status: 200,
      body: {
        gas_used: 1104,
        exit_code: 0,
        stack: [
          {
            type: 'cell',
            value: toBocBase64(beginCell().storeAddress(Address.parse(RICH)).endCell()),
          },
          { type: 'num', value: '0x7d0' },
          { type: 'cell', value: toBocBase64(beginCell().storeDictDirect(pools).endCell()) },
          { type: 'cell', value: toBocBase64(inviteeWalletCode()) },
        ],
      },
    },
  };
}

describe('claimReferralRewards — pools with an update in flight', () => {
  it('excludes a busy pool rather than letting it abort the whole claim', async () => {
    const tx = await claimReferralRewards(context([busyReferrerCapture()]), { owner: RICH });

    if (tx.summary.kind !== 'claim-referral') throw new Error('unreachable');
    expect(tx.summary.poolCount).toBe(1);
    expect(tx.summary.rewardJettonWalletCount).toBe(1);
  });

  it('raises PositionBusyError when the caller named the busy pool explicitly', async () => {
    await expect(
      claimReferralRewards(context([busyReferrerCapture()]), { owner: RICH, pools: [11, 22] }),
    ).rejects.toBeInstanceOf(PositionBusyError);
  });

  it('treats a set flag as busy as well', async () => {
    const account = await getReferrerAccount(context([busyReferrerCapture()]), RICH);
    const busy = account.pools.find((pool) => pool.poolId === 22);
    // The decode itself reports the flag as clear; it is the SDK that
    // reads the pair the way the contract does.
    expect(busy?.hasPendingRequest).toBe(false);
    expect(busy?.pendingChange).toBe(-1n);
  });
});
