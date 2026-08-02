import { ContractNotDeployedError, GetMethodError, RateLimitError } from '../core/errors.js';

/**
 * Turning an RPC's answer into the SDK's error taxonomy.
 *
 * Both adapters go through these helpers, which is what makes the
 * conformance suite meaningful: toncenter and a `@ton/ton` client see the
 * same chain conditions and must therefore raise the same classes.
 */

/**
 * The get method never ran because the account has no code.
 *
 * NOT a documented TVM exit code — it is what the RPC layer substitutes
 * when there is no contract to execute. Measured against mainnet on
 * 2026-07-31 and recorded verbatim in
 * `test/fixtures/pool-storage.stack.json` (`pool/not-deployed`):
 * HTTP **200** with `{"gas_used":0,"exit_code":-13,"stack":[<method id>]}`.
 * Reproduced for `get_wallet_data`, `get_storage_data` and `seqno` on
 * several never-deployed addresses, always with `gas_used: 0`.
 *
 * This is the single most important mapping in the SDK: a staker with no
 * position has no StakeWallet, so the "read my position" path hits it on
 * every cold call and must read it as "empty", not as an outage.
 */
export const EXIT_NO_CODE = -13;

/**
 * The contract ran but has no such method. TVM raises 11 ("unknown
 * error", used by the standard method-id dispatcher) — measured; some
 * wallet contracts answer 32 instead. Either way the account IS deployed,
 * so this stays a `GetMethodError` and callers can tell it apart from
 * `EXIT_NO_CODE` by class.
 */
export const EXIT_METHOD_NOT_FOUND = 11;

/**
 * Raise for any non-zero exit code. Returns normally on 0 so call sites
 * read as a guard rather than a branch.
 */
export function assertExitCode(exitCode: number, method: string, address: string): void {
  if (exitCode === 0) return;
  if (exitCode === EXIT_NO_CODE) {
    throw new ContractNotDeployedError(
      `No code at ${address} (get method \`${method}\`)`,
      { address },
    );
  }
  throw new GetMethodError(
    `\`${method}\` on ${address} exited with code ${String(exitCode)}` +
      (exitCode === EXIT_METHOD_NOT_FOUND ? ' (method not found)' : ''),
    { exitCode, method, address },
  );
}

/** Body substrings toncenter uses for "that account/method does not exist". */
const NOT_FOUND_BODY = /not.?found/i;

/**
 * Some "no such contract" answers arrive as an HTTP error rather than an
 * exit code, and toncenter is not consistent about which. Trust the
 * status first, then peek inside a 500 to separate "not found" from a
 * real outage.
 */
export function isNotDeployedResponse(status: number, body: string): boolean {
  return status === 404 || (status === 500 && NOT_FOUND_BODY.test(body));
}

/**
 * `Retry-After` is either a whole number of seconds or an HTTP-date
 * (RFC 9110 10.2.3). Returns undefined for anything else — a missing or
 * unparseable header just means "use the computed backoff".
 */
export function parseRetryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  // A date already in the past means "retry now", not "retry in the past".
  return Math.max(0, at - nowMs);
}

export function rateLimited(endpoint: string, retryAfterMs: number | undefined): RateLimitError {
  return new RateLimitError(`Rate limited by ${endpoint}`, { retryAfterMs });
}
