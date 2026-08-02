import { Dictionary, beginCell } from '@ton/core';
import type { Address, Cell, DictionaryValue, Slice } from '@ton/core';
import type { AddressLike } from '../core/address.js';
import { addrKey, parseAddress, toFriendly } from '../core/address.js';
import { CONTENT_KEYS } from '../core/content.js';
import { readThrough } from '../providers/cache.js';
import type { CacheStore, RequestOptions, TonProvider } from '../providers/types.js';
import { openStack } from './stack.js';

/**
 * TEP-74 / TEP-64 reads.
 *
 * JVault needs these for one structural reason: the pool's
 * `reward_jettons` dict is keyed by the pool's OWN JETTON WALLET for each
 * reward token (staking_pool/main.fc:106), while every human-facing
 * source — the JVault API, a price feed, a token list — is keyed by the
 * MASTER. Joining the two requires a `get_wallet_data` per reward token,
 * so this file is what turns on-chain reward rows into something a UI can
 * label.
 */

/** TEP-74 `get_wallet_data` arity. */
const WALLET_DATA_TUPLE_LENGTH = 4;
/** TEP-74 `get_jetton_data` arity. */
const JETTON_DATA_TUPLE_LENGTH = 5;
/** TEP-74 `get_wallet_address` arity. */
const WALLET_ADDRESS_TUPLE_LENGTH = 1;

export interface JettonWalletData {
  /** The wallet that was read. */
  address: string;
  /** Slot 0. Base units — see the master's `decimals`. */
  balance: bigint;
  /** Slot 1. */
  ownerAddress: string;
  /** Slot 2 — the MASTER (minter). This is the reverse lookup this file exists for. */
  masterAddress: string;
  /** Slot 3. */
  walletCode: Cell;
}

export interface JettonMasterData {
  address: string;
  totalSupply: bigint;
  mintable: boolean;
  /** `null` for `addr_none`, i.e. a renounced admin. */
  adminAddress: string | null;
  /** TEP-64 content, undecoded. {@link parseJettonContent} interprets it. */
  content: Cell;
  walletCode: Cell;
}

/**
 * Jetton display metadata, from whichever source could answer.
 *
 * Every field except `address` and `source` is OPTIONAL and absent when
 * the token does not declare it. In particular **this module never
 * substitutes a `decimals`.** TEP-64 fixes the default at 9, but
 * defaulting inside a decoder means a 6-decimal stablecoin silently
 * renders 1000x too large the moment its content cell is unusual; the
 * caller that builds a `JettonRef` decides what to do about a missing
 * scale. (A `source: 'provider'` result is the exception by construction:
 * the provider's own `JettonMetadata.decimals` is required and already
 * carries that TEP-64 default.)
 */
export interface JettonMetadataResult {
  /** The master (minter), canonical friendly form. */
  address: string;
  /**
   * `provider` — the RPC's indexed metadata (`getJettonMetadata`);
   * `on-chain` — decoded from the master's own content cell;
   * `off-chain` — the content cell only pointed at a URI, which this
   * layer deliberately does NOT fetch.
   */
  source: 'provider' | 'on-chain' | 'off-chain';
  symbol?: string;
  name?: string;
  decimals?: number;
  image?: string;
  description?: string;
  /**
   * TEP-64 off-chain content URI. Present for both the `off-chain` layout
   * and the "semi-chain" one (an on-chain dict that carries a `uri` key —
   * jUSDT and NOT both do this on mainnet). Fetch it above this layer:
   * the chain layer performs no HTTP.
   */
  contentUri?: string;
}

/* ── Address derivation ────────────────────────────────────────── */

/**
 * A holder's jetton wallet under one master.
 *
 * Answers correctly for a wallet that has never been deployed — it is a
 * hash of (master, owner, wallet code), which is why the provider caches
 * it forever (`IMMUTABLE_GET_METHODS`, providers/toncenter.ts:102).
 */
export async function getJettonWalletAddress(
  provider: TonProvider,
  master: AddressLike,
  owner: AddressLike,
  opts?: RequestOptions,
): Promise<string> {
  const address = toFriendly(master);
  const method = 'get_wallet_address';
  const result = await provider.runGetMethod(
    {
      address,
      method,
      stack: [{ type: 'slice', cell: beginCell().storeAddress(coerce(owner)).endCell() }],
    },
    opts,
  );
  return openStack(result, {
    method,
    address,
    length: WALLET_ADDRESS_TUPLE_LENGTH,
  }).address('wallet_address');
}

