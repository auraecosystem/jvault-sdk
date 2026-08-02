import { readFileSync } from 'node:fs';
import { Address } from '@ton/core';
import type { TupleItem } from '@ton/core';
import { TupleReader } from '@ton/core';
import { addrKey } from '../src/core/address.js';
import type { TxConfirmation } from '../src/core/tx-types.js';
import type { FetchLike, HttpResponse } from '../src/providers/http.js';
import type { TonClientLike } from '../src/providers/ton-client.js';
import { ToncenterProvider } from '../src/providers/toncenter.js';
import { decodeStackItem, encodeStackArg } from '../src/providers/toncenter.js';
import type {
  AccountState,
  GetMethodRequest,
  GetMethodResult,
  JettonMetadata,
  RequestOptions,
  StackValue,
  TonProvider,
} from '../src/providers/types.js';

/**
 * Fixture-backed test doubles. NOTHING here touches the network — the
 * JSON under `./fixtures/` is a byte-for-byte capture of real toncenter
 * v3 responses for real mainnet contracts, taken once by hand and
 * committed. Re-capture with the recipe in each file's `notes`.
 *
 * Three doubles, all fed from the same fixtures so they cannot drift:
 *
 *  - `createFixtureFetch()`   — a `FetchLike` that replays the HTTP layer.
 *  - `createFixtureTonClient()` — a `TonClientLike` for the `@ton/ton` adapter.
 *  - `createMockProvider()`   — a ready `TonProvider` that also COUNTS
 *    calls, so later phases can assert an RPC budget ("rendering a pool
 *    costs at most three round trips") and have the assertion fail when
 *    someone adds a fourth.
 *
 * `createMockProvider` is deliberately the real `ToncenterProvider`
 * driven by the fixture fetch rather than a hand-written stand-in: a
 * separate implementation would drift from the decoder under test, and
 * the traps this SDK exists to handle (empty-list-is-null, 0x-prefixed
 * numbers, exit code -13) live in that decoder.
 */

/* ── Fixture documents ─────────────────────────────────────────── */

export interface FixtureRequest {
  kind: 'runGetMethod' | 'GET';
  /** runGetMethod only. */
  address?: string;
  method?: string;
  stack?: { type: string; value: string }[];
  /** GET only. */
  path?: string;
  params?: Record<string, string | string[]>;
}

export interface FixtureCall {
  label: string;
  /** Why this exact contract/condition was captured. */
  why: string;
  request: FixtureRequest;
  response: { status: number; body: unknown };
}

export interface FixtureDoc {
  capturedAt: string;
  network: 'mainnet';
  baseUrl: string;
  notes: string[];
  calls: FixtureCall[];
}

const FIXTURE_FILES = [
  'pool-storage.stack.json',
  'stake-wallet.stack.json',
  'address-derivation.stack.json',
  'http-endpoints.stack.json',
] as const;

function load(file: string): FixtureDoc {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'),
  ) as FixtureDoc;
}

export const FIXTURES: FixtureDoc[] = FIXTURE_FILES.map(load);

export const FIXTURE_CALLS: FixtureCall[] = FIXTURES.flatMap((doc) => doc.calls);

/** Look a capture up by its label; throws rather than returning undefined. */
export function fixtureCall(label: string): FixtureCall {
  const found = FIXTURE_CALLS.find((call) => call.label === label);
  if (!found) {
    throw new Error(
      `No fixture labelled \`${label}\`. Available: ${FIXTURE_CALLS.map((c) => c.label).join(', ')}`,
    );
  }
  return found;
}

