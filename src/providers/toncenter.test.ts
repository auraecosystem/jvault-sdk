import { Cell, TupleReader, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_ADDRESSES,
  FIXTURE_LOCK_PERIOD_SECONDS,
  createFixtureFetch,
  fixtureCall,
  jsonResponse,
} from '../../test/mock-provider.js';
import { addrKey, parseAddress, toFriendly } from '../core/address.js';
import { ContractNotDeployedError, GetMethodError, ProviderError } from '../core/errors.js';
import { createManualClock } from './manual-clock.js';
import type { FetchLike } from './http.js';
import { ToncenterProvider, decodeStackItem } from './toncenter.js';

/**
 * Everything here runs against the committed captures — real mainnet
 * responses, zero network. The wire quirks asserted below are the ones
 * that silently corrupt a naive client, so each has its own test.
 */

function provider(fetch: FetchLike, options: Record<string, unknown> = {}) {
  return new ToncenterProvider({
    fetch,
    rps: 1_000_000,
    maxConcurrent: 1_000_000,
    ...options,
  });
}

const fixtureProvider = () => {
  const transport = createFixtureFetch();
  return { transport, tc: provider(transport.fetch) };
};

async function settle(clock: ReturnType<typeof createManualClock>, ms: number, steps = 60) {
  for (let i = 0; i < steps; i += 1) {
    await Promise.resolve();
    clock.advance(ms / steps);
  }
  await Promise.resolve();
}

describe('decodeStackItem — the toncenter v3 wire traps', () => {
  it('reads an EMPTY LIST as null, which is how a null cell arrives', () => {
    // The single most damaging quirk. `whitelist` and an empty
    // `reward_jettons` come back as `{"type":"list","value":[]}`, and a
    // decoder that builds a tuple from it makes `readCellOpt()` throw on
    // data that is simply absent.
    expect(decodeStackItem({ type: 'list', value: [] })).toEqual({ type: 'null' });
    expect(decodeStackItem({ type: 'tuple', value: [] })).toEqual({ type: 'null' });
  });

  it('reads a non-empty list as a tuple', () => {
    const decoded = decodeStackItem({
      type: 'list',
      value: [
        { type: 'num', value: '1' },
        { type: 'num', value: '2' },
      ],
    });
    expect(decoded).toEqual({
      type: 'tuple',
      items: [
        { type: 'int', value: 1n },
        { type: 'int', value: 2n },
      ],
    });
  });

  it('reads 0x-prefixed, plain and NEGATIVE numbers', () => {
    // FunC's `true` comes back as the string `-0x1`; `BigInt()` handles
    // the 0x prefix but not a sign in front of it.
    expect(decodeStackItem({ type: 'num', value: '-0x1' })).toEqual({ type: 'int', value: -1n });
    expect(decodeStackItem({ type: 'num', value: '0xef' })).toEqual({ type: 'int', value: 239n });
    expect(decodeStackItem({ type: 'num', value: '12345' })).toEqual({
      type: 'int',
      value: 12345n,
    });
    expect(decodeStackItem({ type: 'num', value: ' -42 ' })).toEqual({ type: 'int', value: -42n });
  });

  it('keeps cell and slice tags apart, and both hold a real Cell', () => {
    const boc = beginCell().storeUint(7, 8).endCell().toBoc({ idx: false, crc32: false });
    const base64 = boc.toString('base64');
    expect(decodeStackItem({ type: 'cell', value: base64 })).toMatchObject({ type: 'cell' });
    expect(decodeStackItem({ type: 'slice', value: base64 })).toMatchObject({ type: 'slice' });
  });
});