/* ── Wallet ────────────────────────────────────────────────────── */

export async function readJettonWalletData(
  provider: TonProvider,
  wallet: AddressLike,
  opts?: RequestOptions,
): Promise<JettonWalletData> {
  const address = toFriendly(wallet);
  const method = 'get_wallet_data';
  const result = await provider.runGetMethod({ address, method }, opts);
  const stack = openStack(result, { method, address, length: WALLET_DATA_TUPLE_LENGTH });

  return {
    address,
    balance: stack.int('balance'),
    ownerAddress: stack.address('owner'),
    masterAddress: stack.address('jetton'),
    walletCode: stack.cell('jetton_wallet_code'),
  };
}

export interface JettonMasterLookupOptions extends RequestOptions {
  /**
   * Where to keep the projection. Defaults to the provider's own store
   * when it exposes one (`ToncenterProvider.cache`), so a caller who
   * passed a persistent `CacheStore` to the provider gets this for free.
   * Pass `null` to disable caching entirely.
   */
  cache?: CacheStore | null;
}

/**
 * The MASTER a jetton wallet belongs to.
 *
 * This projection is IMMUTABLE — a wallet's `jetton` slot is written once
 * from its state init and no TEP-74 op changes it — so it is cached with
 * no TTL. Reward-token labelling would otherwise cost one round trip per
 * token per render, which is the single most repeated call the SDK makes.
 *
 * The cache lives in the provider's `CacheStore`, never in
 * `localStorage`: the SDK core must run under Node, Workers and React
 * Native.
 */
export async function getJettonMaster(
  provider: TonProvider,
  wallet: AddressLike,
  opts?: JettonMasterLookupOptions,
): Promise<string> {
  const store = opts?.cache === undefined ? providerCache(provider) : opts.cache;
  const load = async (): Promise<string> =>
    (await readJettonWalletData(provider, wallet, opts)).masterAddress;

  if (!store) return load();
  return readThrough(store, `jv:chain:jw-master:${addrKey(wallet)}`, isAddressString, load);
}

/* ── Master ────────────────────────────────────────────────────── */

export async function readJettonMasterData(
  provider: TonProvider,
  master: AddressLike,
  opts?: RequestOptions,
): Promise<JettonMasterData> {
  const address = toFriendly(master);
  const method = 'get_jetton_data';
  const result = await provider.runGetMethod({ address, method }, opts);
  const stack = openStack(result, { method, address, length: JETTON_DATA_TUPLE_LENGTH });

  return {
    address,
    totalSupply: stack.int('total_supply'),
    mintable: stack.boolInt('mintable'),
    adminAddress: stack.addressOpt('admin_address'),
    content: stack.cell('jetton_content'),
    walletCode: stack.cell('jetton_wallet_code'),
  };
}

/**
 * Jetton metadata, preferring the provider's indexed answer.
 *
 * `getJettonMetadata` is one cheap HTTP GET that already resolved any
 * off-chain URI, so it is tried first — but it is OPTIONAL on
 * `TonProvider` and returns `null` for a token the indexer has never
 * seen, and both of those fall through to the chain. The chain always has
 * *something*, even if it is only a URI.
 */
export async function readJettonMetadata(
  provider: TonProvider,
  master: AddressLike,
  opts?: RequestOptions,
): Promise<JettonMetadataResult> {
  const address = toFriendly(master);

  if (provider.getJettonMetadata) {
    const indexed = await provider.getJettonMetadata(address, opts);
    if (indexed) {
      return {
        address,
        source: 'provider',
        ...(indexed.symbol ? { symbol: indexed.symbol } : {}),
        ...(indexed.name ? { name: indexed.name } : {}),
        decimals: indexed.decimals,
        ...(indexed.image ? { image: indexed.image } : {}),
        ...(indexed.description ? { description: indexed.description } : {}),
      };
    }
  }

  const data = await readJettonMasterData(provider, address, opts);
  return { address, ...parseJettonContent(data.content) };
}

/* ── TEP-64 content ────────────────────────────────────────────── */

/**
 * The key table lives in `core/content.ts` — shared with the WRITE side
 * (`messages/deploy.ts`), and regenerated from `node:crypto` by
 * `core/content.test.ts`, so the two can never drift.
 */

/**
 * TEP-64 content-layout tags:
 *   `onchain#00  data:(HashmapE 256 ^ContentData)`
 *   `offchain#01 uri:Text`
 */
const LAYOUT_ONCHAIN = 0x00;
const LAYOUT_OFFCHAIN = 0x01;

