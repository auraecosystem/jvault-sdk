import { Cell } from '@ton/core';
import { addrKey, toFriendly } from '../core/address.js';
import { toBocBase64 } from '../core/boc.js';
import { ContractNotDeployedError, ProviderError, ValidationError } from '../core/errors.js';
import type { TxConfirmation } from '../core/tx-types.js';
import { createMemoryCache, readThrough } from './cache.js';
import { systemClock } from './clock.js';
import { createInFlightMap, getMethodKey, withSignal } from './dedupe.js';
import { assertExitCode, isNotDeployedResponse } from './errors.js';
import type { FetchLike, HttpClient, RawResponse } from './http.js';
import { createHttpClient } from './http.js';
import { createLimiter } from './limiter.js';
import type {
  AccountState,
  AccountStatus,
  CacheStore,
  Clock,
  GetMethodRequest,
  GetMethodResult,
  JettonMetadata,
  RequestOptions,
  RetryPolicy,
  StackValue,
  TonProvider,
} from './types.js';

/**
 * `TonProvider` over the public toncenter v3 API.
 *
 * Everything unusual in this file is a documented property of the live
 * wire format, captured under `test/fixtures/` on 2026-07-31 rather
 * than taken from the API docs. Three of those properties will silently
 * corrupt a naive client:
 *
 *  1. **A null cell is encoded as an EMPTY LIST**, not as a null. Decode
 *     `{"type":"list","value":[]}` as anything other than null and every
 *     optional dict — a pool's whitelist, an empty reward-jetton map —
 *     turns into a tuple that `readCellOpt()` rejects.
 *  2. **`num` is 0x-prefixed hex**, and negative values arrive as `-0x1`
 *     (which is how `true` comes back from FunC's `-1`).
 *  3. **Every slice is tagged `cell`.** The response type does not
 *     distinguish them, so nothing may branch on `slice` vs `cell`.
 *     `TupleReader.readCell()` accepts both, which is why this is
 *     survivable at all.
 */

const DEFAULT_BASE_URL = 'https://toncenter.com/api/v3';

/**
 * toncenter's anonymous quota is **1 request per second**. That is the
 * number that decides whether a third-party integration feels solid or
 * broken, so it is the default: an SDK that silently exceeds the free
 * tier produces a 429 storm on the integrator's first page load.
 *
 * With a key the documented tier starts at 10 rps; 9 leaves headroom for
 * the app's own toncenter traffic alongside the SDK's.
 */
const RPS_WITH_KEY = 9;
const RPS_ANONYMOUS = 1;
/**
 * Concurrency, which is a separate limit from rate. One in flight without
 * a key keeps ordering intact at 1 rps; six with a key saturates the rate
 * budget on a ~600 ms round trip without opening a socket per pool.
 */
const CONCURRENCY_WITH_KEY = 6;
const CONCURRENCY_ANONYMOUS = 1;

/**
 * Addresses per `/accountStates` request.
 *
 * Measured: 200 addresses in one round trip answered 200 OK with all 200
 * accounts (URL ≈ 11.5 kB). 100 is used anyway because the ~5.8 kB URL it
 * produces stays under the 8 kB request-line limit that nginx and most
 * corporate proxies impose by default — the endpoint is not the only hop.
 */
const ACCOUNT_STATES_CHUNK = 100;

/** Jetton content can be edited on-chain, so it is cached with a TTL, not forever. */
const DEFAULT_METADATA_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Get methods whose result is a pure derivation and can be cached
 * indefinitely.
 *
 * `get_wallet_address` is a hash of (master, owner, wallet code) — no
 * mutable state is read, and it answers identically for a wallet that has
 * never been deployed. It goes stale only if the master ships new wallet
 * code, which re-addresses every holder and is a migration, not an
 * event.
 *
 * Deliberately NOT here:
 *  - `get_wallet_data` — slot 0 is the live BALANCE. Only the
 *    wallet→minter projection is immutable, and projecting is the job of
 *    the layer that decodes the stack; it can share this provider's
 *    `cache` for that.
 *  - `get_stake_wallet_address` — returns `null_addr()` when the lock
 *    period does not exist yet or the caller is not whitelisted
 *    (staking_pool/get_methods.fc:23-41). Both conditions can flip to a
 *    real address later, so a cached null would permanently hide a
 *    position.
 */