/** The real mainnet addresses the fixtures were captured from. */
export const FIXTURE_ADDRESSES = {
  /** ARNI_STONFI — 7 reward jettons, 6 live streams, one empty inner dict. */
  poolMultiStream: 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68',
  /** STORM — one reward jetton with 7 streams. */
  poolSingleJetton: 'EQDaC-uD4Q0GkTnG9lXqPb5HKgyUhlzcQVJOHJDnDyVNUdik',
  /** SAUD — deployed but never inited (`init?` = 0). */
  poolUninited: 'EQBQBgjJJfnfshWaDrIznO4DM8nPhBzVXS0BpdvnNzqYH-Qw',
  /** ARNI-FARM — the pool the captured StakeWallet belongs to. */
  poolWithStaker: 'EQCf6BfYF6a_C8ErumBLMMZyVJ_SKQp_xYwTYs8ecK3ATA7n',
  /** A 28-day position with a pending unstake request AND unclaimed rewards. */
  stakeWallet: 'EQAVBsxOzbVrhg62oLBbjwMz-YuIy_k7S8dpMG67oxlpuR5x',
  /** That position's owner. */
  staker: 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x',
  /** ARNI_STONFI's staked jetton master (a STON.fi LP token). */
  jettonMaster: 'EQCgLnpHs2Cer8zoRPII_sb5W6t1LaXExPnBXJDg8-GXuHVM',
  /** That pool's own jetton wallet for the staked jetton. */
  poolJettonWallet: 'EQCqsmxllL1urwkWL0ond4SxNX7ZXd7fbScwo-txc6BRXPDg',
  /** Valid, parseable, and nobody has ever deployed anything to it. */
  neverDeployed: 'EQAYf8F3AWnNRHrIwUEMH_ZJSjiecYgt_5QlL1bcCAx72w-6',
} as const;

/** The lock period the captured StakeWallet is under, in SECONDS. */
export const FIXTURE_LOCK_PERIOD_SECONDS = 2_419_200;

/* ── Request identity ──────────────────────────────────────────── */

/**
 * One key for a get-method call, stable across address spellings.
 *
 * The captures store friendly addresses while the provider puts raw ones
 * on the wire, so both sides are normalized through `addrKey` before
 * anything is compared — otherwise every single lookup misses.
 */
function getMethodKey(
  address: string,
  method: string,
  stack: readonly { type: string; value: string }[],
): string {
  const args = stack.map((arg) => `${arg.type}:${arg.value}`).join(',');
  return `${normalize(address)}|${method}|${args}`;
}

/**
 * Canonical form of a GET, independent of parameter order and of which
 * address spelling the caller used.
 */
function queryKey(path: string, params: URLSearchParams): string {
  const parts: string[] = [];
  for (const [name, value] of params) {
    parts.push(`${name}=${name === 'address' ? normalize(value) : value}`);
  }
  return `${path}?${parts.sort().join('&')}`;
}

/**
 * Address normalization that cannot throw: an unparseable value has to
 * reach the "no such fixture" message intact, not blow up the double.
 */
function normalize(value: string): string {
  try {
    return addrKey(value);
  } catch {
    return value;
  }
}

function paramsFrom(params: Record<string, string | string[]> = {}): URLSearchParams {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    for (const one of Array.isArray(value) ? value : [value]) search.append(name, one);
  }
  return search;
}

/* ── Fixture-backed `fetch` ────────────────────────────────────── */

export interface FixtureFetch {
  fetch: FetchLike;
  /** Round trips actually issued — the number an RPC budget is about. */
  readonly requests: number;
  readonly urls: string[];
  reset(): void;
}

/**
 * Replay the captured HTTP layer.
 *
 * An unmatched request throws with the key it looked for, because a
 * silent empty answer would turn "the fixture is missing" into "the
 * decoder is broken" three files away.
 */
