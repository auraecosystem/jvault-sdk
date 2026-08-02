/**
 * StakeWallet decoding, against a real ARNI-FARM 28-day position that has
 * BOTH a pending unstake request and a non-empty rewards dict — the two
 * dicts most implementations get wrong, in one capture.
 *
 * The uninited wallet is synthesized, because a StakeWallet that was
 * deployed and never credited is not something that survives on mainnet
 * long enough to capture: the deploy and the first credit are the same
 * message (staking_pool/main.fc:83-93). The synthesis is exact — it is
 * the 15-tuple `load_data` produces for the SHORT data cell the state
 * init actually carries (stake_wallet/storage.fc:42-50).
 */
import { Address, Dictionary, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { toBocBase64 } from '../core/boc.js';
import { MAX_COINS } from '../core/constants.js';
import { ProviderError } from '../core/errors.js';
import { isMatured, splitUnstakeRequests } from '../math/unstake.js';
import { projectPendingRewards } from '../math/rewards.js';
import { addrKey } from '../core/address.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider, fixtureCall } from '../../test/mock-provider.js';
import { readPoolStorage } from './pool.js';
import { readStakeWallet } from './stake-wallet.js';

const WALLET = 'EQAVBsxOzbVrhg62oLBbjwMz-YuIy_k7S8dpMG67oxlpuR5x';
const POOL = 'EQCf6BfYF6a_C8ErumBLMMZyVJ_SKQp_xYwTYs8ecK3ATA7n';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
const PERIOD_MINTER = 'EQCp27P5CnMd_q6DtZ0HkE5vKF5yB5l2mGWF4_VRfi4GAUvt';
const NEVER_DEPLOYED = 'EQAYf8F3AWnNRHrIwUEMH_ZJSjiecYgt_5QlL1bcCAx72w-6';
const SYNTHETIC = `0:${'22'.repeat(32)}`;

/** The wire shape of a `get_storage_data` capture. */
interface WireStack {
  stack: { type: string; value: unknown }[];
}

function patchedWallet(
  label: string,
  patch: (stack: WireStack['stack']) => WireStack['stack'],
): FixtureCall {
  const body = fixtureCall('stake-wallet/with-requests-and-rewards').response.body as WireStack;
  return {
    label,
    why: 'Synthesized from stake-wallet/with-requests-and-rewards.',
    request: { kind: 'runGetMethod', address: SYNTHETIC, method: 'get_storage_data', stack: [] },
    response: { status: 200, body: { ...body, stack: patch([...body.stack]) } },
  };
}

describe('readStakeWallet — a live position', () => {
  it('decodes all 15 slots, minter last', async () => {
    const provider = createMockProvider();
    const wallet = await readStakeWallet(provider, WALLET);
    expect(wallet).not.toBeNull();
    if (!wallet) return;

    expect(wallet.address).toBe(WALLET);
    expect(wallet.poolAddress).toBe(POOL);
    expect(wallet.ownerAddress).toBe(OWNER);
    expect(wallet.lockPeriodSeconds).toBe(2_419_200);
    expect(wallet.staked).toBe(8749n);
    expect(wallet.requestsCount).toBe(1);
    expect(wallet.totalRequested).toBe(1_435_605_908_700_000n);
    expect(wallet.unstakeCommissionBps).toBe(2800);
    expect(wallet.unstakeFeeNano).toBe(300_000_000n);
    expect(wallet.minDeposit).toBe(0n);
    expect(wallet.maxDeposit).toBe(MAX_COINS);
    expect(wallet.whitelist).toBeNull();
    // Slot 14, AFTER a cell — the shift that a pool-shaped decoder makes.
    expect(wallet.minterAddress).toBe(PERIOD_MINTER);
    expect(wallet.configured).toBe(true);
  });

  it('reads is_active from a -1, not a 1', async () => {
    const provider = createMockProvider();
    const wallet = await readStakeWallet(provider, WALLET);
    // The wire literally carries `-0x1`. Anything comparing against 1
    // would report this position as frozen and block every action on it.
    expect(wallet?.isActive).toBe(true);
  });

  it('decodes the unstake queue with its unlock instants', async () => {
    const provider = createMockProvider();
    const wallet = await readStakeWallet(provider, WALLET);
    expect(wallet?.unstakeRequests).toEqual([
      {
        requestedAt: 1_781_998_409,
        amount: 1_435_605_908_700_000n,
        unlocksAt: 1_781_998_409 + 2_419_200,
      },
    ]);
  });

  it('feeds math/unstake.ts directly', async () => {
    const provider = createMockProvider();
    const wallet = await readStakeWallet(provider, WALLET);
    expect(wallet).not.toBeNull();
    if (!wallet) return;

    const request = wallet.unstakeRequests[0];
    expect(request).toBeDefined();
    if (!request) return;

    // Maturity is INCLUSIVE of the unlock second (main.fc:223 uses
    // `udict_get_preveq?`), so the boundary is payable, not locked.
    expect(isMatured(request, wallet.lockPeriodSeconds, request.unlocksAt)).toBe(true);
    expect(isMatured(request, wallet.lockPeriodSeconds, request.unlocksAt - 1)).toBe(false);

    expect(
      splitUnstakeRequests({
        requests: wallet.unstakeRequests,
        totalRequested: wallet.totalRequested,
        lockPeriodSeconds: wallet.lockPeriodSeconds,
        nowSec: request.unlocksAt,
      }),
    ).toEqual({ matured: wallet.totalRequested, maturing: 0n });
  });

  it('decodes ten reward checkpoints keyed by pool jetton wallet', async () => {
    const provider = createMockProvider();
    const wallet = await readStakeWallet(provider, WALLET);
    expect(wallet?.rewards).toHaveLength(10);

    const checkpoint = wallet?.rewards.find(
      (entry) => entry.poolJettonWallet === 'EQBIrOy8tL8Cv4epnc8_pmuTfYXBrY89o4_Xk4LvJQi0AWTb',
    );
    expect(checkpoint).toEqual({
      poolJettonWallet: 'EQBIrOy8tL8Cv4epnc8_pmuTfYXBrY89o4_Xk4LvJQi0AWTb',
      // uint256, well past 2^53 and past 2^120 too.
      lastDistributed: 717_616_324_152_217_808_144_081_989_113_743_128n,
      unclaimed: 10_119_926_313_828n,
    });
  });

  it('joins to a pool\'s reward streams by wallet address', async () => {
    const provider = createMockProvider();
    const [wallet, pool] = await Promise.all([
      readStakeWallet(provider, WALLET),
      // A different pool, on purpose: the join must be by address and
      // must simply find nothing when the streams belong elsewhere.
      readPoolStorage(provider, 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68'),
    ]);
    expect(wallet).not.toBeNull();
    if (!wallet) return;

    const checkpoints = new Map(
      wallet.rewards.map((entry) => [
        addrKey(entry.poolJettonWallet),
        { lastDistributed: entry.lastDistributed, unclaimed: entry.unclaimed },
      ]),
    );
    const projected = projectPendingRewards({
      streams: pool.rewardStreams,
      checkpoints,
      tvlWithMultipliers: pool.tvlWithMultipliers,
      balance: wallet.staked,
      rewardMultiplierPerMille: 1000,
      nowSec: 1_785_600_000,
      keyOf: addrKey,
    });
    // One row per stream, including the ones this wallet has no
    // checkpoint for — "0 right now" and "not a reward of this pool" are
    // different answers.
    expect(projected).toHaveLength(pool.rewardStreams.length);
  });
});

describe('readStakeWallet — absent and uninited', () => {
  it('returns null for a wallet that was never deployed', async () => {
    const provider = createMockProvider();
    // exit_code -13 on an HTTP 200 — the normal "no position" answer.
    expect(await readStakeWallet(provider, NEVER_DEPLOYED)).toBeNull();
  });

  it('does not swallow anything but ContractNotDeployedError', async () => {
    const provider = createMockProvider({
      overrides: [patchedWallet('stake-wallet/short-tuple', (stack) => stack.slice(0, 14))],
    });
    await expect(readStakeWallet(provider, SYNTHETIC)).rejects.toThrow(ProviderError);
  });

  /**
   * The 15-tuple an uninited wallet returns.
   *
   * `slot9to12` is the whole point: `load_data` stops at `is_active`
   * when the data cell has no bits left (stake_wallet/storage.fc:42-50),
   * so `storage::unstake_commission` … `storage::max_deposit` are FunC
   * globals that were never assigned. `GETGLOB` on an unset index yields
   * **Null**, not zero, and `get_storage_data` pushes those Nulls
   * straight onto the returned stack — toncenter v3 then renders each of
   * them with its empty-list spelling.
   */
  function uninitedStack(slot9to12: () => WireStack['stack']): WireStack['stack'] {
    const addr = (value: string) => ({
      type: 'cell',
      value: toBocBase64(beginCell().storeAddress(Address.parse(value)).endCell()),
    });
    return [
      addr(POOL),
      addr(OWNER),
      { type: 'num', value: '0x24ea00' },
      { type: 'num', value: '0x0' },
      { type: 'list', value: [] },
      { type: 'list', value: [] },
      { type: 'num', value: '0x0' },
      { type: 'num', value: '0x0' },
      { type: 'num', value: '-0x1' },
      ...slot9to12(),
      { type: 'list', value: [] },
      addr(PERIOD_MINTER),
    ];
  }

  function expectUninited(wallet: Awaited<ReturnType<typeof readStakeWallet>>): void {
    expect(wallet).not.toBeNull();
    if (!wallet) return;

    expect(wallet.staked).toBe(0n);
    expect(wallet.rewards).toEqual([]);
    expect(wallet.unstakeRequests).toEqual([]);
    // Born active: the 19-bit tail's single set bit.
    expect(wallet.isActive).toBe(true);
    // Slots 9-13 mean "unset", not "free". `configured` is what stops a
    // caller quoting a 0% instant-unstake commission and a 0 Gram fee.
    expect(wallet.configured).toBe(false);
    expect(wallet.unstakeCommissionBps).toBe(0);
    expect(wallet.unstakeFeeNano).toBe(0n);
    expect(wallet.minDeposit).toBe(0n);
    expect(wallet.maxDeposit).toBe(0n);
    expect(wallet.whitelist).toBeNull();
  }

  it('decodes the short storage a fresh StakeWallet is deployed with', async () => {
    // What the chain ACTUALLY returns: four TVM Nulls where the four
    // int slots would be. Reading slot 9 as a strict uint throws
    // `Not a number` here and takes the whole position read with it.
    const provider = createMockProvider({
      overrides: [
        patchedWallet('stake-wallet/uninited', () =>
          uninitedStack(() => [
            { type: 'list', value: [] },
            { type: 'list', value: [] },
            { type: 'list', value: [] },
            { type: 'list', value: [] },
          ]),
        ),
      ],
    });

    expectUninited(await readStakeWallet(provider, SYNTHETIC));
  });

  it('reads the same state from an RPC that renders those Nulls as zeros', async () => {
    // Not a shape the chain produces, but an RPC is free to normalize a
    // Null int to 0 and one less branch in the caller is worth the test:
    // both spellings must land on `configured: false`.
    const provider = createMockProvider({
      overrides: [
        patchedWallet('stake-wallet/uninited-zeros', () =>
          uninitedStack(() => [
            { type: 'num', value: '0x0' },
            { type: 'num', value: '0x0' },
            { type: 'num', value: '0x0' },
            { type: 'num', value: '0x0' },
          ]),
        ),
      ],
    });

    expectUninited(await readStakeWallet(provider, SYNTHETIC));
  });

  it('refuses a stack that is null in some of slots 9-12 but not all', async () => {
    // `load_data` loads all five late fields or none of them
    // (stake_wallet/storage.fc:43-50), so a half-null tuple is not a
    // wallet state — it is a decoder or an RPC that has drifted, and
    // guessing which half is real would silently mis-price an unstake.
    const provider = createMockProvider({
      overrides: [
        patchedWallet('stake-wallet/half-null', () =>
          uninitedStack(() => [
            { type: 'num', value: '0xaf0' },
            { type: 'list', value: [] },
            { type: 'list', value: [] },
            { type: 'list', value: [] },
          ]),
        ),
      ],
    });

    await expect(readStakeWallet(provider, SYNTHETIC)).rejects.toThrow(ProviderError);
  });

  it('decodes a whitelist copy when the pool has one', async () => {
    const cell = beginCell()
      .storeDictDirect(
        (() => {
          const dict = Dictionary.empty(Dictionary.Keys.Address(), Dictionary.Values.Bool());
          dict.set(Address.parse(OWNER), false);
          return dict;
        })(),
      )
      .endCell();

    const provider = createMockProvider({
      overrides: [
        patchedWallet('stake-wallet/whitelisted', (stack) => {
          stack[13] = { type: 'cell', value: toBocBase64(cell) };
          return stack;
        }),
      ],
    });

    const wallet = await readStakeWallet(provider, SYNTHETIC);
    expect(wallet?.whitelist).toEqual(new Set([addrKey(OWNER)]));
  });
});