const IMMUTABLE_GET_METHODS = new Set(['get_wallet_address']);

/* ── toncenter v3 wire shapes ──────────────────────────────────── */

type ToncenterStackIn =
  | { type: 'num'; value: string }
  | { type: 'cell'; value: string }
  | { type: 'slice'; value: string };

type ToncenterStackOut =
  | ToncenterStackIn
  | { type: 'tuple'; value: ToncenterStackOut[] }
  | { type: 'list'; value: ToncenterStackOut[] };

interface RunGetMethodResponse {
  exit_code?: number;
  gas_used?: number;
  stack?: ToncenterStackOut[];
  /** Older deployments answer under this name; both have been observed. */
  stack_v3?: ToncenterStackOut[];
  error?: string;
}

interface AccountStatesResponse {
  accounts?: {
    address?: string;
    balance?: string;
    status?: string;
    last_transaction_lt?: string;
  }[];
}

interface MetadataTokenInfo {
  type?: string;
  name?: string;
  symbol?: string;
  image?: string;
  description?: string;
  decimals?: string | number;
  extra?: { decimals?: string | number };
}

type MetadataResponse = Record<string, { token_info?: MetadataTokenInfo[] } | undefined>;

interface TransactionsByMessageResponse {
  transactions?: {
    hash?: string;
    description?: {
      aborted?: boolean;
      action?: { success?: boolean };
      compute_ph?: { exit_code?: number };
    };
  }[];
}

/* ── Stack codec ───────────────────────────────────────────────── */

/**
 * A get-method argument, in toncenter's encoding.
 *
 * Slices ride as a one-cell BOC, pinned to `{ idx: false, crc32: false }`
 * through `toBocBase64` — the same framing the backend produces. (The
 * server validates the CRC when one is present, so mismatched framing is
 * a 500, not a silent difference.)
 */
export function encodeStackArg(item: StackValue): ToncenterStackIn {
  switch (item.type) {
    case 'int':
      return { type: 'num', value: item.value.toString() };
    case 'cell':
      return { type: 'cell', value: toBocBase64(item.cell) };
    case 'slice':
      return { type: 'slice', value: toBocBase64(item.cell) };
    default:
      throw new ValidationError(
        `toncenter v3 accepts only num/cell/slice get-method arguments, got \`${item.type}\``,
        { value: item.type },
      );
  }
}

/** One toncenter v3 stack item, decoded trap for trap. */
export function decodeStackItem(item: ToncenterStackOut): StackValue {
  switch (item.type) {
    case 'num': {
      const raw = String(item.value).trim();
      const negative = raw.startsWith('-');
      // `BigInt()` parses a `0x` prefix natively but not a leading `-`
      // before one, so the sign is peeled off first. Both spellings occur:
      // FunC's `true` comes back as the string `-0x1`.
      const magnitude = BigInt(negative ? raw.slice(1) : raw);
      return { type: 'int', value: negative ? -magnitude : magnitude };
    }
    case 'cell':
      return { type: 'cell', cell: Cell.fromBase64(item.value) };
    case 'slice':
      return { type: 'slice', cell: Cell.fromBase64(item.value) };
    case 'tuple':
    case 'list':
      // THE trap. toncenter v3 renders a null cell as an empty list, so an
      // absent whitelist or an empty reward-jetton dict arrives as
      // `{"type":"list","value":[]}`. Decoding that as a tuple makes
      // `readCellOpt()` throw on data that simply is not there.
      if (!item.value || item.value.length === 0) return { type: 'null' };
      return { type: 'tuple', items: item.value.map(decodeStackItem) };
  }
}

/* ── Provider ──────────────────────────────────────────────────── */

