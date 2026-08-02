import { MAINNET_POOL_FACTORY } from '../core/constants.js';
import { InsufficientTonError } from '../core/errors.js';
import { fromUnits } from '../core/units.js';
import { readFactoryStorage } from '../chain/factory.js';
import type { FactoryStorage } from '../chain/factory.js';
import type {
  ConfirmationResult,
  PreparedTransaction,
  SendOptions,
  SendResult,
  Sender,
  TxSummaryOf,
} from '../core/tx-types.js';
import type { PoolsQuery } from '../api/types.js';
import type {
  JettonRef,
  LockPeriod,
  PoolSummary,
  Position,
  ReferrerAccount,
} from '../domain/types.js';
import { isAbortError, systemClock } from '../providers/clock.js';
import type { Clock, TonProvider } from '../providers/types.js';
import { createConfirmable } from '../tonconnect/confirm.js';
import { FEE_BUFFER_NANO } from '../tonconnect/sender.js';
import type { PreflightMode } from '../tonconnect/types.js';
import * as actions from './actions.js';
import type {
  AddRewardsParams,
  CancelUnstakeParams,
  ClaimCommissionsParams,
  ClaimRewardsParams,
  DeployPoolParams,
  RegisterRewardJettonsParams,
  SetLockWalletParams,
  StakeParams,
  UnstakeParams,
} from './actions.js';
import { createContext, requestOptions } from './options.js';
import type { ClientContext, JVaultOptions, ReadOptions } from './options.js';
import * as reads from './reads.js';
import type { GetPoolOptions, PoolView } from './reads.js';
import * as referral from './referral.js';
import type {
  ClaimReferralRewardsParams,
  ReferralResolution,
  ResolveReferralParams,
} from './referral.js';

/**
 * `JVault` — the whole product surface.
 *
 * Three rules hold across every method on this class, and they are the
 * ones an integrator can rely on without reading any further:
 *
 *  1. **Reads answer from the chain.** The JVault directory contributes
 *     names, logos, prices and a reward stream's original start time —
 *     the four things chain state does not contain — and nothing else.
 *     Configure `apiBaseUrl: null` and every method except `getPools`
 *     still works, with those four fields `null`.
 *  2. **Actions never send.** Each returns a `PreparedTransaction`, so
 *     building one costs no wallet prompt and can be done to price an
 *     operation or render a confirmation. `send()` is the only method
 *     that talks to a wallet.
 *  3. **A precondition failure is a typed error, before the prompt.**
 *     Every guard the frozen contracts run that is knowable from state
 *     the SDK already read is re-run locally, so a user is not asked to
 *     sign a transaction that will revert and cost them gas.
 */
export class JVault {
  /** The provider this client reads through. */
  readonly provider: TonProvider;

  /** Referral links, resolution, and the referrer's own claim. */
  readonly referral: ReferralApi;

  readonly #ctx: ClientContext;
  readonly #clock: Clock;

