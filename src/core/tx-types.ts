/**
 * The transaction vocabulary — types only, no runtime code.
 *
 * These shapes are declared up front so the builder, wallet-adapter and
 * React layers can be written against them independently. Every wallet
 * interface here is duck-typed: a real `TonConnectUI` satisfies
 * `TonConnectLike` structurally, so the SDK never needs a dependency on
 * `@tonconnect/*` and never pins the caller to a version of it.
 */

/**
 * One outgoing internal message.
 *
 * `valueNano` is Gram in nanoton (the `Nano` suffix marks it), while
 * every jetton amount elsewhere is base units whose scale lives on the
 * owning `JettonRef`. The BOC fields are base64 and are produced by
 * `toBocBase64`, i.e. `{ idx: false, crc32: false }`.
 */
export interface TonMessage {
  /** Recipient, canonical friendly-bounceable mainnet form. */
  to: string;
  valueNano: bigint;
  /** Message body. Absent means a plain transfer with no body. */
  payloadBoc?: string;
  /** Only for a message that deploys its recipient. */
  stateInitBoc?: string;
}

/** Discriminator for `TxSummary`. */
export type TxKind = TxSummary['kind'];

/**
 * A human-readable, wallet-agnostic description of what a prepared
 * transaction does. Callers render confirmation UI from this instead of
 * decoding BOCs, and it is echoed back in `SendResult` so a receipt can
 * be shown after the fact.
 *
 * All amounts are base units of the jetton named by the surrounding
 * context; all addresses are canonical friendly form.
 */
export type TxSummary =
  | {
      kind: 'stake';
      poolAddress: string;
      /** Base units of the pool's staked jetton. */
      amount: bigint;
      /** DAYS. The message carries `days * SECONDS_PER_DAY`. */
      lockPeriodDays: number;
      /** The referrer's MAIN wallet, not their ReferrerWallet contract. */
      referrerAddress?: string;
    }
  | {
      kind: 'unstake-request';
      poolAddress: string;
      amount: bigint;
      /** When the request matures, unix seconds. */
      unlockTime: number;
    }
  | {
      /** Withdraw jettons whose lock has already expired. */
      kind: 'withdraw';
      poolAddress: string;
      amount: bigint;
    }
  | {
      /** Unstake before the lock expires, paying the pool's unstake commission. */
      kind: 'instant-unstake';
      poolAddress: string;
      amount: bigint;
      /** Commission the pool keeps, in base units, deducted from `amount`. */
      commission: bigint;
    }
  | {
      kind: 'cancel-unstake';
      poolAddress: string;
      /** Request times being cancelled — the dict keys, unix seconds. */
      requestTimes: number[];
      /** Total returned to the staked balance, base units. */
      amount: bigint;
    }
  | {
      kind: 'claim-rewards';
      poolAddress: string;
      /** The POOL's jetton wallets for the reward tokens being claimed. */
      rewardJettonWallets: string[];
    }
  | {
      kind: 'claim-referral';
      /** The caller's ReferrerWallet contract. */
      referrerWalletAddress: string;
      /** Pools included in the claim dict. */
      poolCount: number;
      /** Pool jetton wallets summed across every pool in the claim. */
      rewardJettonWalletCount: number;
    }
  | {
      /** Owner op: register reward tokens the pool will accept. */
      kind: 'register-reward-jettons';
      poolAddress: string;
      rewardJettonWallets: string[];
    }
  | {
      /** Owner op: fund a linear reward stream. */
      kind: 'add-rewards';
      poolAddress: string;
      rewardJettonMaster: string;
      amount: bigint;
      /** Unix seconds; the stream distributes linearly between the two. */
      startTime: number;
      endTime: number;
    }
  | {
      /** Owner op: withdraw the commissions the pool has accrued. */
      kind: 'claim-commissions';
      poolAddress: string;
    }
  | {
      /** Create a new staking pool. Pays `creationFee` to the factory. */
      kind: 'deploy-pool';
      factoryAddress: string;
      /**
       * Where the pool WILL be, from the factory's own
       * `get_nft_address_by_index(nextPoolId)`. A concurrent deploy that
       * lands first shifts the index, so re-read it after confirmation
       * before using it to address `set_lock_wallet`.
       */
      poolAddress: string;
      poolName: string;
      /** The index the prediction above was made at. */
      poolId: number;
      /** MASTER of the jetton the pool will stake. */
      lockJettonMaster: string;
      /** Fee-jetton base units transferred to the factory. */
      creationFee: bigint;
      /** Lock periods the pool will offer, in DAYS. */
      lockPeriodDays: number[];
      /** `image` written into the pool's immutable NFT content. */
      imageUrl: string;
    }
  | {
      /**
       * RECOVERY: hand a pool its own jetton wallet for the staked token
       * when the deploy's own TEP-89 handshake did not complete. Not
       * part of a normal deploy — see `JVault#setPoolLockWallet`.
       */
      kind: 'set-lock-wallet';
      poolAddress: string;
      /** The POOL'S jetton wallet under the staked jetton's master. */
      lockWalletAddress: string;
    };

