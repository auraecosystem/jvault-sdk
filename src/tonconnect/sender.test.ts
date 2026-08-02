import { beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import type { FixtureCall } from '../../test/mock-provider.js';
import { FIXTURE_ADDRESSES, createMockProvider, fixtureCall } from '../../test/mock-provider.js';
import { addrKey, toFriendly } from '../core/address.js';
import { bocHashBase64, toBocBase64 } from '../core/boc.js';
import {
  InsufficientTonError,
  ProviderError,
  TransactionAbortedError,
  ValidationError,
  WalletError,
} from '../core/errors.js';
import type {
  PreparedTransaction,
  SendTransactionRequest,
  TonConnectLike,
} from '../core/tx-types.js';
import { createManualClock } from '../providers/manual-clock.js';
import type { Clock, TonProvider } from '../providers/types.js';
import { partialSendOf } from './errors.js';
import { FEE_BUFFER_NANO, tonConnectSender } from './sender.js';
import type { BatchProgress } from './types.js';

/**
 * Everything here runs against a stub `TonConnectLike` and the
 * fixture-backed provider — zero network, zero wallet.
 *
 * The stub returns a DISTINCT signed BOC per prompt, because most of
 * what this adapter has to get right only shows up across several
 * prompts: which ones were broadcast, which were confirmed, and what a
 * retry may safely re-send.
 */

const POOL = FIXTURE_ADDRESSES.poolMultiStream;
const OWNER = FIXTURE_ADDRESSES.staker;

/** A deterministic, distinct signed message per prompt index. */
function bocFor(index: number): string {
  return toBocBase64(beginCell().storeUint(0x4a5641554c54, 48).storeUint(index, 32).endCell());
}

interface StubOptions {
  /** Advertised `SendTransaction.maxMessages`. Omit to advertise nothing. */
  maxMessages?: number;
  /** Connected account. Omit for a disconnected connector. */
  address?: string;
  /** Return something to throw for the prompt at that index. */
  failAt?: (index: number) => unknown;
}

function createStubWallet(options: StubOptions = {}) {
  const requests: SendTransactionRequest[] = [];
  const account =
    options.address === undefined
      ? null
      : { address: addrKey(options.address), chain: '-239', walletStateInit: '' };
  const ui: TonConnectLike = {
    account,
    wallet:
      options.maxMessages === undefined
        ? account && { account }
        : {
            account: account ?? undefined,
            device: {
              features: [
                { name: 'SignData', types: ['text'] },
                { name: 'SendTransaction', maxMessages: options.maxMessages },
              ],
            },
          },
    sendTransaction(request) {
      const index = requests.length;
      requests.push(request);
      const failure = options.failAt?.(index);
      if (failure !== undefined) return Promise.reject(failure as Error);
      return Promise.resolve({ boc: bocFor(index) });
    },
  };
  return { ui, requests };
}

function prepared(messageCount: number, valueNano = 10_000_000n): PreparedTransaction {
  return {
    messages: Array.from({ length: messageCount }, (_, i) => ({
      to: POOL,
      valueNano,
      payloadBoc: toBocBase64(beginCell().storeUint(i, 32).endCell()),
    })),
    // Deliberately long expired: the sender must recompute `validUntil`
    // at send time rather than trust what the builder baked in.
    validUntil: 1,
    summary: { kind: 'claim-rewards', poolAddress: POOL, rewardJettonWallets: [] },
    totalValueNano: valueNano * BigInt(messageCount),
  };
}

/**
 * A captured `transactionsByMessage` body re-keyed to a message hash the
 * stub wallet produces. The bodies are real mainnet captures; only the
 * key is synthetic, because no fixture can be captured for a BOC that
 * was invented in a test.
 */
function txOverride(messageHash: string, capture: 'ok' | 'aborted' | 'not-indexed'): FixtureCall {
  return {
    label: `tonconnect/${capture}/${messageHash}`,
    why: 'Synthetic key over a real captured body — see the note in sender.test.ts.',
    request: {
      kind: 'GET',
      path: '/transactionsByMessage',
      params: { msg_hash: messageHash, direction: 'in', limit: '1' },
    },
    response: fixtureCall(`transactionsByMessage/${capture}`).response,
  };
}

function providerFor(...captures: ('ok' | 'aborted' | 'not-indexed')[]) {
  return createMockProvider({
    overrides: captures.map((capture, index) => txOverride(bocHashBase64(bocFor(index)), capture)),
  });
}

/** Advances by whatever a timer asks for and fires it at once. */
function fastClock(startMs = 0): Clock {
  let now = startMs;
  return {
    now: () => now,
    setTimeout(fn, ms) {
      now += ms;
      queueMicrotask(fn);
      return () => undefined;
    },
  };
}

/* ── maxMessages ───────────────────────────────────────────────── */

describe('maxMessages', () => {
  it('defaults to 4 when the wallet advertises nothing', async () => {
    const { ui, requests } = createStubWallet();
    const sender = tonConnectSender(ui);
    expect(sender.maxMessages).toBe(4);

    await sender.send(prepared(5));
    expect(requests.map((r) => r.messages.length)).toEqual([4, 1]);
  });

  it('uses the wallet-advertised cap', async () => {
    const { ui, requests } = createStubWallet({ maxMessages: 255 });
    expect(tonConnectSender(ui).maxMessages).toBe(255);

    await tonConnectSender(ui).send(prepared(6));
    expect(requests).toHaveLength(1);
  });

  it('lets the integrator lower it', async () => {
    const { ui, requests } = createStubWallet({ maxMessages: 255 });
    await tonConnectSender(ui, { maxMessages: 2 }).send(prepared(5));
    expect(requests.map((r) => r.messages.length)).toEqual([2, 2, 1]);
  });

  it('accepts a per-send override', async () => {
    const { ui, requests } = createStubWallet({ maxMessages: 4 });
    await tonConnectSender(ui).send(prepared(3), { maxMessages: 1 });
    expect(requests.map((r) => r.messages.length)).toEqual([1, 1, 1]);
  });

  it('rejects a cap that cannot chunk anything', async () => {
    const { ui } = createStubWallet();
    await expect(tonConnectSender(ui).send(prepared(2), { maxMessages: 0 })).rejects.toThrow(
      ValidationError,
    );
  });
});

/* ── Batching ──────────────────────────────────────────────────── */

describe('batching', () => {
  it('sends one prompt at exactly the boundary and two at one over', async () => {
    for (const [count, expected] of [
      [3, [3]],
      [4, [4]],
      [5, [4, 1]],
      [8, [4, 4]],
      [9, [4, 4, 1]],
    ] as const) {
      const { ui, requests } = createStubWallet({ maxMessages: 4 });
      await tonConnectSender(ui).send(prepared(count));
      expect(requests.map((r) => r.messages.length), `${count} messages`).toEqual([...expected]);
    }
  });

  it('preserves message order across the chunks', async () => {
    const transaction = prepared(5);
    const { ui, requests } = createStubWallet({ maxMessages: 2 });
    await tonConnectSender(ui).send(transaction);
    expect(requests.flatMap((r) => r.messages.map((m) => m.payload))).toEqual(
      transaction.messages.map((m) => m.payloadBoc),
    );
  });

  it('reports every prompt, and only exposes `parts` when there was more than one', async () => {
    const { ui } = createStubWallet({ maxMessages: 2 });
    const single = await tonConnectSender(ui).send(prepared(2));
    expect(single.parts).toBeUndefined();
    expect(single.boc).toBe(bocFor(0));
    expect(single.messageHash).toBe(bocHashBase64(bocFor(0)));

    const multi = await tonConnectSender(createStubWallet({ maxMessages: 2 }).ui).send(prepared(5));
    expect(multi.parts?.map((p) => p.messageCount)).toEqual([2, 2, 1]);
    // The flat fields mirror the LAST prompt, so a caller that ignores
    // `parts` still gets a hash that resolves to a real transaction.
    expect(multi.boc).toBe(bocFor(2));
  });

  it('fires progress before each batch and once after the last', async () => {
    const seen: BatchProgress[] = [];
    const { ui } = createStubWallet({ maxMessages: 2 });
    await tonConnectSender(ui, { onProgress: (p) => seen.push(p) }).send(prepared(5));
    expect(seen).toEqual([
      { total: 5, done: 0, batchIndex: 0, batchCount: 3 },
      { total: 5, done: 2, batchIndex: 1, batchCount: 3 },
      { total: 5, done: 4, batchIndex: 2, batchCount: 3 },
      { total: 5, done: 5, batchIndex: 3, batchCount: 3 },
    ]);
  });

  it('refuses a transaction with no messages', async () => {
    const { ui } = createStubWallet();
    await expect(tonConnectSender(ui).send(prepared(0))).rejects.toThrow(ValidationError);
  });
});

/* ── Partial progress ──────────────────────────────────────────── */

describe('a mid-sequence failure', () => {
  const rejection = new Error(
    '[TON_CONNECT_SDK_ERROR] e: User rejects the action in the wallet.\nCanceled by the user',
  );

  it('hands back what was already sent, so a retry cannot double-send', async () => {
    const transaction = prepared(6);
    const { ui, requests } = createStubWallet({
      maxMessages: 2,
      failAt: (index) => (index === 2 ? rejection : undefined),
    });

    const error = await tonConnectSender(ui)
      .send(transaction)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).reason).toBe('rejected');
    expect((error as WalletError).cause).toBe(rejection);

    const partial = partialSendOf(error);
    expect(partial).toBeDefined();
    expect(partial?.messagesSent).toBe(4);
    expect(partial?.messagesTotal).toBe(6);
    expect(partial?.failedBatchIndex).toBe(2);
    expect(partial?.batchCount).toBe(3);
    expect(partial?.parts.map((p) => p.boc)).toEqual([bocFor(0), bocFor(1)]);
    // Exactly the messages that still need sending — no more, no less.
    expect(partial?.remaining).toEqual(transaction.messages.slice(4));
    // And the wallet was never prompted again after the refusal.
    expect(requests).toHaveLength(3);
  });

  it('counts an aborted batch as NOT sent, since re-sending it is safe', async () => {
    const provider = providerFor('ok', 'aborted');
    const { ui } = createStubWallet({ maxMessages: 1 });
    const transaction = prepared(3);

    const error = await tonConnectSender(ui, { provider })
      .send(transaction)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect((error as TransactionAbortedError).exitCode).toBe(9);

    const partial = partialSendOf(error);
    expect(partial?.messagesSent).toBe(1);
    expect(partial?.failedBatchIndex).toBe(1);
    expect(partial?.remaining).toEqual(transaction.messages.slice(1));
  });

  it('counts a broadcast batch as sent when only the WAIT was interrupted', async () => {
    // The message is signed and in flight. Handing it back for a retry
    // would be the double-send this whole record exists to prevent.
    const provider: TonProvider = {
      network: 'mainnet',
      runGetMethod: () => Promise.reject(new ProviderError('unused')),
      getAccountState: () => Promise.reject(new ProviderError('unused')),
      findTransactionByInMessage: () =>
        Promise.reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })),
    };
    const transaction = prepared(3);
    const { ui } = createStubWallet({ maxMessages: 1 });

    const error = await tonConnectSender(ui, { provider })
      .send(transaction)
      .catch((e: unknown) => e);

    expect((error as Error).name).toBe('AbortError');
    const partial = partialSendOf(error);
    expect(partial?.messagesSent).toBe(1);
    expect(partial?.parts.map((p) => p.boc)).toEqual([bocFor(0)]);
    expect(partial?.remaining).toEqual(transaction.messages.slice(1));
  });

  it('carries no partial record when the very first prompt fails', async () => {
    const { ui } = createStubWallet({ failAt: () => rejection });
    const error = await tonConnectSender(ui)
      .send(prepared(2))
      .catch((e: unknown) => e);
    expect(partialSendOf(error)?.messagesSent).toBe(0);
    expect(partialSendOf(error)?.parts).toEqual([]);
  });

  it('stops between prompts when the caller aborts', async () => {
    const controller = new AbortController();
    const { ui, requests } = createStubWallet({
      maxMessages: 1,
      failAt: (index) => {
        if (index === 1) controller.abort();
        return undefined;
      },
    });

    const error = await tonConnectSender(ui)
      .send(prepared(4), { signal: controller.signal })
      .catch((e: unknown) => e);

    expect((error as Error).name).toBe('AbortError');
    expect(requests).toHaveLength(2);
    expect(partialSendOf(error)?.messagesSent).toBe(2);
  });

  it('rejects a wallet that resolves without a BOC', async () => {
    const ui: TonConnectLike = {
      sendTransaction: () => Promise.resolve({} as { boc: string }),
    };
    await expect(tonConnectSender(ui).send(prepared(1))).rejects.toThrow(WalletError);
  });
});

