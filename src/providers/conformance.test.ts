import { describe, expect, it } from 'vitest';
import {
  FIXTURE_ADDRESSES,
  createFixtureFetch,
  createFixtureTonClient,
} from '../../test/mock-provider.js';
import { addrKey } from '../core/address.js';
import { ContractNotDeployedError, GetMethodError, NetworkError } from '../core/errors.js';
import { tonClientProvider } from './ton-client.js';
import { ToncenterProvider } from './toncenter.js';
import type { AccountState, StackValue, TonProvider } from './types.js';

/**
 * ONE suite, run against BOTH adapters.
 *
 * The point of `TonProvider` is that nothing above it knows which RPC it
 * is talking to. That only holds if the adapters agree on the answer AND
 * on the failure — an integrator who swaps toncenter for their own
 * `TonClient` must not have to re-test their error handling. So every
 * case below is fed to both, from the same captured mainnet responses,
 * and the results are compared to each other rather than to a
 * hand-written expectation.
 */

interface Adapter {
  name: string;
  /** Answers from the fixtures. */
  ok(): TonProvider;
  /** Transport is down. */
  failing(): TonProvider;
}

const TRANSPORT_FAILURE = 'socket hang up';

const adapters: Adapter[] = [
  {
    name: 'ToncenterProvider',
    ok: () =>
      new ToncenterProvider({
        fetch: createFixtureFetch().fetch,
        rps: 1_000_000,
        maxConcurrent: 1_000_000,
      }),
    failing: () =>
      new ToncenterProvider({
        fetch: () => Promise.reject(new Error(TRANSPORT_FAILURE)),
        rps: 1_000_000,
        maxConcurrent: 1_000_000,
        retry: { maxAttempts: 1 },
      }),
  },
  {
    name: 'tonClientProvider',
    ok: () =>
      tonClientProvider(
        // Re-tagging every cell as a slice reproduces the real
        // divergence: toncenter v3 labels EVERY slice it returns `cell`,
        // while a `@ton/ton` client parses the TVM tuple and keeps
        // `slice`. If the comparison below were tag-sensitive, this flag
        // alone would break it.
        createFixtureTonClient({ tagSlices: true }),
      ),
    failing: () =>
      tonClientProvider(createFixtureTonClient({ failWith: () => new Error(TRANSPORT_FAILURE) })),
  },
];

/**
 * Compare stacks by what a decoder can actually observe.
 *
 * Cell, slice and builder collapse into one class keyed by the cell hash,
 * because the `cell`/`slice` tag is NOT carried faithfully across
 * providers — see above — and `TupleReader.readCell()` accepts all three.
 * Everything else is compared exactly.
 */
function stackShape(items: readonly StackValue[]): unknown[] {
  return items.map((item) => {
    switch (item.type) {
      case 'int':
        return ['int', item.value.toString()];
      case 'null':
        return ['null'];
      case 'nan':
        return ['nan'];
      case 'cell':
      case 'slice':
      case 'builder':
        return ['cell-like', item.cell.hash().toString('base64')];
      case 'tuple':
        return ['tuple', stackShape(item.items)];
    }
  });
}

/**
 * `uninit` and `nonexist` are the same condition — no code on chain — and
 * a v2-era API cannot tell them apart at all. Comparing them literally
 * would test the RPC's vocabulary rather than the SDK's behaviour.
 */
function comparableState(state: AccountState): AccountState {
  return { ...state, status: state.status === 'nonexist' ? 'uninit' : state.status };
}

