import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../core/errors.js';
import { decodePoolsPage, decodeStreamsPage } from './decode.js';

/**
 * The decoder is the SDK's border control. Every test below is a value the
 * live API could plausibly emit after a bad deploy, and the assertion is
 * always the same: it is rejected, and the report names the exact JSON
 * path — because "malformed response" without a path is a bug report
 * nobody can act on.
 */

const POOLS_ENDPOINT = 'https://jvault.xyz/api/v1/staking/pools';
const STREAMS_ENDPOINT = `${POOLS_ENDPOINT}/EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U/reward-streams`;

function load(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), 'utf8'),
  ) as unknown;
}

const POOLS = load('api-pools.json');
const STREAMS = load('api-reward-streams.json');

/** Sentinel for "remove the key entirely", i.e. the missing-field case. */
const ABSENT = Symbol('absent');

/** `pools[0].lock_periods[1].tvl_limit` -> set or delete that node. */
function mutate(root: unknown, path: string, value: unknown): unknown {
  const clone = structuredClone(root);
  const parts = path.split(/[.[\]]+/).filter(Boolean);
  let node = clone as Record<string, unknown>;
  for (const part of parts.slice(0, -1)) node = node[part] as Record<string, unknown>;
  const leaf = parts.at(-1) ?? '';
  if (value === ABSENT) delete node[leaf];
  else node[leaf] = value;
  return clone;
}

interface Case {
  /** What the server would have to be doing wrong. */
  readonly why: string;
  readonly path: string;
  readonly value: unknown;
}

function expectRejected(decode: () => unknown, path: string, why: string): void {
  let thrown: unknown;
  try {
    decode();
  } catch (error) {
    thrown = error;
  }
  expect(thrown, why).toBeInstanceOf(ApiError);
  const error = thrown as ApiError;
  expect(error.message, why).toContain(path);
  // The transport succeeded — saying otherwise sends an integrator to
  // debug their network stack instead of the payload.
  expect(error.status, why).toBe(200);
}

