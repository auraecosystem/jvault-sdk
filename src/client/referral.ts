import { addrEquals, addrKey, isAddress, parseAddress, toFriendly } from '../core/address.js';
import { PositionBusyError, ValidationError } from '../core/errors.js';
import type { PreparedTransaction, TxSummaryOf } from '../core/tx-types.js';
import {
  deriveInviteeWalletAddress,
  deriveReferrerWalletAddress,
} from '../chain/derive.js';
import { readInviteeWalletByOwner } from '../chain/invitee-wallet.js';
import { readReferrerWalletByOwner } from '../chain/referrer-wallet.js';
import type { ReferrerPoolEntry } from '../chain/referrer-wallet.js';
import type { ReferralContext, ReferrerAccount } from '../domain/types.js';
import { buildClaimRefRewardsBody, claimReferralRewardsGasNano } from '../messages/index.js';
import type { ReferralClaimEntry } from '../messages/index.js';
import type { ActionOptions } from './actions.js';
import type { ClientContext, ReadOptions } from './options.js';
import { requestOptions } from './options.js';
import { prepareTransaction } from './prepared-tx.js';
import { jettonMasterOf, peekJettonForWallet } from './reads.js';

/**
 * Referrals: deciding whether a referrer applies to a staker, and
 * claiming what the referral earned.
 *
 * Getting the referrer's address is the host app's job, not this SDK's.
 * An integration that earns from the referral passes its OWN address; one
 * that honours somebody else's link reads that link with whatever router
 * it already has. Either way what arrives here is an address.
 *
 * The rules are not this SDK's invention — they are the ones jvault.xyz
 * itself applies, reproduced here so
 * an embedded integration credits exactly the same referrer the website
 * would. Two of them are on-chain facts rather than policy:
 *
 *  1. A referrer only counts when their **ReferrerWallet exists and is
 *     inited**. An uninited one has `revenue_share = 0`, and the pool's
 *     update multiplies every balance change by it
 *     (referrer_wallet/main.fc:59) — so a referral written against it
 *     accrues nothing, forever, silently.
 *  2. Once the STAKER'S OWN InviteeWallet is deployed, its slot 2 is the
 *     referrer, permanently: `invitee_wallet/main.fc:29` writes it under
 *     `if (~ init?)` and nothing rewrites it. A later `?ref=` changes
 *     nothing on chain, so showing the staker a new referrer would be a
 *     lie — hence the `'locked'` verdict.
 */

/** A referrer's ReferrerWallet contract. Pure — a hash of the owner address. */
export function referrerWalletOf(owner: string): string {
  return deriveReferrerWalletAddress(owner);
}

/** A staker's InviteeWallet contract. Pure — a hash of the owner address. */
export function inviteeWalletOf(owner: string): string {
  return deriveInviteeWalletAddress(owner);
}

/* ============================================================
 * Resolution
 * ============================================================ */

/**
 * Why a referral does or does not apply.
 *
 * - `none`    — no code was supplied.
 * - `valid`   — credit this referrer; {@link ReferralResolution.referrer} is set.
 * - `invalid` — the code is not an address, or its ReferrerWallet is not
 *               deployed and inited.
 * - `self`    — a staker cannot refer themselves.
 * - `locked`  — the staker's InviteeWallet already exists, so their
 *               referrer is fixed on chain and this code changes nothing.
 */
export type ReferralStatus = 'none' | 'valid' | 'invalid' | 'self' | 'locked';

export interface ReferralResolution {
  status: ReferralStatus;
  /** What `stake()` should put on the wire. Non-null ONLY for `'valid'`. */
  referrer: ReferralContext | null;
  /**
   * For `'locked'`: the ReferrerWallet CONTRACT the staker is already
   * bound to, or `null` when they are bound to nobody. Display only —
   * the binding cannot be changed.
   */
  boundReferrerWallet: string | null;
}

