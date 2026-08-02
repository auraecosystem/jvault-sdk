import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ApiError, RateLimitError, ValidationError } from '../core/errors.js';
import type { FetchLike, HttpRequestInit, HttpResponse } from '../providers/http.js';
import { JVaultApi } from './client.js';
import { DEFAULT_API_BASE_URL } from './types.js';

/**
 * Client behaviour, over a scripted `fetch`. Zero network: every response
 * here is either the committed capture or a hand-written edge case, and
 * the assertions are mostly about how many round trips the client made —
 * that is the number an integrator feels.
 */

const BASE = 'https://api.test/v1';
const POOL = 'EQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJzy_U';

const POOLS_BODY = readFileSync(
  new URL('../../test/fixtures/api-pools.json', import.meta.url),
  'utf8',
);
const STREAMS_BODY = readFileSync(
  new URL('../../test/fixtures/api-reward-streams.json', import.meta.url),
  'utf8',
);

interface Reply {
  status: number;
  body?: string;
  headers?: Record<string, string>;
}

interface Recorded {
  url: string;
  headers: Record<string, string>;
}

/** A `fetch` that answers from a script and records what it was asked. */
function scripted(reply: (call: number, url: string) => Reply): {
  fetch: FetchLike;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const fetch: FetchLike = (url: string, init?: HttpRequestInit) => {
    calls.push({ url, headers: { ...init?.headers } });
    const { status, body = '', headers = {} } = reply(calls.length, url);
    const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const response: HttpResponse = {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
      text: () => Promise.resolve(body),
    };
    return Promise.resolve(response);
  };
  return { fetch, calls };
}

function always(reply: Reply): { fetch: FetchLike; calls: Recorded[] } {
  return scripted(() => reply);
}

/** A clock the test moves by hand, so freshness is deterministic. */
function clock(startMs = 1_700_000_000_000): { now: () => number; advance: (ms: number) => void } {
  let ms = startMs;
  return {
    now: () => ms,
    advance: (delta) => {
      ms += delta;
    },
  };
}

describe('JVaultApi request building', () => {
  it('defaults to the production base URL', () => {
    expect(new JVaultApi().baseUrl).toBe(DEFAULT_API_BASE_URL);
  });

  it('normalizes a trailing slash so the path never doubles it', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: `${BASE}/`, fetch: server.fetch });

    await api.getPools();

    expect(server.calls[0]!.url).toBe(`${BASE}/staking/pools`);
  });

  it('sends no query string when nothing was asked for', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    await new JVaultApi({ baseUrl: BASE, fetch: server.fetch }).getPools();

    // Defaults belong to the server. Spelling them out here would fork the
    // cache the moment the server changed one.
    expect(server.calls[0]!.url).toBe(`${BASE}/staking/pools`);
  });

  it('maps every filter onto its wire parameter', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    await api.getPools({
      limit: 10,
      offset: 20,
      sort: '-apr',
      name: 'JVAULT LP',
      stakedJetton: 'EQC8FoZMlBcZhZ6Pr9sHGyHzkFv9y2B5X9tN61RvucLRzFZz',
      hasActiveRewards: true,
      includeUnlisted: false,
    });

    const url = new URL(server.calls[0]!.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '10',
      offset: '20',
      sort: '-apr',
      name: 'JVAULT LP',
      staked_jetton: 'EQC8FoZMlBcZhZ6Pr9sHGyHzkFv9y2B5X9tN61RvucLRzFZz',
      // Booleans go as 1/0, which is what the server's parser accepts.
      has_active_rewards: '1',
      include_unlisted: '0',
    });
  });

  it('normalizes and sorts addresses so one filter is one cache entry', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    // Same two pools, listed in the other order, one of them spelled
    // non-bounceable. Both calls must produce the identical URL — and
    // therefore only ONE request.
    const second = 'EQAnysVQODZ2XNEHUdJ6tKbhfXqA1MlIQwpagVE5c_m1HvAW';
    const nonBounceable = 'UQAsxaTq_7JGBs-aDDEE73NhWjbma6WNdPCSEC8OLSWJz3IR';
    await api.getPools({ addresses: [POOL, second] });
    await api.getPools({ addresses: [second, nonBounceable] });

    expect(server.calls).toHaveLength(1);
    expect(new URL(server.calls[0]!.url).searchParams.get('addresses')).toBe(
      [second, POOL].sort().join(','),
    );
  });

  it('rejects an unparseable address before spending a round trip', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    await expect(api.getPools({ stakedJetton: 'nope' })).rejects.toBeInstanceOf(ValidationError);
    await expect(api.getRewardStreams('nope')).rejects.toBeInstanceOf(ValidationError);
    expect(server.calls).toHaveLength(0);
  });

  it('puts the pool in the path and the filters in the query', async () => {
    const server = always({ status: 200, body: STREAMS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    await api.getRewardStreams(POOL, { status: 'scheduled' });

    expect(server.calls[0]!.url).toBe(`${BASE}/staking/pools/${POOL}/reward-streams?status=scheduled`);
  });
});