describe('decodePoolsPage', () => {
  it('decodes the captured response', () => {
    const page = decodePoolsPage(POOLS, POOLS_ENDPOINT);

    expect(page.count).toBe(2);
    expect(page.limit).toBe(100);
    expect(page.offset).toBe(0);
    expect(page.generatedAt).toBe(1900000100);
    expect(page.pools).toHaveLength(2);

    const pool = page.pools[0]!;
    expect(pool.address).toBe('EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U');
    expect(pool.name).toBe('JVAULT LP');
    expect(pool.poolId).toBe(7);
    expect(pool.isListed).toBe(true);
    expect(pool.isFeatured).toBe(true);
    expect(pool.hasWhitelist).toBe(false);
    expect(pool.indexedAt).toBe(1750000000);
    expect(pool.chainStateAsOf).toBe(1900000000);
    expect(pool.contractVersion).toBe(2);
    expect(pool.rewardsCommissionBps).toBe(500);

    // Amounts are bigints, never numbers: 12345678901234 survives, but so
    // must values past 2**53 that a JSON number would have rounded.
    expect(pool.tvl).toBe(12345678901234n);
    expect(pool.tvlWeighted).toBe(18000000000000n);
    expect(pool.minDeposit).toBe(1000000000n);

    expect(pool.stakedJetton).toEqual({
      address: 'EQC8FoZMlBcZhZ6Pr9sHGyHzkFv9y2B5X9tN61RvucLRzFZz',
      symbol: 'JVT',
      name: 'JVault Token',
      decimals: 9,
      image: 'https://jvault.xyz/media/jvt.webp',
    });
  });

  it('reads the unlimited sentinel as null, never as a number', () => {
    const [pool, silent] = decodePoolsPage(POOLS, POOLS_ENDPOINT).pools;

    // The chain stores 2**120-1 for "no cap"; the API publishes null, and
    // the SDK keeps it null. `0n` would forbid every deposit and MAX_COINS
    // would be compared against as if it were a real ceiling.
    expect(pool!.maxDeposit).toBeNull();
    expect(pool!.lockPeriods[0]!.tvlLimit).toBeNull();
    expect(pool!.lockPeriods[0]!.tvlAvailable).toBeNull();

    // A real cap still arrives as a bigint, with its remaining capacity.
    expect(pool!.lockPeriods[1]!.tvlLimit).toBe(10000000000000n);
    expect(pool!.lockPeriods[1]!.tvlAvailable).toBe(2654321098766n);
    expect(silent!.maxDeposit).toBe(5000000000000n);
  });

  it('carries lock periods in both units, and the multiplier as an integer', () => {
    const [period, quarter] = decodePoolsPage(POOLS, POOLS_ENDPOINT).pools[0]!.lockPeriods;

    expect(period).toMatchObject({
      seconds: 2592000,
      days: 30,
      rewardMultiplierPerMille: 1000,
      depositCommissionBps: 100,
      instantUnstakeCommissionBps: 2000,
      tvl: 5000000000000n,
    });
    expect(quarter!.seconds).toBe(7776000);
    expect(quarter!.days).toBe(90);
    expect(quarter!.rewardMultiplierPerMille).toBe(2500);
  });

  it('keeps a null pool_reward_wallet null rather than falling back to the minter', () => {
    const [tau, aic] = decodePoolsPage(POOLS, POOLS_ENDPOINT).pools[0]!.rewardJettons;

    expect(tau!.poolWallet).toBe('EQDWrnIXmUvHhI_btyFbsasN82q9JYvEOGZE1u2yk9gpI1E6');
    expect(tau!.dailyDistribution).toBe(86400000000n);
    expect(tau!.activeStreams).toBe(1);
    expect(tau!.liveStreams).toBe(2);

    // The backend emits null when its wallet -> minter inversion was
    // ambiguous. Substituting the minter here would send a client's
    // get_storage_data join to a key that does not exist in the dict.
    expect(aic!.poolWallet).toBeNull();
    expect(aic!.address).toBe('EQBIzvHeNGl1CCALgCa_iC-OiK_4lFhs_TBKtRNjP6fi0024');
  });

  it('keeps every estimate inside indicative, and nulls the block when unpriced', () => {
    const [pool, silent] = decodePoolsPage(POOLS, POOLS_ENDPOINT).pools;

    expect(pool!.indicative).toMatchObject({
      asOf: 1900000000,
      pricesAsOf: 1900000050,
      stakedJettonPriceTon: 0.0123,
      tonPriceUsd: 3.14,
      tvlTon: 151.85,
      baseAprBps: 2750,
    });
    expect(pool!.indicative?.aprBpsByLockPeriodSeconds?.get(2592000)).toBe(2750);
    expect(pool!.indicative?.aprBpsByLockPeriodSeconds?.get(7776000)).toBe(6875);

    expect(silent!.indicative).toBeNull();
  });

  it('names the APR map after the unit it is keyed in', () => {
    // The SDK's stated rule is that lock periods are DAYS, so a field
    // called `aprBpsByLockPeriod` invites `map.get(period.days)` — which
    // returns undefined forever and renders a blank APR. The backend
    // keys this map by `lock_period`, i.e. SECONDS — the wire field is
    // `apr_bp_by_lock_period` — and the name has to say so.
    const pool = decodePoolsPage(POOLS, POOLS_ENDPOINT).pools[0]!;
    const bySeconds = pool.indicative?.aprBpsByLockPeriodSeconds;
    expect(bySeconds).toBeInstanceOf(Map);

    for (const period of pool.lockPeriods) {
      expect(bySeconds?.get(period.seconds)).toBeTypeOf('number');
      // The days key is what the old name asked for, and it is empty.
      expect(bySeconds?.get(period.days)).toBeUndefined();
    }
    expect(pool.lockPeriods.length).toBeGreaterThan(0);
  });

  it('publishes unresolved jetton metadata as null instead of guessing decimals', () => {
    const silent = decodePoolsPage(POOLS, POOLS_ENDPOINT).pools[1]!;

    // A defaulted `9` here would misprice a 6-decimal token by 1000x. The
    // API refuses to guess and so does the SDK.
    expect(silent.stakedJetton).toEqual({
      address: 'EQC7z7rRIGtxwDLTk4xMjaFONtIQKUzWMjsX8ck_pxun1JRO',
      symbol: null,
      name: null,
      decimals: null,
      image: null,
    });
    expect(silent.image).toBeNull();
    expect(silent.indexedAt).toBeNull();
    expect(silent.chainStateAsOf).toBeNull();
  });

  it('ignores unknown fields, so the API can grow without a release', () => {
    const grown = mutate(POOLS, 'pools[0].experimental_score', 0.42);
    expect(() => decodePoolsPage(grown, POOLS_ENDPOINT)).not.toThrow();
  });

  it('treats absent envelope metadata as unknown, not as an error', () => {
    let raw = POOLS;
    for (const key of ['count', 'limit', 'offset', 'generated_at']) {
      raw = mutate(raw, key, ABSENT);
    }
    const page = decodePoolsPage(raw, POOLS_ENDPOINT);

    expect(page.pools).toHaveLength(2);
    expect(page.count).toBeNull();
    expect(page.limit).toBeNull();
    expect(page.offset).toBeNull();
    expect(page.generatedAt).toBeNull();
  });

  it('accepts an ISO-8601 generated_at as well as unix seconds', () => {
    const iso = mutate(POOLS, 'generated_at', '2030-03-17T17:48:20Z');
    expect(decodePoolsPage(iso, POOLS_ENDPOINT).generatedAt).toBe(1900000100);
  });

  const REJECTED: readonly Case[] = [
    // Amounts. Every one of these parses as *something* under a looser
    // rule, and every one of those somethings is a wrong balance.
    { why: 'scientific notation is not base units', path: 'pools[0].tvl', value: '1e18' },
    { why: 'a fraction is not base units', path: 'pools[0].tvl', value: '1.5' },
    { why: 'BigInt("") is 0n — silent money loss', path: 'pools[0].tvl', value: '' },
    { why: 'null is unknown, and TVL is never unknown', path: 'pools[0].tvl', value: null },
    { why: 'a JSON number would have been rounded', path: 'pools[0].tvl', value: 12345678901234 },
    { why: 'a missing amount is a serializer regression', path: 'pools[0].tvl', value: ABSENT },
    { why: 'negatives are not representable in coins', path: 'pools[0].min_deposit', value: '-1' },
    { why: 'whitespace would survive Number()', path: 'pools[0].reward_jettons[0].daily_distribution', value: ' 1' },
    {
      why: 'a nullable amount still has to be SENT',
      path: 'pools[0].max_deposit',
      value: ABSENT,
    },
    { why: 'a fractional cap is not base units', path: 'pools[0].lock_periods[1].tvl_limit', value: '1.0' },

    // Addresses.
    { why: 'not a TON address', path: 'pools[0].address', value: 'not-an-address' },
    {
      why: 'a corrupt checksum must not become a live recipient',
      path: 'pools[0].reward_jettons[0].pool_reward_wallet',
      value: 'EQDWrnIXmUvHhI_btyFbsasN82q9JYvEOGZE1u2yk9gpI1E7',
    },
    { why: 'an address is never optional here', path: 'pools[0].staked_jetton.minter_address', value: null },

    // Integers and booleans.
    { why: 'a pool id is an integer', path: 'pools[0].pool_id', value: 1.5 },
    { why: 'a stringified integer is not an integer', path: 'pools[0].pool_id', value: '7' },
    { why: '"true" is not true', path: 'pools[0].is_listed', value: 'true' },
    { why: 'decimals scales money and must be typed', path: 'pools[0].staked_jetton.decimals', value: '9' },
    { why: 'basis points are integers', path: 'pools[0].rewards_commission_bp', value: 5.5 },

    // Structure.
    { why: 'the pool list is the payload', path: 'pools', value: ABSENT },
    { why: 'an object is not a list of pools', path: 'pools', value: {} },
    { why: 'a pool is an object', path: 'pools[0]', value: 'EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U' },
    { why: 'lock periods are an array', path: 'pools[0].lock_periods', value: {} },
    { why: 'the jetton object is required', path: 'pools[0].staked_jetton', value: null },
    { why: 'the indicative KEY is required; only its value may be null', path: 'pools[0].indicative', value: ABSENT },

    // Estimates.
    { why: 'a float sent as a string breaks arithmetic', path: 'pools[0].indicative.tvl_ton', value: '151.85' },
    { why: 'basis points are integers, even in estimates', path: 'pools[0].indicative.base_apr_bp', value: 27.5 },
    {
      why: 'the block exists only because there IS a price',
      path: 'pools[0].indicative.staked_jetton_price_ton',
      value: null,
    },
    {
      why: 'a weighted APR is an integer',
      path: 'pools[0].indicative.apr_bp_by_lock_period.2592000',
      value: 27.5,
    },
  ];

  it.each(REJECTED)('rejects $path — $why', ({ path, value, why }) => {
    // The reported path is the WIRE path, so it can be grepped straight
    // out of the response body the integrator has in front of them.
    const reported = path.replace(/\.apr_bp_by_lock_period\.(\d+)$/, '.apr_bp_by_lock_period["$1"]');
    expectRejected(() => decodePoolsPage(mutate(POOLS, path, value), POOLS_ENDPOINT), reported, why);
  });

  it('names the offending pool, not just the field', () => {
    const broken = mutate(POOLS, 'pools[1].tvl', '1.5');
    expectRejected(() => decodePoolsPage(broken, POOLS_ENDPOINT), 'pools[1].tvl', 'second pool');
  });

  it('reports the endpoint it failed on', () => {
    try {
      decodePoolsPage({}, POOLS_ENDPOINT);
      expect.unreachable();
    } catch (error) {
      expect((error as ApiError).endpoint).toBe(POOLS_ENDPOINT);
    }
  });
});