export function createFixtureFetch(overrides: FixtureCall[] = []): FixtureFetch {
  const byKey = new Map<string, FixtureCall>();
  for (const call of [...FIXTURE_CALLS, ...overrides]) {
    const { request } = call;
    if (request.kind === 'runGetMethod') {
      byKey.set(
        `POST /runGetMethod ${getMethodKey(request.address ?? '', request.method ?? '', request.stack ?? [])}`,
        call,
      );
    } else {
      byKey.set(`GET ${queryKey(request.path ?? '', paramsFrom(request.params))}`, call);
    }
  }

  const urls: string[] = [];

  const fetch: FetchLike = (url, init) => {
    urls.push(url);
    const parsed = new URL(url);
    let key: string;
    if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
      const body = JSON.parse(init?.body ?? '{}') as {
        address?: string;
        method?: string;
        stack?: { type: string; value: string }[];
      };
      key = `POST ${parsed.pathname.replace(/^\/api\/v3/, '')} ${getMethodKey(body.address ?? '', body.method ?? '', body.stack ?? [])}`;
    } else {
      key = `GET ${queryKey(parsed.pathname.replace(/^\/api\/v3/, ''), parsed.searchParams)}`;
    }

    const call = byKey.get(key);
    if (!call) {
      return Promise.reject(
        new Error(`No fixture for \`${key}\`. Capture it, or add an override to createFixtureFetch().`),
      );
    }
    return Promise.resolve(jsonResponse(call.response.status, call.response.body));
  };

  return {
    fetch,
    get requests() {
      return urls.length;
    },
    urls,
    reset() {
      urls.length = 0;
    },
  };
}

/** A minimal `HttpResponse`; also the shape hand-written test doubles should copy. */
export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    text: () => Promise.resolve(text),
  };
}

/* ── Fixture-backed `@ton/ton` client ──────────────────────────── */

export interface FixtureTonClientOptions {
  /**
   * Re-tag every `cell` the capture holds as a `slice`.
   *
   * toncenter v3 tags EVERY slice it returns as `cell` — measured, see
   * the note at the top of src/providers/toncenter.ts — while a real
   * `@ton/ton` client parses the TVM tuple and preserves `slice`. Turning
   * this on reproduces that divergence, which is the whole point of
   * running the conformance suite against both adapters: it proves the
   * comparison is by cell identity and not by tag.
   */
  tagSlices?: boolean;
  /** Force a transport failure, to exercise the error mapping. */
  failWith?: () => Error;
}

export function createFixtureTonClient(options: FixtureTonClientOptions = {}): TonClientLike {
  const byKey = new Map<string, FixtureCall>();
  for (const call of FIXTURE_CALLS) {
    if (call.request.kind !== 'runGetMethod') continue;
    byKey.set(
      getMethodKey(call.request.address ?? '', call.request.method ?? '', call.request.stack ?? []),
      call,
    );
  }
  const accounts = accountIndex();

  const retag = (item: StackValue): StackValue =>
    options.tagSlices && item.type === 'cell' ? { type: 'slice', cell: item.cell } : item;

  return {
    runMethodWithError(address: Address, name: string, stack: TupleItem[] = []) {
      if (options.failWith) return Promise.reject(options.failWith());
      const key = getMethodKey(address.toRawString(), name, stack.map(encodeStackArg));
      const call = byKey.get(key);
      if (!call) return Promise.reject(new Error(`No fixture for get method \`${key}\``));
      const body = call.response.body as {
        exit_code?: number;
        gas_used?: number;
        stack?: Parameters<typeof decodeStackItem>[0][];
      };
      const items = (body.stack ?? []).map(decodeStackItem).map(retag);
      return Promise.resolve({
        gas_used: body.gas_used ?? 0,
        exit_code: body.exit_code ?? 0,
        stack: new TupleReader(items),
      });
    },

    getContractState(address: Address) {
      if (options.failWith) return Promise.reject(options.failWith());
      const state = accounts.get(address.toRawString());
      return Promise.resolve({
        balance: state?.balanceNano ?? 0n,
        // A v2-era client cannot distinguish "never existed" from "exists
        // with no code"; both are `uninitialized`.
        state:
          state?.status === 'active'
            ? ('active' as const)
            : state?.status === 'frozen'
              ? ('frozen' as const)
              : ('uninitialized' as const),
        lastTransaction: state?.lastTransactionLt
          ? { lt: state.lastTransactionLt.toString() }
          : null,
      });
    },
  };
}

