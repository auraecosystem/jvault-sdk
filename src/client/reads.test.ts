/**
 * The read layer, and above all its RPC BUDGET.
 *
 * `getPositions` is the call an integration makes on every pool page for
 * every connected wallet, and the naive shape of it — one
 * `get_stake_wallet_address` plus one `get_storage_data` per lock period
 * — is thirteen round trips on a six-period pool. At toncenter's keyless
 * 1 rps that is thirteen seconds and a guaranteed 429. The tests here
 * assert the real HTTP count, not a mock's call count, so the budget
 * cannot regress quietly.
 *
 * Everything runs against committed captures of real mainnet responses.
 * ZERO NETWORK.
 */
import { Address, beginCell } from '@ton/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { addrKey } from '../core/address.js';
import { toBocBase64 } from '../core/boc.js';
import { GetMethodError, ValidationError } from '../core/errors.js';
import { resolveStakeWalletAddress } from '../chain/derive.js';
import { readPoolStorage } from '../chain/pool.js';
import type { PoolsPage } from '../api/types.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider, fixtureCall } from '../../test/mock-provider.js';
import type { MockProvider } from '../../test/mock-provider.js';
import { createContext } from './options.js';
import type { ClientContext } from './options.js';
import {
  getJetton,
  getJettonBalance,
  getLockPeriods,
  getPool,
  getPools,
  getPosition,
  getPositions,
  getTonBalance,
} from './reads.js';

/** SAUD: three lock periods, which is what makes the budget visible. */
const POOL = 'EQBQBgjJJfnfshWaDrIznO4DM8nPhBzVXS0BpdvnNzqYH-Qw';
/** ARNI_STONFI: one period, seven reward jettons, a real staked jetton. */
const MULTI_STREAM = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const STAKED_JETTON = 'EQCgLnpHs2Cer8zoRPII_sb5W6t1LaXExPnBXJDg8-GXuHVM';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
/** That owner's jetton wallet under `STAKED_JETTON`, per the capture. */
const OWNER_JETTON_WALLET = 'EQBV0HR40RX-D0p52k94aQxeTQ9Fv1aIsF-dJuVEea83URr_';
const NEVER_DEPLOYED = 'EQAYf8F3AWnNRHrIwUEMH_ZJSjiecYgt_5QlL1bcCAx72w-6';

/** The three periods SAUD offers, ascending — 90 / 180 / 360 days. */
const PERIOD_SECONDS = [7_776_000, 15_552_000, 31_104_000];
/** The one the fixture staker "holds". */
const HELD_INDEX = 1;

interface WireItem {
  type: string;
  value: unknown;
}

/** Every SAUD StakeWallet address for `OWNER`, derived offline. */
let walletAddresses: string[] = [];

beforeAll(async () => {
  const storage = await readPoolStorage(createMockProvider(), POOL);
  walletAddresses = storage.lockPeriods.map((period) => {
    const address = resolveStakeWalletAddress(storage, OWNER, period.seconds);
    if (!address) throw new Error(`no stake wallet for ${String(period.seconds)}s`);
    return address;
  });
  expect(storage.lockPeriods.map((period) => period.seconds)).toEqual(PERIOD_SECONDS);
});

function addressSlot(value: string): WireItem {
  return { type: 'cell', value: toBocBase64(beginCell().storeAddress(Address.parse(value)).endCell()) };
}

/**
 * `/accountStates` for the three derived addresses, with only one active
 * — and the other two OMITTED rather than returned as `nonexist`, which
 * is what the live endpoint does (measured: three in, two out).
 */
function accountStatesCapture(activeIndexes: number[]): FixtureCall {
  return {
    label: 'accountStates/derived-stake-wallets',
    why: 'Synthesized: the endpoint OMITS accounts it has never seen, so the response is short on purpose.',
    request: {
      kind: 'GET',
      path: '/accountStates',
      params: { address: walletAddresses, include_boc: 'false' },
    },
    response: {
      status: 200,
      body: {
        accounts: activeIndexes.map((index) => ({
          address: addrKey(walletAddresses[index] ?? ''),
          balance: '52000000',
          status: 'active',
          last_transaction_lt: '61972846000001',
        })),
      },
    },
  };
}

