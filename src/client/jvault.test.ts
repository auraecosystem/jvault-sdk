/**
 * The facade, end to end.
 *
 * The first test is the README's hello-world, run verbatim against
 * committed captures: directory -> pool -> position -> transaction ->
 * broadcast -> confirmation. If it ever needs a step the snippet does not
 * show, the snippet is wrong and this is where that surfaces.
 *
 * The second concern is `apiBaseUrl: null`. Chain-only is a SUPPORTED
 * mode, not a degraded one: exactly one method may fail in it, and the
 * tests below pin which one.
 */
import { Address, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { bocHashBase64, toBocBase64 } from '../core/boc.js';
import { InsufficientTonError, TransactionAbortedError, ValidationError } from '../core/errors.js';
import { toUnits } from '../core/units.js';
import type { PreparedTransaction, SendResult, Sender } from '../core/tx-types.js';
import { resolveStakeWalletAddress } from '../chain/derive.js';
import { readPoolStorage } from '../chain/pool.js';
import type { FetchLike } from '../providers/http.js';
import { tonConnectSender } from '../tonconnect/sender.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider, fixtureCall } from '../../test/mock-provider.js';
import type { MockProvider } from '../../test/mock-provider.js';
import { JVault } from './jvault.js';

const POOL = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
const OWNER_JETTON_WALLET = 'EQBV0HR40RX-D0p52k94aQxeTQ9Fv1aIsF-dJuVEea83URr_';
const STAKE_WALLET = 'EQC-C2bgpHXXlbmE2dOg4GdT7-ZzmtfJ5Hj7Es4Cb4sCwgxM';
const STAKED_JETTON = 'EQCgLnpHs2Cer8zoRPII_sb5W6t1LaXExPnBXJDg8-GXuHVM';
const PERIOD_SECONDS = 172_800;
const NEVER_DEPLOYED = 'EQAYf8F3AWnNRHrIwUEMH_ZJSjiecYgt_5QlL1bcCAx72w-6';

/** A message hash the `transactionsByMessage` captures answer for. */
const CONFIRMED_HASH = 'xDVzC54cBqgo6SYYZLHu20P4xYR6BGP2MJDWtveNvNk=';
const ABORTED_HASH = '2eSAQNyx7ggklHjBNWmLLcVJ8Nz88etnTLVJCJ/AngQ=';
const UNINDEXED_HASH = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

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

function jettonWalletCapture(address: string, balance: bigint): FixtureCall {
  const body = fixtureCall('jetton-wallet/get_wallet_data').response.body as { stack: WireItem[] };
  const stack = [...body.stack];
  stack[0] = { type: 'num', value: `0x${balance.toString(16)}` };
  return {
    label: `jetton-wallet/${address}`,
    why: 'Synthesized from jetton-wallet/get_wallet_data with a chosen balance.',
    request: { kind: 'runGetMethod', address, method: 'get_wallet_data', stack: [] },
    response: { status: 200, body: { ...body, stack } },
  };
}

function stakeWalletCapture(): FixtureCall {
  const body = fixtureCall('stake-wallet/with-requests-and-rewards').response.body as {
    stack: WireItem[];
  };
  const stack = [...body.stack];
  stack[0] = addressSlot(POOL);
  stack[1] = addressSlot(OWNER);
  stack[2] = { type: 'num', value: `0x${PERIOD_SECONDS.toString(16)}` };
  return {
    label: 'stake-wallet/hello-world',
    why: 'Synthesized from the real capture; identity slots re-pointed at ARNI_STONFI.',
    request: { kind: 'runGetMethod', address: STAKE_WALLET, method: 'get_storage_data', stack: [] },
    response: { status: 200, body: { ...body, stack } },
  };
}

function accountStatesCapture(address: string, status: string, balance = '52000000'): FixtureCall {
  return {
    label: `accountStates/${address}`,
    why: 'Synthesized: one derived StakeWallet the staker actually holds.',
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
            balance,
            status,
            last_transaction_lt: '1',
          },
        ],
      },
    },
  };
}

