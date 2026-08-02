import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_COINS } from '../core/constants.js';
import { ValidationError } from '../core/errors.js';
import { decodePoolsPage, decodeStreamsPage } from '../api/decode.js';
import { mergeJettonRef, mergePool } from './reconcile.js';
import type { JettonRef, LockPeriod, Pool, PoolSummary, RewardStream, RewardStreamInfo } from './types.js';

/**
 * The join. Three degradation modes are first-class here, because all
 * three happen in production:
 *
 *  1. both sides present — the normal path;
 *  2. the API is unavailable, or was never configured — chain-only is a
 *     supported mode, not an error;
 *  3. the chain read failed — there is nothing to merge, and no directory
 *     value may stand in for a money field.
 */

const POOL = 'EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U';
const JVT = 'EQC8FoZMlBcZhZ6Pr9sHGyHzkFv9y2B5X9tN61RvucLRzFZz';
const TAU = 'EQBH-lTgGoe6x-wBoZGbOSBdVjfImvLEA2bueS_JR3GBsqFb';
const TAU_WALLET = 'EQDWrnIXmUvHhI_btyFbsasN82q9JYvEOGZE1u2yk9gpI1E6';
const AIC = 'EQBIzvHeNGl1CCALgCa_iC-OiK_4lFhs_TBKtRNjP6fi0024';
const AIC_WALLET = 'EQDQlhaT-n8mHXBgOIO4s_rDGw5j05JEOkb5vUp4rc-bN0Lk';
const OTHER_POOL = 'EQAnysVQODZ2XNEHUdJ6tKbhfXqA1MlIQwpagVE5c_m1HvAW';

function load<T>(name: string, decode: (raw: unknown, endpoint: string) => T): T {
  const raw: unknown = JSON.parse(
    readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), 'utf8'),
  );
  return decode(raw, `https://jvault.xyz/api/v1/${name}`);
}

const API_POOL: PoolSummary = load('api-pools.json', decodePoolsPage).pools[0]!;
const API_STREAMS: RewardStreamInfo[] = load('api-reward-streams.json', decodeStreamsPage).streams;

/* ── chain-side fixtures ───────────────────────────────────────── */

function period(seconds: number, perMille: number): LockPeriod {
  return {
    days: seconds / 86400,
    seconds,
    curTvl: 5000000000000n,
    tvlLimit: MAX_COINS,
    rewardMultiplierPerMille: perMille,
    rewardMultiplier: perMille / 1000,
    depositCommissionBps: 100,
    unstakeCommissionBps: 2000,
    minterAddress: 'EQB38MI_M1NZoFrjxO_rTFFFSvDLD5iKF-1j1DVeSVyPwqGE',
  };
}

function stream(wallet: string, jetton: JettonRef | null, indices: number[]): RewardStream {
  return {
    poolJettonWallet: wallet,
    jetton,
    distributedRewards: 123n,
    deposits: indices.map((index) => ({
      index,
      distributionSpeedPerDay: 86400000000n,
      // A sweep cursor, deliberately later than the original start the
      // directory reports — that gap is the whole reason this join exists.
      cursorTime: 1900000000,
      endTime: 1901592000,
    })),
    originalStartTime: null,
  };
}

function chainPool(overrides: Partial<Pool> = {}): Pool {
  return {
    address: POOL,
    poolId: 7,
    inited: true,
    adminAddress: 'EQCMaXbltUEEFb3pCL1N7hXfsWepyHP8S7ioH28qtEipGBUB',
    creatorAddress: 'EQAXXM0dfKoqEZBFmfWIbZPBHSxAXwcvmWHznfduG6NfuBp1',
    lockWalletAddress: 'EQDdXxPdRxjIrZmUW7tkT6qJzmEbqD3RH1LNszNDOZzRUNiP',
    stakedJetton: { address: JVT, decimals: 9 },
    tvl: 999n,
    tvlWithMultipliers: 1998n,
    minDeposit: 1n,
    maxDeposit: MAX_COINS,
    unstakeFeeNano: 100000000n,
    collectedCommissions: 5n,
    rewardsCommissionBps: 500,
    version: 2,
    lockPeriods: [period(2592000, 1000), period(7776000, 2500)],
    rewardStreams: [
      stream(TAU_WALLET, { address: TAU, decimals: 6 }, [0, 1]),
      stream(AIC_WALLET, { address: AIC, decimals: 9 }, [0]),
    ],
    whitelistEnabled: false,
    ...overrides,
  };
}

/* ── mode 1: both sides present ────────────────────────────────── */