/**
 * A real StakeWallet capture, re-pointed at one of SAUD's derived
 * addresses. Only the three identity slots are rewritten — the balances,
 * the unstake queue and the rewards dict are untouched mainnet data.
 */
function stakeWalletCapture(index: number, patch: (stack: WireItem[]) => WireItem[] = (s) => s): FixtureCall {
  const body = fixtureCall('stake-wallet/with-requests-and-rewards').response.body as {
    stack: WireItem[];
  };
  const stack = [...body.stack];
  stack[0] = addressSlot(POOL);
  stack[1] = addressSlot(OWNER);
  stack[2] = { type: 'num', value: `0x${(PERIOD_SECONDS[index] ?? 0).toString(16)}` };

  return {
    label: `stake-wallet/derived-${String(index)}`,
    why: 'Synthesized from stake-wallet/with-requests-and-rewards; only pool, owner and lock_period are rewritten.',
    request: {
      kind: 'runGetMethod',
      address: walletAddresses[index] ?? '',
      method: 'get_storage_data',
      stack: [],
    },
    response: { status: 200, body: { ...body, stack: patch(stack) } },
  };
}

function positionsProvider(extra: FixtureCall[] = []): MockProvider {
  return createMockProvider({
    overrides: [accountStatesCapture([HELD_INDEX]), stakeWalletCapture(HELD_INDEX), ...extra],
  });
}

function chainOnly(provider: MockProvider): ClientContext {
  return createContext({ provider, apiBaseUrl: null });
}

describe('getPositions — the RPC budget', () => {
  it('costs 1 + 1 + K round trips, not 1 + N', async () => {
    const provider = positionsProvider();
    const positions = await getPositions(chainOnly(provider), POOL, OWNER);

    // 1 pool read + 1 batched account probe + 1 read for the single
    // period the staker actually holds. The three StakeWallet ADDRESSES
    // were derived offline from data the pool read already returned.
    expect(provider.httpRequests).toBe(3);
    expect(positions).toHaveLength(1);

    // And the derivation really did replace a per-period get method.
    expect(provider.getMethodCalls.get_stake_wallet_address).toBeUndefined();
    expect(provider.getMethodCalls.get_storage_data).toBe(2);
    expect(provider.calls.getAccountStates).toBe(1);
  });

  it('reads exactly K StakeWallets when the staker holds several', async () => {
    const provider = createMockProvider({
      overrides: [
        accountStatesCapture([0, 2]),
        stakeWalletCapture(0),
        stakeWalletCapture(2),
      ],
    });
    const positions = await getPositions(chainOnly(provider), POOL, OWNER);

    expect(positions).toHaveLength(2);
    expect(provider.httpRequests).toBe(4);
    expect(positions.map((position) => position.lockPeriod.seconds)).toEqual([
      PERIOD_SECONDS[0],
      PERIOD_SECONDS[2],
    ]);
  });

  it('stops after the account probe when the staker holds nothing', async () => {
    const provider = createMockProvider({ overrides: [accountStatesCapture([])] });
    expect(await getPositions(chainOnly(provider), POOL, OWNER)).toEqual([]);
    expect(provider.httpRequests).toBe(2);
  });
});

