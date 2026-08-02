/**
 * The decoder against REAL server output.
 *
 * Every other test in this directory feeds the decoder a fixture written by
 * the same hand that wrote the decoder, so both can share a misreading of
 * the schema and still pass. They did: the view emits `reward_streams` and
 * this decoder read `streams`, and 79 green tests said nothing, because the
 * endpoint and the client were built in parallel from the same prose.
 *
 * `test/fixtures/api-live-capture.json` is a byte-for-byte capture of
 * JVault's public API answering its live database. Decoding it is the
 * only check here that neither side can talk itself out of.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodePoolsPage, decodeStreamsPage } from './decode.js';

interface CapturedCall {
  request: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const capture = JSON.parse(
  readFileSync(new URL('../../test/fixtures/api-live-capture.json', import.meta.url), 'utf8'),
) as { capturedAt: string; pools: CapturedCall; rewardStreams: CapturedCall };

describe('pools endpoint', () => {
  const page = decodePoolsPage(capture.pools.body, capture.pools.request);

  it('decodes without throwing', () => {
    expect(page.pools.length).toBeGreaterThan(0);
    expect(page.generatedAt).toBeGreaterThan(1_700_000_000);
  });

  it('carries `total` — the only field that says another page exists', () => {
    expect(page.total).not.toBeNull();
    expect(page.total ?? 0).toBeGreaterThanOrEqual(page.pools.length);
  });

  it('parses every amount as an exact bigint, never a float', () => {
    for (const pool of page.pools) {
      expect(typeof pool.tvl).toBe('bigint');
      expect(typeof pool.minDeposit).toBe('bigint');
      // `null` is "unlimited" (the on-chain 2^120-1 sentinel), never 0n.
      expect(pool.maxDeposit === null || typeof pool.maxDeposit === 'bigint').toBe(true);
      for (const period of pool.lockPeriods) {
        expect(typeof period.tvl).toBe('bigint');
        expect(period.seconds).toBeGreaterThan(0);
        expect(period.seconds % 1).toBe(0);
      }
    }
  });

  it('keeps estimates out of the money path', () => {
    // Chain-truth fields are strings/ints on the wire; a JSON float only ever
    // appears under `indicative`. If an estimate ever leaks into a top-level
    // amount, it arrives as a float and `parseBaseUnits` rejects it — which
    // is what "decodes without throwing" above is really asserting.
    for (const pool of page.pools) {
      if (pool.indicative === null) continue;
      expect(pool.indicative.asOf).toBeGreaterThan(1_700_000_000);
      // An APR of `null` means "undefined", not "zero" — a pool with rewards
      // and nothing staked has no APR, and publishing 0 would sort it last
      // rather than flagging it as unknown.
      const { baseAprBps } = pool.indicative;
      expect(baseAprBps === null || Number.isInteger(baseAprBps)).toBe(true);
    }
  });
});

describe('reward-streams endpoint', () => {
  const page = decodeStreamsPage(capture.rewardStreams.body, capture.rewardStreams.request);

  it('reads the `reward_streams` key the server actually sends', () => {
    // The regression this whole file exists for.
    expect(Object.keys(capture.rewardStreams.body as object)).toContain('reward_streams');
    expect(page.streams.length).toBeGreaterThan(0);
  });

  it('identifies each stream by its on-chain deposit id', () => {
    // (minter, id) is the stable identity. The legacy SPA serializer drops
    // `id` entirely, which makes two same-jetton streams indistinguishable.
    const keys = page.streams.map((s) => `${s.rewardJetton.address}:${String(s.id)}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('ties `totalRewards` to `startTime` and nothing else', () => {
    // The honesty rule: the lifetime total is a function of the creator's
    // start, so the server publishes it exactly when it has that start and
    // sends null otherwise, rather than re-deriving one from the contract's
    // cursor — a number that looks reasonable and under-reports by however
    // long the stream has been running. `remainingRewards` is unaffected
    // either way: a running stream contributes from `now`, and one that has
    // not started is holding its own start in `lastProcessedAt`.
    for (const stream of page.streams) {
      expect(typeof stream.remainingRewards).toBe('bigint');
      expect(typeof stream.lastProcessedAt).toBe('number');
      if (stream.startTime === null) expect(stream.totalRewards).toBeNull();
      else expect(typeof stream.totalRewards).toBe('bigint');
    }
  });

  it('establishes the original start of every stream in the capture', () => {
    // This is the VWS pool: one of the three whose starts the key-based
    // replay used to get wrong, and which now resolve completely. A
    // regression that reintroduces unknown starts here is the whole
    // failure this capture is positioned to catch, so it is asserted
    // rather than tolerated.
    expect(page.streams.every((s) => s.startTime !== null)).toBe(true);
    // ...and each start precedes the cursor the contract has swept it to.
    for (const stream of page.streams) {
      expect(stream.startTime).not.toBeNull();
      expect(stream.startTime ?? 0).toBeLessThanOrEqual(stream.lastProcessedAt);
      expect(stream.lastProcessedAt).toBeLessThan(stream.endTime);
    }
  });

  it('carries no trace of the retired start_time_is_original flag', () => {
    // Dropped at spec 2.0.0. The backend validates this same file against
    // its strict OpenAPI schema (additionalProperties: false), so a
    // leftover key here fails on both sides — but only this assertion says
    // why, instead of pointing at a schema line number.
    const rows = (capture.rewardStreams.body as { reward_streams: object[] }).reward_streams;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect('start_time_is_original' in row).toBe(false);
  });

  it('re-derives every published total from the row that carries it', () => {
    // `total_rewards` is speed * duration / a day, floored — the same
    // truncating arithmetic the contract used to get `distribution_speed`
    // in the first place (staking_pool/main.fc:117), which is why the
    // published figure is a FLOOR and not an equality with what the
    // creator funded. Recomputing it here pins the definition: a server
    // that started measuring the duration from `lastProcessedAt` instead
    // would still emit a plausible number, and only this catches it.
    for (const stream of page.streams) {
      if (stream.startTime === null) continue;
      const duration = BigInt(stream.endTime - stream.startTime);
      expect(stream.totalRewards).toBe((stream.distributionSpeedPerDay * duration) / 86400n);
      expect(stream.totalRewards ?? 0n).toBeGreaterThanOrEqual(stream.remainingRewards);
    }
  });

  it('exposes the pool jetton wallet — the only key that joins to chain data', () => {
    // `reward_jettons` on-chain is keyed by the POOL's jetton wallet, never
    // the master, so without this a client cannot match an API stream to a
    // storage read. It is legitimately null when the backend's inversion was
    // ambiguous; then the client derives it itself.
    expect(page.streams.some((s) => s.rewardJetton.poolWallet !== null)).toBe(true);
  });

  it('does not ship a constant net-of-commission flag', () => {
    // staking_pool/main.fc:111 takes the cut before distribution_speed is
    // derived, so storage cannot express a gross figure — the flag could
    // only ever say `true`, which is a doc sentence, not a field.
    expect('amountsAreNetOfRewardsCommission' in page).toBe(false);
  });
});

describe('response headers', () => {
  it('lets a cross-origin caller read the ETag', () => {
    // Without Access-Control-Expose-Headers a browser hides ETag from
    // `fetch`, and the SDK's conditional requests silently stop working —
    // every poll re-downloads the full body instead of getting a 304.
    for (const call of [capture.pools, capture.rewardStreams]) {
      expect(call.headers['Access-Control-Allow-Origin']).toBe('*');
      expect(call.headers['Access-Control-Expose-Headers']).toContain('ETag');
      expect(call.headers.ETag).toMatch(/^"?[\da-f]+"?$/i);
    }
  });
});