describe('mergePool with the directory available', () => {
  const merged = mergePool(chainPool(), API_POOL, API_STREAMS);

  it('takes identity and display metadata from the directory', () => {
    expect(merged.listing).toEqual({
      name: 'JVAULT LP',
      image: 'https://jvault.xyz/media/mainnet_jvault_lp.webp',
      url: 'https://jvault.xyz/staking/v2/stake/JVAULT_LP',
      isListed: true,
      isFeatured: true,
      factoryAddress: 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I',
      indexedAt: 1750000000,
      chainStateAsOf: 1900000000,
    });
    expect(merged.indicative?.baseAprBps).toBe(2750);
  });

  it('fills in lock-jetton metadata without letting it rescale anything', () => {
    expect(merged.stakedJetton).toEqual({
      address: JVT,
      // The chain read owns `decimals`: it is what every amount in the SDK
      // is divided by, so a curated table must not be able to move it.
      decimals: 9,
      symbol: 'JVT',
      name: 'JVault Token',
      image: 'https://jvault.xyz/media/jvt.webp',
    });
  });

  it('recovers the original start time the contract overwrote', () => {
    const tau = merged.rewardStreams[0]!;

    expect(tau.apiJoin).toBe('wallet');
    // The chain's own copy of the start was swept to 1900000000; the
    // directory replayed the ADD_REWARDS payload and knows it was
    // 1899000000. Only the second number can date the programme.
    expect(tau.deposits[0]!.cursorTime).toBe(1900000000);
    expect(tau.deposits[0]!.originalStartTime).toBe(1899000000);
    expect(tau.deposits[0]!.totalRewards).toBe(2592000000000n);
    expect(tau.deposits[1]!.originalStartTime).toBe(1902000000);

    // The stream started when its EARLIEST deposit did.
    expect(tau.originalStartTime).toBe(1899000000);
  });

  it('joins on the pool jetton wallet, never on the minter', () => {
    // The dict key on chain is the pool's own jetton wallet
    // (staking_pool/storage.fc:14). Both sides publish it precisely so
    // this join can be exact.
    expect(merged.rewardStreams[0]!.poolJettonWallet).toBe(TAU_WALLET);
    expect(merged.rewardStreams[0]!.minterAddress).toBe(TAU);
    expect(merged.rewardStreams[0]!.jetton).toMatchObject({ symbol: 'TAU', decimals: 6 });
  });

  it('keeps every money field on the chain side', () => {
    // The directory reports a TVL five thousand times larger, from an
    // indexer snapshot. Quoting a deposit against it is how an integration
    // builds a message the pool then rejects.
    expect(API_POOL.tvl).not.toBe(999n);
    const chain = chainPool();
    expect(merged.tvl).toBe(chain.tvl);
    expect(merged.tvlWithMultipliers).toBe(chain.tvlWithMultipliers);
    expect(merged.minDeposit).toBe(chain.minDeposit);
    expect(merged.maxDeposit).toBe(chain.maxDeposit);
    expect(merged.rewardsCommissionBps).toBe(chain.rewardsCommissionBps);
    expect(merged.lockPeriods).toEqual(chain.lockPeriods);
    expect(merged.whitelistEnabled).toBe(false);
    expect(merged.inited).toBe(true);
    expect(merged.unstakeFeeNano).toBe(chain.unstakeFeeNano);
  });

  it('keeps the unlimited sentinel on the chain side rather than importing the API null', () => {
    // The two representations are both correct for their own layer: the
    // chain stores 2**120-1 and `math/deposit.ts` compares against it; the
    // API publishes null because a 37-digit integer invites bad
    // arithmetic. Merging must not swap one for the other.
    expect(API_POOL.maxDeposit).toBeNull();
    expect(merged.maxDeposit).toBe(MAX_COINS);
    expect(merged.lockPeriods[0]!.tvlLimit).toBe(MAX_COINS);
  });
});

/* ── mode 2: the directory is unavailable ──────────────────────── */

describe('mergePool in chain-only mode', () => {
  const merged = mergePool(chainPool(), null);

  it('is a supported mode, not an error path', () => {
    expect(merged.listing).toBeNull();
    expect(merged.indicative).toBeNull();
  });

  it('still answers every money question', () => {
    const chain = chainPool();
    expect(merged.tvl).toBe(chain.tvl);
    expect(merged.lockPeriods).toEqual(chain.lockPeriods);
    expect(merged.rewardStreams).toHaveLength(2);
  });

  it('reports the start times as unknown instead of substituting the cursor', () => {
    const tau = merged.rewardStreams[0]!;

    expect(tau.apiJoin).toBe('none');
    expect(tau.originalStartTime).toBeNull();
    expect(tau.deposits[0]!.originalStartTime).toBeNull();
    expect(tau.deposits[0]!.totalRewards).toBeNull();
    // The cursor is still there, still named for what it is.
    expect(tau.deposits[0]!.cursorTime).toBe(1900000000);
  });

  it('keeps chain-resolved jetton metadata', () => {
    expect(merged.stakedJetton).toEqual({ address: JVT, decimals: 9 });
    expect(merged.rewardStreams[0]!.jetton).toEqual({ address: TAU, decimals: 6 });
    expect(merged.rewardStreams[0]!.minterAddress).toBe(TAU);
  });

  it('degrades the same way when the pool is known but the streams call was not made', () => {
    const withoutStreams = mergePool(chainPool(), API_POOL);

    expect(withoutStreams.listing?.name).toBe('JVAULT LP');
    expect(withoutStreams.rewardStreams[0]!.deposits[0]!.originalStartTime).toBeNull();
    // Metadata still arrives — the pools endpoint carries the jetton
    // objects too, so a caller that only listed pools is not left blank.
    expect(withoutStreams.rewardStreams[0]!.jetton).toMatchObject({ symbol: 'TAU' });
  });
});