/**
 * One member of {@link TxSummary}, selected by its `kind`.
 *
 * `TxSummaryOf<'stake'>` is the stake summary and nothing else, so
 * `summary.referrerAddress` resolves. Actions return
 * `PreparedTransaction<TxSummaryOf<…>>`, which is why reading a
 * kind-specific field off one of them needs no cast and no `if`.
 */
export type TxSummaryOf<K extends TxKind> = Extract<TxSummary, { kind: K }>;

/**
 * A signable transaction. Everything needed to show a confirmation and
 * hand the payload to a wallet — no further chain reads required.
 *
 * `S` is the summary this particular transaction carries. Every action
 * pins it to its own member of {@link TxSummary}, so
 *
 * ```ts
 * const tx = await jvault.stake({ … });
 * tx.summary.referrerAddress;   // string | undefined — compiles
 * ```
 *
 * works without narrowing on `summary.kind` first. It defaults to the
 * whole union, so anything that accepts "some prepared transaction" —
 * `Sender.send`, `JVault.send`, a hand-built one — is written
 * `PreparedTransaction` exactly as before, and every action's return
 * value is still assignable to it.
 */
export interface PreparedTransaction<S extends TxSummary = TxSummary> {
  messages: TonMessage[];
  /** Unix SECONDS after which a wallet must refuse to sign. */
  validUntil: number;
  summary: S;
  /** Sum of `valueNano` over `messages` — the total Gram the send costs. */
  totalValueNano: bigint;
}

/**
 * TON Connect's wire shape. Amounts are decimal strings and BOCs are
 * base64 because that is what the protocol specifies; `PreparedTransaction`
 * is converted into this only at the wallet boundary.
 */
export interface SendTransactionRequest {
  validUntil: number;
  /** TON Connect CHAIN id: '-239' mainnet, '-3' testnet. */
  network?: string;
  /** Sender, when the wallet should verify it matches the active account. */
  from?: string;
  messages: Array<{
    address: string;
    /** nanoton, decimal string. */
    amount: string;
    stateInit?: string;
    payload?: string;
  }>;
}

/** The connected account, as TON Connect reports it. */
export interface TonConnectAccountLike {
  /** Raw `<wc>:<hex>` on every real wallet — never assume friendly form. */
  readonly address: string;
  /** TON Connect CHAIN id: '-239' mainnet, '-3' testnet. */
  readonly chain?: string;
}

/**
 * Enough of TON Connect's `Wallet` to read the connected wallet's feature
 * advertisement, which is where `SendTransaction.maxMessages` lives.
 *
 * `features` is `readonly unknown[]` rather than the real union on
 * purpose: that union gains members with every protocol revision, and
 * naming it here would make a NEWER `@tonconnect/sdk` stop being
 * assignable to this interface. Narrowing happens at the read site
 * (`maxMessagesOf`), which is defensive anyway.
 */
export interface TonConnectWalletLike {
  readonly account?: TonConnectAccountLike;
  readonly device?: { readonly features?: readonly unknown[] };
}

/**
 * The minimum a TON Connect implementation must expose. `TonConnectUI`
 * and the headless `TonConnect` both satisfy this structurally.
 */
export interface TonConnectLike {
  sendTransaction(request: SendTransactionRequest): Promise<{ boc: string }>;
  /** Present on real TON Connect instances; used to detect wrong-network. */
  readonly account?: TonConnectAccountLike | null | undefined;
  /**
   * The connected wallet. Carries `device.features`, the only place a
   * wallet says how many internal messages it will sign at once.
   */
  readonly wallet?: TonConnectWalletLike | null | undefined;
}