describe('JVaultApi responses', () => {
  it('decodes a pools page', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const page = await new JVaultApi({ baseUrl: BASE, fetch: server.fetch }).getPools();

    expect(page.pools).toHaveLength(2);
    expect(page.pools[0]!.tvl).toBe(12345678901234n);
  });

  it('decodes a reward-streams page', async () => {
    const server = always({ status: 200, body: STREAMS_BODY });
    const page = await new JVaultApi({ baseUrl: BASE, fetch: server.fetch }).getRewardStreams(POOL);

    expect(page.streams).toHaveLength(3);
    expect(page.streams[2]!.totalRewards).toBeNull();
  });

  it('rejects a malformed payload as an ApiError naming the field', async () => {
    const broken = JSON.stringify({ pools: [{ address: POOL, tvl: '1.5' }] });
    const server = always({ status: 200, body: broken });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    await expect(api.getPools()).rejects.toThrow(/pools\[0\]\.name/);
  });

  it('reports unparseable JSON without echoing the whole body', async () => {
    const server = always({ status: 200, body: '<html>502 from a CDN</html>' });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    await expect(api.getPools()).rejects.toBeInstanceOf(ApiError);
  });
});

describe('JVaultApi errors', () => {
  it("uses the server's error envelope, keeping the code and the field", async () => {
    const body = JSON.stringify({
      error: { code: 'pool_not_found', message: 'No such pool', field: 'address' },
    });
    const server = always({ status: 404, body });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    const error = await api.getRewardStreams(POOL).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    const api404 = error as ApiError;
    expect(api404.status).toBe(404);
    expect(api404.endpoint).toBe(`${BASE}/staking/pools/${POOL}/reward-streams`);
    // `code` is the stable half of the contract — clients branch on it,
    // so it survives both in the message and, structured, on `cause`.
    expect(api404.message).toContain('pool_not_found');
    expect(api404.message).toContain('field: address');
    expect(api404.cause).toMatchObject({ code: 'pool_not_found' });
  });

  it('falls back to a clipped body when there is no envelope', async () => {
    const server = always({ status: 503, body: 'x'.repeat(500) });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch, retry: { maxAttempts: 1 } });

    const error = (await api.getPools().catch((e: unknown) => e)) as ApiError;

    expect(error.status).toBe(503);
    expect(error.message.length).toBeLessThan(400);
  });

  it('surfaces a 429 as a RateLimitError carrying the wait', async () => {
    const server = always({ status: 429, headers: { 'Retry-After': '7' } });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch, retry: { maxAttempts: 1 } });

    const error = (await api.getPools().catch((e: unknown) => e)) as RateLimitError;

    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfterMs).toBe(7000);
  });

  it('does not retry a 4xx', async () => {
    const server = always({ status: 400, body: JSON.stringify({ error: { code: 'invalid_parameter', message: 'bad sort', field: 'sort' } }) });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    await expect(api.getPools()).rejects.toBeInstanceOf(ApiError);
    expect(server.calls).toHaveLength(1);
  });
});

