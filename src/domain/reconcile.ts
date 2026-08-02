import { addrEquals, addrKey } from '../core/address.js';
import { ValidationError } from '../core/errors.js';
import type {
  JettonInfo,
  JettonRef,
  Pool,
  PoolDetail,
  PoolListing,
  PoolSummary,
  RewardDepositDetail,
  RewardJettonInfo,
  RewardStream,
  RewardStreamDetail,
  RewardStreamInfo,
  StreamJoin,
} from './types.js';

/**
 * Joining chain state to the JVault directory.
 *
 * One rule decides every line in this file: **the chain wins every field a
 * transaction depends on.** The directory is an indexer snapshot taken
 * seconds-to-minutes ago; quoting a deposit against its TVL, its limits or
 * its commissions is how an integration builds a message the pool then
 * rejects.
 *
 * The directory wins exactly three things, because they are not on chain
 * at all:
 *
 *  1. identity and display metadata — name, logo, listing flags, the
 *     lock jetton's symbol/decimals/image;
 *  2. a reward stream's ORIGINAL start time and its resulting total. The
 *     contract rewrites the start slot with `now()` on every sweep
 *     (staking_pool/functions.fc:63-73), so the value is structurally
 *     unrecoverable from storage — no amount of chain reading gets it back;
 *  3. `indicative` — prices and APR, which are off-chain by nature.
 *
 * Chain-only operation (`apiPool === null`) is a SUPPORTED mode, not an
 * error path: everything above degrades to `null` and every money field
 * still works. The reverse is not true and never will be — there is no
 * API-only mode, because there is no safe substitute for chain state.
 */

/**
 * Merge one pool's chain state with the directory's view of it.
 *
 * @param chainPool  The authority. Required: without it there is nothing
 *   safe to compute, so a failed chain read must propagate to the caller
 *   rather than be papered over with directory values.
 * @param apiPool  `GET /staking/pools` entry, or `null` for chain-only
 *   mode (API unavailable, or the SDK configured without a base URL).
 * @param apiStreams  `GET /staking/pools/{address}/reward-streams` rows.
 *   Omit when they were not fetched: every per-deposit
 *   {@link RewardDepositDetail.originalStartTime} is then `null`, which is
 *   the honest answer rather than a guess.
 *
 * @throws ValidationError if the two sides describe different pools — a
 *   mismatched join is a caller bug that would otherwise publish one
 *   pool's name over another pool's balances.
 */
export function mergePool(
  chainPool: Pool,
  apiPool: PoolSummary | null,
  apiStreams: readonly RewardStreamInfo[] = [],
): PoolDetail {
  if (apiPool && !addrEquals(apiPool.address, chainPool.address)) {
    throw new ValidationError(
      `mergePool: chain pool ${chainPool.address} and API pool ${apiPool.address} are different pools`,
      { value: apiPool.address },
    );
  }

  return {
    ...chainPool,
    // The chain read resolved this from `lock_wallet_address`, so its
    // decimals are guaranteed; the directory only ever adds display text.
    stakedJetton: mergeJettonRef(chainPool.stakedJetton, apiPool?.stakedJetton ?? null),
    rewardStreams: mergeRewardStreams(
      chainPool.rewardStreams,
      apiPool?.rewardJettons ?? [],
      apiStreams,
    ),
    listing: apiPool ? toListing(apiPool) : null,
    indicative: apiPool?.indicative ?? null,
  };
}

function toListing(api: PoolSummary): PoolListing {
  return {
    name: api.name,
    image: api.image,
    url: api.url,
    isListed: api.isListed,
    isFeatured: api.isFeatured,
    factoryAddress: api.factoryAddress,
    indexedAt: api.indexedAt,
    chainStateAsOf: api.chainStateAsOf,
  };
}

/**
 * Layer the directory onto the chain's reward streams.
 *
 * The CHAIN LIST IS AUTHORITATIVE FOR EXISTENCE, in both directions: a
 * stream the indexer has not caught up with yet still appears (with null
 * timings), and a directory row with no chain counterpart is dropped
 * rather than shown as a stream nobody can claim from.
 *
 * A deposit that has already finished but is still sitting in pool storage
 * — the contract only sweeps it lazily (staking_pool/functions.fc:66-68) —
 * therefore appears here with `null` timings, always: the directory does
 * not serve finished streams under any filter, and no query can change
 * that. Its amounts still come off the chain slice, so it stays visible
 * and claimable; only the directory's decoration is missing.
 */