/** Value encodings inside an on-chain entry: `snake#00` / `chunks#01`. */
const ENCODING_SNAKE = 0x00;
const ENCODING_CHUNKED = 0x01;

const CELL_VALUE: DictionaryValue<Cell> = Dictionary.Values.Cell();

/**
 * Decode a master's TEP-64 content cell.
 *
 * Never throws. A jetton whose content cell this does not understand
 * degrades to a `source` and no fields, because a broken or exotic token
 * must cost a UI its label, not the whole page. (Same reasoning as the
 * backend's `get_cached_metadata(...) or {}` degrade.)
 */
export function parseJettonContent(content: Cell): Omit<JettonMetadataResult, 'address'> {
  let cs: Slice;
  let layout: number;
  try {
    cs = content.beginParse();
    layout = cs.loadUint(8);
  } catch {
    // Not even a layout tag. Nothing can be claimed about this token.
    return { source: 'on-chain' };
  }

  if (layout === LAYOUT_OFFCHAIN) {
    try {
      return { source: 'off-chain', contentUri: cs.loadStringTail() };
    } catch {
      // The layout is still known to be off-chain even when the URI is
      // unreadable, and saying so is what lets a caller retry elsewhere.
      return { source: 'off-chain' };
    }
  }
  if (layout !== LAYOUT_ONCHAIN) return { source: 'on-chain' };

  try {
    const dict = cs.loadDict(Dictionary.Keys.BigUint(256), CELL_VALUE);
    const text = (key: bigint): string | undefined => {
      const cell = dict.get(key);
      return cell ? readContentValue(cell) : undefined;
    };

    const uri = text(CONTENT_KEYS.uri);
    const decimals = parseDecimals(text(CONTENT_KEYS.decimals));

    return {
      // "Semi-chain": an on-chain dict whose `uri` points at the rest.
      // The fields present here still win — they were signed by the
      // contract, the JSON was not.
      source: 'on-chain',
      ...pick('symbol', text(CONTENT_KEYS.symbol)),
      ...pick('name', text(CONTENT_KEYS.name)),
      ...(decimals === undefined ? {} : { decimals }),
      ...pick('image', text(CONTENT_KEYS.image)),
      ...pick('description', text(CONTENT_KEYS.description)),
      ...pick('contentUri', uri),
    };
  } catch {
    return { source: 'on-chain' };
  }
}

/**
 * One on-chain value: `snake#00` (bits + a chain of refs) or `chunks#01`
 * (a uint32-keyed dict of snake cells, concatenated in key order).
 */
function readContentValue(cell: Cell): string | undefined {
  const cs = cell.beginParse();
  // A value cell with fewer than 8 bits carries no encoding tag at all;
  // treat it as absent rather than letting loadUint throw.
  if (cs.remainingBits < 8) return undefined;

  const encoding = cs.loadUint(8);
  if (encoding === ENCODING_SNAKE) return cs.loadStringTail();
  if (encoding !== ENCODING_CHUNKED) return undefined;

  const chunks = cs.loadDict(Dictionary.Keys.Uint(32), CELL_VALUE);
  return [...chunks]
    .sort(([a], [b]) => a - b)
    .map(([, chunk]) => chunk.beginParse().loadStringTail())
    .join('');
}

/**
 * TEP-64 stores `decimals` as a decimal STRING ("6", "9"). Anything that
 * is not a plain uint8 is dropped rather than coerced — a bad scale is
 * worse than no scale.
 */
function parseDecimals(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value <= 255 ? value : undefined;
}

function pick<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined || value.length === 0 ? {} : ({ [key]: value } as Record<K, string>);
}

/* ── helpers ───────────────────────────────────────────────────── */

function coerce(value: AddressLike): Address {
  return typeof value === 'string' ? parseAddress(value) : value;
}

function isAddressString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * The provider's shared store, when it has one.
 *
 * `TonProvider` deliberately does not require a cache — a third party's
 * sixty-line liteserver adapter has no reason to implement one — so this
 * duck-types rather than widening the interface. Same store, same
 * lifetime, same caller-supplied backing as the provider's own
 * derivations.
 */
function providerCache(provider: TonProvider): CacheStore | null {
  const candidate = (provider as { cache?: unknown }).cache;
  if (typeof candidate !== 'object' || candidate === null) return null;
  const store = candidate as Partial<CacheStore>;
  return typeof store.get === 'function' && typeof store.set === 'function'
    ? (candidate as CacheStore)
    : null;
}