/** Every account state the captures mention, keyed by raw address. */
function accountIndex(): Map<string, AccountState> {
  const index = new Map<string, AccountState>();
  for (const call of FIXTURE_CALLS) {
    if (call.request.kind !== 'GET' || call.request.path !== '/accountStates') continue;
    const body = call.response.body as {
      accounts?: { address?: string; balance?: string; status?: string; last_transaction_lt?: string }[];
    };
    for (const account of body.accounts ?? []) {
      if (!account.address) continue;
      index.set(addrKey(account.address), {
        address: Address.parse(account.address).toString({ urlSafe: true, bounceable: true }),
        status:
          account.status === 'active'
            ? 'active'
            : account.status === 'frozen'
              ? 'frozen'
              : 'uninit',
        balanceNano: BigInt(account.balance ?? '0'),
        lastTransactionLt: BigInt(account.last_transaction_lt ?? '0'),
      });
    }
  }
  return index;
}

/* ── Counting provider ─────────────────────────────────────────── */

export interface MockProviderCounts {
  runGetMethod: number;
  getAccountState: number;
  getAccountStates: number;
  getJettonMetadata: number;
  findTransactionByInMessage: number;
}

export interface MockProvider extends TonProvider {
  /** Calls made THROUGH the provider interface, before dedupe or caching. */
  readonly calls: MockProviderCounts;
  /** Per contract get-method name, e.g. `{ get_storage_data: 2 }`. */
  readonly getMethodCalls: Record<string, number>;
  /** HTTP round trips actually issued — what an RPC budget is measured in. */
  readonly httpRequests: number;
  reset(): void;
}

export interface MockProviderOptions {
  /** Extra or replacement captures, for a condition the fixtures do not cover. */
  overrides?: FixtureCall[];
}

export function createMockProvider(options: MockProviderOptions = {}): MockProvider {
  const transport = createFixtureFetch(options.overrides);
  const inner = new ToncenterProvider({
    fetch: transport.fetch,
    // The rate limiter is the real one; these numbers just take it out of
    // the way. A test that wants to ASSERT the rate builds its own
    // limiter with a manual clock instead.
    rps: 1_000_000,
    maxConcurrent: 1_000_000,
  });

  const calls: MockProviderCounts = {
    runGetMethod: 0,
    getAccountState: 0,
    getAccountStates: 0,
    getJettonMetadata: 0,
    findTransactionByInMessage: 0,
  };
  let getMethodCalls: Record<string, number> = {};

  return {
    network: 'mainnet',
    calls,
    get getMethodCalls() {
      return getMethodCalls;
    },
    get httpRequests() {
      return transport.requests;
    },
    reset() {
      for (const name of Object.keys(calls) as (keyof MockProviderCounts)[]) calls[name] = 0;
      getMethodCalls = {};
      transport.reset();
    },

    runGetMethod(req: GetMethodRequest, opts?: RequestOptions): Promise<GetMethodResult> {
      calls.runGetMethod += 1;
      getMethodCalls[req.method] = (getMethodCalls[req.method] ?? 0) + 1;
      return inner.runGetMethod(req, opts);
    },
    getAccountState(address: string, opts?: RequestOptions): Promise<AccountState> {
      calls.getAccountState += 1;
      return inner.getAccountState(address, opts);
    },
    getAccountStates(addresses: string[], opts?: RequestOptions): Promise<AccountState[]> {
      calls.getAccountStates += 1;
      return inner.getAccountStates(addresses, opts);
    },
    getJettonMetadata(master: string, opts?: RequestOptions): Promise<JettonMetadata | null> {
      calls.getJettonMetadata += 1;
      return inner.getJettonMetadata(master, opts);
    },
    findTransactionByInMessage(
      msgHashBase64: string,
      opts?: RequestOptions,
    ): Promise<TxConfirmation | null> {
      calls.findTransactionByInMessage += 1;
      return inner.findTransactionByInMessage(msgHashBase64, opts);
    },
  };
}
