/**
 * Pool decoding, against three real mainnet pools.
 *
 * The three were captured because between them they cover every shape the
 * 19-tuple takes: a multi-jetton pool with one EMPTY inner deposits dict,
 * a single-jetton pool with seven deposits under one key, and a pool that
 * was deployed but never inited. The two conditions mainnet cannot supply
 * — a whitelist, and a malformed tuple — are synthesized by editing a
 * real capture, so everything except the one slot under test stays real.
 */
import { beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { addrKey } from '../core/address.js';
import { toBocBase64 } from '../core/boc.js';
import { MAX_COINS } from '../core/constants.js';
import { addressListDict } from '../core/dict.js';
import { ContractNotDeployedError, GetMethodError, ProviderError } from '../core/errors.js';
import { projectStreamDistributed } from '../math/rewards.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider, fixtureCall } from '../../test/mock-provider.js';
import { readPoolStorage } from './pool.js';

const MULTI_STREAM = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const SINGLE_JETTON = 'EQDaC-uD4Q0GkTnG9lXqPb5HKgyUhlzcQVJOHJDnDyVNUdik';
const UNINITED = 'EQBQBgjJJfnfshWaDrIznO4DM8nPhBzVXS0BpdvnNzqYH-Qw';
const NEVER_DEPLOYED = 'EQAYf8F3AWnNRHrIwUEMH_ZJSjiecYgt_5QlL1bcCAx72w-6';
const SYNTHETIC = `0:${'11'.repeat(32)}`;

interface WireStack {
  stack: { type: string; value: unknown }[];
}

/** A copy of a captured pool response with one slot replaced. */
function patchedPool(label: string, patch: (stack: WireStack['stack']) => WireStack['stack']): FixtureCall {
  const base = fixtureCall('pool/multi-stream');
  const body = base.response.body as WireStack;
  return {
    label,
    why: 'Synthesized from pool/multi-stream; every slot but the patched one is real mainnet data.',
    request: {
      kind: 'runGetMethod',
      address: SYNTHETIC,
      method: 'get_storage_data',
      stack: [],
    },
    response: { status: 200, body: { ...body, stack: patch([...body.stack]) } },
  };
}

describe('readPoolStorage — multi-stream pool (ARNI_STONFI)', () => {
  it('decodes all 19 slots', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, MULTI_STREAM);

    expect(pool.address).toBe(MULTI_STREAM);
    expect(pool.inited).toBe(true);
    expect(pool.poolId).toBe(239);
    expect(pool.adminAddress).toBe('EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I');
    expect(pool.creatorAddress).toBe('EQCBc0qq4qd3BnAS90AZOheQ_sHItHsC7nrJfODZq5w1dzzA');
    // Slot 4 is the CELL between the two address blocks — read it as an
    // address and every later slot shifts by one.
    expect(pool.stakeWalletCode.hash().toString('hex')).toBe(
      'f231cc88209d3cf705296824e27ffa853edea477e8f6524878df333f24ee06a0',
    );
    expect(pool.lockWalletAddress).toBe('EQCqsmxllL1urwkWL0ond4SxNX7ZXd7fbScwo-txc6BRXPDg');
    expect(pool.tvl).toBe(50_162_868_544_000n);
    expect(pool.tvlWithMultipliers).toBe(50_162_868_544_000n);
    expect(pool.minDeposit).toBe(500_000_000_000n);
    expect(pool.maxDeposit).toBe(50_000_000_000_000n);
    expect(pool.rewardJettonsCount).toBe(7);
    expect(pool.rewardsDepositsCount).toBe(6);
    expect(pool.whitelist).toBeNull();
    // nanoGram, unlike every other Coins slot on this tuple.
    expect(pool.unstakeFeeNano).toBe(300_000_000n);
    expect(pool.collectedCommissions).toBe(38_247_130_000n);
    expect(pool.rewardsCommissionBps).toBe(200);
    expect(pool.version).toBe(15);
  });

  it('costs exactly one round trip', async () => {
    const provider = createMockProvider();
    await readPoolStorage(provider, MULTI_STREAM);
    expect(provider.httpRequests).toBe(1);
    expect(provider.getMethodCalls).toEqual({ get_storage_data: 1 });
  });

  it('keys reward streams by the pool jetton WALLET, with uint256 accumulators', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, MULTI_STREAM);

    expect(pool.rewardStreams).toHaveLength(7);
    expect(pool.rewardStreams.map((stream) => stream.poolJettonWallet)).toContain(
      'EQAHinuNBJwbJ-tOI6eMpwV75omh_K-LgpuANRT0ubLTAqBf',
    );
    // Ascending by the 267-bit key, which is the order the contract's own
    // `dict_get_min?`/`dict_get_next?` walk uses (functions.fc:55, :85).
    const keys = pool.rewardStreams.map((stream) => addrKey(stream.poolJettonWallet));
    expect(keys).toEqual([...keys].sort());
    const first = pool.rewardStreams[0];
    expect(first).toBeDefined();
    if (!first) return;
    // 2^120 < this < 2^129 — a `Coins` read would have thrown, a Number
    // would have silently rounded.
    expect(first.distributedRewards).toBe(638_281_964_719_856_027_542_214_140_946_419_744_242n);
    expect(first.jetton).toBeNull();
    expect(first.originalStartTime).toBeNull();
    expect(first.deposits).toEqual([
      {
        index: 0,
        distributionSpeedPerDay: 8_036_001_285_760n,
        cursorTime: 1_785_484_245,
        endTime: 1_792_515_600,
      },
    ]);
  });

  it('handles a reward jetton whose inner deposits dict is empty', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, MULTI_STREAM);

    const empty = pool.rewardStreams.find(
      (stream) => stream.poolJettonWallet === 'EQDsWv8PiJIRhAL3ADyY0DFc4DXYurx_8Z0poGlMJXpKsCFA',
    );
    expect(empty).toBeDefined();
    expect(empty?.deposits).toEqual([]);
    // A stream with no live deposits still owes whatever is already in the
    // accumulator, so the projection must be a no-op rather than a zero.
    expect(empty && projectStreamDistributed(empty, pool.tvlWithMultipliers, 2_000_000_000)).toBe(
      empty?.distributedRewards,
    );

    // `rewards_deposits_count` is the contract's LIVE count and lags the
    // dict, so it is never a substitute for counting.
    const total = pool.rewardStreams.reduce((sum, stream) => sum + stream.deposits.length, 0);
    expect(total).toBe(6);
    expect(pool.rewardJettonsCount).toBe(pool.rewardStreams.length);
  });

  it('decodes the lock period the way the stake handler parses it', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, MULTI_STREAM);

    expect(pool.lockPeriods).toEqual([
      {
        days: 2,
        seconds: 172_800,
        curTvl: 55_785_583_744_000n,
        tvlLimit: MAX_COINS,
        rewardMultiplierPerMille: 1000,
        rewardMultiplier: 1,
        depositCommissionBps: 200,
        unstakeCommissionBps: 200,
        minterAddress: 'EQBluv4-w4vIZXieM1Rqw7uK3AJP7wuF7cPtCSyoj_byx5LH',
      },
    ]);
  });
});

