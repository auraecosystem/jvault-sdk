import { Address } from '@ton/core';
import type { TupleItem, TupleReader } from '@ton/core';
import { parseAddress, toFriendly } from '../core/address.js';
import { NetworkError, isJVaultError } from '../core/errors.js';
import { abortReason, isAbortError } from './clock.js';
import { assertExitCode } from './errors.js';
import type {
  AccountState,
  AccountStatus,
  GetMethodRequest,
  GetMethodResult,
  RequestOptions,
  TonProvider,
} from './types.js';

/**
 * `TonProvider` over a `@ton/ton` client the caller already has.
 *
 * Most TON apps construct a `TonClient` (or `TonClient4`) before they
 * reach for a staking SDK; making them configure a second, independent
 * endpoint means two rate budgets, two API keys and two places for the
 * network to be wrong. This adapter reuses theirs.
 *
 * `@ton/ton` is NOT a dependency of this package — not even a dev one.
 * The client is accepted through the structural type below, so the caller
 * picks the version, and a `TonClient`, a `TonClient4` and a test double
 * are all equally valid without the SDK ever importing the package.
 */

/**
 * The two methods this adapter needs. A real `TonClient` satisfies it
 * structurally.
 *
 * `runMethodWithError`, never `runMethod`: the latter THROWS a string on a
 * non-zero exit code, which cannot be turned back into a `GetMethodError`
 * with a usable `exitCode`. The `WithError` variant hands the code back.
 */
export interface TonClientLike {
  runMethodWithError(
    address: Address,
    name: string,
    stack?: TupleItem[],
  ): Promise<{ gas_used: number; stack: TupleReader; exit_code: number }>;

  getContractState(address: Address): Promise<{
    balance: bigint;
    state: 'active' | 'uninitialized' | 'frozen';
    lastTransaction: { lt: string } | null;
  }>;
}

class TonClientProvider implements TonProvider {
  readonly network = 'mainnet';

  constructor(private readonly client: TonClientLike) {}

  async runGetMethod(req: GetMethodRequest, opts?: RequestOptions): Promise<GetMethodResult> {
    const address = parseAddress(req.address);
    const result = await this.#call(
      () => this.client.runMethodWithError(address, req.method, req.stack ?? []),
      opts,
    );

    assertExitCode(result.exit_code, req.method, toFriendly(address));
    return { exitCode: result.exit_code, stack: drain(result.stack) };
  }

  async getAccountState(address: string, opts?: RequestOptions): Promise<AccountState> {
    const parsed = parseAddress(address);
    const state = await this.#call(() => this.client.getContractState(parsed), opts);
    return {
      address: toFriendly(parsed),
      status: mapState(state.state),
      balanceNano: state.balance,
      lastTransactionLt: BigInt(state.lastTransaction?.lt ?? '0'),
    };
  }

  /* The three optional fast paths are absent by design: `TonClientLike`
   * has no batch read, no metadata index and no message-hash lookup, and
   * faking them with N sequential calls would hide the cost rather than
   * remove it. Callers degrade, as the interface requires. */

  /**
   * The client owns its own transport, so a signal cannot be threaded
   * into it. Racing is the honest approximation: the caller stops waiting
   * immediately, the in-flight request finishes and is discarded.
   */
  async #call<T>(run: () => Promise<T>, opts?: RequestOptions): Promise<T> {
    const signal = opts?.signal;
    if (signal?.aborted) throw abortReason(signal) as Error;

    const work = run().catch((error: unknown) => {
      if (isJVaultError(error) || isAbortError(error)) throw error;
      // Anything else came out of the caller's transport — a socket
      // reset, a 502 from their endpoint, an axios timeout. It maps to
      // NetworkError so that a caller catching transport failure catches
      // it identically no matter which provider is installed.
      throw new NetworkError(
        error instanceof Error ? error.message : 'TON client request failed',
        { cause: error },
      );
    });
    if (!signal) return work;

    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(abortReason(signal) as Error);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error as Error);
        },
      );
    });
  }
}

/**
 * Wrap a `@ton/ton` client (or anything shaped like one) as a
 * `TonProvider`.
 *
 * The client is expected to apply its own rate limiting; this adapter
 * adds none, because doing so would silently halve the throughput of an
 * app that already tuned its own.
 */
export function tonClientProvider(client: TonClientLike): TonProvider {
  return new TonClientProvider(client);
}

/**
 * `runMethodWithError` hands back a `TupleReader`, which is a cursor, not
 * a list — it has no `toArray()`. Draining it is the whole adaptation.
 */
function drain(reader: TupleReader): TupleItem[] {
  const items: TupleItem[] = [];
  while (reader.remaining > 0) items.push(reader.pop());
  return items;
}

/**
 * `@ton/ton` speaks the v2 vocabulary, where `uninitialized` covers both
 * "exists with a balance but no code" and "never existed". It can
 * therefore never report `nonexist`; see the note on `AccountStatus`.
 */
function mapState(state: 'active' | 'uninitialized' | 'frozen'): AccountStatus {
  return state === 'uninitialized' ? 'uninit' : state;
}
