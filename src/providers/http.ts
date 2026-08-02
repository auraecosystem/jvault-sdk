import { NetworkError, RateLimitError, ValidationError, isJVaultError } from '../core/errors.js';
import { abortReason, delay, isAbortError, systemClock } from './clock.js';
import { parseRetryAfterMs, rateLimited } from './errors.js';
import type { Limiter } from './limiter.js';
import type { Clock, RequestOptions, RetryPolicy } from './types.js';

/**
 * The HTTP transport: one choke point through which every request passes
 * the rate limiter, the retry policy and the error mapping.
 *
 * `fetch` is injected rather than referenced directly so the SDK runs
 * unmodified under Node, a browser, a Cloudflare Worker and React Native,
 * and so the whole test suite can run with zero network access.
 */

/**
 * The slice of the WHATWG `Response` this package uses. Structural on
 * purpose: the global `fetch` satisfies it, and so does a fifteen-line
 * test double or a wrapper that adds auth headers.
 */
export interface HttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface HttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type FetchLike = (url: string, init?: HttpRequestInit) => Promise<HttpResponse>;

/**
 * Four attempts, so three sleeps: 300 ms, 600 ms, 1200 ms before the cap
 * bites — about 2.1 s of worst-case backoff, less under full jitter, and
 * longer only when a `Retry-After` asks for it. Long enough to ride out a
 * rate-limit burst or a single bad edge node, short enough that a user
 * staring at a spinner gives up on the operation rather than on the app.
 */
export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 300,
  maxDelayMs: 4_000,
  jitter: 'full',
  respectRetryAfter: true,
};

/** What the caller gets back: status and body, never a live stream. */
export interface RawResponse {
  ok: boolean;
  status: number;
  /** Already drained, so a retriable response never leaks a socket. */
  body: string;
  retryAfterMs: number | undefined;
}

export interface HttpClientOptions {
  baseUrl: string;
  limiter: Limiter;
  fetch?: FetchLike;
  /** Sent on every request; per-request headers win on conflict. */
  headers?: Record<string, string>;
  retry?: Partial<RetryPolicy>;
  clock?: Clock;
}

export interface HttpClient {
  /**
   * Perform a request, retrying only transient failures.
   *
   * Returns the response for any status the caller might want to inspect
   * — including a 4xx and a 5xx that survived retries, because toncenter
   * signals "no such contract" through both a 404 and a 500 whose body
   * says `not found`, and only the caller knows whether that is an error.
   *
   * Throws `RateLimitError` for a 429 that outlived the policy,
   * `NetworkError` when no response was ever obtained, and re-throws an
   * abort untouched.
   */
  request(path: string, init?: HttpRequestInit, opts?: RequestOptions): Promise<RawResponse>;
}

/** 429 and 5xx fix themselves; a 404 or a 422 will not, so never retry those. */
function isRetriableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function backoffMs(attempt: number, policy: RetryPolicy, random = Math.random): number {
  const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  // Full jitter (AWS's term): uniform over [0, cap). Exponential backoff
  // WITHOUT jitter keeps a rate-limited fleet perfectly synchronised, so
  // every client retries in the same millisecond and 429s again.
  return policy.jitter === 'full' ? Math.floor(random() * cap) : cap;
}

export function createHttpClient(options: HttpClientOptions): HttpClient {
  const { baseUrl, limiter, headers: baseHeaders = {}, clock = systemClock } = options;
  const policy: RetryPolicy = { ...DEFAULT_RETRY, ...options.retry };
  const base = baseUrl.replace(/\/+$/, '');

  function resolveFetch(): FetchLike {
    if (options.fetch) return options.fetch;
    // Resolved per request, not captured at construction: a host may
    // install a fetch polyfill after the provider is created.
    const global = (globalThis as { fetch?: FetchLike }).fetch;
    if (!global) {
      throw new ValidationError(
        'No global `fetch`. Pass one explicitly (`{ fetch }`) — Node 18+, browsers, Workers ' +
          'and React Native all have one; older Node needs `undici` or `node-fetch`.',
      );
    }
    return global;
  }

  return {
    async request(path, init, opts) {
      const url = `${base}${path}`;
      const signal = opts?.signal;
      // Resolved once per request, outside the loop: a missing `fetch` is
      // a configuration error, and retrying it four times would turn a
      // clear message into a slow, confusing one.
      const doFetch = resolveFetch();
      let last: RawResponse | undefined;
      let lastError: unknown;

      for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
        // `abortReason` yields whatever the caller passed to `abort()`, so
        // the cast is a lint accommodation, not a claim about the type.
        if (signal?.aborted) throw abortReason(signal) as Error;

        try {
          const response = await limiter.run(async () => {
            const res = await doFetch(url, {
              ...init,
              headers: { Accept: 'application/json', ...baseHeaders, ...init?.headers },
              signal,
            });
            // The body is drained inside the limiter slot so the slot
            // covers the real cost of the request, and so a retriable
            // response is fully consumed before the next attempt.
            return {
              status: res.status,
              ok: res.ok,
              body: await res.text(),
              retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), clock.now()),
            };
          }, signal);

          if (response.ok || !isRetriableStatus(response.status)) return response;
          last = response;
        } catch (error) {
          // An abort is the caller's own decision, never a failure to
          // retry or to reclassify.
          if (isAbortError(error)) throw error;
          // A JVault error out of an injected `fetch` wrapper is already a
          // verdict. Only the two transient classes are worth another
          // attempt; retrying a ValidationError three more times just
          // delays the same message.
          if (
            isJVaultError(error) &&
            !(error instanceof NetworkError) &&
            !(error instanceof RateLimitError)
          ) {
            throw error;
          }
          lastError = error;
          last = undefined;
        }

        if (attempt === policy.maxAttempts) break;

        const retryAfter = policy.respectRetryAfter ? last?.retryAfterMs : undefined;
        if (retryAfter !== undefined && retryAfter > policy.maxDelayMs) {
          // The server asked for longer than we are willing to block.
          // Handing the caller the exact wait is more useful than
          // sleeping for it: they can back off their whole UI, or give up.
          throw rateLimited(url, retryAfter);
        }
        await delay(clock, retryAfter ?? backoffMs(attempt, policy), signal);
      }

      if (last) {
        if (last.status === 429) throw rateLimited(url, last.retryAfterMs);
        return last;
      }
      throw new NetworkError(
        `Request to ${url} failed after ${String(policy.maxAttempts)} attempts`,
        { cause: lastError },
      );
    },
  };
}