describe('readPoolStorage — single jetton, many deposits (STORM)', () => {
  it('decodes seven deposits under one reward key, in index order', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, SINGLE_JETTON);

    expect(pool.poolId).toBe(51);
    expect(pool.rewardStreams).toHaveLength(1);
    const stream = pool.rewardStreams[0];
    expect(stream).toBeDefined();
    if (!stream) return;

    // The reward token here IS the staked token: the dict key equals
    // `lock_wallet_address`. A decoder that assumed a master address would
    // have produced something that looks equally plausible.
    expect(stream.poolJettonWallet).toBe(pool.lockWalletAddress);
    expect(stream.deposits.map((deposit) => deposit.index)).toEqual([82, 83, 84, 85, 86, 87, 88]);
    expect(stream.deposits[0]?.distributionSpeedPerDay).toBe(2_673_487_113_326n);
    expect(stream.deposits[6]?.endTime).toBe(1_786_096_800);
    // Every deposit's cursor was rewritten to the same instant by the last
    // sweep — the `start_time` slot is a cursor, not a start date.
    expect(new Set(stream.deposits.map((deposit) => deposit.cursorTime))).toEqual(
      new Set([1_785_509_851]),
    );
  });

  it('reads an uncapped max deposit as MAX_COINS, not as zero', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, SINGLE_JETTON);
    expect(pool.maxDeposit).toBe(MAX_COINS);
    expect(pool.minDeposit).toBe(0n);
    expect(pool.tvlWithMultipliers).toBe(129_759_035_613_632_399n);
    expect(pool.tvl).toBeLessThan(pool.tvlWithMultipliers);
  });
});