function walletOverrides(): FixtureCall[] {
  return [
    jettonWalletCapture(OWNER_JETTON_WALLET, 10_000_000_000_000n),
    stakeWalletCapture(),
    accountStatesCapture(STAKE_WALLET, 'active'),
    // The staker's own Gram balance, for the send preflight.
    accountStatesCapture(OWNER, 'active', '3500000000'),
  ];
}

/** A directory that publishes exactly the pool the captures describe. */
const DIRECTORY: FetchLike = (url: string) => {
  const body = url.includes('reward-streams')
    ? { streams: [], count: 0 }
    : {
        generated_at: 1_782_000_000,
        count: 1,
        limit: 100,
        offset: 0,
        pools: [
          {
            address: POOL,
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
            chain_state_as_of: 1_782_000_000,
            staked_jetton: {
              minter_address: STAKED_JETTON,
              symbol: 'ARNI-STON LP',
              name: 'ARNI/STON LP',
              decimals: 9,
              image_url: null,
            },
            min_deposit: '500000000000',
            max_deposit: '50000000000000',
            tvl: '50162868544000',
            tvl_weighted: '50162868544000',
            rewards_commission_bp: 200,
            lock_periods: [],
            reward_jettons: [],
            indicative: null,
          },
        ],
      };
  return Promise.resolve({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: () => Promise.resolve(JSON.stringify(body)),
  });
};

/** A `Sender` that signs nothing and reports whatever hash it is given. */
function scriptedSender(messageHash: string, address?: string): Sender & { sent: number } {
  const state = {
    sent: 0,
    ...(address === undefined ? {} : { address }),
    send(transaction: PreparedTransaction): Promise<SendResult> {
      state.sent += 1;
      const result: SendResult = {
        boc: toBocBase64(beginCell().storeUint(1, 8).endCell()),
        messageHash,
        summary: transaction.summary,
        // What a sender with no provider of its own reports: it
        // broadcast, and it cannot observe anything.
        confirmation: { status: 'unknown' },
        confirm: () => Promise.resolve({ status: 'unknown' as const }),
      };
      return Promise.resolve(result);
    },
  };
  return state;
}

function client(provider: MockProvider, chainOnly = false): JVault {
  return new JVault({
    provider,
    ...(chainOnly ? { apiBaseUrl: null } : { fetch: DIRECTORY }),
    now: () => 1_782_000_000_000,
  });
}

describe('the hello-world, verbatim', () => {
  it('goes directory -> pool -> position -> transaction -> confirmation', async () => {
    const provider = createMockProvider({ overrides: walletOverrides() });
    const jvault = client(provider);

    const pools = await jvault.getPools();
    expect(pools[0]?.address).toBe(POOL);

    const pool = await jvault.getPool(pools[0]?.address ?? '', { resolveRewardJettons: false });
    expect(pool.listing?.name).toBe('ARNI_STONFI');
    // The snippet reads `pool.lockJetton.decimals`; it is the contract's
    // own name for `stakedJetton`, and the same object.
    expect(pool.lockJetton).toBe(pool.stakedJetton);
    expect(pool.lockJetton.decimals).toBe(9);
    expect(pool.lockPeriods[0]?.days).toBe(2);

    const [position] = await jvault.getPositions(pool.address, OWNER);
    expect(position?.stakeWalletAddress).toBe(STAKE_WALLET);

    const tx = await jvault.stake({
      pool: pool.address,
      owner: OWNER,
      amount: toUnits('1000', pool.lockJetton.decimals),
      lockPeriodDays: pool.lockPeriods[0]?.days ?? 0,
      referrer: null,
    });

    expect(tx.messages[0]?.to).toBe(OWNER_JETTON_WALLET);
    expect(tx.summary).toEqual({
      kind: 'stake',
      poolAddress: POOL,
      amount: 1_000_000_000_000n,
      lockPeriodDays: 2,
    });

    const sender = scriptedSender(CONFIRMED_HASH, OWNER);
    const result = await jvault.send(sender, tx);

    expect(sender.sent).toBe(1);
    expect(result.summary).toBe(tx.summary);
    // The sender had no provider of its own; the client rebound
    // `confirm()` to its own, so this really polled.
    expect(await result.confirm()).toEqual({
      status: 'confirmed',
      txHash: 'pUo8VTPiuFqK0nyHHVhmXFwaiaaYnku4nK9bBHTQFzk=',
    });
  });
});