export interface ToncenterProviderOptions {
  /** Raises the quota from 1 rps to 10 and also raises the defaults below. */
  apiKey?: string;
  /** Default `https://toncenter.com/api/v3`. Point at a self-hosted index if you run one. */
  baseUrl?: string;
  /** Defaults to the global. Pass one for Node <18, or to add tracing. */
  fetch?: FetchLike;
  rps?: number;
  maxConcurrent?: number;
  retry?: Partial<RetryPolicy>;
  /** Share one store across providers, or persist derivations across sessions. */
  cache?: CacheStore;
  clock?: Clock;
  jettonMetadataTtlMs?: number;
}

export class ToncenterProvider implements TonProvider {
  readonly network = 'mainnet';
  /**
   * The immutable-result store, exposed so the layers above can keep
   * their own derived projections (jetton wallet → minter, decoded pool
   * storage) in the same place, with the same lifetime and the same
   * caller-supplied backing.
   */
  readonly cache: CacheStore;

  readonly #http: HttpClient;
  readonly #inFlight = createInFlightMap();
  readonly #metadataTtlMs: number;

  constructor(options: ToncenterProviderOptions = {}) {
    const withKey = Boolean(options.apiKey);
    const clock = options.clock ?? systemClock;
    this.cache = options.cache ?? createMemoryCache(512, clock);
    this.#metadataTtlMs = options.jettonMetadataTtlMs ?? DEFAULT_METADATA_TTL_MS;
    this.#http = createHttpClient({
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      fetch: options.fetch,
      retry: options.retry,
      clock,
      headers: options.apiKey ? { 'X-API-Key': options.apiKey } : {},
      limiter: createLimiter({
        rps: options.rps ?? (withKey ? RPS_WITH_KEY : RPS_ANONYMOUS),
        maxConcurrent:
          options.maxConcurrent ?? (withKey ? CONCURRENCY_WITH_KEY : CONCURRENCY_ANONYMOUS),
        clock,
      }),
    });
  }

  /* ── get methods ─────────────────────────────────────────────── */

  async runGetMethod(req: GetMethodRequest, opts?: RequestOptions): Promise<GetMethodResult> {
    const key = getMethodKey(req);
    const immutable = IMMUTABLE_GET_METHODS.has(req.method);

    // Coalescing sits OUTSIDE the cache so that concurrent callers share
    // one cache read as well as one request. What gets stored is the RAW
    // wire JSON, never the decoded stack: `Cell` objects do not survive a
    // JSON-backed store, and re-decoding is a BOC parse — orders of
    // magnitude cheaper than the round trip it replaces.
    //
    // `#postGetMethod` raises on a non-zero exit code BEFORE returning, so
    // only successes ever reach `store.set`. Caching a failure would be a
    // trap with a very long fuse: `get_wallet_address` against a master
    // that is not deployed yet would keep answering
    // `ContractNotDeployedError` for the rest of the session, long after
    // the master went live.
    const shared = this.#inFlight.run(key, () =>
      immutable
        ? readThrough(this.cache, `tc:gm:${key}`, isRunGetMethodResponse, () =>
            this.#postGetMethod(req),
          )
        : this.#postGetMethod(req),
    );
    const raw = await withSignal(shared, opts?.signal);

    return {
      exitCode: raw.exit_code ?? 0,
      stack: (raw.stack ?? raw.stack_v3 ?? []).map(decodeStackItem),
    };
  }

  async #postGetMethod(req: GetMethodRequest): Promise<RunGetMethodResponse> {
    const address = toFriendly(req.address);
    const response = await this.#http.request('/runGetMethod', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // RAW form on the wire: friendly spellings carry bounceable and
        // testnet flags that the endpoint has no reason to interpret.
        address: addrKey(req.address),
        method: req.method,
        stack: (req.stack ?? []).map(encodeStackArg),
      }),
    });

    if (isNotDeployedResponse(response.status, response.body)) {
      throw new ContractNotDeployedError(
        `${address} is not deployed (\`${req.method}\`, HTTP ${String(response.status)})`,
        { address },
      );
    }
    const json = parseJson<RunGetMethodResponse>(response, `runGetMethod ${req.method}`);
    assertExitCode(json.exit_code ?? 0, req.method, address);
    return json;
  }

  /* ── account state ───────────────────────────────────────────── */

  async getAccountState(address: string, opts?: RequestOptions): Promise<AccountState> {
    const [state] = await this.getAccountStates([address], opts);
    /* c8 ignore next */
    if (!state) throw new ProviderError(`No account state returned for ${address}`);
    return state;
  }

  async getAccountStates(addresses: string[], opts?: RequestOptions): Promise<AccountState[]> {
    if (addresses.length === 0) return [];
    const wanted = addresses.map((value) => ({ raw: addrKey(value), friendly: toFriendly(value) }));

    const found = new Map<string, AccountState>();
    // De-duplicated before it goes on the wire: asking for the same pool
    // twice in one render must not cost two slots of the address budget.
    const unique = [...new Set(wanted.map(({ raw }) => raw))];
    for (let i = 0; i < unique.length; i += ACCOUNT_STATES_CHUNK) {
      const chunk = unique.slice(i, i + ACCOUNT_STATES_CHUNK);
      for (const state of await this.#fetchAccountStates(chunk, opts)) {
        found.set(addrKey(state.address), state);
      }
    }

    // Rebuilt from the request, not from the response: the endpoint omits
    // accounts it has never seen (measured — three addresses in, two
    // accounts out), and it may collapse duplicates. Indexing the response
    // positionally would hand the caller another account's balance.
    return wanted.map(
      ({ raw, friendly }) =>
        found.get(raw) ?? {
          address: friendly,
          status: 'nonexist',
          balanceNano: 0n,
          lastTransactionLt: 0n,
        },
    );
  }

  async #fetchAccountStates(rawAddresses: string[], opts?: RequestOptions): Promise<AccountState[]> {
    const params = new URLSearchParams();
    for (const raw of rawAddresses) params.append('address', raw);
    params.set('include_boc', 'false');

    const response = await this.#http.request(
      `/accountStates?${params.toString()}`,
      undefined,
      opts,
    );

    if (!response.ok) {
      // The multi-address form is the whole reason this method exists: N
      // addresses in ONE round trip. If the endpoint ever stops accepting
      // repeated `address=` params, fall back to single reads so the
      // caller sees slower rather than broken — `Promise.all` is safe
      // here because every request still passes through the limiter.
      // A SINGLE read that fails is a real failure and is reported.
      if (rawAddresses.length === 1) {
        throw new ProviderError(
          `accountStates failed with HTTP ${String(response.status)}: ${bodyPreview(response.body)}`,
        );
      }
      const perAddress = await Promise.all(
        rawAddresses.map((raw) => this.#fetchAccountStates([raw], opts)),
      );
      return perAddress.flat();
    }

    const json = parseJson<AccountStatesResponse>(response, 'accountStates');
    return (json.accounts ?? []).flatMap((account) => {
      if (!account.address) return [];
      return [
        {
          address: toFriendly(account.address),
          status: normalizeStatus(account.status),
          balanceNano: BigInt(account.balance ?? '0'),
          lastTransactionLt: BigInt(account.last_transaction_lt ?? '0'),
        },
      ];
    });
  }

  /* ── jetton metadata ─────────────────────────────────────────── */

  async getJettonMetadata(master: string, opts?: RequestOptions): Promise<JettonMetadata | null> {
    const raw = addrKey(master);
    return readThrough(
      this.cache,
      `tc:meta:${raw}`,
      isJettonMetadataOrNull,
      () =>
        // Shared without the caller's signal: an unmounting component
        // must not reject the siblings waiting on the same answer.
        withSignal(this.#inFlight.run(`meta:${raw}`, () => this.#fetchMetadata(raw)), opts?.signal),
      this.#metadataTtlMs,
    );
  }

  async #fetchMetadata(raw: string): Promise<JettonMetadata | null> {
    const response = await this.#http.request(`/metadata?address=${encodeURIComponent(raw)}`);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new ProviderError(
        `metadata failed with HTTP ${String(response.status)}: ${bodyPreview(response.body)}`,
      );
    }
    const json = parseJson<MetadataResponse>(response, 'metadata');
    // Keys come back as UPPERCASE raw hex (`0:A02E…`) while `addrKey`
    // produces lowercase, so a direct lookup misses every single time.
    const entry =
      Object.entries(json).find(([key]) => key.toLowerCase() === raw.toLowerCase())?.[1] ??
      Object.values(json)[0];
    const info = entry?.token_info?.[0];
    if (!info) return null;

    const declared = info.extra?.decimals ?? info.decimals;
    const decimals = Number(declared);
    return {
      address: toFriendly(raw),
      symbol: info.symbol ?? info.name ?? '',
      name: info.name ?? info.symbol ?? '',
      // TEP-64 makes `decimals` optional and fixes the default at 9. Any
      // other fallback would silently rescale every amount for this token.
      decimals: declared !== undefined && Number.isInteger(decimals) ? decimals : 9,
      ...(info.image ? { image: info.image } : {}),
      ...(info.description ? { description: info.description } : {}),
    };
  }

  /* ── transaction confirmation ────────────────────────────────── */

  async findTransactionByInMessage(
    msgHashBase64: string,
    opts?: RequestOptions,
  ): Promise<TxConfirmation | null> {
    const params = new URLSearchParams({
      msg_hash: msgHashBase64,
      direction: 'in',
      limit: '1',
    });
    const response = await this.#http.request(
      `/transactionsByMessage?${params.toString()}`,
      undefined,
      opts,
    );

    // "Not indexed yet" is the normal answer for the first seconds after a
    // broadcast and arrives two ways: HTTP 404, or — MEASURED, and the one
    // the live endpoint actually uses — HTTP 200 with an empty list. Both
    // are benign and must read as `null`. Collapsing either into "the
    // transaction failed" would tell a user their stake was rejected while
    // it is still landing.
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new ProviderError(
        `transactionsByMessage failed with HTTP ${String(response.status)}: ${bodyPreview(response.body)}`,
      );
    }

    const tx = parseJson<TransactionsByMessageResponse>(response, 'transactionsByMessage')
      .transactions?.[0];
    if (!tx?.hash) return null;

    const description = tx.description;
    const computeExit = description?.compute_ph?.exit_code;
    const success = description?.aborted !== true && description?.action?.success !== false;
    return {
      txHash: tx.hash,
      success,
      ...(!success && typeof computeExit === 'number' ? { exitCode: computeExit } : {}),
    };
  }
}