describe('decodeStreamsPage', () => {
  it('decodes the captured response', () => {
    const page = decodeStreamsPage(STREAMS, STREAMS_ENDPOINT);

    expect(page.poolAddress).toBe('EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U');
    expect(page.status).toBe('live');
    expect(page.count).toBe(3);
    expect(page.generatedAt).toBe(1900000100);
    expect(page.streams).toHaveLength(3);

    expect(page.streams[0]).toMatchObject({
      id: 0,
      status: 'active',
      startTime: 1899000000,
      endTime: 1901592000,
      lastProcessedAt: 1900000000,
      distributionSpeedPerDay: 86400000000n,
      totalRewards: 2592000000000n,
      remainingRewards: 1592000000000n,
    });
    expect(page.streams[1]!.status).toBe('scheduled');
  });

  it('keeps the creator start and the contract cursor as two separate fields', () => {
    // `startTime` is the start the creator's ADD_REWARDS carried. The
    // contract keeps its own copy in the same slot and overwrites it with
    // now() on every reward pass (staking_pool/functions.fc:72) — that
    // raw value arrives as `lastProcessedAt`. The running stream below has
    // them apart by a full sweep; conflating the two would date the
    // programme from whenever the pool was last poked.
    const [running, scheduled] = decodeStreamsPage(STREAMS, STREAMS_ENDPOINT).streams;

    expect(running!.startTime).toBe(1899000000);
    expect(running!.lastProcessedAt).toBe(1900000000);
    // Until a stream starts, the contract has nothing to sweep and the two
    // agree — which is why `lastProcessedAt`, not `startTime`, is what the
    // status is derived from.
    expect(scheduled!.startTime).toBe(1902000000);
    expect(scheduled!.lastProcessedAt).toBe(1902000000);
  });

  it('leaves total_rewards null exactly when the start time is unknown', () => {
    const unestablished = decodeStreamsPage(STREAMS, STREAMS_ENDPOINT).streams[2]!;

    // Rare, and an admission rather than an estimate: JVault could not
    // establish what start the creator asked for. The lifetime total is a
    // function of that start, so it is null too — never re-derived from
    // the contract's cursor, which would under-report by however long the
    // stream has been running.
    expect(unestablished.startTime).toBeNull();
    expect(unestablished.totalRewards).toBeNull();
    // Everything that does NOT depend on the original start is still exact.
    expect(unestablished.status).toBe('active');
    expect(unestablished.lastProcessedAt).toBe(1899500000);
    expect(unestablished.remainingRewards).toBe(11574074074074n);
    expect(unestablished.distributionSpeedPerDay).toBe(500000000000n);
    expect(unestablished.rewardJetton.poolWallet).toBeNull();
  });

  it('reads deposit ids as inner-dict keys, so they repeat across jettons', () => {
    const streams = decodeStreamsPage(STREAMS, STREAMS_ENDPOINT).streams;

    // Two rows with id 0. The identity of a stream is
    // (reward jetton, id) — a client keying on id alone loses one.
    expect(streams[0]!.id).toBe(0);
    expect(streams[2]!.id).toBe(0);
    expect(streams[0]!.rewardJetton.address).not.toBe(streams[2]!.rewardJetton.address);
  });

  it('accepts a bare address as the envelope pool reference', () => {
    const bare = mutate(STREAMS, 'pool', 'EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U');
    expect(decodeStreamsPage(bare, STREAMS_ENDPOINT).poolAddress).toBe(
      'EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U',
    );
  });

  it('survives an envelope with no pool reference, status or count', () => {
    let raw = STREAMS;
    for (const key of ['pool', 'status', 'count']) {
      raw = mutate(raw, key, ABSENT);
    }
    const page = decodeStreamsPage(raw, STREAMS_ENDPOINT);

    expect(page.poolAddress).toBeNull();
    expect(page.status).toBeNull();
    expect(page.streams).toHaveLength(3);
  });

  it('ignores the retired start_time_is_original flag an older server still sends', () => {
    // The key was dropped at spec 2.0.0. A server rolled back to 1.x still
    // sends it, and its rows are still decodable — the SDK reads the two
    // fields it now has (`start_time`, `last_processed_at`) and lets the
    // stale boolean fall on the floor rather than rejecting the body.
    const legacy = mutate(STREAMS, 'streams[0].start_time_is_original', true);
    const page = decodeStreamsPage(legacy, STREAMS_ENDPOINT);

    expect(page.streams[0]!.startTime).toBe(1899000000);
    expect('startTimeIsOriginal' in page.streams[0]!).toBe(false);
  });

  it('ignores a net-of-commission flag an older server still sends', () => {
    // It was always `true`, so it was documentation on the wire; the
    // decoder must neither require it nor choke on a stale one.
    const page = decodeStreamsPage(
      mutate(STREAMS, 'amounts_are_net_of_rewards_commission', true),
      STREAMS_ENDPOINT,
    );
    expect(page.streams).toHaveLength(3);
    expect('amountsAreNetOfRewardsCommission' in page).toBe(false);
  });

  const REJECTED: readonly Case[] = [
    { why: 'an unknown state must not be guessed at', path: 'streams[0].status', value: 'paused' },
    // The endpoint drops finished streams instead of labelling them, so a
    // row that still claims the old state is a server contract break.
    { why: 'finished is no longer a wire state', path: 'streams[0].status', value: 'finished' },
    { why: 'a status is required', path: 'streams[0].status', value: null },
    { why: 'a fraction is not base units', path: 'streams[0].total_rewards', value: '1.0' },
    { why: 'the remaining amount is never unknown', path: 'streams[0].remaining_rewards', value: null },
    { why: 'the deposit id identifies the stream', path: 'streams[0].id', value: ABSENT },
    { why: 'the jetton is what a stream pays in', path: 'streams[0].reward_jetton.minter_address', value: ABSENT },
    { why: 'a timestamp is an integer', path: 'streams[0].start_time', value: '1899000000' },
    {
      why: 'the contract cursor is never unknown — only the creator start can be',
      path: 'streams[0].last_processed_at',
      value: null,
    },
    { why: 'a timestamp is an integer', path: 'streams[0].end_time', value: '1901592000' },
    { why: 'the stream list is the payload', path: 'streams', value: ABSENT },
    { why: 'an estimate is a float, not a string', path: 'streams[0].indicative.reward_jetton_price_ton', value: '0.05' },
    { why: 'a broken pool reference is a wrong join', path: 'pool.address', value: 'nope' },
  ];

  it.each(REJECTED)('rejects $path — $why', ({ path, value, why }) => {
    expectRejected(() => decodeStreamsPage(mutate(STREAMS, path, value), STREAMS_ENDPOINT), path, why);
  });
});