  constructor(options: JVaultOptions) {
    this.#ctx = createContext(options);
    this.provider = this.#ctx.provider;
    // Only `now` is injectable through `JVaultOptions`; delays still use
    // the real timer, which is all the confirmation poll needs.
    this.#clock = {
      now: () => this.#ctx.nowMs(),
      setTimeout: (fn, ms) => systemClock.setTimeout(fn, ms),
    };
    this.referral = {
      referrerWalletOf: referral.referrerWalletOf,
      inviteeWalletOf: referral.inviteeWalletOf,
      resolve: (params = {}) => referral.resolveReferral(this.#ctx, params),
      getAccount: (owner, opts = {}) => referral.getReferrerAccount(this.#ctx, owner, opts),
      claimRewards: (params) => referral.claimReferralRewards(this.#ctx, params),
    };
  }

  /* ── Reads ─────────────────────────────────────────────────── */

  /**
   * The staking pools JVault publishes.
   *
   * The ONE call that needs the directory: which pools exist is not
   * derivable from the chain without walking the factory's history. In
   * chain-only mode it throws a `ValidationError` naming `apiBaseUrl`;
   * an integration that already knows its pool addresses never calls it.
   *
   * Every amount here is an indexer snapshot. Read the pool with
   * {@link getPool} before quoting anything.
   */
  async getPools(query: PoolsQuery = {}, options: ReadOptions = {}): Promise<PoolSummary[]> {
    return reads.getPools(this.#ctx, query, options);
  }

  /**
   * One pool's full state: chain truth, with the directory's metadata
   * layered on where the chain has none.
   *
   * Every inherited field is chain state and is safe to compute money
   * with; `listing` and `indicative` are `null` in chain-only mode.
   */
  async getPool(address: string, options: GetPoolOptions = {}): Promise<PoolView> {
    return reads.getPool(this.#ctx, address, options);
  }

  /** A pool's lock periods, straight off the chain. One round trip. */
  async getLockPeriods(pool: string, options: ReadOptions = {}): Promise<LockPeriod[]> {
    return reads.getLockPeriods(this.#ctx, pool, options);
  }

  /**
   * Every position a staker holds in one pool — one entry per lock
   * period that has on-chain state. Periods the staker has never staked
   * in are OMITTED, not returned as zeroed placeholders.
   *
   * Costs `1 + 1 + K` round trips for a K-period staker, whatever N is:
   * one pool read, one batched account probe over the offline-derived
   * StakeWallet addresses, and one read per wallet that actually exists.
   *
   * `pendingRewards[].jetton` is filled only from what a previous
   * {@link getPool} already resolved — labelling a reward token costs a
   * round trip per token, and a position read does not pay for display.
   */
  async getPositions(pool: string, owner: string, options: ReadOptions = {}): Promise<Position[]> {
    return reads.getPositions(this.#ctx, pool, owner, options);
  }

  /**
   * One position, or `null` when the staker has none at this lock
   * period.
   *
   * `null` and a throw are never interchangeable: `null` is "no
   * StakeWallet deployed", which is the normal state for almost every
   * (pool, period, staker) triple, and anything else propagates.
   */
  async getPosition(
    pool: string,
    owner: string,
    lockPeriodDays: number,
    options: ReadOptions = {},
  ): Promise<Position | null> {
    return reads.getPosition(this.#ctx, pool, owner, lockPeriodDays, options);
  }

  /** Jetton metadata by MINTER address. Memoized, with a TTL. */
  async getJetton(master: string, options: ReadOptions = {}): Promise<JettonRef> {
    return reads.getJetton(this.#ctx, master, options);
  }

  /** A holder's jetton balance in base units. `0n` when they hold none. */
  async getJettonBalance(
    master: string,
    owner: string,
    options: ReadOptions = {},
  ): Promise<bigint> {
    return reads.getJettonBalance(this.#ctx, master, owner, options);
  }

  /** A wallet's Gram balance, in nanoton. */
  async getTonBalance(owner: string, options: ReadOptions = {}): Promise<bigint> {
    return reads.getTonBalance(this.#ctx, owner, options);
  }

  /* ── Staker actions ────────────────────────────────────────── */

  /** Stake jettons into one lock period. Returns the transaction; sends nothing. */
  async stake(params: StakeParams): Promise<PreparedTransaction<TxSummaryOf<'stake'>>> {
    return actions.stake(this.#ctx, params);
  }

  /** Queue jettons for withdrawal one `lock_period` from now. */
  async requestUnstake(
    params: UnstakeParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'unstake-request'>>> {
    return actions.requestUnstake(this.#ctx, params);
  }

  /**
   * Withdraw jettons whose lock has elapsed — no commission, no fee.
   * Refuses anything past `Position.matured`; see the note on the
   * implementation for why that is not the contract's own ceiling.
   */
  async withdrawUnstaked(
    params: UnstakeParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'withdraw'>>> {
    return actions.withdrawUnstaked(this.#ctx, params);
  }

  /**
   * Unstake now, paying the pool's commission on the un-matured part
   * plus its flat Gram fee.
   */
  async unstakeInstantly(
    params: UnstakeParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'instant-unstake'>>> {
    return actions.unstakeInstantly(this.#ctx, params);
  }

  /** Return queued jettons to the earning balance. */
  async cancelUnstakeRequests(
    params: CancelUnstakeParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'cancel-unstake'>>> {
    return actions.cancelUnstakeRequests(this.#ctx, params);
  }

  /**
   * Claim staking rewards. `jettons` are reward jetton MASTERS; omit
   * them to claim every token with a pending amount right now.
   *
   * The SDK translates each master into the pool's own jetton wallet,
   * which is what the claim dict must carry — passing masters straight
   * through builds a claim that matches nothing, sends zero and still
   * spends the gas.
   */
  async claimRewards(
    params: ClaimRewardsParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'claim-rewards'>>> {
    return actions.claimRewards(this.#ctx, params);
  }

  /* ── Pool-owner actions ────────────────────────────────────── */

  /** Register reward tokens the pool will accept. Irreversible on chain. */
  async registerRewardJettons(
    params: RegisterRewardJettonsParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'register-reward-jettons'>>> {
    return actions.registerRewardJettons(this.#ctx, params);
  }

  /** Fund a linear reward stream between two instants. */
  async addRewards(
    params: AddRewardsParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'add-rewards'>>> {
    return actions.addRewards(this.#ctx, params);
  }

  /** Withdraw the commissions the pool has accrued. */
  async claimCommissions(
    params: ClaimCommissionsParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'claim-commissions'>>> {
    return actions.claimCommissions(this.#ctx, params);
  }

  /* ── Pool creation ─────────────────────────────────────────── */

  /**
   * Create a staking pool: a fee transfer to the PoolFactory carrying
   * the whole configuration as its payload.
   *
   * **One transaction.** The pool inits itself from inside the deploy —
   * its uninited code asks the staked jetton's master for its own wallet
   * over TEP-89 and the master's reply flips `init?`. For any jetton
   * with standard discovery there is nothing else to send;
   * {@link setPoolLockWallet} is a recovery path, not a second step.
   * Confirm with `(await jvault.getPool(address)).inited`.
   *
   * **`imageUrl` is permanent.** The pool's logo lives in on-chain NFT
   * content that no op rewrites. Pass any `https://` URL you control —
   * jvault.xyz mirrors it onto its own media host rather than hotlinking
   * — or omit it to use JVault's canonical media path, which is what the
   * site's own logo upload writes to.
   */
  async deployPool(
    params: DeployPoolParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'deploy-pool'>>> {
    return actions.deployPool(this.#ctx, params);
  }

  /**
   * Repair a deploy whose TEP-89 handshake did not complete: hand the
   * pool its own jetton wallet for the staked token.
   *
   * Only needed when `getPool(address).inited` is still `false` after
   * the deploy confirmed. Accepted once, and only from the creator — on
   * an already-inited pool the contract throws `ALREADY_INITED` (59), so
   * this action reads the pool and refuses rather than letting it.
   */
  async setPoolLockWallet(
    params: SetLockWalletParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'set-lock-wallet'>>> {
    return actions.setPoolLockWallet(this.#ctx, params);
  }

  /** The PoolFactory's own state: creation fee, next pool id, commission floor. */
  async getFactory(
    factory: string = MAINNET_POOL_FACTORY,
    options: ReadOptions = {},
  ): Promise<FactoryStorage> {
    return readFactoryStorage(this.#ctx.provider, factory, requestOptions(options));
  }

  /* ── Broadcast ─────────────────────────────────────────────── */

  /**
   * Sign and broadcast, with this client's provider doing the two jobs a
   * bare `Sender` cannot do on its own.
   *
   * **Preflight.** TON Connect represents network fees nowhere, so a
   * wallet holding exactly the attached value still cannot pay. The
   * client checks the sender's Gram balance against the messages plus a
   * fee buffer and raises `InsufficientTonError` BEFORE the prompt. It
   * fails open — an unreadable balance is never a reason a valid
   * transaction cannot be sent.
   *
   * **Confirmation.** A returned BOC means "signed", not "worked". When
   * the sender has no provider of its own it reports
   * `{ status: 'unknown' }`; this method rebinds `confirm()` to the
   * client's provider so `await result.confirm()` actually polls. A
   * transaction that was included and REVERTED rejects with
   * `TransactionAbortedError` — the only outcome that cost the user gas
   * is the only one that is an error.
   *
   * Pass an array to sign several transactions in sequence; each gets
   * its own prompt and its own result, in order.
   */
  async send(
    sender: Sender,
    transaction: PreparedTransaction,
    options?: JVaultSendOptions,
  ): Promise<SendResult>;
  async send(
    sender: Sender,
    transactions: readonly PreparedTransaction[],
    options?: JVaultSendOptions,
  ): Promise<SendResult[]>;
  async send(
    sender: Sender,
    input: PreparedTransaction | readonly PreparedTransaction[],
    options: JVaultSendOptions = {},
  ): Promise<SendResult | SendResult[]> {
    if (!Array.isArray(input)) {
      return this.#sendOne(sender, input as PreparedTransaction, options);
    }
    const results: SendResult[] = [];
    // Sequential on purpose: a wallet shows one prompt at a time, and a
    // second request issued before the user answers the first is either
    // dropped or races the modal.
    for (const transaction of input as readonly PreparedTransaction[]) {
      results.push(await this.#sendOne(sender, transaction, options));
    }
    return results;
  }

  async #sendOne(
    sender: Sender,
    transaction: PreparedTransaction,
    options: JVaultSendOptions,
  ): Promise<SendResult> {
    await this.#preflight(sender, transaction, options);

    // Declared with the wider type rather than inlined: `Sender.send`
    // takes a plain `SendOptions`, and an object LITERAL carrying
    // `preflight` would be rejected as an excess property even though
    // passing it is the whole point.
    const senderOptions: SendOptions & { preflight: PreflightMode } = {
      ...(options.validForSeconds === undefined
        ? {}
        : { validForSeconds: options.validForSeconds }),
      ...(options.waitForConfirmation === undefined
        ? {}
        : { waitForConfirmation: options.waitForConfirmation }),
      ...(options.confirmationTimeoutMs === undefined
        ? {}
        : { confirmationTimeoutMs: options.confirmationTimeoutMs }),
      ...(options.confirmationPollMs === undefined
        ? {}
        : { confirmationPollMs: options.confirmationPollMs }),
      ...(options.signal ? { signal: options.signal } : {}),
      // The balance check already ran above, against this client's
      // provider. A sender that understands this key skips a duplicate
      // round trip; one that does not simply ignores it.
      preflight: 'off',
    };
    const result = await sender.send(transaction, senderOptions);

    // The sender had a provider and already learned the outcome; there
    // is nothing left to bind.
    if (result.confirmation && result.confirmation.status !== 'unknown') return result;

    const confirmable = createConfirmable(this.#ctx.provider, result.messageHash, {
      clock: this.#clock,
      ...(options.confirmationTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.confirmationTimeoutMs }),
      ...(options.confirmationPollMs === undefined
        ? {}
        : { pollMs: options.confirmationPollMs }),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const rebound: SendResult = {
      ...result,
      confirm: (confirmOptions) => confirmable.confirm(confirmOptions),
      get confirmation(): ConfirmationResult | undefined {
        return confirmable.confirmation;
      },
    };

    if (options.waitForConfirmation !== false) await rebound.confirm();
    return rebound;
  }

  async #preflight(
    sender: Sender,
    transaction: PreparedTransaction,
    options: JVaultSendOptions,
  ): Promise<void> {
    const mode = options.preflight ?? 'throw';
    if (mode === 'off') return;
    const address = sender.address;
    if (!address) return;

    // Recomputed from the messages rather than trusting
    // `totalValueNano`, which a hand-built transaction can get wrong —
    // and this is the number a user's balance is checked against.
    const requiredNano =
      transaction.messages.reduce((sum, message) => sum + message.valueNano, 0n) + FEE_BUFFER_NANO;

    let balanceNano: bigint;
    try {
      ({ balanceNano } = await this.#ctx.provider.getAccountState(
        address,
        options.signal ? { signal: options.signal } : undefined,
      ));
    } catch (error) {
      // Fail open. A preflight exists to give a better error than the
      // wallet's, never to become a new reason a valid transaction
      // cannot be sent.
      if (isAbortError(error)) throw error;
      return;
    }
    if (balanceNano >= requiredNano) return;

    const error = new InsufficientTonError(
      `This transaction needs about ${fromUnits(requiredNano, 9)} GRAM including network fees, ` +
        `but ${address} holds ${fromUnits(balanceNano, 9)} GRAM`,
      { requiredNano, balanceNano },
    );
    if (mode === 'warn') {
      options.onInsufficientTon?.(error);
      return;
    }
    throw error;
  }
}

/** Per-send options. Everything omitted falls back to the sender's own. */
export interface JVaultSendOptions extends SendOptions {
  /**
   * What the Gram balance check does when the wallet is short.
   * `'throw'` (default) raises before the prompt, `'warn'` reports
   * through {@link onInsufficientTon} and prompts anyway, `'off'` skips
   * the check and the round trip it costs.
   */
  preflight?: PreflightMode;
  /** Called instead of throwing when `preflight` is `'warn'`. */
  onInsufficientTon?: (error: InsufficientTonError) => void;
}

/** `jvault.referral` — everything referral-shaped, in one namespace. */
export interface ReferralApi {
  /** A referrer's ReferrerWallet contract address. Pure derivation. */
  referrerWalletOf(owner: string): string;
  /** A staker's InviteeWallet contract address. Pure derivation. */
  inviteeWalletOf(owner: string): string;
  /**
   * Decide whether a code applies to a staker, exactly as jvault.xyz
   * would. At most two round trips, and none when the code is absent or
   * is the staker themselves.
   */
  resolve(params?: ResolveReferralParams): Promise<ReferralResolution>;
  /** A referrer's on-chain account and unclaimed balances. One round trip. */
  getAccount(owner: string, options?: ReadOptions): Promise<ReferrerAccount>;
  /**
   * Claim referral revenue share across pools. One round trip to build —
   * plus one `get_wallet_data` per reward wallet held, and only when the
   * `jettons` filter is used.
   */
  claimRewards(
    params: ClaimReferralRewardsParams,
  ): Promise<PreparedTransaction<TxSummaryOf<'claim-referral'>>>;
}