/* ── validUntil ────────────────────────────────────────────────── */

describe('validUntil', () => {
  it('is now + 300 seconds by default, from the injected clock', async () => {
    const clock = createManualClock(1_785_000_000_000);
    const { ui, requests } = createStubWallet();
    await tonConnectSender(ui, { clock }).send(prepared(1));
    expect(requests[0]?.validUntil).toBe(1_785_000_300);
  });

  it('is recomputed at send time, not inherited from the prepared transaction', async () => {
    const clock = createManualClock(1_785_000_000_000);
    const { ui, requests } = createStubWallet();
    const sender = tonConnectSender(ui, { clock });
    const transaction = prepared(1);
    expect(transaction.validUntil).toBe(1);

    await sender.send(transaction);
    clock.advance(600_000);
    await sender.send(transaction);

    expect(requests.map((r) => r.validUntil)).toEqual([1_785_000_300, 1_785_000_900]);
  });

  it('honours validForSeconds from either the sender or the send', async () => {
    const clock = createManualClock(1_785_000_000_000);
    const { ui, requests } = createStubWallet();
    await tonConnectSender(ui, { clock, validForSeconds: 60 }).send(prepared(1));
    await tonConnectSender(ui, { clock }).send(prepared(1), { validForSeconds: 30 });
    expect(requests.map((r) => r.validUntil)).toEqual([1_785_000_060, 1_785_000_030]);
  });

  it('shares one deadline across every prompt of a batched send', async () => {
    const clock = createManualClock(1_785_000_000_000);
    const { ui, requests } = createStubWallet({ maxMessages: 1 });
    await tonConnectSender(ui, { clock }).send(prepared(3));
    expect(new Set(requests.map((r) => r.validUntil)).size).toBe(1);
  });
});