/** Convenience factory, for callers who would rather not write `new`. */
export function toncenterProvider(options: ToncenterProviderOptions = {}): ToncenterProvider {
  return new ToncenterProvider(options);
}

/* ── helpers ───────────────────────────────────────────────────── */

function normalizeStatus(status: string | undefined): AccountStatus {
  switch (status) {
    case 'active':
      return 'active';
    case 'frozen':
      return 'frozen';
    // v3 says `uninit`; the v2-era indexers behind some deployments still
    // say `uninitialized`. Both mean "exists, no code".
    case 'uninit':
    case 'uninitialized':
      return 'uninit';
    default:
      return 'nonexist';
  }
}

function bodyPreview(body: string): string {
  return body.length > 200 ? `${body.slice(0, 197)}...` : body;
}

function parseJson<T>(response: RawResponse, what: string): T {
  try {
    return JSON.parse(response.body) as T;
  } catch (cause) {
    throw new ProviderError(`${what} returned unparseable JSON: ${bodyPreview(response.body)}`, {
      cause,
    });
  }
}

/** A cached wire response must still look like one after a round trip through storage. */
function isRunGetMethodResponse(value: unknown): value is RunGetMethodResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as RunGetMethodResponse;
  const stack = candidate.stack ?? candidate.stack_v3;
  return (
    (candidate.exit_code === undefined || typeof candidate.exit_code === 'number') &&
    (stack === undefined || Array.isArray(stack))
  );
}

function isJettonMetadataOrNull(value: unknown): value is JettonMetadata | null {
  if (value === null) return true;
  if (typeof value !== 'object') return false;
  const candidate = value as JettonMetadata;
  return typeof candidate.address === 'string' && typeof candidate.decimals === 'number';
}