describe('getPositions — what it returns', () => {
  it('omits periods with no on-chain state instead of null-padding them', async () => {
    const positions = await getPositions(chainOnly(positionsProvider()), POOL, OWNER);
    expect(positions.map((position) => position.lockPeriod.days)).toEqual([180]);
  });

  it('reports the free balance as `staked`, not `staked - requested`', async () => {
    const [position] = await getPositions(chainOnly(positionsProvider()), POOL, OWNER);
    expect(position).toBeDefined();
    if (!position) return;

    // `jetton_balance` and `total_requested_jettons` are DISJOINT: an
    // unstake request moves the amount out of the first and into the
    // second (stake_wallet/main.fc:193-195). This capture is the case
    // that makes the difference visible — the staker queued nearly
    // everything, so `staked - requested` would be a large negative,
    // clamp to zero, and hide the whole free balance.
    expect(position.staked).toBe(8_749n);
    expect(position.requested).toBe(1_435_605_908_700_000n);
    expect(position.available).toBe(position.staked);
  });

  it('exposes the whole holding as `total`, which no other field carries', async () => {
    // This capture is the case that makes it matter: the staker queued
    // 1.4355e15 and left 8749 behind, so `staked` — which used to be the
    // only "how much is mine in this pool" field, and is identical to
    // `available` — renders 8749 base units and hides 99.999999% of the
    // position. `total` is the number a balance line has to show.
    const [position] = await getPositions(chainOnly(positionsProvider()), POOL, OWNER);
    expect(position).toBeDefined();
    if (!position) return;

    expect(position.total).toBe(position.staked + position.requested);
    expect(position.total).toBe(1_435_605_908_708_749n);
    // The three quantities are distinct, and only one of them is the
    // staker's holding in the pool.
    expect(position.total).not.toBe(position.staked);
    expect(position.total).not.toBe(position.available);
  });

  it('carries the queue, split into matured and still-locked', async () => {
    const provider = positionsProvider();
    // A fixed clock, so the split is a fact rather than a date.
    const ctx = createContext({
      provider,
      apiBaseUrl: null,
      // The single request was filed at 1781998409 under a 180-day lock.
      now: () => (1_781_998_409 + PERIOD_SECONDS[HELD_INDEX]!) * 1000,
    });

    const [position] = await getPositions(ctx, POOL, OWNER);
    expect(position?.unstakeRequests).toHaveLength(1);
    // Maturity is INCLUSIVE — `udict_get_preveq?` is "previous or EQUAL"
    // (stake_wallet/main.fc:223), so the request pays out this second.
    expect(position?.matured).toBe(1_435_605_908_700_000n);
    expect(position?.maturing).toBe(0n);
  });

  it('takes the unstake fee from the pool when the wallet was never credited', async () => {
    // `max_deposit == 0` is the marker for an un-credited StakeWallet:
    // slots 9-13 read back as zeros that mean UNKNOWN, not "free".
    const provider = positionsProvider([
      stakeWalletCapture(HELD_INDEX, (stack) => {
        const patched = [...stack];
        patched[9] = { type: 'num', value: '0x0' }; // unstake_commission
        patched[10] = { type: 'num', value: '0x0' }; // unstake_fee
        patched[12] = { type: 'num', value: '0x0' }; // max_deposit
        return patched;
      }),
    ]);

    const [position] = await getPositions(chainOnly(provider), POOL, OWNER);
    expect(position?.unstakeFeeNano).toBe(300_000_000n);
    expect(position?.unstakeCommissionBps).toBe(500);
  });

  it('projects one pending-reward row per pool stream, zeros included', async () => {
    // ARNI_STONFI has seven reward jettons and one lock period. The
    // wallet's own rewards dict is emptied so every row comes from a
    // zero checkpoint — which is exactly what the contract reads for a
    // holder it has never settled (staking_pool/functions.fc:80).
    const storage = await readPoolStorage(createMockProvider(), MULTI_STREAM);
    const wallet = resolveStakeWalletAddress(storage, OWNER, storage.lockPeriods[0]!.seconds);
    expect(wallet).not.toBeNull();
    if (!wallet) return;

    const body = fixtureCall('stake-wallet/with-requests-and-rewards').response.body as {
      stack: WireItem[];
    };
    const stack = [...body.stack];
    stack[0] = addressSlot(MULTI_STREAM);
    stack[1] = addressSlot(OWNER);
    stack[2] = { type: 'num', value: `0x${storage.lockPeriods[0]!.seconds.toString(16)}` };
    stack[4] = { type: 'list', value: [] }; // rewards_dict = null

    const provider = createMockProvider({
      overrides: [
        {
          label: 'accountStates/arni-stonfi-position',
          why: 'Synthesized: one active derived StakeWallet.',
          request: {
            kind: 'GET',
            path: '/accountStates',
            params: { address: [wallet], include_boc: 'false' },
          },
          response: {
            status: 200,
            body: {
              accounts: [
                {
                  address: addrKey(wallet),
                  balance: '52000000',
                  status: 'active',
                  last_transaction_lt: '1',
                },
              ],
            },
          },
        },
        {
          label: 'stake-wallet/arni-stonfi-position',
          why: 'Synthesized from the real capture with an empty rewards dict.',
          request: { kind: 'runGetMethod', address: wallet, method: 'get_storage_data', stack: [] },
          response: { status: 200, body: { ...body, stack } },
        },
      ],
    });

    const [position] = await getPositions(chainOnly(provider), MULTI_STREAM, OWNER);
    expect(position?.pendingRewards).toHaveLength(7);
    // Nothing was fetched to label them — a position read does not pay
    // for display.
    expect(position?.pendingRewards.every((reward) => reward.jetton === null)).toBe(true);
    expect(provider.httpRequests).toBe(3);
  });
});