describe('readPoolStorage — degenerate pools', () => {
  it('decodes a deployed-but-uninited pool without inventing data', async () => {
    const provider = createMockProvider();
    const pool = await readPoolStorage(provider, UNINITED);

    expect(pool.inited).toBe(false);
    expect(pool.rewardStreams).toEqual([]);
    expect(pool.rewardJettonsCount).toBe(0);
    expect(pool.tvl).toBe(0n);
    // The lock periods exist even though nothing can be staked yet, and
    // they come back ascending with their real multipliers.
    expect(pool.lockPeriods.map((period) => period.seconds)).toEqual([
      7_776_000, 15_552_000, 31_104_000,
    ]);
    expect(pool.lockPeriods.map((period) => period.days)).toEqual([90, 180, 360]);
    expect(pool.lockPeriods.map((period) => period.rewardMultiplierPerMille)).toEqual([
      1000, 1500, 2000,
    ]);
    expect(pool.lockPeriods.map((period) => period.rewardMultiplier)).toEqual([1, 1.5, 2]);
  });

  it('propagates ContractNotDeployedError rather than faking an empty pool', async () => {
    const provider = createMockProvider();
    // Real capture: HTTP 200 with exit_code -13 and gas_used 0.
    await expect(readPoolStorage(provider, NEVER_DEPLOYED)).rejects.toBeInstanceOf(
      ContractNotDeployedError,
    );
  });

  it('propagates a non-zero exit code as GetMethodError', async () => {
    const provider = createMockProvider();
    await expect(
      provider.runGetMethod({ address: MULTI_STREAM, method: 'get_definitely_not_a_method' }),
    ).rejects.toBeInstanceOf(GetMethodError);
  });
});

describe('readPoolStorage — synthesized conditions', () => {
  it('decodes a whitelist into addrKey values', async () => {
    const allowed = [
      'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x',
      'EQCBc0qq4qd3BnAS90AZOheQ_sHItHsC7nrJfODZq5w1dzzA',
    ];
    // Built with the SAME helper the message layer uses, which is what
    // makes this a round-trip and not just a shape check.
    const cell = beginCell().storeDictDirect(addressListDict(allowed)).endCell();

    const provider = createMockProvider({
      overrides: [
        patchedPool('pool/whitelisted', (stack) => {
          stack[14] = { type: 'cell', value: toBocBase64(cell) };
          return stack;
        }),
      ],
    });

    const pool = await readPoolStorage(provider, SYNTHETIC);
    expect(pool.whitelist).toEqual(new Set(allowed.map((address) => addrKey(address))));
  });

  it('throws a ProviderError naming the method on a wrong-length tuple', async () => {
    const provider = createMockProvider({
      overrides: [patchedPool('pool/short-tuple', (stack) => stack.slice(0, 18))],
    });

    await expect(readPoolStorage(provider, SYNTHETIC)).rejects.toThrow(ProviderError);
    await expect(readPoolStorage(provider, SYNTHETIC)).rejects.toThrow(
      /`get_storage_data`.*returned 18 stack slots, expected 19/s,
    );
  });

  it('names the offending slot when a type is wrong', async () => {
    const provider = createMockProvider({
      overrides: [
        patchedPool('pool/bad-code-slot', (stack) => {
          stack[4] = { type: 'num', value: '0x0' };
          return stack;
        }),
      ],
    });
    await expect(readPoolStorage(provider, SYNTHETIC)).rejects.toThrow(
      /slot 4 \(stake_wallet_code\)/,
    );
  });
});
