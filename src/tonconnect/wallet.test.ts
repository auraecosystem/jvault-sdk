import { beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { FIXTURE_ADDRESSES } from '../../test/mock-provider.js';
import { addrKey, toFriendly } from '../core/address.js';
import { toBocBase64 } from '../core/boc.js';
import { ValidationError } from '../core/errors.js';
import type { PreparedTransaction, TonConnectLike } from '../core/tx-types.js';
import type { WalletSource } from './types.js';
import {
  DEFAULT_MAX_MESSAGES,
  TON_CONNECT_MAINNET,
  addressOf,
  chainOf,
  maxMessagesOf,
  toTonConnect,
} from './wallet.js';

/**
 * The three shapes an app can be holding — a connector, a `Wallet`, or a
 * bare `Account` — depending on which TON Connect package and which
 * framework hook it went through. All three must read the same.
 */

const OWNER_RAW = addrKey(FIXTURE_ADDRESSES.staker);
const POOL = FIXTURE_ADDRESSES.poolMultiStream;

/**
 * A `Wallet`, as TON Connect reports one — extra fields and all, since
 * the point of the structural typing is that they do no harm.
 */
function wallet(features: unknown[]): WalletSource {
  return {
    device: { platform: 'browser', appName: 'Tonkeeper', maxProtocolVersion: 2, features },
    provider: 'http',
    account: { address: OWNER_RAW, chain: '-239', walletStateInit: '' },
  } as WalletSource;
}

/** A connector (`TonConnectUI` / `TonConnect`) wrapping that wallet. */
function connector(inner: WalletSource, account?: unknown): TonConnectLike {
  return {
    sendTransaction: () => Promise.resolve({ boc: '' }),
    wallet: inner as TonConnectLike['wallet'],
    account: (account ?? null) as TonConnectLike['account'],
  };
}

describe('maxMessagesOf', () => {
  it('defaults to 4 when there is nothing to read', () => {
    expect(DEFAULT_MAX_MESSAGES).toBe(4);
    expect(maxMessagesOf(undefined)).toBe(4);
    expect(maxMessagesOf(null)).toBe(4);
    expect(maxMessagesOf(connector(null))).toBe(4);
    expect(maxMessagesOf(wallet([]))).toBe(4);
  });

  it('reads the advertised cap from a wallet or a connector alike', () => {
    const features = [{ name: 'SendTransaction', maxMessages: 255 }];
    expect(maxMessagesOf(wallet(features))).toBe(255);
    expect(maxMessagesOf(connector(wallet(features)))).toBe(255);
  });

  it('skips other features to find SendTransaction', () => {
    expect(
      maxMessagesOf(
        wallet([
          { name: 'SignData', types: ['text', 'binary'] },
          { name: 'SendTransaction', maxMessages: 4, extraCurrencySupported: false },
        ]),
      ),
    ).toBe(4);
  });

  it('honours a wallet that only signs one message at a time', () => {
    // Several wallets in TON Connect's shipped list really do say 1.
    expect(maxMessagesOf(wallet([{ name: 'SendTransaction', maxMessages: 1 }]))).toBe(1);
  });

  it('falls back for the deprecated bare-string feature, which carries no cap', () => {
    expect(maxMessagesOf(wallet(['SendTransaction']))).toBe(4);
  });

  it('falls back rather than trusting an unusable advertised value', () => {
    for (const maxMessages of [0, -1, 2.5, '255', null, undefined]) {
      expect(maxMessagesOf(wallet([{ name: 'SendTransaction', maxMessages }]))).toBe(4);
    }
  });
});

describe('addressOf', () => {
  it('canonicalizes the raw address every wallet actually reports', () => {
    const friendly = toFriendly(OWNER_RAW);
    expect(friendly.startsWith('EQ')).toBe(true);
    expect(addressOf({ address: OWNER_RAW })).toBe(friendly);
    expect(addressOf(wallet([]))).toBe(friendly);
    expect(addressOf(connector(wallet([])))).toBe(friendly);
  });

  it("prefers the connector's own account, then falls back to the wallet's", () => {
    const other = FIXTURE_ADDRESSES.poolWithStaker;
    expect(addressOf(connector(wallet([]), { address: other }))).toBe(toFriendly(other));
    expect(addressOf(connector(wallet([]), null))).toBe(toFriendly(OWNER_RAW));
  });

  it('is undefined rather than throwing for anything unusable', () => {
    expect(addressOf(null)).toBeUndefined();
    expect(addressOf(undefined)).toBeUndefined();
    expect(addressOf(connector(null))).toBeUndefined();
    expect(addressOf({ address: '' })).toBeUndefined();
    // A hostile bridge peer must not be able to throw out of a getter.
    expect(addressOf({ address: 'not-an-address' })).toBeUndefined();
  });
});

describe('chainOf', () => {
  it('reports the CHAIN id when the wallet gives one', () => {
    expect(chainOf(wallet([]))).toBe('-239');
    expect(chainOf(connector(wallet([])))).toBe('-239');
    expect(chainOf({ address: OWNER_RAW })).toBeUndefined();
  });
});

/* ── toTonConnect ──────────────────────────────────────────────── */

const PAYLOAD = toBocBase64(beginCell().storeUint(0x0f8a7ea5, 32).endCell());
const STATE_INIT = toBocBase64(beginCell().storeUint(1, 8).endCell());

function transaction(): PreparedTransaction {
  return {
    messages: [
      { to: POOL, valueNano: 250_000_000n, payloadBoc: PAYLOAD },
      { to: FIXTURE_ADDRESSES.stakeWallet, valueNano: 0n, stateInitBoc: STATE_INIT },
    ],
    validUntil: 1_785_000_000,
    summary: { kind: 'claim-rewards', poolAddress: POOL, rewardJettonWallets: [] },
    totalValueNano: 250_000_000n,
  };
}

describe('toTonConnect', () => {
  it('produces the protocol wire shape', () => {
    const request = toTonConnect(transaction());
    expect(request).toEqual({
      validUntil: 1_785_000_000,
      network: TON_CONNECT_MAINNET,
      messages: [
        { address: toFriendly(POOL), amount: '250000000', payload: PAYLOAD },
        { address: toFriendly(FIXTURE_ADDRESSES.stakeWallet), amount: '0', stateInit: STATE_INIT },
      ],
    });
  });

  it('emits amounts as decimal strings of nanotons, never numbers', () => {
    const huge = 12_345_678_901_234_567_890n;
    const request = toTonConnect({
      ...transaction(),
      messages: [{ to: POOL, valueNano: huge }],
    });
    expect(request.messages[0]?.amount).toBe('12345678901234567890');
    // The whole point: a bigint this size is not representable as a
    // JSON number, so it must never become one on the way to the wallet.
    expect(JSON.parse(JSON.stringify(request.messages[0]?.amount))).toBe(huge.toString());
  });

  it('pins mainnet by default and omits the field only when asked', () => {
    expect(toTonConnect(transaction(), { network: null }).network).toBeUndefined();
    expect(toTonConnect(transaction(), { network: '-3' }).network).toBe('-3');
  });

  it('normalizes `from` to the raw form the protocol specifies', () => {
    const request = toTonConnect(transaction(), { from: FIXTURE_ADDRESSES.staker });
    expect(request.from).toBe(OWNER_RAW);
    expect(request.from).toMatch(/^0:[0-9a-f]{64}$/);
  });

  it('takes the transaction validUntil unless overridden', () => {
    expect(toTonConnect(transaction(), { validUntil: 42 }).validUntil).toBe(42);
  });

  it('rejects a transaction with no messages', () => {
    expect(() => toTonConnect({ ...transaction(), messages: [] })).toThrow(ValidationError);
  });
});
