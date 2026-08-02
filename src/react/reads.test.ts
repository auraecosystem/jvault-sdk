// @vitest-environment jsdom
/**
 * The read hooks, against the same captures the client layer is tested
 * with — ZERO network, from `createMockProvider()` and a `fetch` that
 * replays a real API response.
 *
 * Two properties matter more than "it renders the data":
 *
 *  - **A hook whose argument is not known yet issues NO request.** That
 *    is asserted on `provider.httpRequests`, not on a spy, so it counts
 *    round trips that actually left the SDK.
 *  - **Every value comes from a `JVault` method.** Nothing in
 *    `src/react/` decodes or computes, so these tests only ever check
 *    that the binding is wired to the right method with the right
 *    arguments — the numbers themselves are the client suite's job.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, beginCell } from '@ton/core';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { toBocBase64 } from '../core/boc.js';
import { JVault } from '../client/jvault.js';
import type { FetchLike } from '../providers/http.js';
import type { FixtureCall, MockProvider } from '../../test/mock-provider.js';
import { createMockProvider, fixtureCall, jsonResponse } from '../../test/mock-provider.js';
import { JVaultProvider } from './context.js';
import {
  usePool,
  usePools,
  usePosition,
  usePositions,
  useReferral,
  useReferrerAccount,
} from './reads.js';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(cleanup);

/** ARNI_STONFI — one lock period, seven reward jettons. */
const POOL = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
const STAKE_WALLET = 'EQC-C2bgpHXXlbmE2dOg4GdT7-ZzmtfJ5Hj7Es4Cb4sCwgxM';
const PERIOD_SECONDS = 172_800;
const PERIOD_DAYS = 2;
/** A referrer whose ReferrerWallet is deployed and inited. */
const REFERRER = 'EQCovSj8c8Ik1I-RZt7dbIOEulYe-MfJ2SN5eMhxwfACvsM0';

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures');

/** The referral captures live outside the four files mock-provider loads. */
const REFERRAL_CALLS = (
  JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'derive-vectors.json'), 'utf8')) as {
    calls: FixtureCall[];
  }
).calls;

/** A real `GET /api/v1/staking/pools` response, captured from production. */
const POOLS_BODY = (
  JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'api-live-capture.json'), 'utf8')) as {
    pools: { body: { pools: { address: string }[] } };
  }
).pools.body;

interface WireItem {
  type: string;
  value: unknown;
}

function addressSlot(value: string): WireItem {
  return {
    type: 'cell',
    value: toBocBase64(beginCell().storeAddress(Address.parse(value)).endCell()),
  };
}

/** A real StakeWallet capture, re-pointed at this pool and staker. */
function stakeWalletCapture(): FixtureCall {
  const body = fixtureCall('stake-wallet/with-requests-and-rewards').response.body as {
    stack: WireItem[];
  };
  const stack = [...body.stack];
  stack[0] = addressSlot(POOL);
  stack[1] = addressSlot(OWNER);
  stack[2] = { type: 'num', value: `0x${PERIOD_SECONDS.toString(16)}` };
  return {
    label: 'stake-wallet/react',
    why: 'Synthesized from the real capture; identity slots re-pointed at ARNI_STONFI.',
    request: { kind: 'runGetMethod', address: STAKE_WALLET, method: 'get_storage_data', stack: [] },
    response: { status: 200, body: { ...body, stack } },
  };
}

function accountStatesCapture(address: string): FixtureCall {
  return {
    label: `accountStates/${address}`,
    why: 'Synthesized: the one derived StakeWallet the staker actually holds.',
    request: {
      kind: 'GET',
      path: '/accountStates',
      params: { address: [address], include_boc: 'false' },
    },
    response: {
      status: 200,
      body: {
        accounts: [
          {
            address: Address.parse(address).toRawString(),
            balance: '52000000',
            status: 'active',
            last_transaction_lt: '1',
          },
        ],
      },
    },
  };
}

function mockProvider(): MockProvider {
  return createMockProvider({
    overrides: [...REFERRAL_CALLS, stakeWalletCapture(), accountStatesCapture(STAKE_WALLET)],
  });
}

/** The directory, replaying the captured production response. */
const DIRECTORY: FetchLike = () => Promise.resolve(jsonResponse(200, POOLS_BODY));

function wrapperFor(client: JVault) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(JVaultProvider, { client, children });
  };
}

interface Harness {
  provider: MockProvider;
  wrapper: ReturnType<typeof wrapperFor>;
}

/** Chain-only by default: only `usePools` needs the directory. */
function harness(options: { directory?: boolean } = {}): Harness {
  const provider = mockProvider();
  const client = new JVault({
    provider,
    ...(options.directory ? { fetch: DIRECTORY } : { apiBaseUrl: null }),
    now: () => 1_782_000_000_000,
  });
  return { provider, wrapper: wrapperFor(client) };
}