describe('chain-only mode', () => {
  it('names the option it needs — and nothing else stops working', async () => {
    const provider = createMockProvider({ overrides: walletOverrides() });
    const jvault = client(provider, true);

    await expect(jvault.getPools()).rejects.toBeInstanceOf(ValidationError);
    await expect(jvault.getPools()).rejects.toThrow(/apiBaseUrl/);

    // Everything else answers from the chain alone.
    const pool = await jvault.getPool(POOL, { resolveRewardJettons: false });
    expect(pool.tvl).toBe(50_162_868_544_000n);
    expect(pool.stakedJetton.decimals).toBe(9);
    expect(pool.listing).toBeNull();
    expect(pool.indicative).toBeNull();

    expect(await jvault.getLockPeriods(POOL)).toHaveLength(1);
    expect(await jvault.getPositions(POOL, OWNER)).toHaveLength(1);
    expect(await jvault.getPosition(POOL, OWNER, 2)).not.toBeNull();
    expect((await jvault.getJetton(STAKED_JETTON)).decimals).toBe(9);
    expect(await jvault.getJettonBalance(STAKED_JETTON, OWNER)).toBe(10_000_000_000_000n);
    expect(await jvault.getTonBalance(POOL)).toBeGreaterThan(0n);

    const tx = await jvault.stake({
      pool: POOL,
      owner: OWNER,
      amount: 1_000_000_000_000n,
      lockPeriodDays: 2,
    });
    expect(tx.messages).toHaveLength(1);

    const result = await jvault.send(scriptedSender(CONFIRMED_HASH), tx);
    expect(result.confirmation?.status).toBe('confirmed');
  });
});

describe('send', () => {
  const tx: PreparedTransaction = {
    messages: [{ to: POOL, valueNano: 100_000_000n }],
    validUntil: 1_782_000_300,
    summary: { kind: 'claim-commissions', poolAddress: POOL },
    totalValueNano: 100_000_000n,
  };

  it('rejects before the prompt when the wallet cannot cover the fees', async () => {
    const provider = createMockProvider();
    const sender = scriptedSender(CONFIRMED_HASH, NEVER_DEPLOYED);

    await expect(client(provider, true).send(sender, tx)).rejects.toBeInstanceOf(
      InsufficientTonError,
    );
    // The wallet was never asked.
    expect(sender.sent).toBe(0);
  });

  it('skips the check, and its round trip, when preflight is off', async () => {
    const provider = createMockProvider();
    const sender = scriptedSender(CONFIRMED_HASH, NEVER_DEPLOYED);

    await client(provider, true).send(sender, tx, {
      preflight: 'off',
      waitForConfirmation: false,
    });

    expect(sender.sent).toBe(1);
    expect(provider.calls.getAccountState).toBe(0);
  });

  it('reports a shortfall through the callback in warn mode', async () => {
    const provider = createMockProvider();
    const seen: InsufficientTonError[] = [];

    await client(provider, true).send(
      scriptedSender(CONFIRMED_HASH, NEVER_DEPLOYED),
      tx,
      {
        preflight: 'warn',
        waitForConfirmation: false,
        onInsufficientTon: (error) => seen.push(error),
      },
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]?.balanceNano).toBe(0n);
    expect(seen[0]?.requiredNano).toBe(100_000_000n + 30_000_000n);
  });

  it('fails OPEN when the balance cannot be read at all', async () => {
    // A preflight exists to give a better error than the wallet's, never
    // to become a new reason a valid transaction cannot be sent.
    const provider = createMockProvider();
    const sender = scriptedSender(CONFIRMED_HASH, STAKE_WALLET);

    await client(provider, true).send(sender, tx, { waitForConfirmation: false });
    expect(sender.sent).toBe(1);
  });

  it('throws TransactionAbortedError for a transaction that reverted on chain', async () => {
    // The only outcome that cost the user gas is the only one that is an
    // error.
    await expect(
      client(createMockProvider(), true).send(scriptedSender(ABORTED_HASH), tx, {
        preflight: 'off',
      }),
    ).rejects.toBeInstanceOf(TransactionAbortedError);
  });

  it("resolves 'sent' — not an error — while the message is still landing", async () => {
    const result = await client(createMockProvider(), true).send(
      scriptedSender(UNINDEXED_HASH),
      tx,
      { preflight: 'off', confirmationTimeoutMs: 0 },
    );
    expect(result.confirmation).toEqual({ status: 'sent' });
  });

  it('leaves the sender’s own answer alone when it already confirmed', async () => {
    const provider = createMockProvider();
    const sender: Sender = {
      send: (transaction) =>
        Promise.resolve({
          boc: 'x',
          messageHash: 'y',
          summary: transaction.summary,
          confirmation: { status: 'confirmed', txHash: 'already-known' },
          confirm: () => Promise.resolve({ status: 'confirmed', txHash: 'already-known' }),
        }),
    };

    const result = await client(provider, true).send(sender, tx);
    expect(result.confirmation).toEqual({ status: 'confirmed', txHash: 'already-known' });
    // Nothing was polled a second time.
    expect(provider.calls.findTransactionByInMessage).toBe(0);
  });

  it('signs an array of transactions in order, one prompt each', async () => {
    const sender = scriptedSender(CONFIRMED_HASH);
    const results = await client(createMockProvider(), true).send(sender, [tx, tx], {
      preflight: 'off',
    });

    expect(sender.sent).toBe(2);
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.confirmation?.status === 'confirmed')).toBe(true);
  });
});

