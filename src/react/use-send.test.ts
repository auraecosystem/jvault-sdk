// @vitest-environment jsdom
/**
 * `useSend` — the four states a wallet button actually has.
 *
 * The hook adds no transaction logic; what it adds is the ability to
 * tell `signing` (the user is looking at their wallet) from `pending`
 * (they signed, the chain has not included it yet), which is the
 * difference between a button that says "confirm in your wallet" and one
 * that says "waiting for the network". Both halves are driven here by
 * gates, so the transitions are observed rather than raced.
 *
 * ZERO network: the wallet is a stub, the provider is the fixture-backed
 * mock, and the confirmation poll answers from a real captured
 * `/transactionsByMessage` response.
 */
import { Address, beginCell } from '@ton/core';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { bocHashBase64, toBocBase64 } from '../core/boc.js';
import { ValidationError, WalletError } from '../core/errors.js';
import type {
  ConfirmationResult,
  PreparedTransaction,
  SendTransactionRequest,
  TonConnectLike,
  TxConfirmation,
} from '../core/tx-types.js';
import { JVault } from '../client/jvault.js';
import type { RequestOptions, TonProvider } from '../providers/types.js';
import type { FixtureCall, MockProvider } from '../../test/mock-provider.js';
import { createMockProvider, fixtureCall } from '../../test/mock-provider.js';
import { JVaultProvider } from './context.js';
import { useSend } from './use-send.js';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(cleanup);

const POOL = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';

/** What the stub wallet returns; its hash is what the poll looks up. */
const SIGNED_BOC = toBocBase64(beginCell().storeUint(1, 8).endCell());
const SIGNED_HASH = bocHashBase64(SIGNED_BOC);

function transaction(messages = 1): PreparedTransaction {
  return {
    messages: Array.from({ length: messages }, () => ({ to: POOL, valueNano: 100_000_000n })),
    validUntil: 1_782_000_300,
    summary: { kind: 'claim-commissions', poolAddress: POOL },
    totalValueNano: BigInt(messages) * 100_000_000n,
  };
}

/** The staker's own Gram balance, for the client's send preflight. */
function balanceCapture(): FixtureCall {
  return {
    label: `accountStates/${OWNER}`,
    why: 'Synthesized: enough Gram that the preflight passes.',
    request: {
      kind: 'GET',
      path: '/accountStates',
      params: { address: [OWNER], include_boc: 'false' },
    },
    response: {
      status: 200,
      body: {
        accounts: [
          {
            address: Address.parse(OWNER).toRawString(),
            balance: '3500000000',
            status: 'active',
            last_transaction_lt: '1',
          },
        ],
      },
    },
  };
}

/** A real successful transaction, re-keyed to the stub wallet's BOC. */
function confirmationCapture(): FixtureCall {
  return {
    label: 'transactionsByMessage/react',
    why: "Real transactionsByMessage/ok body, keyed by the stub wallet's message hash.",
    request: {
      kind: 'GET',
      path: '/transactionsByMessage',
      params: { msg_hash: SIGNED_HASH, direction: 'in', limit: '1' },
    },
    response: fixtureCall('transactionsByMessage/ok').response,
  };
}