describe('usePool', () => {
  it('goes loading -> pool', async () => {
    const { wrapper } = harness();
    const { result } = renderHook(() => usePool(POOL, { resolveRewardJettons: false }), { wrapper });

    expect(result.current.loading).toBe(true);
    await waitFor(() => {
      expect(result.current.data?.address).toBe(POOL);
    });
    expect(result.current.error).toBeUndefined();
    expect(result.current.loading).toBe(false);
    // Chain state, not a directory listing — the same object the client returns.
    expect(result.current.data?.lockPeriods[0]?.days).toBe(PERIOD_DAYS);
  });

  it('sits idle with no address, and starts the moment one arrives', async () => {
    const { provider, wrapper } = harness();
    const { result, rerender } = renderHook(
      ({ address }: { address: string | undefined }) =>
        usePool(address, { resolveRewardJettons: false }),
      { wrapper, initialProps: { address: undefined as string | undefined } },
    );

    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeUndefined();
    // The assertion that matters: not one round trip left the SDK.
    expect(provider.httpRequests).toBe(0);

    rerender({ address: POOL });
    await waitFor(() => {
      expect(result.current.data?.address).toBe(POOL);
    });
    expect(provider.httpRequests).toBeGreaterThan(0);
  });

  it('refetches on refresh(), against the chain', async () => {
    const { provider, wrapper } = harness();
    const { result } = renderHook(() => usePool(POOL, { resolveRewardJettons: false }), { wrapper });

    await waitFor(() => {
      expect(result.current.data).toBeDefined();
    });
    const first = provider.httpRequests;
    expect(first).toBeGreaterThan(0);

    act(() => {
      result.current.refresh();
    });
    await waitFor(() => {
      expect(provider.httpRequests).toBeGreaterThan(first);
    });
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.data?.address).toBe(POOL);
  });
});

describe('usePositions / usePosition', () => {
  it('returns the periods the staker actually holds', async () => {
    const { wrapper } = harness();
    const { result } = renderHook(() => usePositions(POOL, OWNER), { wrapper });

    await waitFor(() => {
      expect(result.current.data).toHaveLength(1);
    });
    expect(result.current.data?.[0]?.stakeWalletAddress).toBe(STAKE_WALLET);
    expect(result.current.data?.[0]?.lockPeriod.days).toBe(PERIOD_DAYS);
  });

  it('issues nothing until BOTH the pool and the wallet are known', async () => {
    const { provider, wrapper } = harness();
    const { result, rerender } = renderHook(
      ({ owner }: { owner: string | undefined }) => usePositions(POOL, owner),
      { wrapper, initialProps: { owner: undefined as string | undefined } },
    );

    expect(provider.httpRequests).toBe(0);
    expect(result.current.loading).toBe(false);

    rerender({ owner: OWNER });
    await waitFor(() => {
      expect(result.current.data).toHaveLength(1);
    });
  });

  it('answers one period, and stays idle without a lock period', async () => {
    const { provider, wrapper } = harness();
    const idle = renderHook(() => usePosition(POOL, OWNER, undefined), { wrapper });
    expect(provider.httpRequests).toBe(0);
    expect(idle.result.current.loading).toBe(false);
    idle.unmount();

    const { result } = renderHook(() => usePosition(POOL, OWNER, PERIOD_DAYS), { wrapper });
    await waitFor(() => {
      expect(result.current.data).not.toBeUndefined();
    });
    expect(result.current.data?.stakeWalletAddress).toBe(STAKE_WALLET);
  });
});

describe('usePools', () => {
  it('decodes the captured directory response', async () => {
    const { wrapper } = harness({ directory: true });
    const { result } = renderHook(() => usePools({ limit: 3 }), { wrapper });

    await waitFor(() => {
      expect(result.current.data).toBeDefined();
    });
    expect(result.current.data).toHaveLength(POOLS_BODY.pools.length);
    expect(result.current.data?.[0]?.address).toBe(POOLS_BODY.pools[0]?.address);
  });

  it('does not refetch when the query object is a fresh literal each render', async () => {
    let requests = 0;
    const counting: FetchLike = (...args) => {
      requests += 1;
      return DIRECTORY(...args);
    };
    const client = new JVault({ provider: mockProvider(), fetch: counting });
    const wrapper = wrapperFor(client);

    const { result, rerender } = renderHook(() => usePools({ limit: 3, sort: '-tvl' }), { wrapper });
    await waitFor(() => {
      expect(result.current.data).toBeDefined();
    });
    expect(requests).toBe(1);

    rerender();
    rerender();
    await act(async () => {
      await Promise.resolve();
    });
    expect(requests).toBe(1);
  });
});

describe('referral hooks', () => {
  it('resolves a code to a verdict', async () => {
    const { wrapper } = harness();
    const { result } = renderHook(() => useReferral(OWNER, REFERRER), { wrapper });

    await waitFor(() => {
      expect(result.current.data?.status).toBe('valid');
    });
    expect(result.current.data?.referrer?.referrerMainWallet).toBe(REFERRER);
  });

  it("answers 'none' for no code without touching the chain", async () => {
    const { provider, wrapper } = harness();
    const { result } = renderHook(() => useReferral(OWNER, null), { wrapper });

    await waitFor(() => {
      expect(result.current.data?.status).toBe('none');
    });
    expect(provider.httpRequests).toBe(0);
  });

  it('reads a referrer account, and stays idle without an owner', async () => {
    const { provider, wrapper } = harness();
    const idle = renderHook(() => useReferrerAccount(undefined), { wrapper });
    expect(provider.httpRequests).toBe(0);
    expect(idle.result.current.loading).toBe(false);
    idle.unmount();

    const { result } = renderHook(() => useReferrerAccount(REFERRER), { wrapper });
    await waitFor(() => {
      expect(result.current.data?.deployed).toBe(true);
    });
    expect(result.current.data?.ownerAddress).toBe(REFERRER);
  });
});