/* ── The request the wallet actually receives ──────────────────── */

describe('the outgoing request', () => {
  it('pins mainnet and names the connected sender in raw form', async () => {
    const { ui, requests } = createStubWallet({ address: OWNER });
    await tonConnectSender(ui).send(prepared(1));
    expect(requests[0]?.network).toBe('-239');
    expect(requests[0]?.from).toBe(addrKey(OWNER));
    expect(requests[0]?.messages[0]).toEqual({
      address: toFriendly(POOL),
      amount: '10000000',
      payload: toBocBase64(beginCell().storeUint(0, 32).endCell()),
    });
  });

  it('omits `from` when nothing is connected, and the network when told to', async () => {
    const { ui, requests } = createStubWallet();
    await tonConnectSender(ui, { network: null }).send(prepared(1));
    expect(requests[0]?.from).toBeUndefined();
    expect(requests[0]?.network).toBeUndefined();
  });

  it('exposes the live account, preferring it over a configured fallback', () => {
    const connected = createStubWallet({ address: OWNER });
    expect(tonConnectSender(connected.ui, { address: POOL }).address).toBe(toFriendly(OWNER));

    const disconnected = createStubWallet();
    expect(tonConnectSender(disconnected.ui).address).toBeUndefined();
    expect(tonConnectSender(disconnected.ui, { address: POOL }).address).toBe(toFriendly(POOL));
  });

  it('refuses to wrap something that is not a TON Connect instance', () => {
    expect(() => tonConnectSender({} as TonConnectLike)).toThrow(ValidationError);
  });
});