/* ── mode 3: no substitute for a failed chain read ─────────────── */

describe('mergePool refuses to stand in for the chain', () => {
  it('has no API-only path: a merge always starts from chain state', () => {
    // Mode 3 is enforced structurally — `chainPool` is a required,
    // non-nullable parameter, so a caller whose chain read threw has
    // nothing to call this with and the failure propagates. This test
    // pins the property that makes that safe: nothing money-shaped is
    // read off the directory even when it disagrees loudly.
    const lying: PoolSummary = {
      ...API_POOL,
      poolId: 999,
      minDeposit: 10n ** 18n,
      maxDeposit: 1n,
      tvl: 10n ** 24n,
      tvlWeighted: 10n ** 24n,
      rewardsCommissionBps: 9999,
      hasWhitelist: true,
      isInited: false,
    };
    const merged = mergePool(chainPool(), lying);

    expect(merged.minDeposit).toBe(1n);
    expect(merged.maxDeposit).toBe(MAX_COINS);
    expect(merged.tvl).toBe(999n);
    expect(merged.tvlWithMultipliers).toBe(1998n);
    expect(merged.rewardsCommissionBps).toBe(500);
    expect(merged.whitelistEnabled).toBe(false);
    expect(merged.inited).toBe(true);
  });

  it('rejects a join between two different pools', () => {
    expect(() => mergePool(chainPool(), { ...API_POOL, address: OTHER_POOL })).toThrow(
      ValidationError,
    );
  });

  it('accepts the same pool spelled differently', () => {
    const nonBounceable = 'UQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJz3IR';
    expect(() => mergePool(chainPool(), { ...API_POOL, address: nonBounceable })).not.toThrow();
  });
});

/* ── the ambiguous join ────────────────────────────────────────── */

describe('mergePool when the directory published no pool wallet', () => {
  const merged = mergePool(chainPool(), API_POOL, API_STREAMS);
  const aic = merged.rewardStreams[1]!;

  it('falls back to the minter for metadata only', () => {
    // `pool_reward_wallet: null` means the backend could not invert
    // wallet -> minter unambiguously. A symbol belongs to the minter, so
    // it is safe to take; a start time belongs to a specific wallet's
    // deposits, so it is not.
    expect(API_POOL.rewardJettons[1]!.poolWallet).toBeNull();
    expect(aic.apiJoin).toBe('minter');
    expect(aic.jetton).toMatchObject({ symbol: 'AIC', name: 'AI Coin', decimals: 9 });
    expect(aic.minterAddress).toBe(AIC);
  });

  it('marks the start time unavailable rather than guessing it', () => {
    const row = API_STREAMS.find((entry) => entry.rewardJetton.address === AIC);
    expect(row).toBeDefined();
    // Two independent reasons here, and either alone is enough: the join
    // is inexact, and the directory did not establish this start anyway.
    expect(row?.startTime).toBeNull();

    expect(aic.deposits[0]!.originalStartTime).toBeNull();
    expect(aic.deposits[0]!.totalRewards).toBeNull();
    expect(aic.originalStartTime).toBeNull();
  });

  it('reports an unknown start as unknown even when the join was exact', () => {
    // The other way a start goes missing: the join succeeded — this is the
    // wallet, the on-chain dict key — and the directory simply did not
    // establish what the creator's ADD_REWARDS asked for. The chain has a
    // number in that slot and it is NOT an answer: the contract overwrote
    // it with now() on its last pass (staking_pool/functions.fc:72). So
    // the merge must keep saying unknown rather than promoting the cursor.
    const undated = API_STREAMS.map((row) =>
      row.rewardJetton.poolWallet === TAU_WALLET && row.id === 0
        ? { ...row, startTime: null, totalRewards: null }
        : row,
    );
    const merged = mergePool(chainPool(), API_POOL, undated).rewardStreams[0]!;

    expect(merged.apiJoin).toBe('wallet');
    expect(merged.deposits[0]!.originalStartTime).toBeNull();
    expect(merged.deposits[0]!.totalRewards).toBeNull();
    // The cursor is still carried, still under its own name.
    expect(merged.deposits[0]!.cursorTime).toBe(1900000000);
    // The other deposit is untouched, so the stream still dates from it.
    expect(merged.originalStartTime).toBe(1902000000);
  });

  it('never republishes a total the server sent without a start', () => {
    // Belt and braces against the exact defect this field's history is
    // made of. The server's own rule is that `total_rewards` is null
    // whenever `start_time` is — a total derived from the sweep cursor
    // instead of the original start is short by however long the stream
    // has been running, and it looks entirely plausible. A server that
    // regressed to sending one must not get it past this merge.
    const regressed = API_STREAMS.map((row) =>
      row.rewardJetton.poolWallet === TAU_WALLET && row.id === 0
        ? { ...row, startTime: null, totalRewards: 999_999n }
        : row,
    );
    const merged = mergePool(chainPool(), API_POOL, regressed).rewardStreams[0]!;

    expect(merged.apiJoin).toBe('wallet');
    expect(merged.deposits[0]!.originalStartTime).toBeNull();
    expect(merged.deposits[0]!.totalRewards).toBeNull();
  });
});