describe('JVaultApi caching', () => {
  it('serves a repeat call from memory inside the freshness window', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const time = clock();
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch, now: time.now });

    const first = await api.getPools();
    time.advance(29_000);
    const second = await api.getPools();

    expect(server.calls).toHaveLength(1);
    // The same decoded object, not a re-parse: bigints and Maps are not
    // cheap to rebuild, and re-decoding would defeat most of the point.
    expect(second).toBe(first);
  });

  it('revalidates with If-None-Match once the window closes, and a 304 costs nothing to decode', async () => {
    const server = scripted((call) =>
      call === 1
        ? { status: 200, body: POOLS_BODY, headers: { ETag: 'W/"v1"' } }
        : { status: 304 },
    );
    const time = clock();
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch, now: time.now });

    const first = await api.getPools();
    time.advance(31_000);
    const second = await api.getPools();

    expect(server.calls).toHaveLength(2);
    expect(server.calls[1]!.headers['If-None-Match']).toBe('W/"v1"');
    expect(second).toBe(first);

    // And the 304 refreshed the window, so the next call is free again.
    time.advance(1_000);
    await api.getPools();
    expect(server.calls).toHaveLength(2);
  });

  it("follows the server's max-age instead of its own default", async () => {
    // The endpoints do not share one TTL — reward-streams is the shorter,
    // because remaining_rewards decays continuously — and either can be
    // retuned server-side. A fixed client window would out-cache the
    // server the moment they diverge.
    const server = always({
      status: 200,
      body: POOLS_BODY,
      headers: { 'Cache-Control': 'public, max-age=15, stale-while-revalidate=15' },
    });
    const time = clock();
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch, now: time.now });

    await api.getPools();
    time.advance(14_000);
    await api.getPools();
    expect(server.calls).toHaveLength(1); // still inside the server's window

    time.advance(2_000); // 16s > max-age, and well inside the 30s default
    await api.getPools();
    expect(server.calls).toHaveLength(2);
  });

  it('never lets the server EXTEND a shorter caller-configured window', async () => {
    // cacheTtlMs is a ceiling, not a hint: asking for less must be honoured.
    const server = always({
      status: 200,
      body: POOLS_BODY,
      headers: { 'Cache-Control': 'public, max-age=600' },
    });
    const time = clock();
    const api = new JVaultApi({
      baseUrl: BASE, fetch: server.fetch, now: time.now, cacheTtlMs: 5_000,
    });

    await api.getPools();
    time.advance(6_000);
    await api.getPools();

    expect(server.calls).toHaveLength(2);
  });

  it('falls back to the configured TTL when the server sends no Cache-Control', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const time = clock();
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch, now: time.now });

    await api.getPools();
    time.advance(29_000);
    await api.getPools();
    expect(server.calls).toHaveLength(1);
  });

  it('sends no conditional header when it has nothing to revalidate', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    await new JVaultApi({ baseUrl: BASE, fetch: server.fetch }).getPools();

    expect(server.calls[0]!.headers['If-None-Match']).toBeUndefined();
  });

  it('treats an unsolicited 304 as an error rather than an empty page', async () => {
    // Only an intermediary can produce this: the client sends
    // If-None-Match only when it holds a copy. Returning "nothing changed"
    // with nothing to change would hand the caller an empty pool list.
    const server = always({ status: 304 });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    const error = (await api.getPools().catch((e: unknown) => e)) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(304);
  });

  it('caches per URL, so a different filter is a different entry', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    await api.getPools();
    await api.getPools({ limit: 10 });
    await api.getPools();

    expect(server.calls).toHaveLength(2);
  });

  it('honours cacheTtlMs: 0 by revalidating every time', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch, cacheTtlMs: 0 });

    await api.getPools();
    await api.getPools();

    expect(server.calls).toHaveLength(2);
  });

  it('coalesces concurrent identical calls into one round trip', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });

    // Three components mounting in the same tick is the normal case, not
    // the pathological one.
    const [a, b, c] = await Promise.all([api.getPools(), api.getPools(), api.getPools()]);

    expect(server.calls).toHaveLength(1);
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('lets one caller abort without cancelling the answer for the others', async () => {
    const server = always({ status: 200, body: POOLS_BODY });
    const api = new JVaultApi({ baseUrl: BASE, fetch: server.fetch });
    const controller = new AbortController();

    const abandoned = api.getPools({}, { signal: controller.signal });
    const kept = api.getPools();
    controller.abort();

    const error = await abandoned.catch((e: unknown) => e);
    expect((error as Error).name).toBe('AbortError');
    expect((await kept).pools).toHaveLength(2);
    expect(server.calls).toHaveLength(1);
  });
});