/* ── TON balance preflight ─────────────────────────────────────── */

describe('the TON balance preflight', () => {
  /** Never deployed, so the chain reports it holding nothing. */
  const BROKE = FIXTURE_ADDRESSES.neverDeployed;
  /** Holds 0.0598 GRAM in the capture. */
  const FUNDED = FIXTURE_ADDRESSES.poolMultiStream;
  /**
   * This suite is about the preflight, not about confirmation — and the
   * stub's invented BOCs have no captured transaction to be found.
   */
  const NO_WAIT = { waitForConfirmation: false } as const;

  it('throws before prompting the wallet when the balance cannot cover it', async () => {
    const provider = createMockProvider();
    const { ui, requests } = createStubWallet({ address: BROKE });

    const error = await tonConnectSender(ui, { provider })
      .send(prepared(1))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InsufficientTonError);
    expect((error as InsufficientTonError).requiredNano).toBe(10_000_000n + FEE_BUFFER_NANO);
    expect((error as InsufficientTonError).balanceNano).toBe(0n);
    // The point of a preflight: the user is never shown a prompt that
    // could only have failed.
    expect(requests).toHaveLength(0);
  });

  it('charges the fee buffer TON Connect represents nowhere', async () => {
    const provider = createMockProvider();
    const { ui } = createStubWallet({ address: FUNDED });
    const sender = tonConnectSender(ui, { provider });

    // 0.0598 GRAM on hand. One nanoton either side of the boundary:
    // value + FEE_BUFFER_NANO must be what is compared, not value alone.
    await expect(sender.send(prepared(1, 29_852_401n), NO_WAIT)).rejects.toThrow(
      InsufficientTonError,
    );
    await expect(sender.send(prepared(1, 29_852_400n), NO_WAIT)).resolves.toBeDefined();
  });

  it('sums every message, not just the first', async () => {
    const provider = createMockProvider();
    const { ui } = createStubWallet({ address: FUNDED, maxMessages: 1 });
    await expect(
      tonConnectSender(ui, { provider }).send(prepared(4, 10_000_000n)),
    ).rejects.toThrow(InsufficientTonError);
  });

  it('reports through the callback instead of throwing, in warn mode', async () => {
    const provider = createMockProvider();
    const seen: InsufficientTonError[] = [];
    const { ui, requests } = createStubWallet({ address: BROKE });

    const result = await tonConnectSender(ui, {
      provider,
      preflight: 'warn',
      onInsufficientTon: (error) => seen.push(error),
    }).send(prepared(1), NO_WAIT);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.balanceNano).toBe(0n);
    expect(result.boc).toBe(bocFor(0));
    expect(requests).toHaveLength(1);
  });

  it('skips the RPC entirely when switched off', async () => {
    const provider = createMockProvider();
    const { ui } = createStubWallet({ address: BROKE });
    await tonConnectSender(ui, { provider, preflight: 'off' }).send(prepared(1), NO_WAIT);
    expect(provider.calls.getAccountState).toBe(0);
    expect(provider.httpRequests).toBe(0);
  });

  it('is overridable per send', async () => {
    const provider = createMockProvider();
    const { ui } = createStubWallet({ address: BROKE });
    await expect(
      tonConnectSender(ui, { provider }).send(prepared(1), { ...NO_WAIT, preflight: 'off' }),
    ).resolves.toBeDefined();
  });

  it('FAILS OPEN when the balance lookup itself errors', async () => {
    // A toncenter hiccup must never become a new way for a valid
    // transaction to be blocked.
    const provider: TonProvider = {
      network: 'mainnet',
      runGetMethod: () => Promise.reject(new ProviderError('down')),
      getAccountState: () => Promise.reject(new ProviderError('toncenter is down')),
    };
    const { ui, requests } = createStubWallet({ address: BROKE });
    await expect(
      tonConnectSender(ui, { provider }).send(prepared(1), NO_WAIT),
    ).resolves.toBeDefined();
    expect(requests).toHaveLength(1);
  });

  it('fails open when there is no provider or no known owner', async () => {
    const anonymous = createStubWallet();
    await expect(
      tonConnectSender(anonymous.ui, { provider: createMockProvider() }).send(prepared(1), NO_WAIT),
    ).resolves.toBeDefined();

    const noProvider = createStubWallet({ address: BROKE });
    await expect(tonConnectSender(noProvider.ui).send(prepared(1))).resolves.toBeDefined();
  });
});