describe('getPosition — null is not an error', () => {
  it('answers null when the StakeWallet has no code', async () => {
    const provider = createMockProvider({
      overrides: [
        {
          label: 'stake-wallet/derived-not-deployed',
          why: 'A never-deployed account: HTTP 200 with exit_code -13.',
          request: {
            kind: 'runGetMethod',
            address: walletAddresses[0] ?? '',
            method: 'get_storage_data',
            stack: [],
          },
          response: fixtureCall('pool/not-deployed').response,
        },
      ],
    });

    expect(await getPosition(chainOnly(provider), POOL, OWNER, 90)).toBeNull();
    // The pool read plus the one probe. No account-state batch: a single
    // position does not need one.
    expect(provider.httpRequests).toBe(2);
  });

  it('answers null for a lock period the pool does not offer', async () => {
    const provider = createMockProvider();
    expect(await getPosition(chainOnly(provider), POOL, OWNER, 7)).toBeNull();
    expect(provider.httpRequests).toBe(1);
  });

  it('THROWS on a real RPC failure rather than reporting "no position"', async () => {
    const provider = createMockProvider({
      overrides: [
        {
          label: 'stake-wallet/derived-broken',
          why: 'A deployed contract whose get method exits non-zero — an error, not an empty position.',
          request: {
            kind: 'runGetMethod',
            address: walletAddresses[0] ?? '',
            method: 'get_storage_data',
            stack: [],
          },
          response: { status: 200, body: { gas_used: 500, exit_code: 11, stack: [] } },
        },
      ],
    });

    await expect(getPosition(chainOnly(provider), POOL, OWNER, 90)).rejects.toBeInstanceOf(
      GetMethodError,
    );
  });

  it('returns the position when there is one', async () => {
    const position = await getPosition(chainOnly(positionsProvider()), POOL, OWNER, 180);
    expect(position?.lockPeriod.seconds).toBe(PERIOD_SECONDS[HELD_INDEX]);
    expect(position?.poolAddress).toBe(POOL);
    expect(position?.ownerAddress).toBe(OWNER);
    expect(position?.stakeWalletAddress).toBe(walletAddresses[HELD_INDEX]);
    expect(position?.isActive).toBe(true);
  });
});