/* ── existence ─────────────────────────────────────────────────── */

describe('mergePool existence rules', () => {
  it('keeps a chain stream the directory has not indexed yet', () => {
    const unindexed = 'EQCRV64l1ABb-QZaQzL28CHOsIKwJMqve-67xTvp5sb30n3r';
    const chain = chainPool({ rewardStreams: [stream(unindexed, null, [0])] });
    const merged = mergePool(chain, API_POOL, API_STREAMS);

    // The chain is authoritative for EXISTENCE. A stream that is paying
    // out right now must not vanish because an indexer is behind.
    expect(merged.rewardStreams).toHaveLength(1);
    expect(merged.rewardStreams[0]!.poolJettonWallet).toBe(unindexed);
    expect(merged.rewardStreams[0]!.apiJoin).toBe('none');
    expect(merged.rewardStreams[0]!.jetton).toBeNull();
    expect(merged.rewardStreams[0]!.minterAddress).toBeNull();
  });

  it('drops a directory stream that is not in the pool storage', () => {
    const chain = chainPool({ rewardStreams: [stream(TAU_WALLET, { address: TAU, decimals: 6 }, [0, 1])] });
    const merged = mergePool(chain, API_POOL, API_STREAMS);

    // Symmetrically: a row with no on-chain counterpart is not claimable,
    // and rendering it would promise rewards nobody can collect.
    expect(merged.rewardStreams).toHaveLength(1);
    expect(merged.rewardStreams.map((entry) => entry.minterAddress)).not.toContain(AIC);
  });

  it('matches deposits by their dict key, which repeats across jettons', () => {
    const merged = mergePool(chainPool(), API_POOL, API_STREAMS);

    // TAU deposit 0 and AIC deposit 0 are different streams' inner keys.
    // Keying on the id alone would cross them.
    expect(merged.rewardStreams[0]!.deposits[0]!.totalRewards).toBe(2592000000000n);
    expect(merged.rewardStreams[1]!.deposits[0]!.totalRewards).toBeNull();
  });
});

/* ── jetton metadata ───────────────────────────────────────────── */

describe('mergeJettonRef', () => {
  it('lets the directory supply display text and the chain supply scale', () => {
    expect(
      mergeJettonRef(
        { address: TAU, decimals: 6 },
        { address: TAU, symbol: 'TAU', name: 'Taurus', decimals: 9, image: 'x' },
      ),
    ).toEqual({ address: TAU, decimals: 6, symbol: 'TAU', name: 'Taurus', image: 'x' });
  });

  it('keeps chain metadata the directory could not resolve', () => {
    expect(
      mergeJettonRef(
        { address: TAU, decimals: 6, symbol: 'TAU', image: 'chain.webp' },
        { address: TAU, symbol: null, name: null, decimals: null, image: null },
      ),
    ).toEqual({ address: TAU, decimals: 6, symbol: 'TAU', image: 'chain.webp' });
  });

  it('refuses to fabricate decimals when neither side knows them', () => {
    // A JettonRef promises `decimals`. Defaulting to 9 is the 1000x
    // display bug; `null` at least renders as unknown.
    expect(mergeJettonRef(null, { address: TAU, symbol: 'TAU', name: null, decimals: null, image: null })).toBeNull();
    expect(mergeJettonRef(null, null)).toBeNull();
  });

  it('adopts a directory jetton outright when the chain resolved none', () => {
    expect(
      mergeJettonRef(null, { address: TAU, symbol: 'TAU', name: 'Taurus', decimals: 6, image: null }),
    ).toEqual({ address: TAU, decimals: 6, symbol: 'TAU', name: 'Taurus' });
  });
});