describe('send through a real tonConnectSender', () => {
  it('injects the client’s provider so the integrator never wires it twice', async () => {
    const boc = toBocBase64(beginCell().storeUint(0xdeadbeef, 32).endCell());
    const messageHash = bocHashBase64(boc);

    const provider = createMockProvider({
      overrides: [
        {
          label: 'transactionsByMessage/tonconnect',
          why: 'Synthesized for the BOC the stub wallet returns.',
          request: {
            kind: 'GET',
            path: '/transactionsByMessage',
            params: { msg_hash: messageHash, direction: 'in', limit: '1' },
          },
          response: {
            status: 200,
            body: {
              transactions: [
                { hash: 'tc-hash', description: { aborted: false, action: { success: true } } },
              ],
            },
          },
        },
      ],
    });

    // A TonConnect stub, built WITHOUT a provider — exactly what
    // `tonConnectSender(tonConnectUI)` produces in the README snippet.
    const sender = tonConnectSender({
      sendTransaction: () => Promise.resolve({ boc }),
      account: { address: Address.parse(POOL).toRawString(), chain: '-239' },
    });

    const jvault = client(provider, true);
    const result = await jvault.send(sender, {
      messages: [{ to: POOL, valueNano: 1_000_000n }],
      validUntil: 1_782_000_300,
      summary: { kind: 'claim-commissions', poolAddress: POOL },
      totalValueNano: 1_000_000n,
    });

    expect(result.confirmation).toEqual({ status: 'confirmed', txHash: 'tc-hash' });
    // The balance preflight ran against the client's provider, using the
    // address TON Connect reported — the sender itself was built without
    // one and could not have done it.
    expect(provider.calls.getAccountState).toBe(1);
  });
});

/* A guard on the fixtures the tests above lean on. */
describe('fixture sanity', () => {
  it('derives the StakeWallet the captures are pointed at', async () => {
    const storage = await readPoolStorage(createMockProvider(), POOL);
    expect(resolveStakeWalletAddress(storage, OWNER, PERIOD_SECONDS)).toBe(STAKE_WALLET);
  });
});