describe('ToncenterProvider.runGetMethod — captured mainnet stacks', () => {
  it('decodes the pool 19-tuple, nulls included', async () => {
    const { tc } = fixtureProvider();
    const { stack, exitCode } = await tc.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_storage_data',
    });

    // staking_pool/get_methods.fc:43-65.
    expect(exitCode).toBe(0);
    expect(stack).toHaveLength(19);
    const reader = new TupleReader(stack);
    expect(reader.readBoolean()).toBe(true); // init?
    expect(reader.readNumber()).toBe(239); // pool_id, wire `0xef`
    reader.skip(2); // admin_address, creator_address
    expect(reader.readCell()).toBeInstanceOf(Cell); // stake_wallet_code — slot 4 is a CELL
    expect(reader.readAddress().toString()).toBeTruthy(); // lock_wallet_address
    reader.skip(4); // tvl, tvl_with_multipliers, min_deposit, max_deposit
    expect(reader.readCellOpt()).toBeInstanceOf(Cell); // reward_jettons dict
    expect(reader.readNumber()).toBe(7); // reward_jettons_count
    expect(reader.readNumber()).toBe(6); // rewards_deposits_count
    expect(reader.readCellOpt()).toBeInstanceOf(Cell); // lock_periods dict
    // The whitelist. Arrives as an empty list; anything but null here and
    // this read throws.
    expect(reader.readCellOpt()).toBeNull();
    expect(reader.readBigNumber()).toBe(300_000_000n); // unstake_fee — nanoTON, unlike every other amount
  });

  it('decodes an uninited pool: init? false and empty dicts', async () => {
    const { tc } = fixtureProvider();
    const { stack } = await tc.runGetMethod({
      address: FIXTURE_ADDRESSES.poolUninited,
      method: 'get_storage_data',
    });
    const reader = new TupleReader(stack);
    expect(reader.readBoolean()).toBe(false);
    reader.skip(9);
    expect(reader.readCellOpt()).toBeNull(); // reward_jettons — never funded
  });

  it('decodes the stake-wallet 15-tuple, with minter_address LAST', async () => {
    const { tc } = fixtureProvider();
    const { stack } = await tc.runGetMethod({
      address: FIXTURE_ADDRESSES.stakeWallet,
      method: 'get_storage_data',
    });

    // stake_wallet/get_methods.fc:13-31.
    expect(stack).toHaveLength(15);
    const reader = new TupleReader(stack);
    expect(toFriendly(reader.readAddress())).toBe(FIXTURE_ADDRESSES.poolWithStaker);
    expect(toFriendly(reader.readAddress())).toBe(FIXTURE_ADDRESSES.staker);
    expect(reader.readNumber()).toBe(FIXTURE_LOCK_PERIOD_SECONDS);
    expect(reader.readBigNumber()).toBe(8_749n); // jetton_balance
    expect(reader.readCellOpt()).toBeInstanceOf(Cell); // rewards_dict — non-empty
    expect(reader.readCellOpt()).toBeInstanceOf(Cell); // unstake_requests — non-empty
    expect(reader.readNumber()).toBe(1); // requests_count
    expect(reader.readBigNumber()).toBe(1_435_605_908_700_000n); // total_requested_jettons
    expect(reader.readBoolean()).toBe(true); // is_active
    reader.skip(4); // unstake_commission, unstake_fee, min_deposit, max_deposit
    expect(reader.readCellOpt()).toBeNull(); // whitelist
    expect(reader.readAddress()).toBeTruthy(); // minter_address — slot 14
  });

  it('derives the stake-wallet address on-chain and it matches the captured wallet', async () => {
    const { tc } = fixtureProvider();
    const { stack } = await tc.runGetMethod({
      address: FIXTURE_ADDRESSES.poolWithStaker,
      method: 'get_stake_wallet_address',
      stack: [
        {
          type: 'slice',
          cell: beginCell().storeAddress(parseAddress(FIXTURE_ADDRESSES.staker)).endCell(),
        },
        { type: 'int', value: BigInt(FIXTURE_LOCK_PERIOD_SECONDS) },
      ],
    });
    expect(toFriendly(new TupleReader(stack).readAddress())).toBe(FIXTURE_ADDRESSES.stakeWallet);
  });

  it('returns null_addr — not an error — for a lock period the pool does not offer', async () => {
    // staking_pool/get_methods.fc:31-34 returns null_addr() rather than
    // throwing, so `readAddressOpt` is the correct reader and a caller
    // must not treat this as a failure.
    const { tc } = fixtureProvider();
    const { stack } = await tc.runGetMethod({
      address: FIXTURE_ADDRESSES.poolWithStaker,
      method: 'get_stake_wallet_address',
      stack: [
        {
          type: 'slice',
          cell: beginCell().storeAddress(parseAddress(FIXTURE_ADDRESSES.staker)).endCell(),
        },
        { type: 'int', value: 99_999_999n },
      ],
    });
    expect(new TupleReader(stack).readAddressOpt()).toBeNull();
  });

  it('puts the RAW address on the wire, whatever spelling the caller used', async () => {
    let body: { address?: string } = {};
    const fetch: FetchLike = (_url, init) => {
      body = JSON.parse(init?.body ?? '{}') as { address?: string };
      return Promise.resolve(jsonResponse(200, { exit_code: 0, stack: [] }));
    };
    await provider(fetch).runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_storage_data',
    });
    expect(body.address).toBe(addrKey(FIXTURE_ADDRESSES.poolMultiStream));
  });
});

