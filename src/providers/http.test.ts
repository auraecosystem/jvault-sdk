import { describe, expect, it } from 'vitest';
import { NetworkError, RateLimitError, ValidationError } from '../core/errors.js';
import { createManualClock } from './manual-clock.js';
import { backoffMs, createHttpClient, DEFAULT_RETRY } from './http.js';
import type { FetchLike, HttpResponse } from './http.js';
import { createLimiter } from './limiter.js';
import type { RetryPolicy } from './types.js';

function response(status: number, body = '', headers: Record<string, string> = {}): HttpResponse {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    text: () => Promise.resolve(body),
  };
}

/** Answers with the scripted outcomes in order, recording every attempt. */
function scriptedFetch(script: (HttpResponse | Error)[]): { fetch: FetchLike; calls: number } {
  const state = { calls: 0 };
  const fetch: FetchLike = () => {
    const next = script[Math.min(state.calls, script.length - 1)];
    state.calls += 1;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next as HttpResponse);
  };
  return {
    fetch,
    get calls() {
      return state.calls;
    },
  };
}

function client(
  fetch: FetchLike,
  clock = createManualClock(),
  retry: Partial<RetryPolicy> = { jitter: 'none' },
) {
  return {
    clock,
    http: createHttpClient({
      baseUrl: 'https://example.test/api/v3',
      fetch,
      clock,
      retry,
      limiter: createLimiter({ rps: 1_000_000, maxConcurrent: 1_000_000, clock }),
    }),
  };
}

/** Advance simulated time in small steps so chained backoffs all fire. */
async function settle(clock: ReturnType<typeof createManualClock>, ms: number): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    await Promise.resolve();
    clock.advance(ms / 60);
  }
  await Promise.resolve();
}

