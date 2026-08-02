import { Address, TupleReader, beginCell } from '@ton/core';
import type { TupleItem } from '@ton/core';
import { describe, expect, it, vi } from 'vitest';
import { FIXTURE_ADDRESSES } from '../../test/mock-provider.js';
import { toFriendly } from '../core/address.js';
import { NetworkError, ValidationError } from '../core/errors.js';
import { tonClientProvider } from './ton-client.js';
import type { TonClientLike } from './ton-client.js';

/**
 * The `@ton/ton` adapter has exactly two adaptation points, and both are
 * easy to get wrong in a way that only shows up in production:
 * `runMethodWithError` hands back a CURSOR rather than a list, and the
 * v2 vocabulary spells `uninit` as `uninitialized`.
 */

function stubClient(overrides: Partial<TonClientLike> = {}): TonClientLike {
  return {
    runMethodWithError: () =>
      Promise.resolve({ gas_used: 0, exit_code: 0, stack: new TupleReader([]) }),
    getContractState: () =>
      Promise.resolve({ balance: 0n, state: 'active' as const, lastTransaction: null }),
    ...overrides,
  };
}

describe('tonClientProvider', () => {
  it('drains the TupleReader, in order and completely', async () => {
    const cell = beginCell().storeUint(9, 8).endCell();
    const items: TupleItem[] = [
      { type: 'int', value: 42n },
      { type: 'slice', cell },
      { type: 'null' },
    ];
    const provider = tonClientProvider(
      stubClient({
        runMethodWithError: () =>
          Promise.resolve({ gas_used: 1, exit_code: 0, stack: new TupleReader(items) }),
      }),
    );

    const result = await provider.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'anything',
    });
    expect(result.stack).toEqual(items);
  });

  it('passes the address as an Address and the stack straight through', async () => {
    const seen: { address?: Address; name?: string; stack?: TupleItem[] } = {};
    const stack: TupleItem[] = [{ type: 'int', value: 86_400n }];
    await tonClientProvider(
      stubClient({
        runMethodWithError: (address, name, passed) => {
          Object.assign(seen, { address, name, stack: passed });
          return Promise.resolve({ gas_used: 0, exit_code: 0, stack: new TupleReader([]) });
        },
      }),
    ).runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_stake_wallet_address',
      stack,
    });

    expect(seen.address).toBeInstanceOf(Address);
    expect(toFriendly(seen.address as Address)).toBe(FIXTURE_ADDRESSES.poolMultiStream);
    expect(seen.name).toBe('get_stake_wallet_address');
    expect(seen.stack).toEqual(stack);
  });

  it('defaults an omitted stack to empty rather than undefined', async () => {
    let passed: TupleItem[] | undefined;
    await tonClientProvider(
      stubClient({
        runMethodWithError: (_address, _name, stack) => {
          passed = stack;
          return Promise.resolve({ gas_used: 0, exit_code: 0, stack: new TupleReader([]) });
        },
      }),
    ).runGetMethod({ address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' });
    expect(passed).toEqual([]);
  });

  it('translates `uninitialized` into the SDK vocabulary', async () => {
    const provider = tonClientProvider(
      stubClient({
        getContractState: () =>
          Promise.resolve({
            balance: 1_000n,
            state: 'uninitialized' as const,
            lastTransaction: null,
          }),
      }),
    );
    await expect(provider.getAccountState(FIXTURE_ADDRESSES.neverDeployed)).resolves.toEqual({
      address: FIXTURE_ADDRESSES.neverDeployed,
      status: 'uninit',
      balanceNano: 1_000n,
      lastTransactionLt: 0n,
    });
  });

  it('reads a frozen account and a decimal-string lt', async () => {
    const provider = tonClientProvider(
      stubClient({
        getContractState: () =>
          Promise.resolve({
            balance: 7n,
            state: 'frozen' as const,
            lastTransaction: { lt: '93772344000019' },
          }),
      }),
    );
    await expect(provider.getAccountState(FIXTURE_ADDRESSES.poolMultiStream)).resolves.toMatchObject(
      { status: 'frozen', lastTransactionLt: 93_772_344_000_019n },
    );
  });

  it('wraps the client transport failure as NetworkError, keeping the cause', async () => {
    const cause = new Error('ECONNREFUSED');
    const provider = tonClientProvider(stubClient({ runMethodWithError: () => Promise.reject(cause) }));
    const failure = provider.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'm',
    });
    await expect(failure).rejects.toBeInstanceOf(NetworkError);
    await expect(failure).rejects.toMatchObject({ cause });
  });

  it('lets a JVault error out of the client through unchanged', async () => {
    // A caller may wrap their client with SDK-aware validation;
    // reclassifying that as a transport failure would hide it.
    const original = new ValidationError('nope');
    const provider = tonClientProvider(
      stubClient({ getContractState: () => Promise.reject(original) }),
    );
    await expect(provider.getAccountState(FIXTURE_ADDRESSES.poolMultiStream)).rejects.toBe(original);
  });

  it('rejects a bad address before it reaches the client', async () => {
    const runMethodWithError = vi.fn();
    await expect(
      tonClientProvider(stubClient({ runMethodWithError })).runGetMethod({
        address: 'not-an-address',
        method: 'm',
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(runMethodWithError).not.toHaveBeenCalled();
  });

  it('stops waiting on abort, even though the client cannot be cancelled', async () => {
    // `TonClientLike` takes no signal, so the in-flight request runs to
    // completion and is discarded. Racing is the honest approximation:
    // the caller stops waiting immediately.
    const controller = new AbortController();
    const provider = tonClientProvider(
      stubClient({
        runMethodWithError: () =>
          new Promise((resolve) =>
            setTimeout(
              () => resolve({ gas_used: 0, exit_code: 0, stack: new TupleReader([]) }),
              50,
            ),
          ),
      }),
    );

    const pending = provider.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'm',
    });
    controller.abort();
    const raced = provider.runGetMethod(
      { address: FIXTURE_ADDRESSES.poolMultiStream, method: 'm' },
      { signal: controller.signal },
    );
    await expect(raced).rejects.toThrow();
    await expect(pending).resolves.toMatchObject({ exitCode: 0 });
  });
});
