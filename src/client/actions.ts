import { addrKey, toFriendly } from '../core/address.js';
import { assertPositive } from '../core/assert.js';
import { MAINNET_POOL_FACTORY } from '../core/constants.js';
import { ValidationError } from '../core/errors.js';
import type { PreparedTransaction, TxSummaryOf } from '../core/tx-types.js';
import { getPoolAddressByIndex, readFactoryStorage } from '../chain/factory.js';
import type { FactoryStorage } from '../chain/factory.js';
import {
  getJettonMaster,
  getJettonWalletAddress,
  readJettonMetadata,
  readJettonWalletData,
} from '../chain/jetton.js';
import type { PoolStorage } from '../chain/pool.js';
import { readPoolStorage } from '../chain/pool.js';
import { resolveStakeWalletAddress } from '../chain/derive.js';
import { readStakeWallet } from '../chain/stake-wallet.js';
import type { StakeWalletState } from '../chain/stake-wallet.js';
import type { LockPeriod } from '../domain/types.js';
import {
  addRewardJettonsGasNano,
  addRewardsGasNano,
  buildAddRewardJettonsBody,
  buildAddRewardsBody,
  buildCancelUnstakeBody,
  buildClaimCommissionsBody,
  buildClaimRewardsBody,
  buildDeployPoolBody,
  buildSetLockWalletBody,
  buildStakeBody,
  buildUnstakeJettonsBody,
  buildUnstakeRequestBody,
  cancelUnstakeGasNano,
  claimCommissionsGasNano,
  claimRewardsGasNano,
  deployPoolGasNano,
  instantUnstakeGasNano,
  setLockWalletGasNano,
  stakeGasNano,
  unstakeRequestGasNano,
} from '../messages/index.js';
import type { DeployPoolPeriod } from '../messages/deploy.js';
import { projectPendingRewards } from '../math/rewards.js';
import { instantUnstakeQuote, splitUnstakeRequests } from '../math/unstake.js';
import type { ClientContext } from './options.js';
import { requestOptions } from './options.js';
import {
  checkActive,
  checkDistributionWindow,
  checkRewardDepositSlot,
  checkRewardJettonSlots,
  checkStake,
  checkSufficient,
  checkUnstakeRequestSlot,
} from './preconditions.js';
import { prepareTransaction } from './prepared-tx.js';
import { findPeriod, jettonMasterOf, readPool } from './reads.js';
import type { ReferralInput } from './referral.js';
import { referrerForStake } from './referral.js';

/**
 * Every message the SDK can build, and nothing that sends one.
 *
 * Each action follows the same three steps: read the CURRENT chain state
 * the message depends on, re-run the contract's own guards against it,
 * and hand back a `PreparedTransaction`. Nothing here touches a wallet —
 * broadcasting is `JVault.send`, and keeping the two apart is what makes
 * every action safe to call speculatively (to price an action, to render
 * a confirmation) without a signing prompt appearing.
 *
 * ── THE TRANSLATION ──────────────────────────────────────────────────
 * A pool's `reward_jettons` dict is keyed by **the pool's own jetton
 * wallet** for each reward token (staking_pool/main.fc:106), while every
 * human-facing source names a reward token by its MASTER. Passing masters
 * where wallets belong builds a message the chain happily accepts, that
 * matches nothing, that sends zero jettons, and that still burns the gas.
 * So every action here takes MASTERS and derives the wallets itself
 * (`get_wallet_address(master, pool)`, cached forever because it is a
 * hash of its inputs).
 */

export interface ActionOptions {
  signal?: AbortSignal;
  /**
   * Skip the local guards — for a caller that has already validated, or
   * that would rather see the chain's own revert.
   *
   * It suppresses the CHECKS, not the reads: an action still reads the
   * state its message is built from (a StakeWallet's `unstake_fee`, a
   * pool's lock periods), because the message would be wrong without it.
   *
   * **Three things it deliberately does NOT suppress**, because each one
   * decides what goes IN the message rather than whether the message
   * would succeed:
   *
   *  - the `ValidationError` when no StakeWallet is deployed at all
   *    (`unstakeInstantly`, `cancelUnstakeRequests`, `claimRewards`) —
   *    all three read fields off that wallet to build the body, and
   *    `unstakeInstantly` prices its `unstake_fee` from it;
   *  - `cancelUnstakeRequests`' rejection of a `requestTimes` entry the
   *    wallet does not hold — the chain skips an unmatched key silently
   *    (stake_wallet/main.fc:272-279), so the message would spend gas
   *    and cancel less than the caller was shown;
   *  - argument validation (`assertPositive(amount)` and friends), which
   *    is about the SDK's own contract, not the chain's.
   */
  skipPreconditions?: boolean;
  /** Seconds the built transaction stays signable. Default 300. */
  validForSeconds?: number;
  /** Pin the message's `query_id`, e.g. to make output reproducible. */
  queryId?: bigint;
}

/* ============================================================
 * Staker actions
 * ============================================================ */