describe('createHttpClient retry policy', () => {
  it('returns a 2xx on the first attempt', async () => {
    const script = scriptedFetch([response(200, '{"ok":true}')]);
    const { http } = client(script.fetch);
    await expect(http.request('/x')).resolves.toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(script.calls).toBe(1);
  });

  it('retries a transport failure and succeeds', async () => {
    const script = scriptedFetch([new Error('ECONNRESET'), response(200, 'ok')]);
    const { http, clock } = client(script.fetch);
    const pending = http.request('/x');
    await settle(clock, 1_000);
    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(script.calls).toBe(2);
  });

  it('gives up after maxAttempts and reports NetworkError with the cause', async () => {
    const cause = new Error('ENOTFOUND');
    const script = scriptedFetch([cause]);
    const { http, clock } = client(script.fetch);
    const pending = http.request('/x');
    await settle(clock, 20_000);
    await expect(pending).rejects.toBeInstanceOf(NetworkError);
    await expect(pending).rejects.toMatchObject({ cause });
    expect(script.calls).toBe(DEFAULT_RETRY.maxAttempts);
  });

  it('does NOT retry a 4xx — it will answer the same way forever', async () => {
    const script = scriptedFetch([response(404, 'not found')]);
    const { http } = client(script.fetch);
    await expect(http.request('/x')).resolves.toMatchObject({ status: 404 });
    expect(script.calls).toBe(1);
  });

  it('retries a 5xx but hands the last one back, so the caller can inspect it', async () => {
    // toncenter signals "no such contract" through a 500 whose body says
    // `not found`; swallowing that into a NetworkError would lose it.
    const script = scriptedFetch([response(500, '{"error":"not found"}')]);
    const { http, clock } = client(script.fetch);
    const pending = http.request('/x');
    await settle(clock, 20_000);
    await expect(pending).resolves.toMatchObject({ status: 500, body: '{"error":"not found"}' });
    expect(script.calls).toBe(DEFAULT_RETRY.maxAttempts);
  });

  it('retries a 429 and raises RateLimitError once the policy is spent', async () => {
    const script = scriptedFetch([response(429, 'slow down', { 'retry-after': '2' })]);
    const { http, clock } = client(script.fetch);
    const pending = http.request('/x');
    await settle(clock, 30_000);
    await expect(pending).rejects.toBeInstanceOf(RateLimitError);
    await expect(pending).rejects.toMatchObject({ retryAfterMs: 2_000 });
  });

  it('waits exactly as long as Retry-After says', async () => {
    const script = scriptedFetch([
      response(429, '', { 'retry-after': '3' }),
      response(200, 'ok'),
    ]);
    const clock = createManualClock();
    const { http } = client(script.fetch, clock);
    const pending = http.request('/x');

    await settle(clock, 2_000);
    expect(script.calls).toBe(1); // still inside the 3 s the server asked for
    await settle(clock, 2_000);
    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(script.calls).toBe(2);
  });

  it('refuses to block for a Retry-After longer than maxDelayMs and hands it to the caller', async () => {
    const script = scriptedFetch([response(429, '', { 'retry-after': '600' })]);
    const { http } = client(script.fetch);
    // Nothing to advance: the decision is immediate, which is the point —
    // a ten-minute sleep inside a UI callback is never the right answer.
    await expect(http.request('/x')).rejects.toMatchObject({
      name: 'RateLimitError',
      retryAfterMs: 600_000,
    });
    expect(script.calls).toBe(1);
  });

  it('does not retry a deterministic JVault error out of an injected fetch', async () => {
    const validation = new ValidationError('the wrapper rejected this request');
    const script = scriptedFetch([validation]);
    const { http, clock } = client(script.fetch);
    const pending = http.request('/x');
    await settle(clock, 20_000);
    await expect(pending).rejects.toBe(validation);
    expect(script.calls).toBe(1);
  });

  it('DOES retry a NetworkError out of an injected fetch — that one is transient', async () => {
    const script = scriptedFetch([new NetworkError('upstream flaked'), response(200, 'ok')]);
    const { http, clock } = client(script.fetch);
    const pending = http.request('/x');
    await settle(clock, 5_000);
    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(script.calls).toBe(2);
  });

  it('never retries an abort, and surfaces it untouched', async () => {
    const controller = new AbortController();
    const abortError = new DOMException('Aborted', 'AbortError');
    const script = scriptedFetch([abortError]);
    const { http } = client(script.fetch);

    await expect(http.request('/x', undefined, { signal: controller.signal })).rejects.toBe(
      abortError,
    );
    // One attempt. An aborted request retried three more times is the
    // opposite of what the caller asked for.
    expect(script.calls).toBe(1);
  });

  it('stops before the first attempt when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const script = scriptedFetch([response(200, 'ok')]);
    const { http } = client(script.fetch);

    await expect(http.request('/x', undefined, { signal: controller.signal })).rejects.toThrow();
    expect(script.calls).toBe(0);
  });

  it('sends Accept plus the client headers, with per-request headers winning', async () => {
    let seen: Record<string, string> | undefined;
    const fetch: FetchLike = (_url, init) => {
      seen = init?.headers;
      return Promise.resolve(response(200, 'ok'));
    };
    const clock = createManualClock();
    const http = createHttpClient({
      baseUrl: 'https://example.test',
      fetch,
      clock,
      headers: { 'X-API-Key': 'k', Accept: 'text/plain' },
      limiter: createLimiter({ rps: 1_000, maxConcurrent: 1, clock }),
    });
    await http.request('/x', { headers: { Accept: 'application/json+special' } });
    expect(seen).toMatchObject({
      'X-API-Key': 'k',
      Accept: 'application/json+special',
    });
  });

  it('explains itself when there is no fetch to use', async () => {
    const clock = createManualClock();
    const http = createHttpClient({
      baseUrl: 'https://example.test',
      // Force the "no global fetch" branch even on a runtime that has one.
      fetch: undefined,
      clock,
      limiter: createLimiter({ rps: 1_000, maxConcurrent: 1, clock }),
    });
    const original = (globalThis as { fetch?: unknown }).fetch;
    delete (globalThis as { fetch?: unknown }).fetch;
    try {
      await expect(http.request('/x')).rejects.toBeInstanceOf(ValidationError);
    } finally {
      (globalThis as { fetch?: unknown }).fetch = original;
    }
  });
});

describe('backoffMs', () => {
  it('grows exponentially and is capped', () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY, jitter: 'none' };
    expect(backoffMs(1, policy)).toBe(300);
    expect(backoffMs(2, policy)).toBe(600);
    expect(backoffMs(3, policy)).toBe(1_200);
    expect(backoffMs(9, policy)).toBe(policy.maxDelayMs);
  });

  it('full jitter stays inside [0, cap) so a rate-limited fleet desynchronises', () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY, jitter: 'full' };
    expect(backoffMs(3, policy, () => 0)).toBe(0);
    expect(backoffMs(3, policy, () => 0.999_999)).toBeLessThan(1_200);
    for (let i = 0; i < 200; i += 1) {
      const value = backoffMs(3, policy);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1_200);
    }
  });
});