export interface ResolveReferralParams extends ReadOptions {
  /**
   * A referrer's MAIN wallet address. Whatever link format the host app
   * reads it out of is the host app's business; this takes the address.
   */
  code?: string | null;
  /**
   * The staker. Without it the `self` and `locked` verdicts cannot be
   * reached, so pass it as soon as a wallet connects.
   */
  owner?: string | null;
}

/**
 * Decide whether a referral applies, in the website's own order.
 *
 * Costs at most two round trips — one per referral contract — and zero
 * when there is no code or the code is the staker themselves.
 */
export async function resolveReferral(
  ctx: ClientContext,
  params: ResolveReferralParams = {},
): Promise<ReferralResolution> {
  const code = params.code?.trim();
  if (!code) return { status: 'none', referrer: null, boundReferrerWallet: null };
  if (!isAddress(code)) return { status: 'invalid', referrer: null, boundReferrerWallet: null };

  const referrerMainWallet = toFriendly(code);
  const owner = params.owner ? toFriendly(params.owner) : null;

  // Free, and checked first: nobody refers themselves.
  if (owner && addrEquals(referrerMainWallet, owner)) {
    return { status: 'self', referrer: null, boundReferrerWallet: null };
  }

  const [invitee, referrer] = await Promise.all([
    owner ? readInviteeWalletByOwner(ctx.provider, owner, requestOptions(params)) : null,
    readReferrerWalletByOwner(ctx.provider, referrerMainWallet, requestOptions(params)),
  ]);

  // The chain wins over the link: a deployed InviteeWallet means the
  // referrer was written once and is immutable.
  if (invitee?.deployed) {
    return {
      status: 'locked',
      referrer: null,
      boundReferrerWallet: invitee.referrerWalletAddress,
    };
  }

  if (!referrer.deployed) {
    return { status: 'invalid', referrer: null, boundReferrerWallet: null };
  }

  return {
    status: 'valid',
    referrer: {
      referrerMainWallet,
      referrerWalletAddress: referrer.address,
      deployed: true,
    },
    boundReferrerWallet: null,
  };
}

/** What `stake({ referrer })` accepts. */
export type ReferralInput =
  | string
  | ReferralContext
  | ReferralResolution
  | null
  | undefined;

/**
 * The address `stake()` should put in the forward payload, or
 * `undefined` for "no referrer".
 *
 * A pre-resolved input is trusted and costs nothing. A bare string is
 * resolved on chain first — an undeployed referrer written into a stake
 * is not an error the chain reports, it is a referral that silently
 * never pays — unless `skipPreconditions` says the caller already did
 * that work.
 */