/* ── Confirmation ──────────────────────────────────────────────── */

describe('confirmation', () => {
  it('resolves `confirmed` with the transaction hash when it lands', async () => {
    const provider = providerFor('ok');
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui, { provider }).send(prepared(1));

    expect(result.confirmation).toEqual({
      status: 'confirmed',
      txHash: 'pUo8VTPiuFqK0nyHHVhmXFwaiaaYnku4nK9bBHTQFzk=',
    });
  });

  it('throws TransactionAbortedError when it lands and reverts', async () => {
    const provider = providerFor('aborted');
    const { ui } = createStubWallet();

    const error = await tonConnectSender(ui, { provider })
      .send(prepared(1))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect((error as TransactionAbortedError).txHash).toBe(
      '+ffD/rygQ8XMV4lbfGybUZFb45UPfznHv+q4v5mLHqc=',
    );
    expect((error as TransactionAbortedError).exitCode).toBe(9);
  });

  it('resolves the BENIGN `sent` when the poll window closes first', async () => {
    // toncenter answers 200 + `transactions: []` for a message it has not
    // indexed. That is what the first seconds after every broadcast look
    // like, and it is not a failure.
    const provider = providerFor('not-indexed');
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui, { provider, clock: fastClock() }).send(prepared(1));

    expect(result.confirmation).toEqual({ status: 'sent' });
    // 15 s window, 1.5 s apart, inclusive of both ends.
    expect(provider.calls.findTransactionByInMessage).toBe(11);
  });

  it('polls once and gives up when the window is zero', async () => {
    const provider = providerFor('not-indexed');
    const { ui } = createStubWallet();
    await tonConnectSender(ui, {
      provider,
      clock: fastClock(),
      confirmationTimeoutMs: 0,
    }).send(prepared(1));
    expect(provider.calls.findTransactionByInMessage).toBe(1);
  });

  it('resolves `unknown` when the provider cannot look transactions up', async () => {
    const inner = createMockProvider();
    // A minimal provider — the optional fast path is genuinely optional,
    // and its absence must not read as a failure.
    const provider: TonProvider = {
      network: 'mainnet',
      runGetMethod: (req, opts) => inner.runGetMethod(req, opts),
      getAccountState: (address, opts) => inner.getAccountState(address, opts),
    };
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui, { provider }).send(prepared(1));
    expect(result.confirmation).toEqual({ status: 'unknown' });
  });

  it('resolves `unknown` with no provider at all', async () => {
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui).send(prepared(1));
    expect(result.confirmation).toEqual({ status: 'unknown' });
  });

  it('is independently awaitable, and does not block send()', async () => {
    const provider = providerFor('ok');
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui, { provider }).send(prepared(1), {
      waitForConfirmation: false,
    });

    expect(result.confirmation).toBeUndefined();
    expect(provider.calls.findTransactionByInMessage).toBe(0);

    await expect(result.confirm()).resolves.toEqual({
      status: 'confirmed',
      txHash: 'pUo8VTPiuFqK0nyHHVhmXFwaiaaYnku4nK9bBHTQFzk=',
    });
    expect(result.confirmation).toEqual({
      status: 'confirmed',
      txHash: 'pUo8VTPiuFqK0nyHHVhmXFwaiaaYnku4nK9bBHTQFzk=',
    });
  });

  it('memoizes, so awaiting it again costs nothing', async () => {
    const provider = providerFor('ok');
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui, { provider }).send(prepared(1));
    expect(provider.calls.findTransactionByInMessage).toBe(1);

    await result.confirm();
    await Promise.all([result.confirm(), result.confirm()]);
    expect(provider.calls.findTransactionByInMessage).toBe(1);
  });

  it('replays the abort to every later caller rather than re-polling', async () => {
    const provider = providerFor('aborted');
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui, { provider }).send(prepared(1), {
      waitForConfirmation: false,
    });

    const first = await result.confirm().catch((e: unknown) => e);
    const second = await result.confirm().catch((e: unknown) => e);
    expect(first).toBeInstanceOf(TransactionAbortedError);
    expect(second).toBe(first);
    expect(provider.calls.findTransactionByInMessage).toBe(1);
  });

  it('keeps polling through a transient provider failure', async () => {
    // The transaction is already broadcast; our ability to read it has
    // no bearing on whether it lands.
    let attempts = 0;
    const provider: TonProvider = {
      network: 'mainnet',
      runGetMethod: () => Promise.reject(new ProviderError('unused')),
      getAccountState: () => Promise.reject(new ProviderError('unused')),
      findTransactionByInMessage: () => {
        attempts += 1;
        if (attempts < 3) return Promise.reject(new ProviderError('502 from the indexer'));
        return Promise.resolve({ txHash: 'later', success: true });
      },
    };
    const { ui } = createStubWallet();
    const result = await tonConnectSender(ui, { provider, clock: fastClock() }).send(prepared(1));
    expect(result.confirmation).toEqual({ status: 'confirmed', txHash: 'later' });
    expect(attempts).toBe(3);
  });

  it('confirms each prompt of a batched send before presenting the next', async () => {
    const provider = providerFor('ok', 'ok');
    const { ui } = createStubWallet({ maxMessages: 1 });
    const result = await tonConnectSender(ui, { provider }).send(prepared(2));

    expect(provider.calls.findTransactionByInMessage).toBe(2);
    expect(result.parts?.map((p) => p.confirmation?.status)).toEqual(['confirmed', 'confirmed']);
  });
});