interface Gate {
  promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

interface StubWallet extends TonConnectLike {
  readonly prompts: SendTransactionRequest[];
}

interface StubWalletOptions {
  /** Held open until this resolves, so `signing` can be observed. */
  gate?: Gate;
  /** Reject instead of signing — the user dismissed the modal. */
  reject?: Error;
}

function stubWallet(options: StubWalletOptions = {}): StubWallet {
  const prompts: SendTransactionRequest[] = [];
  return {
    prompts,
    account: { address: Address.parse(OWNER).toRawString(), chain: '-239' },
    async sendTransaction(request: SendTransactionRequest): Promise<{ boc: string }> {
      prompts.push(request);
      if (options.gate) await options.gate.promise;
      if (options.reject !== undefined) throw options.reject;
      return { boc: SIGNED_BOC };
    },
  };
}

/**
 * The mock provider, with the confirmation poll held behind a gate.
 *
 * Everything else is delegated untouched — this exists only so `pending`
 * lasts long enough to assert, the way a real chain makes it last.
 */
function gatedProvider(mock: MockProvider, held?: Gate): TonProvider {
  if (!held) return mock;
  return {
    ...mock,
    async findTransactionByInMessage(
      hash: string,
      opts?: RequestOptions,
    ): Promise<TxConfirmation | null> {
      await held.promise;
      return (await mock.findTransactionByInMessage?.(hash, opts)) ?? null;
    },
  };
}

function harness(held?: Gate) {
  const mock = createMockProvider({ overrides: [balanceCapture(), confirmationCapture()] });
  const client = new JVault({ provider: gatedProvider(mock, held), apiBaseUrl: null });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(JVaultProvider, { client, children });
  return { mock, wrapper };
}

describe('the status machine', () => {
  it('goes idle -> signing -> pending -> done', async () => {
    const walletGate = gate();
    const chainGate = gate();
    const { wrapper } = harness(chainGate);
    const ui = stubWallet({ gate: walletGate });

    const { result } = renderHook(() => useSend(ui), { wrapper });
    expect(result.current.status).toBe('idle');
    expect(result.current.progress).toBeNull();

    let sent: Promise<unknown> | undefined;
    await act(async () => {
      sent = result.current.send(transaction());
      await Promise.resolve();
    });

    // The wallet modal is open.
    await waitFor(() => {
      expect(result.current.status).toBe('signing');
    });
    expect(result.current.progress).toEqual({ sent: 0, total: 1 });

    // The user approves: signed and broadcast, not yet included.
    await act(async () => {
      walletGate.open();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.status).toBe('pending');
    });

    // The indexer sees it.
    await act(async () => {
      chainGate.open();
      await sent;
    });
    await waitFor(() => {
      expect(result.current.status).toBe('done');
    });
    expect(result.current.progress).toEqual({ sent: 1, total: 1 });
    expect(result.current.error).toBeUndefined();

    const results = (await sent) as { messageHash: string; confirmation?: ConfirmationResult };
    expect(results.messageHash).toBe(SIGNED_HASH);
    expect(results.confirmation).toEqual({
      status: 'confirmed',
      txHash: 'pUo8VTPiuFqK0nyHHVhmXFwaiaaYnku4nK9bBHTQFzk=',
    });
  });

  it('counts progress in MESSAGES across a batch of transactions', async () => {
    const { wrapper } = harness();
    const ui = stubWallet();
    const { result } = renderHook(() => useSend(ui), { wrapper });

    await act(async () => {
      await result.current.send([transaction(), transaction(2)]);
    });

    expect(result.current.status).toBe('done');
    expect(result.current.progress).toEqual({ sent: 3, total: 3 });
    // Three messages, but the wallet's cap is 4 — one prompt per transaction.
    expect(ui.prompts).toHaveLength(2);
  });

  it('prompts once per batch when the wallet signs one message at a time', async () => {
    const { wrapper } = harness();
    const ui = stubWallet();
    const { result } = renderHook(() => useSend(ui, { maxMessages: 1 }), { wrapper });

    await act(async () => {
      await result.current.send(transaction(3));
    });

    expect(ui.prompts).toHaveLength(3);
    expect(result.current.status).toBe('done');
    expect(result.current.progress).toEqual({ sent: 3, total: 3 });
  });
});

describe('failure', () => {
  it('records a dismissed wallet as a WalletError and rejects', async () => {
    const { wrapper } = harness();
    const ui = stubWallet({ reject: new Error('User rejected the transaction') });
    const { result } = renderHook(() => useSend(ui), { wrapper });

    await act(async () => {
      await expect(result.current.send(transaction())).rejects.toBeInstanceOf(WalletError);
    });

    expect(result.current.status).toBe('error');
    expect(result.current.error).toBeInstanceOf(WalletError);
    expect(result.current.error?.code).toBe('WALLET');

    // …and `reset()` puts the button back.
    act(() => {
      result.current.reset();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toBeUndefined();
    expect(result.current.progress).toBeNull();
  });

  it('clears the previous error when the next send starts', async () => {
    const { wrapper } = harness();
    const failing = stubWallet({ reject: new Error('User rejected the transaction') });
    const { result, rerender } = renderHook(({ ui }: { ui: TonConnectLike }) => useSend(ui), {
      wrapper,
      initialProps: { ui: failing },
    });

    await act(async () => {
      await expect(result.current.send(transaction())).rejects.toBeInstanceOf(WalletError);
    });
    expect(result.current.error).toBeInstanceOf(WalletError);

    rerender({ ui: stubWallet() });
    await act(async () => {
      await result.current.send(transaction());
    });
    expect(result.current.status).toBe('done');
    expect(result.current.error).toBeUndefined();
  });

  it('names the missing TON Connect instance rather than throwing a TypeError', async () => {
    const { wrapper } = harness();
    const { result } = renderHook(() => useSend(undefined as unknown as TonConnectLike), {
      wrapper,
    });

    await act(async () => {
      await expect(result.current.send(transaction())).rejects.toBeInstanceOf(ValidationError);
    });
  });

  it('writes no state after the component is gone', async () => {
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });

    const walletGate = gate();
    const { wrapper } = harness();
    const ui = stubWallet({ gate: walletGate });
    const { result, unmount } = renderHook(() => useSend(ui), { wrapper });

    let sent: Promise<unknown> | undefined;
    await act(async () => {
      sent = result.current.send(transaction());
      await Promise.resolve();
    });

    unmount();
    // The user was still looking at their wallet. The send finishes on
    // its own — it just has nowhere to report to.
    await act(async () => {
      walletGate.open();
      await sent;
    });

    expect(errors).toEqual([]);
    spy.mockRestore();
  });
});

describe('identity', () => {
  it('keeps `send` and `reset` stable across renders', () => {
    const { wrapper } = harness();
    const ui = stubWallet();
    const { result, rerender } = renderHook(() => useSend(ui), { wrapper });

    const { send, reset } = result.current;
    rerender();
    expect(result.current.send).toBe(send);
    expect(result.current.reset).toBe(reset);
  });
});