describe('getPool', () => {
  it('resolves the staked jetton off the chain in chain-only mode', async () => {
    const provider = createMockProvider();
    const pool = await getPool(chainOnly(provider), MULTI_STREAM, {
      resolveRewardJettons: false,
    });

    expect(pool.address).toBe(MULTI_STREAM);
    expect(pool.poolId).toBe(239);
    // The MASTER comes off the chain even when a directory is present:
    // `stake()` derives the staker's own jetton wallet from it.
    expect(pool.stakedJetton.address).toBe(STAKED_JETTON);
    expect(pool.stakedJetton.decimals).toBe(9);
    // `lockJetton` is the same object under the contract's own name.
    expect(pool.lockJetton).toBe(pool.stakedJetton);

    // Nothing the directory would have supplied is invented.
    expect(pool.listing).toBeNull();
    expect(pool.indicative).toBeNull();
    expect(pool.rewardStreams).toHaveLength(7);
    expect(pool.rewardStreams.every((stream) => stream.jetton === null)).toBe(true);

    // Pool storage, the lock wallet's `get_wallet_data`, and `/metadata`.
    expect(provider.httpRequests).toBe(3);
  });

  it('layers the directory on top, joined by the pool jetton WALLET', async () => {
    const provider = createMockProvider();
    const chain = await getPool(chainOnly(provider), MULTI_STREAM, {
      resolveRewardJettons: false,
    });
    const rewardWallet = chain.rewardStreams[0]?.poolJettonWallet ?? '';

    const page: unknown = {
      generated_at: 1_780_000_000,
      count: 1,
      limit: 1,
      offset: 0,
      pools: [
        {
          address: MULTI_STREAM,
          name: 'ARNI_STONFI',
          pool_id: 239,
          factory_address: 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I',
          url: 'https://jvault.xyz/staking/v2/pools/arni_stonfi',
          image_url: null,
          creator_address: 'EQCBc0qq4qd3BnAS90AZOheQ_sHItHsC7nrJfODZq5w1dzzA',
          indexed_at: 1_770_000_000,
          contract_version: 15,
          is_inited: true,
          is_listed: true,
          is_featured: false,
          has_active_rewards: true,
          has_whitelist: false,
          chain_state_as_of: 1_780_000_000,
          staked_jetton: {
            minter_address: STAKED_JETTON,
            symbol: 'ARNI-STON LP',
            name: 'ARNI/STON pool',
            decimals: 9,
            image_url: null,
          },
          min_deposit: '500000000000',
          max_deposit: '50000000000000',
          tvl: '50162868544000',
          tvl_weighted: '50162868544000',
          rewards_commission_bp: 200,
          lock_periods: [],
          reward_jettons: [
            {
              minter_address: 'EQBynBO23ywHy_CgarY9NK9FTz0yDsG82PtcbSTQgGoXwiuA',
              symbol: 'ARNI',
              name: 'Arni',
              decimals: 9,
              image_url: null,
              pool_reward_wallet: rewardWallet,
              active_streams: 1,
              live_streams: 1,
              daily_distribution: '1000',
            },
          ],
          indicative: null,
        },
      ],
    };

    const api = createMockProvider();
    const ctx = createContext({
      provider: api,
      fetch: (url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: () =>
            Promise.resolve(
              JSON.stringify(url.includes('reward-streams') ? { streams: [] } : page),
            ),
        }),
    });

    const pool = await getPool(ctx, MULTI_STREAM, { resolveRewardJettons: false });

    expect(pool.listing?.name).toBe('ARNI_STONFI');
    expect(pool.listing?.isListed).toBe(true);
    // The join is by WALLET — the on-chain dict key — so the label lands
    // on the right stream and nowhere else.
    expect(pool.rewardStreams[0]?.jetton?.symbol).toBe('ARNI');
    expect(pool.rewardStreams[0]?.apiJoin).toBe('wallet');
    expect(pool.rewardStreams[1]?.jetton).toBeNull();
    expect(pool.rewardStreams[1]?.apiJoin).toBe('none');
    // The directory's staked-jetton metadata is accepted only because it
    // names the same master the chain did.
    expect(pool.stakedJetton.symbol).toBe('ARNI-STON LP');
  });

  it('refuses directory metadata that names a different staked jetton', async () => {
    // The chain wins the IDENTITY of the staked token — `stake()` derives
    // the staker's own jetton wallet from it — so a directory row that
    // disagrees contributes nothing at all, not even a symbol.
    const ctx = createContext({
      provider: createMockProvider(),
      fetch: (url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: () =>
            Promise.resolve(
              JSON.stringify(
                url.includes('reward-streams')
                  ? { streams: [] }
                  : {
                      pools: [
                        {
                          ...mismatchedPool(),
                          staked_jetton: {
                            minter_address: NEVER_DEPLOYED,
                            symbol: 'WRONG',
                            name: 'Not this token',
                            decimals: 6,
                            image_url: null,
                          },
                        },
                      ],
                    },
              ),
            ),
        }),
    });

    const pool = await getPool(ctx, MULTI_STREAM, { resolveRewardJettons: false });
    expect(pool.stakedJetton.address).toBe(STAKED_JETTON);
    // 9 from the chain, not the 6 the directory claimed — a wrong scale
    // is a 1000x display bug.
    expect(pool.stakedJetton.decimals).toBe(9);
    expect(pool.stakedJetton.symbol).not.toBe('WRONG');
    // The rest of the row is still usable: only the jetton was refused.
    expect(pool.listing?.name).toBe('ARNI_STONFI');
  });

  it('degrades to chain-only when the directory fails', async () => {
    const ctx = createContext({
      provider: createMockProvider(),
      fetch: () => Promise.reject(new Error('directory is down')),
    });

    const pool = await getPool(ctx, MULTI_STREAM, { resolveRewardJettons: false });
    // Complete, money-safe, and honest about what it does not know.
    expect(pool.tvl).toBe(50_162_868_544_000n);
    expect(pool.listing).toBeNull();
  });
});