describe.each(adapters)('$name conforms to TonProvider', (adapter) => {
  it('is pinned to mainnet', () => {
    expect(adapter.ok().network).toBe('mainnet');
  });

  it('runs a get method and reports exit code 0', async () => {
    const result = await adapter.ok().runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_storage_data',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stack).toHaveLength(19);
  });

  it('raises ContractNotDeployedError when the account has no code', async () => {
    const failure = adapter.ok().runGetMethod({
      address: FIXTURE_ADDRESSES.neverDeployed,
      method: 'get_storage_data',
    });
    await expect(failure).rejects.toBeInstanceOf(ContractNotDeployedError);
    await expect(failure).rejects.toMatchObject({ address: FIXTURE_ADDRESSES.neverDeployed });
  });

  it('raises GetMethodError, carrying the exit code, for a method the contract lacks', async () => {
    const failure = adapter.ok().runGetMethod({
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

  it('accepts any address spelling and answers in the canonical friendly one', async () => {
    const state = await adapter.ok().getAccountState(addrKey(FIXTURE_ADDRESSES.poolMultiStream));
    expect(state.address).toBe(FIXTURE_ADDRESSES.poolMultiStream);
  });

  it('reports a missing account as a state, not as an error', async () => {
    const state = await adapter.ok().getAccountState(FIXTURE_ADDRESSES.neverDeployed);
    expect(comparableState(state)).toEqual({
      address: FIXTURE_ADDRESSES.neverDeployed,
      status: 'uninit',
      balanceNano: 0n,
      lastTransactionLt: 0n,
    });
  });

  it('maps a dead transport to NetworkError, from both a get method and a state read', async () => {
    const provider = adapter.failing();
    await expect(
      provider.runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' }),
    ).rejects.toBeInstanceOf(NetworkError);
    await expect(
      provider.getAccountState(FIXTURE_ADDRESSES.poolMultiStream),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it('propagates an abort instead of retrying it', async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = adapter.ok();

    await expect(
      provider.runGetMethod(
        { address: FIXTURE_ADDRESSES.poolMultiStream, method: 'get_storage_data' },
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    await expect(
      provider.getAccountState(FIXTURE_ADDRESSES.poolMultiStream, {
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it('either implements an optional fast path fully, or not at all', () => {
    // Nothing above this layer may call one without checking, so the only
    // invariant is that a present method is callable — a half-present one
    // (declared, throws) would break every degrade path.
    const provider = adapter.ok();
    for (const name of [
      'getAccountStates',
      'getJettonMetadata',
      'findTransactionByInMessage',
    ] as const) {
      const method = provider[name];
      expect(method === undefined || typeof method === 'function').toBe(true);
    }
  });
});

describe('the two adapters agree', () => {
  const [toncenter, tonClient] = [adapters[0], adapters[1]];
  if (!toncenter || !tonClient) throw new Error('adapter table is malformed');

  it('produce the same stack for the same contract, tag differences aside', async () => {
    const [a, b] = await Promise.all([
      toncenter.ok().runGetMethod({
        address: FIXTURE_ADDRESSES.stakeWallet,
        method: 'get_storage_data',
      }),
      tonClient.ok().runGetMethod({
        address: FIXTURE_ADDRESSES.stakeWallet,
        method: 'get_storage_data',
      }),
    ]);

    expect(a.exitCode).toBe(b.exitCode);
    expect(stackShape(a.stack)).toEqual(stackShape(b.stack));
    // And the divergence the comparison deliberately tolerates is real:
    // one provider says `cell` where the other says `slice`.
    expect(a.stack[0]?.type).toBe('cell');
    expect(b.stack[0]?.type).toBe('slice');
  });

  it('produce the same AccountState for a live account', async () => {
    const [a, b] = await Promise.all([
      toncenter.ok().getAccountState(FIXTURE_ADDRESSES.poolMultiStream),
      tonClient.ok().getAccountState(FIXTURE_ADDRESSES.poolMultiStream),
    ]);
    expect(comparableState(a)).toEqual(comparableState(b));
    expect(a.status).toBe('active');
  });

  it('raise the same error class for every failure condition', async () => {
    const conditions: { label: string; run: (p: TonProvider) => Promise<unknown> }[] = [
      {
        label: 'no code on chain',
        run: (p) =>
          p.runGetMethod({ address: FIXTURE_ADDRESSES.neverDeployed, method: 'get_storage_data' }),
      },
      {
        label: 'method not implemented',
        run: (p) =>
          p.runGetMethod({
            address: FIXTURE_ADDRESSES.poolMultiStream,
            method: 'get_definitely_not_a_method',
          }),
      },
    ];

    for (const { label, run } of conditions) {
      const a = await run(toncenter.ok()).then(
        () => null,
        (error: unknown) => error,
      );
      const b = await run(tonClient.ok()).then(
        () => null,
        (error: unknown) => error,
      );
      expect(a, label).toBeInstanceOf(Error);
      expect((a as Error).constructor, label).toBe((b as Error).constructor);
      expect((a as { code: string }).code, label).toBe((b as { code: string }).code);
    }
  });

  it('agree that a dead transport is a NetworkError', async () => {
    const a = await toncenter
      .failing()
      .runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' })
      .catch((error: unknown) => error);
    const b = await tonClient
      .failing()
      .runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' })
      .catch((error: unknown) => error);
    expect((a as Error).constructor).toBe((b as Error).constructor);
    expect(a).toBeInstanceOf(NetworkError);
  });

  it('differ only where documented: the optional fast paths', () => {
    // toncenter has an index behind it; a bare `@ton/ton` client does not,
    // and faking these with N sequential calls would hide the cost rather
    // than remove it. Callers degrade — that is the contract.
    const optional = ['getAccountStates', 'getJettonMetadata', 'findTransactionByInMessage'] as const;
    const present = (provider: TonProvider) =>
      optional.filter((name) => typeof provider[name] === 'function');

    expect(present(toncenter.ok())).toEqual([...optional]);
    expect(present(tonClient.ok())).toEqual([]);
  });
});