export function mergeRewardStreams(
  chainStreams: readonly RewardStream[],
  apiRewardJettons: readonly RewardJettonInfo[],
  apiStreams: readonly RewardStreamInfo[],
): RewardStreamDetail[] {
  // Both endpoints carry the same jetton object, and either may be the
  // only one the caller fetched, so both feed the index.
  const jettons = [...apiRewardJettons, ...apiStreams.map((row) => row.rewardJetton)];
  const byWallet = new Map<string, RewardJettonInfo>();
  const byMinter = new Map<string, RewardJettonInfo>();
  for (const jetton of jettons) {
    if (jetton.poolWallet) byWallet.set(addrKey(jetton.poolWallet), jetton);
    byMinter.set(addrKey(jetton.address), jetton);
  }

  const rowsByWallet = groupRows(apiStreams, (row) =>
    row.rewardJetton.poolWallet ? addrKey(row.rewardJetton.poolWallet) : null,
  );

  return chainStreams.map((stream) => {
    const walletKey = addrKey(stream.poolJettonWallet);
    const chainMinterKey = stream.jetton ? addrKey(stream.jetton.address) : null;

    // Wallet first, always: it is the on-chain dict key, so a hit is
    // exact. The minter fallback exists only because the backend
    // deliberately publishes `poolWallet: null` when its wallet -> minter
    // inversion was ambiguous, and dropping the row entirely would lose
    // metadata that is perfectly safe (a symbol belongs to the minter, not
    // to whichever wallet holds it).
    let apiJoin: StreamJoin = 'none';
    let info = byWallet.get(walletKey);
    if (info) {
      apiJoin = 'wallet';
    } else if (chainMinterKey) {
      info = byMinter.get(chainMinterKey);
      if (info) apiJoin = 'minter';
    }

    // Timings ride ONLY on the exact join. Under `minter` the directory
    // itself told us it could not tell two wallets apart, so attaching its
    // start times here would be a guess about which wallet funded what.
    const rows =
      apiJoin === 'wallet' ? (rowsByWallet.get(walletKey) ?? new Map<number, RewardStreamInfo>()) : null;

    const deposits: RewardDepositDetail[] = stream.deposits.map((deposit) => {
      const row = rows?.get(deposit.index);
      // The start is taken as sent: the directory publishes the
      // creator's value or `null`, never one derived from the on-chain
      // cursor. A missing row (no directory fetch, or a stream the
      // indexer has not caught up with) reads as `null` for the same
      // reason — unknown, not zero.
      const originalStartTime = row?.startTime ?? null;
      return {
        ...deposit,
        originalStartTime,
        // The total is NOT taken as sent when the start is unknown. The
        // server states the same invariant, so this is redundant — which
        // is the point: a lifetime total computed from the sweep cursor
        // instead of the original start is short by however long the
        // stream has been running, and it looks entirely reasonable.
        // That number reached production once. One line here means a
        // server that regresses cannot make this SDK republish it.
        totalRewards: originalStartTime === null ? null : (row?.totalRewards ?? null),
      };
    });

    return {
      ...stream,
      deposits,
      jetton: mergeJettonRef(stream.jetton, info ?? null),
      minterAddress: stream.jetton?.address ?? info?.address ?? null,
      // The stream's true beginning is the earliest original start among
      // its deposits; a deposit whose start the directory could not
      // establish contributes nothing rather than a later, wrong date.
      originalStartTime: earliest(deposits),
      apiJoin,
    };
  });
}

/** `(join key) -> (deposit id -> row)`. Rows with no key are skipped. */
function groupRows(
  rows: readonly RewardStreamInfo[],
  keyOf: (row: RewardStreamInfo) => string | null,
): Map<string, Map<number, RewardStreamInfo>> {
  const grouped = new Map<string, Map<number, RewardStreamInfo>>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    let byId = grouped.get(key);
    if (!byId) {
      byId = new Map<number, RewardStreamInfo>();
      grouped.set(key, byId);
    }
    byId.set(row.id, row);
  }
  return grouped;
}

function earliest(deposits: readonly RewardDepositDetail[]): number | null {
  let start: number | null = null;
  for (const deposit of deposits) {
    if (deposit.originalStartTime !== null && (start === null || deposit.originalStartTime < start)) {
      start = deposit.originalStartTime;
    }
  }
  return start;
}

/**
 * Chain-resolved jetton ⊕ directory metadata.
 *
 * The directory wins every DISPLAY field it has an answer for — it is
 * curated, and it is where a symbol override like `GRAM -> GRM` lives.
 * The chain wins the ADDRESS and `decimals`: both are read straight off
 * the token, and `decimals` scales every amount in the
 * SDK, so a curated table must not be able to rescale one.
 *
 * Returns `null` only when neither side produced a usable jetton: a
 * {@link JettonRef} promises `decimals`, and fabricating one is the 1000x
 * display bug this SDK refuses to ship.
 */
export function mergeJettonRef(chain: JettonRef, api: JettonInfo | null): JettonRef;
export function mergeJettonRef(chain: JettonRef | null, api: JettonInfo | null): JettonRef | null;
export function mergeJettonRef(chain: JettonRef | null, api: JettonInfo | null): JettonRef | null {
  if (!chain && !api) return null;

  const decimals = chain?.decimals ?? api?.decimals ?? null;
  if (decimals === null) return chain;

  const address = chain?.address ?? api?.address;
  /* c8 ignore next -- unreachable: one of the two is non-null by the guard above */
  if (address === undefined) return chain;

  const symbol = api?.symbol ?? chain?.symbol;
  const name = api?.name ?? chain?.name;
  const image = api?.image ?? chain?.image;
  return {
    address,
    decimals,
    ...(symbol ? { symbol } : {}),
    ...(name ? { name } : {}),
    ...(image ? { image } : {}),
  };
}