describe('getPool then getPositions — reward labels survive the hop', () => {
  /**
   * The chain fixtures for ONE ARNI_STONFI position: the batched account
   * probe plus the StakeWallet itself, re-pointed at the derived address.
   */
  async function positionFixtures(): Promise<{ wallet: string; calls: FixtureCall[] }> {
    const storage = await readPoolStorage(createMockProvider(), MULTI_STREAM);
    const seconds = storage.lockPeriods[0]?.seconds ?? 0;
    const wallet = resolveStakeWalletAddress(storage, OWNER, seconds);
    if (!wallet) throw new Error('no stake wallet derived for ARNI_STONFI');

    const body = fixtureCall('stake-wallet/with-requests-and-rewards').response.body as {
      stack: WireItem[];
    };
    const stack = [...body.stack];
    stack[0] = addressSlot(MULTI_STREAM);
    stack[1] = addressSlot(OWNER);
    stack[2] = { type: 'num', value: `0x${seconds.toString(16)}` };

    return {
      wallet,
      calls: [
        {
          label: 'accountStates/arni-stonfi-labelled',
          why: 'Synthesized: the one derived StakeWallet is active.',
          request: {
            kind: 'GET',
            path: '/accountStates',
            params: { address: [wallet], include_boc: 'false' },
          },
          response: {
            status: 200,
            body: {
              accounts: [
                {
                  address: addrKey(wallet),
                  balance: '52000000',
                  status: 'active',
                  last_transaction_lt: '1',
                },
              ],
            },
          },
        },
        {
          label: 'stake-wallet/arni-stonfi-labelled',
          why: 'Synthesized from the real capture; only the identity slots are rewritten.',
          request: { kind: 'runGetMethod', address: wallet, method: 'get_storage_data', stack: [] },
          response: { status: 200, body: { ...body, stack } },
        },
      ],
    };
  }

  /** A directory page describing every one of the pool's seven reward tokens. */
  function directoryPage(poolWallets: readonly string[]): Record<string, unknown> {
    return {
      generated_at: 1_780_000_000,
      count: 1,
      limit: 1,
      offset: 0,
      pools: [
        {
          ...mismatchedPool(),
          staked_jetton: {
            minter_address: STAKED_JETTON,
            symbol: 'ARNI-STON LP',
            name: 'ARNI/STON pool',
            decimals: 9,
            image_url: null,
          },
          reward_jettons: poolWallets.map((poolWallet, index) => ({
            // A distinct minter per wallet, so a label landing on the
            // wrong row is visible rather than coincidentally right.
            minter_address: syntheticMinter(index),
            symbol: `RWD${String(index)}`,
            name: `Reward ${String(index)}`,
            decimals: index === 0 ? 6 : 9,
            image_url: null,
            pool_reward_wallet: poolWallet,
            active_streams: 1,
            live_streams: 1,
            daily_distribution: '1000',
          })),
        },
      ],
    };
  }

  it('labels pendingRewards from the DIRECTORY, which is the default configuration', async () => {
    const { calls } = await positionFixtures();
    const provider = createMockProvider({ overrides: calls });
    const chainStreams = (await readPoolStorage(createMockProvider(), MULTI_STREAM)).rewardStreams;
    const poolWallets = chainStreams.map((stream) => stream.poolJettonWallet);
    expect(poolWallets).toHaveLength(7);

    const page = directoryPage(poolWallets);
    const ctx = createContext({
      provider,
      fetch: (url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: () =>
            Promise.resolve(JSON.stringify(url.includes('reward-streams') ? { streams: [] } : page)),
        }),
    });

    // The directory covers every stream, so nothing is resolved on chain
    // — which is exactly the state that used to leave the memo empty.
    const pool = await getPool(ctx, MULTI_STREAM);
    expect(pool.rewardStreams.map((stream) => stream.jetton?.symbol)).toEqual(
      poolWallets.map((_, index) => `RWD${String(index)}`),
    );

    const [position] = await getPositions(ctx, MULTI_STREAM, OWNER);
    expect(position).toBeDefined();
    if (!position) return;

    expect(position.pendingRewards).toHaveLength(7);
    for (const [index, reward] of position.pendingRewards.entries()) {
      expect(reward.poolJettonWallet).toBe(poolWallets[index]);
      // A label, not "178306615694 base units of EQBHNDC…".
      expect(reward.jetton?.symbol).toBe(`RWD${String(index)}`);
      expect(reward.jetton?.address).toBe(syntheticMinter(index));
      // And the SCALE, which is what turns base units into a number a
      // human can read. Row 0 is deliberately 6-decimal.
      expect(reward.jetton?.decimals).toBe(index === 0 ? 6 : 9);
    }
  });

  it('still labels them when reward-jetton resolution is switched off', async () => {
    // `resolveRewardJettons: false` is the list-rendering mode: it buys
    // no chain reads at all, so the directory is the ONLY possible source
    // of a label and the memo has to be seeded before that early return.
    const { calls } = await positionFixtures();
    const provider = createMockProvider({ overrides: calls });
    const poolWallets = (
      await readPoolStorage(createMockProvider(), MULTI_STREAM)
    ).rewardStreams.map((stream) => stream.poolJettonWallet);

    const page = directoryPage(poolWallets);
    const ctx = createContext({
      provider,
      fetch: (url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: () =>
            Promise.resolve(JSON.stringify(url.includes('reward-streams') ? { streams: [] } : page)),
        }),
    });

    await getPool(ctx, MULTI_STREAM, { resolveRewardJettons: false });
    const [position] = await getPositions(ctx, MULTI_STREAM, OWNER);
    expect(position?.pendingRewards[0]?.jetton?.symbol).toBe('RWD0');
  });

  it('refuses to label a stream the directory could not place unambiguously', async () => {
    // `pool_reward_wallet: null` is the backend saying its wallet ->
    // minter inversion was ambiguous. Guessing there would put one
    // token's name on another token's balance.
    const { calls } = await positionFixtures();
    const provider = createMockProvider({ overrides: calls });
    const poolWallets = (
      await readPoolStorage(createMockProvider(), MULTI_STREAM)
    ).rewardStreams.map((stream) => stream.poolJettonWallet);

    const page = directoryPage(poolWallets) as { pools: { reward_jettons: unknown[] }[] };
    const rows = page.pools[0]?.reward_jettons ?? [];
    rows[0] = { ...(rows[0] as Record<string, unknown>), pool_reward_wallet: null };

    const ctx = createContext({
      provider,
      fetch: (url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: () =>
            Promise.resolve(JSON.stringify(url.includes('reward-streams') ? { streams: [] } : page)),
        }),
    });

    await getPool(ctx, MULTI_STREAM, { resolveRewardJettons: false });
    const [position] = await getPositions(ctx, MULTI_STREAM, OWNER);
    expect(position?.pendingRewards[0]?.jetton).toBeNull();
    expect(position?.pendingRewards[1]?.jetton?.symbol).toBe('RWD1');
  });
});