export interface StakeParams extends ActionOptions {
  pool: string;
  /** The staker. Owns the resulting position and receives the excess Gram. */
  owner: string;
  /** Base units of the pool's staked jetton. */
  amount: bigint;
  lockPeriodDays: number;
  /**
   * A referrer's MAIN wallet address, or an already-resolved
   * {@link ReferralContext} / `resolve()` result. A bare address is
   * VALIDATED on chain first — writing an undeployed referrer into the
   * payload silently wastes the referral — unless `skipPreconditions` is
   * set.
   */
  referrer?: ReferralInput;
}

/**
 * Stake jettons into one lock period of one pool.
 *
 * The message goes to the STAKER'S OWN jetton wallet, not to the pool:
 * TEP-74 moves the jettons and notifies the pool with the forward
 * payload, which is what the pool acts on.
 */
export async function stake(
  ctx: ClientContext,
  params: StakeParams,
): Promise<PreparedTransaction<TxSummaryOf<'stake'>>> {
  assertPositive(params.amount, 'amount');
  const owner = toFriendly(params.owner);
  const storage = await readPool(ctx, params.pool, params);

  // The pool's own guards first: they need nothing but the read that
  // just happened, so a wrong lock period or an amount below the minimum
  // costs one round trip instead of four.
  if (!params.skipPreconditions) {
    checkStake({
      pool: storage,
      owner,
      lockPeriodDays: params.lockPeriodDays,
      amount: params.amount,
    });
  }

  const [referrerAddress, stakerJettonWallet] = await Promise.all([
    referrerForStake(ctx, params.referrer, owner, params),
    stakerWalletFor(ctx, storage, owner, params),
  ]);

  // The balance lives on a different contract, so it is the last thing
  // checked — and the first thing that would actually fail on chain,
  // since the transfer never reaches the pool without it.
  if (!params.skipPreconditions) {
    checkSufficient({
      required: params.amount,
      available: await jettonBalanceOf(ctx, stakerJettonWallet, params),
      what: 'Stake',
    });
  }

  return prepareTransaction({
    messages: [
      {
        to: stakerJettonWallet,
        valueNano: stakeGasNano(),
        body: buildStakeBody({
          jettonAmount: params.amount,
          poolAddress: storage.address,
          senderAddress: owner,
          lockPeriodDays: params.lockPeriodDays,
          referrerAddress,
          ...(params.queryId === undefined ? {} : { queryId: params.queryId }),
        }),
      },
    ],
    summary: {
      kind: 'stake',
      poolAddress: storage.address,
      amount: params.amount,
      lockPeriodDays: params.lockPeriodDays,
      ...(referrerAddress ? { referrerAddress } : {}),
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

export interface UnstakeParams extends ActionOptions {
  pool: string;
  owner: string;
  amount: bigint;
  lockPeriodDays: number;
}

/**
 * Queue jettons for withdrawal: they stop earning now and become
 * withdrawable one `lock_period` later.
 *
 * The amount comes out of the FREE balance (`jetton_balance`), which is
 * disjoint from anything already queued — see `Position.available`.
 */
export async function requestUnstake(
  ctx: ClientContext,
  params: UnstakeParams,
): Promise<PreparedTransaction<TxSummaryOf<'unstake-request'>>> {
  assertPositive(params.amount, 'amount');
  const { storage, period, address, wallet } = await loadPosition(ctx, params);

  if (!params.skipPreconditions) {
    requireWallet(wallet, address, 'unstake from');
    checkActive({ isActive: wallet.isActive, stakeWalletAddress: address });
    // stake_wallet/main.fc:187 — checked before the amount, so a full
    // queue reports as a queue and not as a balance problem.
    checkUnstakeRequestSlot(wallet.requestsCount);
    // :194-196 — `jetton_balance -= amount` then `>= 0`.
    checkSufficient({
      required: params.amount,
      available: wallet.staked,
      what: 'Unstake request',
    });
  }

  return prepareTransaction({
    messages: [
      {
        to: address,
        valueNano: unstakeRequestGasNano(),
        body: buildUnstakeRequestBody(params.amount, params.queryId),
      },
    ],
    summary: {
      kind: 'unstake-request',
      poolAddress: storage.address,
      amount: params.amount,
      // The request is filed under the second it LANDS, so this is an
      // estimate that moves with the send; the authoritative value is
      // `UnstakeRequest.unlocksAt` once the request exists.
      unlockTime: ctx.nowSec() + period.seconds,
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

/**
 * Withdraw jettons whose lock has already elapsed — no commission, no
 * Gram fee.
 *
 * **Capped at `matured` on purpose.** The contract's own ceiling is
 * `total_requested_jettons` (stake_wallet/main.fc:219), and asking for
 * more than has matured does NOT fail: the handler serves what it can
 * from matured requests and then takes the shortfall out of the free
 * balance, charging `unstake_commission` on it (:238-241) — the
 * `force_unstake` bit only widens the ceiling and the gas requirement,
 * it does not gate the commission. A "withdraw" that quietly turns into
 * a commissioned early exit is the worst failure this SDK can ship, so
 * anything past `matured` is refused here. Use `unstakeInstantly` to opt
 * into paying.
 */
export async function withdrawUnstaked(
  ctx: ClientContext,
  params: UnstakeParams,
): Promise<PreparedTransaction<TxSummaryOf<'withdraw'>>> {
  assertPositive(params.amount, 'amount');
  const { storage, address, wallet } = await loadPosition(ctx, params);

  if (!params.skipPreconditions) {
    requireWallet(wallet, address, 'withdraw from');
    checkActive({ isActive: wallet.isActive, stakeWalletAddress: address });
    checkSufficient({
      required: params.amount,
      available: maturedOf(ctx, wallet),
      what: 'Withdrawal of matured unstake requests',
    });
  }

  return prepareTransaction({
    messages: [
      {
        to: address,
        valueNano: instantUnstakeGasNano({ forceUnstake: false }),
        body: buildUnstakeJettonsBody(params.amount, false, params.queryId),
      },
    ],
    summary: { kind: 'withdraw', poolAddress: storage.address, amount: params.amount },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

/**
 * Unstake now, paying the pool's `unstake_commission` on the part that
 * has not matured, plus its flat Gram `unstake_fee`.
 *
 * Matured requests are served FIRST and free of charge
 * (stake_wallet/main.fc:221-236), so the quoted commission covers only
 * the shortfall — `instantUnstakeQuote` reproduces that split exactly.
 *
 * Capped at `matured + staked`. The contract permits more, by cancelling
 * the NEWEST pending requests to cover the gap (:244-256); that path
 * destroys unstake requests the staker is still waiting on and is
 * deliberately not offered.
 */
export async function unstakeInstantly(
  ctx: ClientContext,
  params: UnstakeParams,
): Promise<PreparedTransaction<TxSummaryOf<'instant-unstake'>>> {
  assertPositive(params.amount, 'amount');
  const { storage, period, address, wallet } = await loadPosition(ctx, params);
  requireWallet(wallet, address, 'unstake from');

  const matured = maturedOf(ctx, wallet);
  // A StakeWallet the pool has never credited reads 0 for both of these
  // — they are unset globals, and this SDK normalizes their TVM Nulls to
  // zeros (stake_wallet/storage.fc:43-50) — and that zero means UNKNOWN,
  // not "free". The pool's own values are what its next credit will
  // write in, so they are what an early exit must be charged against;
  // quoting zero would under-report the commission and under-fund the
  // message.
  const quote = instantUnstakeQuote(
    {
      staked: wallet.staked,
      matured,
      unstakeCommissionBps: wallet.configured
        ? wallet.unstakeCommissionBps
        : period.unstakeCommissionBps,
      unstakeFeeNano: wallet.configured ? wallet.unstakeFeeNano : storage.unstakeFeeNano,
    },
    params.amount,
  );

  if (!params.skipPreconditions) {
    checkActive({ isActive: wallet.isActive, stakeWalletAddress: address });
    checkSufficient({
      required: params.amount,
      available: matured + wallet.staked,
      what: 'Instant unstake',
    });
  }

  return prepareTransaction({
    messages: [
      {
        to: address,
        // stake_wallet/main.fc:218 requires the pool's `unstake_fee` in
        // the message value ON TOP of the gas for any forced call — it
        // comes back as excess when no commission was charged.
        //
        // Taken from the QUOTE, not recomputed: `quote.feeNano` is what
        // a caller was shown, and the two disagreeing is precisely how
        // an all-matured instant unstake ended up under-funded into an
        // exit-13 revert.
        valueNano: instantUnstakeGasNano({
          forceUnstake: true,
          unstakeFeeNano: quote.feeNano,
        }),
        body: buildUnstakeJettonsBody(params.amount, true, params.queryId),
      },
    ],
    summary: {
      kind: 'instant-unstake',
      poolAddress: storage.address,
      amount: params.amount,
      commission: quote.commission,
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

export interface CancelUnstakeParams extends ActionOptions {
  pool: string;
  owner: string;
  lockPeriodDays: number;
  /**
   * The REQUEST times to cancel — `UnstakeRequest.requestedAt`, the
   * second each request was filed, not its unlock time. Omit to cancel
   * every pending request.
   */
  requestTimes?: readonly number[];
}

/** Return queued jettons to the earning balance. */
export async function cancelUnstakeRequests(
  ctx: ClientContext,
  params: CancelUnstakeParams,
): Promise<PreparedTransaction<TxSummaryOf<'cancel-unstake'>>> {
  const { storage, address, wallet } = await loadPosition(ctx, params);
  requireWallet(wallet, address, 'cancel unstake requests on');

  const byTime = new Map(wallet.unstakeRequests.map((request) => [request.requestedAt, request.amount]));
  const times = params.requestTimes ?? [...byTime.keys()];
  if (times.length === 0) {
    throw new ValidationError(`${address} has no pending unstake requests to cancel`);
  }
  // A key matching no live request is silently skipped on chain
  // (stake_wallet/main.fc:272-279), so a stale list would spend gas and
  // cancel less than the caller was shown.
  const unknown = times.filter((time) => !byTime.has(time));
  if (unknown.length > 0) {
    throw new ValidationError(
      `${address} has no unstake request filed at ${unknown.map(String).join(', ')}; ` +
        `it holds ${[...byTime.keys()].map(String).join(', ') || 'none'}`,
      { value: unknown },
    );
  }

  if (!params.skipPreconditions) {
    checkActive({ isActive: wallet.isActive, stakeWalletAddress: address });
  }

  const amount = times.reduce((sum, time) => sum + (byTime.get(time) ?? 0n), 0n);
  return prepareTransaction({
    messages: [
      {
        to: address,
        valueNano: cancelUnstakeGasNano(),
        body: buildCancelUnstakeBody(times, params.queryId),
      },
    ],
    summary: {
      kind: 'cancel-unstake',
      poolAddress: storage.address,
      requestTimes: [...times],
      amount,
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

export interface ClaimRewardsParams extends ActionOptions {
  pool: string;
  owner: string;
  lockPeriodDays: number;
  /**
   * Reward jetton MASTERS to claim. Omit to claim every reward token
   * this position currently has a non-zero pending amount in.
   *
   * The SDK translates each master into the pool's own jetton wallet for
   * that token, which is what the claim dict must carry.
   */
  jettons?: readonly string[];
}

/** Claim accrued staking rewards from one position. */
export async function claimRewards(
  ctx: ClientContext,
  params: ClaimRewardsParams,
): Promise<PreparedTransaction<TxSummaryOf<'claim-rewards'>>> {
  const { storage, period, address, wallet } = await loadPosition(ctx, params);
  requireWallet(wallet, address, 'claim rewards from');

  const registered = new Set(storage.rewardStreams.map((stream) => addrKey(stream.poolJettonWallet)));
  let wallets: string[];

  if (params.jettons) {
    wallets = await Promise.all(
      params.jettons.map((master) =>
        // The pool's OWN wallet for this token, derived by the same
        // `get_wallet_address` the pool's registration used. Cached
        // forever: it is a hash of (master, owner, wallet code).
        getJettonWalletAddress(ctx.provider, master, storage.address, requestOptions(params)),
      ),
    );
    for (const [index, wallet_] of wallets.entries()) {
      if (registered.has(addrKey(wallet_))) continue;
      throw new ValidationError(
        `Pool ${storage.address} does not distribute ${String(params.jettons[index])}. ` +
          'Claiming it would send zero jettons and still spend the gas.',
        { value: params.jettons[index] },
      );
    }
  } else {
    const pending = projectedPending(ctx, storage, wallet, period);
    wallets = storage.rewardStreams
      .map((stream) => stream.poolJettonWallet)
      .filter((jettonWallet) => (pending.get(addrKey(jettonWallet)) ?? 0n) > 0n);
    if (wallets.length === 0) {
      throw new ValidationError(
        `${address} has no pending rewards to claim right now. Pass \`jettons\` to claim a ` +
          'specific reward token anyway.',
      );
    }
  }

  if (!params.skipPreconditions) {
    checkActive({ isActive: wallet.isActive, stakeWalletAddress: address });
  }

  return prepareTransaction({
    messages: [
      {
        to: address,
        // One jetton transfer per selected token leaves the pool, so the
        // budget scales with the selection.
        valueNano: claimRewardsGasNano(wallets.length),
        body: buildClaimRewardsBody(wallets, params.queryId),
      },
    ],
    summary: {
      kind: 'claim-rewards',
      poolAddress: storage.address,
      rewardJettonWallets: wallets,
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

/* ============================================================
 * Pool-owner actions
 * ============================================================ */

export interface RegisterRewardJettonsParams extends ActionOptions {
  pool: string;
  /** The pool creator; the only sender the contract accepts. */
  owner: string;
  /** Reward jetton MASTERS to accept from now on. */
  jettons: readonly string[];
}

/**
 * Register reward tokens a pool will accept.
 *
 * **Irreversible.** The contract only ever adds to `reward_jettons`
 * (staking_pool/main.fc:153) — there is no removal op — so a wallet
 * registered by mistake occupies one of the ten slots forever.
 */
export async function registerRewardJettons(
  ctx: ClientContext,
  params: RegisterRewardJettonsParams,
): Promise<PreparedTransaction<TxSummaryOf<'register-reward-jettons'>>> {
  const storage = await readPool(ctx, params.pool, params);
  const owner = toFriendly(params.owner);
  const masters = [...new Set(params.jettons.map((master) => toFriendly(master)))];

  const wallets = await Promise.all(
    masters.map((master) =>
      getJettonWalletAddress(ctx.provider, master, storage.address, requestOptions(params)),
    ),
  );

  if (!params.skipPreconditions) {
    requireCreator(storage, owner);
    const registered = new Set(storage.rewardStreams.map((stream) => addrKey(stream.poolJettonWallet)));
    const additions = wallets.filter((wallet) => !registered.has(addrKey(wallet)));
    checkRewardJettonSlots(storage.rewardJettonsCount, additions.length);
  }

  return prepareTransaction({
    messages: [
      {
        to: storage.address,
        valueNano: addRewardJettonsGasNano(),
        body: buildAddRewardJettonsBody(wallets, params.queryId),
      },
    ],
    summary: {
      kind: 'register-reward-jettons',
      poolAddress: storage.address,
      rewardJettonWallets: wallets,
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

export interface AddRewardsParams extends ActionOptions {
  pool: string;
  /** The pool creator; receives the excess Gram. */
  owner: string;
  /** Reward jetton MASTER. Must already be registered on the pool. */
  jetton: string;
  /** Base units to send, INCLUSIVE of JVault's rewards commission. */
  amount: bigint;
  /** Unix SECONDS. Must still be in the future when the message lands. */
  startTime: number;
  /** Unix SECONDS, strictly after `startTime`. */
  endTime: number;
}

/**
 * Fund a linear reward stream.
 *
 * The pool skims `rewards_commission` off the top before deriving the
 * distribution speed (staking_pool/main.fc:111,117), so stakers receive
 * `amount * 10000 / (10000 + rewardsCommissionBps)` over the window —
 * always less than `amount`.
 */
export async function addRewards(
  ctx: ClientContext,
  params: AddRewardsParams,
): Promise<PreparedTransaction<TxSummaryOf<'add-rewards'>>> {
  assertPositive(params.amount, 'amount');
  const storage = await readPool(ctx, params.pool, params);
  const owner = toFriendly(params.owner);
  const master = toFriendly(params.jetton);

  const [poolWallet, senderWallet] = await Promise.all([
    getJettonWalletAddress(ctx.provider, master, storage.address, requestOptions(params)),
    getJettonWalletAddress(ctx.provider, master, owner, requestOptions(params)),
  ]);

  if (!params.skipPreconditions) {
    requireCreator(storage, owner);
    // :106-107 — an unregistered token is bounced back with exit 43.
    const registered = storage.rewardStreams.some(
      (stream) => addrKey(stream.poolJettonWallet) === addrKey(poolWallet),
    );
    if (!registered) {
      throw new ValidationError(
        `${master} is not a registered reward jetton of pool ${storage.address}. ` +
          'Call `registerRewardJettons` first, or the pool bounces the transfer back (exit 43).',
        { value: master },
      );
    }
    checkRewardDepositSlot(storage.rewardsDepositsCount);
    checkDistributionWindow(params.startTime, params.endTime, ctx.nowSec());
    checkSufficient({
      required: params.amount,
      available: await jettonBalanceOf(ctx, senderWallet, params),
      what: 'Reward deposit',
    });
  }

  return prepareTransaction({
    messages: [
      {
        to: senderWallet,
        valueNano: addRewardsGasNano(),
        body: buildAddRewardsBody({
          jettonAmount: params.amount,
          poolAddress: storage.address,
          senderAddress: owner,
          startTime: params.startTime,
          endTime: params.endTime,
          ...(params.queryId === undefined ? {} : { queryId: params.queryId }),
        }),
      },
    ],
    summary: {
      kind: 'add-rewards',
      poolAddress: storage.address,
      rewardJettonMaster: master,
      amount: params.amount,
      startTime: params.startTime,
      endTime: params.endTime,
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

export interface ClaimCommissionsParams extends ActionOptions {
  pool: string;
  /** The pool creator; the only sender the contract accepts. */
  owner: string;
}

/** Withdraw the deposit and unstake commissions a pool has accrued. */
export async function claimCommissions(
  ctx: ClientContext,
  params: ClaimCommissionsParams,
): Promise<PreparedTransaction<TxSummaryOf<'claim-commissions'>>> {
  const storage = await readPool(ctx, params.pool, params);
  if (!params.skipPreconditions) requireCreator(storage, toFriendly(params.owner));

  return prepareTransaction({
    messages: [
      {
        to: storage.address,
        valueNano: claimCommissionsGasNano(),
        body: buildClaimCommissionsBody(params.queryId),
      },
    ],
    summary: { kind: 'claim-commissions', poolAddress: storage.address },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

/* ============================================================
 * Pool creation
 * ============================================================ */

export interface DeployPoolParams extends ActionOptions {
  /** The creator. Becomes `creator_address`; pays the fee and the gas. */
  owner: string;
  /** Defaults to {@link MAINNET_POOL_FACTORY}. */
  factory?: string;
  /** MASTER of the jetton the pool will stake. */
  lockJetton: string;
  /**
   * Pool name. Also its jvault.xyz slug and the default logo filename, so
   * jvault.xyz uppercases and trims it. This does NOT — what you pass is
   * what goes on chain.
   */
  name: string;
  /**
   * Decimals / ticker / display name of the staked jetton. Each is read
   * from `lockJetton`'s own TEP-64 content when omitted; an omitted field
   * the chain cannot answer is a `ValidationError`, never a guess (a
   * wrong `decimals` mislabels every st-jetton the pool mints).
   */
  jettonDecimals?: number;
  jettonSymbol?: string;
  jettonFullName?: string;
  /** BASE units of the staked jetton. Omit, or `0n`, for no minimum. */
  minDeposit?: bigint;
  /** BASE units. Omit (or `null`) for uncapped; `0n` is refused. */
  maxDeposit?: bigint | null;
  periods: readonly DeployPoolPeriod[];
  /** Empty (the default) means open to everyone. */
  whitelist?: readonly string[];
  /**
   * BASIS POINTS, e.g. `200` for 2%. Defaults to the factory's own
   * `baseRewardsCommissionBps`; a lower value is refused before it can be
   * bounced by the factory (exit 45).
   */
  rewardsCommissionBps?: number;
  /**
   * Absolute `https://` logo URL, written into the pool's IMMUTABLE
   * on-chain content. Omit for JVault's canonical
   * `…/media/staking_v2/images/mainnet_<NAME>.webp` path, which is where
   * jvault.xyz's own upload endpoint stores a creator's file.
   *
   * An external URL is mirrored onto JVault's media host by its indexer
   * rather than hotlinked, so it must be reachable at deploy time to
   * show up on jvault.xyz — and it is never fetched by this SDK.
   */
  imageUrl?: string;
  /** Logo for the st-jetton minters, if different. Defaults to `imageUrl`. */
  minterImageUrl?: string;
  /** Pre-read factory storage, to skip the round trip. */
  factoryStorage?: FactoryStorage;
  /**
   * MASTER of the fee jetton (JVT). Derived from the factory's own
   * `fees_wallet_address` when omitted, which is one cached round trip
   * and cannot go stale.
   */
  feesJettonMaster?: string;
}

/**
 * Create a staking pool. **One transaction.**
 *
 * The message is a TEP-74 transfer of exactly `factory.creationFee` from
 * the creator's fee-jetton wallet to the factory, carrying the whole pool
 * configuration as its forward payload. The pool then completes its own
 * TEP-89 wallet discovery from inside that same message
 * (other/staking_pool_uninited.fc:15-22), so for any staked jetton with
 * standard discovery it is live once this confirms — nothing else to
 * send. {@link setPoolLockWallet} exists for the case where that
 * handshake could not complete, and is a mistake to send otherwise.
 *
 * `summary.poolAddress` is the factory's own prediction for
 * `nextPoolId`. It is a RACE with any other creator deploying at the same
 * moment — re-read the index after confirmation before addressing
 * anything to it.
 */
export async function deployPool(
  ctx: ClientContext,
  params: DeployPoolParams,
): Promise<PreparedTransaction<TxSummaryOf<'deploy-pool'>>> {
  const owner = toFriendly(params.owner);
  const factory = toFriendly(params.factory ?? MAINNET_POOL_FACTORY);
  const lockJetton = toFriendly(params.lockJetton);

  const storage =
    params.factoryStorage ??
    (await readFactoryStorage(ctx.provider, factory, requestOptions(params)));

  const [jetton, feesJettonMaster, poolAddress] = await Promise.all([
    lockJettonFacts(ctx, lockJetton, params),
    params.feesJettonMaster
      ? Promise.resolve(toFriendly(params.feesJettonMaster))
      : // The factory's `fees_wallet_address` is its OWN jetton wallet
        // for JVT; inverting it to the master is an immutable
        // projection, cached forever. This is why no JVT address is
        // hard-coded anywhere in the package.
        getJettonMaster(ctx.provider, storage.feesWalletAddress, requestOptions(params)),
    getPoolAddressByIndex(ctx.provider, factory, storage.nextPoolId, requestOptions(params)),
  ]);

  const rewardsCommissionBps = params.rewardsCommissionBps ?? storage.baseRewardsCommissionBps;
  const senderFeeWallet = await getJettonWalletAddress(
    ctx.provider,
    feesJettonMaster,
    owner,
    requestOptions(params),
  );

  if (!params.skipPreconditions) {
    // pool_factory/functions.fc:49 — the factory bounces the whole fee
    // back with exit 45 rather than deploying a cheaper pool.
    if (rewardsCommissionBps < storage.minRewardsCommissionBps) {
      throw new ValidationError(
        `rewardsCommissionBps ${String(rewardsCommissionBps)} is below factory ${factory}'s ` +
          `minimum of ${String(storage.minRewardsCommissionBps)}; the deploy is rejected with exit 45`,
        { value: rewardsCommissionBps },
      );
    }
    checkSufficient({
      required: storage.creationFee,
      available: await jettonBalanceOf(ctx, senderFeeWallet, params),
      what: 'Pool creation fee',
    });
  }

  return prepareTransaction({
    messages: [
      {
        to: senderFeeWallet,
        valueNano: deployPoolGasNano(),
        body: buildDeployPoolBody({
          senderAddress: owner,
          factoryAddress: factory,
          lockJettonMaster: lockJetton,
          poolName: params.name,
          jettonDecimals: jetton.decimals,
          jettonSymbol: jetton.symbol,
          jettonFullName: jetton.fullName,
          minDeposit: params.minDeposit ?? 0n,
          maxDeposit: params.maxDeposit ?? null,
          periods: params.periods,
          whitelist: params.whitelist ?? [],
          rewardsCommissionBps,
          creationFee: storage.creationFee,
          ...(params.imageUrl === undefined ? {} : { imageUrl: params.imageUrl }),
          ...(params.minterImageUrl === undefined
            ? {}
            : { minterImageUrl: params.minterImageUrl }),
          ...(params.queryId === undefined ? {} : { queryId: params.queryId }),
        }),
      },
    ],
    summary: {
      kind: 'deploy-pool',
      factoryAddress: factory,
      poolAddress,
      poolName: params.name,
      poolId: storage.nextPoolId,
      lockJettonMaster: lockJetton,
      creationFee: storage.creationFee,
      lockPeriodDays: params.periods.map((period) => period.days),
      imageUrl: params.imageUrl ?? '',
    },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

export interface SetLockWalletParams extends ActionOptions {
  /** The pool the deploy created. */
  pool: string;
  /** The creator — the only sender the SDK builds this for. */
  owner: string;
  /**
   * MASTER of the staked jetton. Read off the pool itself when omitted:
   * an uninitialized pool's `lock_wallet_address` slot still holds the
   * MASTER the factory put there (pool_factory/functions.fc:58).
   */
  lockJetton?: string;
}

/**
 * **Recovery step, not part of a normal deploy.** Hand a pool its own
 * jetton wallet for the staked token, flipping `init?` by hand.
 *
 * A deploy inits the pool itself: the uninited code sends the staked
 * jetton's master a TEP-89 `provide_wallet_address` and the master's
 * reply is what flips `init?`. Reach for this ONLY when the pool is
 * still `init? == false` after the deploy has confirmed — a master with
 * no discovery, or a reply that bounced (main.fc:23-29).
 *
 * Sendable exactly once, and this action reads the pool and refuses
 * outright when it has already inited, because
 * staking_pool/main.fc:197 would throw `EXIT_CODES.ALREADY_INITED` and
 * charge for it. `init?` is the only sound test: `lock_wallet_address`
 * is non-empty from birth (the factory seeds it with the master).
 */
export async function setPoolLockWallet(
  ctx: ClientContext,
  params: SetLockWalletParams,
): Promise<PreparedTransaction<TxSummaryOf<'set-lock-wallet'>>> {
  const owner = toFriendly(params.owner);
  const storage = await readPoolStorage(ctx.provider, params.pool, requestOptions(params));

  if (!params.skipPreconditions) {
    if (storage.inited) {
      throw new ValidationError(
        `Pool ${storage.address} is already initialized; the contract rejects a second ` +
          '`set_lock_wallet` with exit 59.',
      );
    }
    requireCreator(storage, owner);
  }

  // Before init this slot holds the MASTER, not a wallet — that is what
  // the factory wrote and what this message exists to correct.
  const master = toFriendly(params.lockJetton ?? storage.lockWalletAddress);
  const lockWalletAddress = await getJettonWalletAddress(
    ctx.provider,
    master,
    storage.address,
    requestOptions(params),
  );

  return prepareTransaction({
    messages: [
      {
        to: storage.address,
        valueNano: setLockWalletGasNano(),
        body: buildSetLockWalletBody(lockWalletAddress, params.queryId),
      },
    ],
    summary: { kind: 'set-lock-wallet', poolAddress: storage.address, lockWalletAddress },
    nowSec: ctx.nowSec(),
    ...transactionShape(ctx, params),
  });
}

/**
 * The three staked-jetton facts the deploy payload names, from the
 * caller or from the token's own content.
 *
 * Nothing is defaulted. TEP-64 says an absent `decimals` means 9, but
 * applying that default here would silently misprice `minDeposit`,
 * `maxDeposit` and every period's TVL cap by a factor of a thousand for a
 * 6-decimal token whose content cell is unusual — and the pool's storage
 * is immutable. Saying "pass it explicitly" costs a caller one argument.
 */
async function lockJettonFacts(
  ctx: ClientContext,
  master: string,
  params: DeployPoolParams,
): Promise<{ decimals: number; symbol: string; fullName: string }> {
  const complete =
    params.jettonDecimals !== undefined &&
    params.jettonSymbol !== undefined &&
    params.jettonFullName !== undefined;
  const meta = complete
    ? undefined
    : await readJettonMetadata(ctx.provider, master, requestOptions(params));

  const decimals = params.jettonDecimals ?? meta?.decimals;
  const symbol = params.jettonSymbol ?? meta?.symbol;
  const fullName = params.jettonFullName ?? meta?.name;
  if (decimals === undefined || symbol === undefined || fullName === undefined) {
    const missing = [
      decimals === undefined ? 'jettonDecimals' : null,
      symbol === undefined ? 'jettonSymbol' : null,
      fullName === undefined ? 'jettonFullName' : null,
    ].filter((name): name is string => name !== null);
    throw new ValidationError(
      `${master} does not publish ${missing.join(', ')} on chain, so ${missing.length === 1 ? 'it' : 'they'} ` +
        'must be passed explicitly — the deploy writes them into immutable pool storage.',
      { value: master },
    );
  }
  return { decimals, symbol, fullName };
}

/* ============================================================
 * Shared
 * ============================================================ */

function transactionShape(
  ctx: ClientContext,
  params: ActionOptions,
): { gasHeadroomNano: bigint; validForSeconds?: number } {
  return {
    gasHeadroomNano: ctx.gasHeadroomNano,
    ...(params.validForSeconds === undefined ? {} : { validForSeconds: params.validForSeconds }),
  };
}

interface LoadedPosition {
  storage: PoolStorage;
  period: LockPeriod;
  /** The StakeWallet, derived offline. */
  address: string;
  wallet: StakeWalletState | null;
}

/**
 * Pool state, the lock period, the derived StakeWallet address and its
 * state — the four things every staker action past `stake` needs, in
 * exactly two round trips.
 */
async function loadPosition(
  ctx: ClientContext,
  params: { pool: string; owner: string; lockPeriodDays: number; signal?: AbortSignal },
): Promise<LoadedPosition> {
  const storage = await readPool(ctx, params.pool, params);
  const owner = toFriendly(params.owner);
  const period = findPeriod(storage.lockPeriods, params.lockPeriodDays);
  if (!period) {
    throw new ValidationError(
      `Pool ${storage.address} has no ${String(params.lockPeriodDays)}-day lock period ` +
        `(it offers ${storage.lockPeriods.map((entry) => String(entry.days)).join(', ') || 'none'})`,
      { value: params.lockPeriodDays },
    );
  }

  const address = resolveStakeWalletAddress(storage, owner, period.seconds);
  // Whitelisted pools only. Every pool in JVault's directory reported an
  // empty whitelist when checked 2026-07-31 — see `PoolStorage.whitelist`,
  // which carries the same dated count — so there is nothing to capture.
  /* c8 ignore next 6 -- see above */
  if (!address) {
    throw new ValidationError(
      `Pool ${storage.address} will not accept ${owner} at its ${String(period.days)}-day period ` +
        '(the pool has a whitelist and this address is not on it)',
      { value: owner },
    );
  }

  return {
    storage,
    period,
    address,
    wallet: await readStakeWallet(ctx.provider, address, requestOptions(params)),
  };
}

function requireWallet(
  wallet: StakeWalletState | null,
  address: string,
  what: string,
): asserts wallet is StakeWalletState {
  if (wallet) return;
  throw new ValidationError(
    `There is no position to ${what}: nothing is deployed at ${address}, so this staker has ` +
      'never staked in this pool at this lock period.',
    { value: address },
  );
}

function requireCreator(storage: PoolStorage, owner: string): void {
  if (addrKey(storage.creatorAddress) === addrKey(owner)) return;
  throw new ValidationError(
    `Only pool ${storage.address}'s creator (${storage.creatorAddress}) can send this ` +
      `operation; ${owner} cannot.`,
    { value: owner },
  );
}

async function stakerWalletFor(
  ctx: ClientContext,
  storage: PoolStorage,
  owner: string,
  options: ActionOptions,
): Promise<string> {
  // The staked jetton's MASTER always comes off the chain: it is what
  // the staker's own jetton wallet is derived from, so a directory value
  // here could build a transfer out of the wrong token's wallet.
  //
  // Both hops are immutable projections — a jetton wallet's `jetton`
  // slot is written once from its state init, and `get_wallet_address`
  // is a hash of (master, owner, wallet code) — so both are cached
  // forever and a warm stake costs neither.
  const master = await jettonMasterOf(ctx, storage.lockWalletAddress, options);
  return getJettonWalletAddress(ctx.provider, master, owner, requestOptions(options));
}

async function jettonBalanceOf(
  ctx: ClientContext,
  wallet: string,
  options: ActionOptions,
): Promise<bigint> {
  try {
    return (await readJettonWalletData(ctx.provider, wallet, requestOptions(options))).balance;
  } catch {
    // An undeployed jetton wallet holds nothing, and an unreadable one
    // must not become a reason a valid transaction cannot be built.
    return 0n;
  }
}

function maturedOf(ctx: ClientContext, wallet: StakeWalletState): bigint {
  return splitUnstakeRequests({
    requests: wallet.unstakeRequests,
    totalRequested: wallet.totalRequested,
    lockPeriodSeconds: wallet.lockPeriodSeconds,
    nowSec: ctx.nowSec(),
  }).matured;
}

/** Claimable base units per reward stream, keyed by `addrKey(poolJettonWallet)`. */
function projectedPending(
  ctx: ClientContext,
  storage: PoolStorage,
  wallet: StakeWalletState,
  period: LockPeriod,
): Map<string, bigint> {
  const checkpoints = new Map(
    wallet.rewards.map((checkpoint) => [
      addrKey(checkpoint.poolJettonWallet),
      { lastDistributed: checkpoint.lastDistributed, unclaimed: checkpoint.unclaimed },
    ]),
  );
  const projected = projectPendingRewards({
    streams: storage.rewardStreams,
    checkpoints,
    tvlWithMultipliers: storage.tvlWithMultipliers,
    balance: wallet.staked,
    rewardMultiplierPerMille: period.rewardMultiplierPerMille,
    nowSec: ctx.nowSec(),
    // Both sides of the lookup go through `addrKey`. A friendly-vs-raw
    // mismatch here reads as "no checkpoint", which over-reports the
    // reward by the holder's entire history.
    keyOf: addrKey,
  });
  return new Map(projected.map((reward) => [addrKey(reward.poolJettonWallet), reward.amount]));
}