export async function referrerForStake(
  ctx: ClientContext,
  input: ReferralInput,
  owner: string,
  options: Pick<ActionOptions, 'skipPreconditions' | 'signal'> = {},
): Promise<string | undefined> {
  if (input === null || input === undefined) return undefined;

  if (typeof input === 'object') {
    if ('status' in input) {
      return input.status === 'valid' && input.referrer
        ? input.referrer.referrerMainWallet
        : undefined;
    }
    return input.deployed ? toFriendly(input.referrerMainWallet) : undefined;
  }

  if (options.skipPreconditions) {
    // Strict: a caller passing a referrer explicitly, having opted out of
    // validation, should hear about a typo rather than lose the referral.
    return toFriendly(parseAddress(input));
  }

  const resolved = await resolveReferral(ctx, {
    code: input,
    owner,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // Every non-`valid` verdict drops the referrer, exactly as the website
  // does. `PreparedTransaction.summary.referrerAddress` is absent when
  // that happens, so the outcome is observable without a second call.
  return resolved.referrer?.referrerMainWallet;
}

/* ============================================================
 * Account
 * ============================================================ */

/**
 * A referrer's on-chain account: their revenue share, and per pool their
 * invitees' weighted balance and unclaimed rewards. ONE round trip.
 *
 * `pools[].rewards[].amount` is the SETTLED `unclaimed_rewards`
 * checkpoint the ReferrerWallet holds — a LOWER BOUND on what a claim
 * pays. Projecting the live windows on top needs each pool's own
 * `distributed_rewards` accumulator, i.e. one chain read per pool, which
 * this call deliberately does not make. Use
 * `projectReferralPendingReward` with a `getPool()` result when you need
 * the exact figure.
 *
 * `pools[].poolAddress` is `null`: the ReferrerWallet keys its dict by
 * `pool_id`, and turning an id into an address needs the directory.
 */
export async function getReferrerAccount(
  ctx: ClientContext,
  owner: string,
  options: ReadOptions = {},
): Promise<ReferrerAccount> {
  const state = await readReferrerWalletByOwner(ctx.provider, owner, requestOptions(options));
  const pools = await Promise.all(
    state.pools.map(async (entry) => ({
      poolId: entry.poolId,
      poolAddress: null,
      inviteesBalance: entry.inviteesBalance,
      hasPendingRequest: entry.hasPendingRequest,
      pendingChange: entry.pendingChange,
      rewards: await Promise.all(
        entry.rewards.map(async (reward) => ({
          poolJettonWallet: reward.poolJettonWallet,
          // Free: whatever a previous `getPool()` already resolved.
          jetton: await peekJettonForWallet(ctx, reward.poolJettonWallet),
          amount: reward.unclaimed,
        })),
      ),
    })),
  );

  return {
    ownerAddress: state.ownerAddress ?? toFriendly(owner),
    walletAddress: state.address,
    deployed: state.deployed,
    revenueShareBps: state.revenueShareBps,
    pools,
  };
}

/* ============================================================
 * Claiming
 * ============================================================ */

export interface ClaimReferralRewardsParams extends ActionOptions {
  /** The referrer's MAIN wallet. The message goes to their ReferrerWallet. */
  owner: string;
  /**
   * On-chain pool IDs (`Pool.poolId`) to include — NOT addresses, since
   * that is how the ReferrerWallet keys its own dict. Omit for every
   * pool the referrer has an entry in.
   */
  pools?: readonly number[];
  /**
   * Reward jetton MASTERS to include. Omit for every reward token. Each
   * one costs a `get_wallet_data` (cached forever) to invert
   * wallet -> minter; omitting the filter costs nothing.
   */
  jettons?: readonly string[];
  /**
   * Skip reward entries whose SETTLED `unclaimed` is below this. Default
   * `0n`, i.e. include everything with an entry — a stream can be worth
   * claiming while its settled checkpoint is still zero, because the
   * pool projects the live window at claim time.
   */
  minAmount?: bigint;
}

/**
 * Claim referral revenue share across pools.
 *
 * Needs NOTHING beyond reading the ReferrerWallet: its
 * `pools_dict[poolId].rewards_dict` is ALREADY keyed by the pool's own
 * reward-jetton wallet (referrer_wallet/storage.fc:4), which is exactly
 * the key the claim body carries — so there is no master -> wallet
 * translation to make and no per-pool read to do.
 *
 * Pools with an update in flight are EXCLUDED, because a single one of
 * them aborts the entire claim: the handler throws
 * `exc::HAS_PENDING_REQUEST` from inside its loop
 * (referrer_wallet/main.fc:134). If the caller named those pools
 * explicitly, that is a `PositionBusyError` instead of a silent drop.
 */
export async function claimReferralRewards(
  ctx: ClientContext,
  params: ClaimReferralRewardsParams,
): Promise<PreparedTransaction<TxSummaryOf<'claim-referral'>>> {
  const state = await readReferrerWalletByOwner(ctx.provider, params.owner, requestOptions(params));
  if (!state.deployed) {
    throw new ValidationError(
      `${toFriendly(params.owner)} has no ReferrerWallet on chain (${state.address} is not ` +
        'deployed and inited), so there is nothing to claim.',
      { value: params.owner },
    );
  }

  const wanted = params.pools ? new Set(params.pools) : null;
  const selected = state.pools.filter((entry) => !wanted || wanted.has(entry.poolId));
  if (selected.length === 0) {
    throw new ValidationError(
      `ReferrerWallet ${state.address} has no entry for ${wanted ? 'the requested pools' : 'any pool'}`,
      { value: params.pools },
    );
  }

  const busy = selected.filter(isBusy);
  if (wanted && busy.length > 0) {
    throw new PositionBusyError(
      `Pools ${busy.map((entry) => String(entry.poolId)).join(', ')} have a referral update in ` +
        'flight; claiming from any of them reverts the whole claim with exit 56. Retry shortly.',
    );
  }

  const jettonFilter = await walletFilter(ctx, selected, params);
  const entries: ReferralClaimEntry[] = [];
  for (const entry of selected) {
    if (isBusy(entry)) continue;
    const wallets = entry.rewards
      .filter((reward) => reward.unclaimed >= (params.minAmount ?? 0n))
      .map((reward) => reward.poolJettonWallet)
      .filter((wallet) => !jettonFilter || jettonFilter.has(addrKey(wallet)));
    if (wallets.length > 0) entries.push({ poolId: entry.poolId, poolJettonWallets: wallets });
  }

  if (entries.length === 0) {
    throw new ValidationError(
      `ReferrerWallet ${state.address} has nothing to claim under these filters`,
      { value: params.pools ?? params.jettons },
    );
  }

  return prepareTransaction({
    messages: [
      {
        to: state.address,
        // The body itself carries the per-pool Gram, so the attached
        // value and the message content have to agree — both come from
        // the same `referralClaimPerPoolNano`.
        valueNano: claimReferralRewardsGasNano(
          entries.map((entry) => entry.poolJettonWallets.length),
        ),
        body: buildClaimRefRewardsBody(entries, params.queryId),
      },
    ],
    summary: {
      kind: 'claim-referral',
      referrerWalletAddress: state.address,
      poolCount: entries.length,
      rewardJettonWalletCount: entries.reduce(
        (sum, entry) => sum + entry.poolJettonWallets.length,
        0,
      ),
    },
    nowSec: ctx.nowSec(),
    gasHeadroomNano: ctx.gasHeadroomNano,
    ...(params.validForSeconds === undefined ? {} : { validForSeconds: params.validForSeconds }),
  });
}

/**
 * The contract's own busy test, bit for bit.
 *
 * `has_pending_request = pool_info~load_int(122)` (referrer_wallet/main.fc:133)
 * reads the 1-bit flag AND the 121-bit signed `pending_change` as ONE
 * signed integer, then `throw_if` on its truthiness (:134) — so what the
 * chain actually tests is `(flag, pending_change) != (0, 0)`, not the
 * flag.
 *
 * The two DO come apart, and on an ordinary path.
 * `op::UPGRADE_REFERRER_WALLET` walks every pool, recomputes
 * `pending_change` against the new revenue share, and writes
 * `has_pending_request` back UNCHANGED
 * (referrer_wallet/main.fc:176-179). So every referrer with invitees
 * carries a non-zero `pending_change` beside a `false` flag from the
 * moment their share is upgraded until the next update settles it —
 * idle by the flag, busy by the bits the contract reads. Testing only
 * the flag would build a claim the chain reverts.
 */
function isBusy(entry: ReferrerPoolEntry): boolean {
  return entry.hasPendingRequest || entry.pendingChange !== 0n;
}

/** `addrKey(poolJettonWallet)` set for the requested masters, or `null` for "no filter". */
async function walletFilter(
  ctx: ClientContext,
  pools: readonly ReferrerPoolEntry[],
  params: ClaimReferralRewardsParams,
): Promise<Set<string> | null> {
  if (!params.jettons) return null;
  const masters = new Set(params.jettons.map((master) => addrKey(master)));

  const wallets = new Set<string>();
  for (const entry of pools) {
    for (const reward of entry.rewards) wallets.add(reward.poolJettonWallet);
  }

  const keep = new Set<string>();
  await Promise.all(
    [...wallets].map(async (wallet) => {
      const master = await jettonMasterOf(ctx, wallet, params);
      if (masters.has(addrKey(master))) keep.add(addrKey(wallet));
    }),
  );
  return keep;
}
