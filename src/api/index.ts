/**
 * The JVault public API (v1) client.
 *
 * Two read-only endpoints, covering the only two facts a third party
 * cannot obtain from the chain: which pools exist, and when a reward
 * stream really started. Everything else the SDK does works without this
 * layer — see `domain/reconcile.ts` for what happens when it is absent.
 */

export { JVaultApi, jvaultApi } from './client.js';
export { decodePoolsPage, decodeStreamsPage } from './decode.js';
export { DEFAULT_API_BASE_URL, DEFAULT_CACHE_TTL_MS } from './types.js';
export type {
  JVaultApiOptions,
  PoolSort,
  PoolsQuery,
  PoolsPage,
  StreamStatusFilter,
  StreamsQuery,
  StreamsPage,
} from './types.js';