/**
 * How the SDK broadcasts. The default adapter wraps a `TonConnectLike`,
 * but a backend signer or a test double implements the same two members.
 */
export interface Sender {
  /** Connected wallet, when known. Lets the SDK build correct excess/response fields. */
  readonly address?: string | undefined;
  send(transaction: PreparedTransaction, options?: SendOptions): Promise<SendResult>;
}

export interface SendOptions {
  /** How long the signed message stays valid, in seconds. */
  validForSeconds?: number;
  /** Poll until the transaction is indexed. Default: true. */
  waitForConfirmation?: boolean;
  confirmationTimeoutMs?: number;
  confirmationPollMs?: number;
  signal?: AbortSignal;
}

export interface ConfirmOptions {
  /** Give up and resolve `{ status: 'sent' }` after this long. */
  timeoutMs?: number;
  /** Gap between polls. */
  pollMs?: number;
  signal?: AbortSignal;
}

/**
 * What polling the indexer for a broadcast message concluded.
 *
 * Three outcomes, and the two non-`confirmed` ones are NOT failures:
 *
 *  - `sent` — the poll window expired before the message was indexed.
 *    A TON transaction almost always lands after this; treating it as a
 *    failure is how a UI tells a user their stake was rejected while it
 *    is still being included.
 *  - `unknown` — nothing was polled, because the provider has no
 *    `findTransactionByInMessage` (it is an optional fast path).
 *
 * The fourth outcome — indexed and aborted on-chain — is a
 * `TransactionAbortedError` throw, never a value, so it cannot be
 * silently ignored.
 */
export type ConfirmationResult =
  | { status: 'confirmed'; txHash: string }
  | { status: 'sent' }
  | { status: 'unknown' };

/** One wallet signing prompt and the external message it produced. */
export interface SendPart {
  /** Base64 BOC the wallet returned: the signed external-in message. */
  boc: string;
  /** `bocHashBase64(boc)` — the message hash indexers key transactions by. */
  messageHash: string;
  /** Internal messages this prompt carried. */
  messageCount: number;
  /** Result of the confirmation poll already performed, if any. */
  confirmation?: ConfirmationResult;
  /**
   * Poll the indexer for this message. Memoized — a settled outcome is
   * returned again with no further round trips.
   */
  confirm(options?: ConfirmOptions): Promise<ConfirmationResult>;
}

/**
 * Outcome of a broadcast. A resolved `SendResult` means the wallet signed
 * and broadcast — it does NOT by itself mean the transaction succeeded
 * on-chain; that is what `confirm()` reports.
 */
export interface SendResult {
  /** Base64 BOC the wallet returned: the signed external-in message. */
  boc: string;
  /** `bocHashBase64(boc)` — the message hash indexers key transactions by. */
  messageHash: string;
  summary: TxSummary;
  /**
   * Outcome of the confirmation poll `send()` ran, when
   * `waitForConfirmation` was left on. Absent means nothing was polled,
   * not that anything failed.
   */
  confirmation?: ConfirmationResult;
  /**
   * Await the transaction independently of `send()`, so a caller that
   * turned `waitForConfirmation` off can still find out how it landed.
   * Memoized, and safe to call after `send()` already confirmed.
   *
   * Rejects with `TransactionAbortedError` when the transaction was
   * included and aborted on-chain — that is the only OUTCOME expressed as
   * a rejection rather than a status. It also rejects with the caller's
   * own abort reason if `options.signal` fires.
   */
  confirm(options?: ConfirmOptions): Promise<ConfirmationResult>;
  /**
   * Every wallet prompt the send needed, in order, for messages that did
   * not fit one signing request. Absent for the ordinary single-prompt
   * case; when present, the fields above mirror the LAST prompt.
   */
  parts?: readonly SendPart[];
}

export interface TxConfirmation {
  /** The wallet transaction's hash, base64. */
  txHash: string;
  /** False when the compute or action phase aborted. */
  success: boolean;
  /** Compute-phase exit code when it failed. See `EXIT_CODES`. */
  exitCode?: number;
}