/** A distinct, valid basechain address per reward-jetton row. */
function syntheticMinter(index: number): string {
  return Address.parse(`0:${(index + 0xa1).toString(16).padStart(2, '0').repeat(32)}`).toString({
    urlSafe: true,
    bounceable: true,
  });
}

/** The directory row the mismatch test corrupts one field of. */
function mismatchedPool(): Record<string, unknown> {
  return {
    address: MULTI_STREAM,
    name: 'ARNI_STONFI',
    pool_id: 239,
    factory_address: 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I',
    url: 'https://jvault.xyz/staking/v2/pools/arni_stonfi',
    image_url: null,
    creator_address: 'EQCBc0qq4qd3BnAS90AZOheQ_sHItHsC7nrJfODZq5w1dzzA',
    indexed_at: 1_770_000_000,
    contract_version: 15,
    is_inited: true,
    is_listed: true,
    is_featured: false,
    has_active_rewards: true,
    has_whitelist: false,
    chain_state_as_of: 1_780_000_000,
    min_deposit: '500000000000',
    max_deposit: '50000000000000',
    tvl: '50162868544000',
    tvl_weighted: '50162868544000',
    rewards_commission_bp: 200,
    lock_periods: [],
    reward_jettons: [],
    indicative: null,
  };
}

describe('the rest of the reads', () => {
  it('reads lock periods in one round trip', async () => {
    const provider = createMockProvider();
    const periods = await getLockPeriods(chainOnly(provider), POOL);
    expect(periods.map((period) => period.days)).toEqual([90, 180, 360]);
    expect(provider.httpRequests).toBe(1);
  });

  it('memoizes jetton metadata across calls', async () => {
    const provider = createMockProvider();
    const ctx = chainOnly(provider);

    const first = await getJetton(ctx, STAKED_JETTON);
    const second = await getJetton(ctx, STAKED_JETTON);

    expect(first.decimals).toBe(9);
    expect(second).toEqual(first);
    expect(provider.httpRequests).toBe(1);
  });

  it('reads a jetton balance, and calls a missing wallet zero', async () => {
    const walletData = fixtureCall('jetton-wallet/get_wallet_data');
    const provider = createMockProvider({
      overrides: [
        {
          label: 'jetton-wallet/owner',
          why: "Synthesized: the staker's own wallet under the staked jetton.",
          request: {
            kind: 'runGetMethod',
            address: OWNER_JETTON_WALLET,
            method: 'get_wallet_data',
            stack: [],
          },
          response: walletData.response,
        },
      ],
    });

    expect(await getJettonBalance(chainOnly(provider), STAKED_JETTON, OWNER)).toBeGreaterThan(0n);

    const missing = createMockProvider({
      overrides: [
        {
          label: 'jetton-wallet/never-deployed',
          why: 'A holder who has never touched this token: HTTP 200 with exit_code -13.',
          request: {
            kind: 'runGetMethod',
            address: OWNER_JETTON_WALLET,
            method: 'get_wallet_data',
            stack: [],
          },
          response: fixtureCall('pool/not-deployed').response,
        },
      ],
    });
    expect(await getJettonBalance(chainOnly(missing), STAKED_JETTON, OWNER)).toBe(0n);
  });

  it('reads a Gram balance, and reports a never-touched account as zero', async () => {
    const ctx = chainOnly(createMockProvider());
    expect(await getTonBalance(ctx, MULTI_STREAM)).toBeGreaterThan(0n);
    expect(await getTonBalance(chainOnly(createMockProvider()), NEVER_DEPLOYED)).toBe(0n);
  });

  it('names `apiBaseUrl` when getPools is called in chain-only mode', async () => {
    const ctx = chainOnly(createMockProvider());
    await expect(getPools(ctx)).rejects.toThrow(/apiBaseUrl/);
    await expect(getPools(ctx)).rejects.toBeInstanceOf(ValidationError);
  });

  it('returns the directory pages when there is a directory', async () => {
    let requests = 0;
    const ctx = createContext({
      provider: createMockProvider(),
      fetch: () => {
        requests += 1;
        const page: PoolsPage['pools'] = [];
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: () => Promise.resolve(JSON.stringify({ pools: page, count: 0 })),
        });
      },
    });

    expect(await getPools(ctx, { limit: 5 })).toEqual([]);
    expect(requests).toBe(1);
  });
});