describe('ToncenterProvider.runGetMethod — failure mapping', () => {
  it('maps exit code -13 (no code on chain) to ContractNotDeployedError', async () => {
    // HTTP 200 with a NEGATIVE exit code: the account has no contract, so
    // nothing ran. For a StakeWallet this is "the user has never staked
    // here", which every position read hits on a cold call.
    const { tc } = fixtureProvider();
    const failure = tc.runGetMethod({
      address: FIXTURE_ADDRESSES.neverDeployed,
      method: 'get_storage_data',
    });
    await expect(failure).rejects.toBeInstanceOf(ContractNotDeployedError);
    await expect(failure).rejects.toMatchObject({
      address: FIXTURE_ADDRESSES.neverDeployed,
      code: 'CONTRACT_NOT_DEPLOYED',
    });
  });

  it('maps exit code 11 on a DEPLOYED contract to GetMethodError', async () => {
    const { tc } = fixtureProvider();
    const failure = tc.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_definitely_not_a_method',
    });
    await expect(failure).rejects.toBeInstanceOf(GetMethodError);
    await expect(failure).rejects.toMatchObject({
      exitCode: 11,
      method: 'get_definitely_not_a_method',
      address: FIXTURE_ADDRESSES.poolMultiStream,
    });
  });

  it('maps HTTP 404 and a 500 whose body says "not found" to ContractNotDeployedError', async () => {
    const notFound404 = provider(() => Promise.resolve(jsonResponse(404, { error: 'nope' })));
    await expect(
      notFound404.runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' }),
    ).rejects.toBeInstanceOf(ContractNotDeployedError);

    const notFound500 = provider(
      () => Promise.resolve(jsonResponse(500, { error: 'account not found' })),
      { retry: { maxAttempts: 1 } },
    );
    await expect(
      notFound500.runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' }),
    ).rejects.toBeInstanceOf(ContractNotDeployedError);
  });

  it('raises ProviderError, not a parse crash, on a malformed body', async () => {
    const tc = provider(() => Promise.resolve(jsonResponse(200, '<html>bad gateway</html>')));
    await expect(
      tc.runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' }),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('ToncenterProvider.getAccountStates', () => {
  it('reads one account', async () => {
    const { tc } = fixtureProvider();
    await expect(tc.getAccountState(FIXTURE_ADDRESSES.poolMultiStream)).resolves.toEqual({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      status: 'active',
      balanceNano: 59_852_400n,
      lastTransactionLt: 93_772_344_000_019n,
    });
  });

  it('reads three addresses in ONE round trip', async () => {
    const { transport, tc } = fixtureProvider();
    const states = await tc.getAccountStates([
      FIXTURE_ADDRESSES.poolMultiStream,
      FIXTURE_ADDRESSES.stakeWallet,
      FIXTURE_ADDRESSES.neverDeployed,
    ]);
    expect(transport.requests).toBe(1);
    expect(states.map((s) => s.address)).toEqual([
      FIXTURE_ADDRESSES.poolMultiStream,
      FIXTURE_ADDRESSES.stakeWallet,
      FIXTURE_ADDRESSES.neverDeployed,
    ]);
  });

  it('fills an account the endpoint OMITS as nonexist, in the requested position', async () => {
    // Measured: three addresses in, two accounts out — the endpoint drops
    // accounts it has never seen. Reading the response positionally would
    // hand the caller another account's balance.
    const { tc } = fixtureProvider();
    const [, , missing] = await tc.getAccountStates([
      FIXTURE_ADDRESSES.poolMultiStream,
      FIXTURE_ADDRESSES.stakeWallet,
      FIXTURE_ADDRESSES.neverDeployed,
    ]);
    expect(missing).toEqual({
      address: FIXTURE_ADDRESSES.neverDeployed,
      status: 'nonexist',
      balanceNano: 0n,
      lastTransactionLt: 0n,
    });
  });

  it('reports a never-deployed account as nonexist rather than throwing', async () => {
    const { tc } = fixtureProvider();
    await expect(tc.getAccountState(FIXTURE_ADDRESSES.neverDeployed)).resolves.toMatchObject({
      status: 'nonexist',
      balanceNano: 0n,
    });
  });

  it('de-duplicates repeated addresses but still answers one entry per request slot', async () => {
    const { transport, tc } = fixtureProvider();
    const states = await tc.getAccountStates([
      FIXTURE_ADDRESSES.poolMultiStream,
      addrKey(FIXTURE_ADDRESSES.poolMultiStream),
    ]);
    expect(transport.requests).toBe(1);
    expect(states).toHaveLength(2);
    expect(states[0]).toEqual(states[1]);
  });

  it('answers an empty request without touching the network', async () => {
    const { transport, tc } = fixtureProvider();
    await expect(tc.getAccountStates([])).resolves.toEqual([]);
    expect(transport.requests).toBe(0);
  });

  it('falls back to single reads if the multi-address form ever regresses', async () => {
    // If the endpoint stops accepting repeated `address=` params the
    // caller must see slower, not broken.
    const single = new Map<string, unknown>();
    for (const label of ['accountStates/single-active', 'accountStates/never-deployed']) {
      const call = fixtureCall(label);
      const address = (call.request.params?.address as string | undefined) ?? '';
      single.set(addrKey(address), call.response.body);
    }
    let batchAttempts = 0;
    const fetch: FetchLike = (url) => {
      const addresses = new URL(url).searchParams.getAll('address');
      if (addresses.length > 1) {
        batchAttempts += 1;
        return Promise.resolve(jsonResponse(422, { error: 'too many address params' }));
      }
      return Promise.resolve(jsonResponse(200, single.get(addrKey(addresses[0] ?? '')) ?? {}));
    };

    const states = await provider(fetch, { retry: { maxAttempts: 1 } }).getAccountStates([
      FIXTURE_ADDRESSES.poolMultiStream,
      FIXTURE_ADDRESSES.neverDeployed,
    ]);
    expect(batchAttempts).toBe(1);
    expect(states.map((s) => s.status)).toEqual(['active', 'nonexist']);
  });

  it('reports a failing SINGLE read instead of hiding it', async () => {
    const tc = provider(() => Promise.resolve(jsonResponse(422, { error: 'bad address' })), {
      retry: { maxAttempts: 1 },
    });
    await expect(tc.getAccountState(FIXTURE_ADDRESSES.poolMultiStream)).rejects.toBeInstanceOf(
      ProviderError,
    );
  });
});

describe('ToncenterProvider.getJettonMetadata', () => {
  it('finds the entry despite the response keying it in UPPERCASE hex', async () => {
    // `/metadata` answers `{"0:A02E…": …}` while `addrKey` produces
    // lowercase, so a direct lookup misses every single time.
    const { tc } = fixtureProvider();
    await expect(tc.getJettonMetadata(FIXTURE_ADDRESSES.jettonMaster)).resolves.toEqual({
      address: FIXTURE_ADDRESSES.jettonMaster,
      symbol: 'GRAM-ARNI LP',
      name: 'LP Token for GRAM-ARNI',
      decimals: 9,
      image: expect.stringContaining('https://') as unknown as string,
      description: expect.stringContaining('Liquidity pool') as unknown as string,
    });
  });

  it('falls back to the TEP-64 default of 9 decimals when the token omits them', async () => {
    const tc = provider(() =>
      Promise.resolve(
        jsonResponse(200, {
          '0:0000000000000000000000000000000000000000000000000000000000000001': {
            token_info: [{ type: 'jetton_masters', symbol: 'X', name: 'X' }],
          },
        }),
      ),
    );
    await expect(
      tc.getJettonMetadata('0:0000000000000000000000000000000000000000000000000000000000000001'),
    ).resolves.toMatchObject({ decimals: 9 });
  });

  it('returns null for a master the indexer has nothing for', async () => {
    const tc = provider(() => Promise.resolve(jsonResponse(200, {})));
    await expect(tc.getJettonMetadata(FIXTURE_ADDRESSES.jettonMaster)).resolves.toBeNull();
  });

  it('caches, so repeated lookups cost one round trip', async () => {
    const { transport, tc } = fixtureProvider();
    await tc.getJettonMetadata(FIXTURE_ADDRESSES.jettonMaster);
    await tc.getJettonMetadata(addrKey(FIXTURE_ADDRESSES.jettonMaster));
    expect(transport.requests).toBe(1);
  });
});

describe('ToncenterProvider.findTransactionByInMessage', () => {
  const msgHash = (label: string) =>
    (fixtureCall(label).request.params?.msg_hash as string | undefined) ?? '';

  it('reports a successful transaction', async () => {
    const { tc } = fixtureProvider();
    await expect(
      tc.findTransactionByInMessage(msgHash('transactionsByMessage/ok')),
    ).resolves.toMatchObject({ success: true });
  });

  it('reports an aborted transaction, with the compute exit code', async () => {
    const { tc } = fixtureProvider();
    await expect(
      tc.findTransactionByInMessage(msgHash('transactionsByMessage/aborted')),
    ).resolves.toMatchObject({ success: false, exitCode: 9 });
  });

  it('returns null — never an error — while the message is not indexed yet', async () => {
    // MEASURED: the live endpoint answers HTTP 200 with an EMPTY LIST for
    // a message it has not seen, not a 404. Both spellings must read as
    // "not yet"; collapsing either into "aborted" would tell a user their
    // stake was rejected while it is still landing.
    const { tc } = fixtureProvider();
    await expect(
      tc.findTransactionByInMessage(msgHash('transactionsByMessage/not-indexed')),
    ).resolves.toBeNull();

    const notFound = provider(() => Promise.resolve(jsonResponse(404, { error: 'not found' })));
    await expect(notFound.findTransactionByInMessage('whatever')).resolves.toBeNull();
  });
});

describe('ToncenterProvider — request economy', () => {
  it('coalesces concurrent identical reads into one round trip', async () => {
    const { transport, tc } = fixtureProvider();
    const read = () =>
      tc.runGetMethod({
        address: FIXTURE_ADDRESSES.poolMultiStream,
        method: 'get_storage_data',
      });
    await Promise.all([read(), read(), read()]);
    expect(transport.requests).toBe(1);
  });

  it('does NOT cache a mutable read: pool storage is re-fetched every time', async () => {
    const { transport, tc } = fixtureProvider();
    await tc.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_storage_data',
    });
    await tc.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_storage_data',
    });
    expect(transport.requests).toBe(2);
  });

  it('caches get_wallet_address forever — it is a pure derivation', async () => {
    const { transport, tc } = fixtureProvider();
    const derive = () =>
      tc.runGetMethod({
        address: FIXTURE_ADDRESSES.jettonMaster,
        method: 'get_wallet_address',
        stack: [
          {
            type: 'slice',
            cell: beginCell().storeAddress(parseAddress(FIXTURE_ADDRESSES.staker)).endCell(),
          },
        ],
      });
    const first = await derive();
    const second = await derive();
    expect(transport.requests).toBe(1);
    expect(toFriendly(new TupleReader(second.stack).readAddress())).toBe(
      toFriendly(new TupleReader(first.stack).readAddress()),
    );
  });

  /** Fire three DISTINCT reads and record when each actually hits the wire. */
  async function measureDispatch(options: { apiKey?: string }): Promise<number[]> {
    const clock = createManualClock();
    const transport = createFixtureFetch();
    const dispatchedAt: number[] = [];
    const tc = new ToncenterProvider({
      ...options,
      clock,
      fetch: (url, init) => {
        dispatchedAt.push(clock.nowMs);
        return transport.fetch(url, init);
      },
    });

    const done = Promise.all(
      [
        FIXTURE_ADDRESSES.poolMultiStream,
        FIXTURE_ADDRESSES.poolSingleJetton,
        FIXTURE_ADDRESSES.poolUninited,
      ].map((address) => tc.runGetMethod({ address, method: 'get_storage_data' })),
    );

    await settle(clock, 3_000);
    await done;
    return dispatchedAt;
  }

  it('never caches a FAILED derivation, however cacheable the method is', async () => {
    // A trap with a long fuse: `get_wallet_address` against a master that
    // is not deployed yet would otherwise keep answering
    // ContractNotDeployedError for the rest of the session, long after the
    // master went live.
    let deployed = false;
    let attempts = 0;
    const fetch: FetchLike = () => {
      attempts += 1;
      return Promise.resolve(
        jsonResponse(200, {
          exit_code: deployed ? 0 : -13,
          stack: deployed
            ? [
                {
                  type: 'cell',
                  value: beginCell()
                    .storeAddress(parseAddress(FIXTURE_ADDRESSES.poolJettonWallet))
                    .endCell()
                    .toBoc({ idx: false, crc32: false })
                    .toString('base64'),
                },
              ]
            : [{ type: 'num', value: '0x0' }],
        }),
      );
    };
    const tc = provider(fetch);
    const derive = () =>
      tc.runGetMethod({
        address: FIXTURE_ADDRESSES.jettonMaster,
        method: 'get_wallet_address',
        stack: [
          {
            type: 'slice',
            cell: beginCell().storeAddress(parseAddress(FIXTURE_ADDRESSES.staker)).endCell(),
          },
        ],
      });

    await expect(derive()).rejects.toBeInstanceOf(ContractNotDeployedError);
    deployed = true;
    const result = await derive();
    expect(attempts).toBe(2);
    expect(toFriendly(new TupleReader(result.stack).readAddress())).toBe(
      FIXTURE_ADDRESSES.poolJettonWallet,
    );
  });

  it('defaults to 1 rps without an API key — the anonymous toncenter quota', async () => {
    // The default that decides whether a keyless integration works at all.
    expect(await measureDispatch({})).toEqual([0, 1_000, 2_000]);
  });

  it('raises the rate once an API key is supplied', async () => {
    expect(await measureDispatch({ apiKey: 'test-key' })).toEqual([0, 0, 0]);
  });

  it('sends the API key header when one is configured, and none when it is not', async () => {
    const seen: (Record<string, string> | undefined)[] = [];
    const fetch: FetchLike = (_url, init) => {
      seen.push(init?.headers);
      return Promise.resolve(jsonResponse(200, { exit_code: 0, stack: [] }));
    };
    await provider(fetch, { apiKey: 'secret' }).runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'm',
    });
    await provider(fetch).runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' });
    expect(seen[0]).toMatchObject({ 'X-API-Key': 'secret' });
    expect(seen[1]).not.toHaveProperty('X-API-Key');
  });
});
