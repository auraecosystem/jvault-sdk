import { describe, expect, it } from 'vitest';
import {
  FIXTURES,
  FIXTURE_ADDRESSES,
  FIXTURE_CALLS,
  createFixtureFetch,
  createMockProvider,
  fixtureCall,
} from '../../test/mock-provider.js';

/**
 * Tests for the fixtures and the doubles built from them.
 *
 * They live under `src/providers/` rather than next to the file they
 * exercise because vitest only collects `src/**‍/*.test.ts` and
 * `test/**‍/*.spec.ts`, and this package owns no `test/*.spec.ts`.
 */

describe('captured fixtures', () => {
  it('are real mainnet captures, and each one says why it exists', () => {
    expect(FIXTURES.length).toBeGreaterThan(0);
    for (const doc of FIXTURES) {
      expect(doc.network).toBe('mainnet');
      expect(doc.baseUrl).toBe('https://toncenter.com/api/v3');
      expect(Date.parse(doc.capturedAt)).not.toBeNaN();
      expect(doc.notes.length).toBeGreaterThan(0);
    }
    for (const call of FIXTURE_CALLS) {
      expect(call.label, JSON.stringify(call.request)).toBeTruthy();
      expect(call.why, call.label).toBeTruthy();
      expect(call.response.status, call.label).toBeGreaterThan(0);
    }
  });

  it('record that NO mainnet pool has a whitelist, so slot 14 is always null', () => {
    // The brief asked for a whitelisted pool. There is not one to capture:
    // every pool in JVault's directory (240 of them, checked 2026-07-31)
    // reports an empty whitelist. Keeping that finding IN the fixture is
    // what stops the next person from assuming the capture was simply
    // forgotten.
    const notes = FIXTURES.flatMap((doc) => doc.notes).join(' ');
    expect(notes).toMatch(/WHITELIST: no mainnet pool has one/);
  });

  it('cover the conditions the decoders have to survive', () => {
    const labels = FIXTURE_CALLS.map((call) => call.label);
    expect(labels).toEqual(
      expect.arrayContaining([
        'pool/multi-stream',
        'pool/single-jetton-many-streams',
        'pool/uninited',
        'pool/not-deployed',
        'pool/missing-method',
        'stake-wallet/with-requests-and-rewards',
        'accountStates/multi',
        'transactionsByMessage/ok',
        'transactionsByMessage/aborted',
        'transactionsByMessage/not-indexed',
      ]),
    );
  });

  it('pin the exit codes the error mapping is built on', () => {
    const exitCode = (label: string) =>
      (fixtureCall(label).response.body as { exit_code?: number }).exit_code;
    // Both are HTTP 200. Neither is a documented API error — they are what
    // the live endpoint answered, which is why they are captured and not
    // asserted from the docs.
    expect(fixtureCall('pool/not-deployed').response.status).toBe(200);
    expect(exitCode('pool/not-deployed')).toBe(-13);
    expect(exitCode('pool/missing-method')).toBe(11);
  });
});

describe('createFixtureFetch', () => {
  it('names the key it was looking for when a capture is missing', async () => {
    const { fetch } = createFixtureFetch();
    await expect(
      fetch('https://toncenter.com/api/v3/nonsense?address=0%3A00'),
    ).rejects.toThrow(/No fixture for/);
  });
});

describe('createMockProvider', () => {
  it('counts provider calls, get methods by name, and real round trips', async () => {
    const provider = createMockProvider();

    await provider.runGetMethod({
      address: FIXTURE_ADDRESSES.poolMultiStream,
      method: 'get_storage_data',
    });
    await provider.runGetMethod({
      address: FIXTURE_ADDRESSES.stakeWallet,
      method: 'get_storage_data',
    });
    await provider.getAccountState(FIXTURE_ADDRESSES.poolMultiStream);

    expect(provider.calls.runGetMethod).toBe(2);
    expect(provider.calls.getAccountState).toBe(1);
    expect(provider.getMethodCalls).toEqual({ get_storage_data: 2 });
    expect(provider.httpRequests).toBe(3);
  });

  it('separates "calls the caller made" from "requests that hit the wire"', async () => {
    // This is what an RPC budget is about: three components asking for the
    // same pool must cost one round trip, and a later phase should be able
    // to assert exactly that.
    const provider = createMockProvider();
    const read = () =>
      provider.runGetMethod({
        address: FIXTURE_ADDRESSES.poolMultiStream,
        method: 'get_storage_data',
      });
    await Promise.all([read(), read(), read()]);

    expect(provider.calls.runGetMethod).toBe(3);
    expect(provider.httpRequests).toBe(1);
  });

  it('resets every counter', async () => {
    const provider = createMockProvider();
    await provider.getAccountState(FIXTURE_ADDRESSES.poolMultiStream);
    provider.reset();
    expect(provider.calls.getAccountState).toBe(0);
    expect(provider.getMethodCalls).toEqual({});
    expect(provider.httpRequests).toBe(0);
  });

  it('accepts an override for a condition the captures do not cover', async () => {
    const provider = createMockProvider({
      overrides: [
        {
          label: 'synthetic/frozen-pool',
          why: 'no frozen JVault pool exists on mainnet to capture',
          request: {
            kind: 'GET',
            path: '/accountStates',
            params: { address: FIXTURE_ADDRESSES.poolUninited, include_boc: 'false' },
          },
          response: {
            status: 200,
            body: {
              accounts: [
                {
                  address: FIXTURE_ADDRESSES.poolUninited,
                  balance: '123',
                  status: 'frozen',
                  last_transaction_lt: '7',
                },
              ],
            },
          },
        },
      ],
    });

    await expect(provider.getAccountState(FIXTURE_ADDRESSES.poolUninited)).resolves.toMatchObject({
      status: 'frozen',
      balanceNano: 123n,
      lastTransactionLt: 7n,
    });
  });
});
