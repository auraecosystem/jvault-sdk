/**
 * The SDK's vocabulary: the shapes every layer above `core/` speaks.
 *
 * Pure declarations — importing this module pulls in no runtime code.
 *
 * Three conventions are enforced by the names themselves, because every
 * bug this SDK can ship that costs a user money is one of these three
 * mistakes:
 *
 *  1. **Every amount is a `bigint` in base units.** Never a `number`,
 *     never a decimal string. A field denominated in Gram (TON) ends in
 *     `Nano`; a field denominated in a jetton carries no suffix and its
 *     `decimals` lives on the owning {@link JettonRef}. If a field has
 *     no `Nano` suffix and no reachable `JettonRef`, that is a bug in
 *     this file.
 *  2. **Every address is a `string`.** Inputs accept any parseable form;
 *     everything produced here is canonical friendly-bounceable url-safe
 *     mainnet (`EQ…`). Compare with `addrKey()` from `core/address.ts`,
 *     never with `===` against a raw-form string.
 *  3. **Lock periods are DAYS in the public API and SECONDS on-chain.**
 *     {@link LockPeriod} carries both so no call site has to remember
 *     which one it is holding.
 *
 * Contract source root for the citations below — the public staking-v2
 * repository, <https://github.com/JVault-app/staking-v2>:
 *   src/contracts/
 */

/* ============================================================
 * Jettons
 * ============================================================ */

/**
 * A jetton, identified by its MINTER (master) address.
 *
 * `decimals` is the scale for every `bigint` amount that refers to this
 * jetton. It is required and never defaulted: guessing 9 turns a 6-decimal
 * stablecoin amount into a 1000x display error.
 *
 * The optional fields are display metadata sourced from the JVault API or
 * TEP-64 content. They are absent in chain-only mode; a UI must degrade
 * rather than assume them.
 */
export interface JettonRef {
  /** Jetton minter (master) address. NOT a jetton wallet. */
  address: string;
  decimals: number;
  symbol?: string;
  name?: string;
  image?: string;
}

/* ============================================================
 * Pools
 * ============================================================ */

/**
 * One entry of the pool's `lock_periods` dict.
 * Layout: staking_pool/storage.fc:18 —
 *   lock_period (uint32, SECONDS) -> cur_tvl (Coins), tvl_limit (Coins),
 *   reward_multiplier (uint16), deposit_commission (uint16),
 *   unstake_commission (uint16), minter_address (MsgAddressStd)
 */
export interface LockPeriod {
  /** What the SDK's public API speaks. `seconds / 86400`. */
  days: number;
  /** What the chain speaks: the dict key and the stake forward-payload field. */
  seconds: number;

  /** Jettons currently staked in THIS period (unweighted). Base units. */
  curTvl: bigint;
  /**
   * Hard cap for this period. A stake is rejected when
   * `curTvl + credited > tvlLimit` (staking_pool/main.fc:76-77).
   * Base units.
   *
   * **`2**120-1` means UNLIMITED** — the contract has no way to spell
   * "no cap", so it stores the largest value `store_coins` can hold.
   * Test it with `isUnlimited()` before showing it or dividing by it;
   * `maxAcceptableDeposit()` already reports `null` for that case, and
   * so does the directory's {@link LockPeriodInfo.tvlLimit}. It is kept
   * raw HERE because this field mirrors chain storage and the guards
   * above compare against it numerically.
   */
  tvlLimit: bigint;

  /**
   * Raw uint16 weight, denominator 1000 (`REWARD_MULTIPLIER_DIVIDER`,
   * imports/constants.fc:149). 1000 = 1.0x, 2500 = 2.5x.
   *
   * This is the value every reward computation must use — see
   * `math/rewards.ts`. It also scales the period's contribution to the
   * pool's `tvlWithMultipliers` (staking_pool/main.fc:351-355).
   */
  rewardMultiplierPerMille: number;
  /**
   * DISPLAY ONLY. `rewardMultiplierPerMille / 1000` as a float.
   * Never multiply a money amount by this — see `projectPendingReward`
   * in `math/rewards.ts` and the divergence it documents.
   */
  rewardMultiplier: number;

  /**
   * Taken off the transfer on the way in, basis points (denominator
   * 10000, `COMMISSION_DIVIDER`, imports/constants.fc:147).
   * staking_pool/main.fc:72.
   */
  depositCommissionBps: number;
  /**
   * Charged on the un-matured portion of an instant unstake, basis points.
   * stake_wallet/main.fc:240.
   */
  unstakeCommissionBps: number;

  /**
   * The TEP-64 "minter" this period's StakeWallets report for
   * TEP-74 compatibility, and a component of the StakeWallet state-init
   * (staking_pool/get_methods.fc:39). Not the staked jetton's master.
   */
  minterAddress: string;
}

/**
 * A live reward stream: one reward jetton and every reward deposit funding
 * it. One entry of the pool's `reward_jettons` dict
 * (staking_pool/storage.fc:14).
 */
export interface RewardStream {
  /**
   * The dict key — **the POOL'S OWN jetton wallet for this reward token**,
   * never the jetton master (staking_pool/main.fc:106 keys the dict by the
   * jetton-transfer `sender_address`, which is the pool's wallet).
   *
   * Using a master address here silently claims zero and burns the gas:
   * `send_rewards` looks the key up and skips a miss (functions.fc:103-104).
   *
   * It is also the ONLY field that joins on-chain reward data to the JVault
   * API's data, which is keyed by minter — resolve wallet -> minter via the
   * wallet's TEP-74 `get_wallet_data` (that mapping is immutable) and keep
   * both sides of the join explicit.
   */
  poolJettonWallet: string;
  /** Resolved from {@link poolJettonWallet}. `null` when unresolved. */
  jetton: JettonRef | null;

  /**
   * The pool's cumulative per-unit-of-weighted-TVL accumulator, scaled by
   * `DISTRIBUTED_REWARDS_DIVIDER` (10^38). uint256 on-chain.
   *
   * This is the PERSISTED value: it only ever includes windows the
   * contract has already swept. Live windows are projected on read —
   * `projectStreamDistributed` in `math/rewards.ts`.
   */
  distributedRewards: bigint;

  /** The stream's reward deposits, in dict (creation-index) order. */
  deposits: RewardDeposit[];

  /**
   * The stream's TRUE first start time (unix seconds), from the JVault API.
   * `null` when unavailable — it is NOT recoverable from the chain, because
   * the contract overwrites the on-chain start (see
   * {@link RewardDeposit.cursorTime}). Display and APR-window logic only.
   */
  originalStartTime: number | null;
}

/**
 * One funded window inside a {@link RewardStream}. Inner dict value of
 * `reward_jettons` (staking_pool/storage.fc:14, written at
 * staking_pool/main.fc:123).
 */
export interface RewardDeposit {
  /** uint32 inner-dict key; monotonically assigned (staking_pool/main.fc:121-122). */
  index: number;

  /**
   * Reward base units emitted per DAY. `distribution_speed` on-chain,
   * derived at funding time as
   * `muldiv(rewards_to_add, 86400, end_time - start_time)`
   * (staking_pool/main.fc:117). Divide by `DISTRIBUTION_SPEED_DIVIDER`
   * for a per-second rate — and only ever with `muldiv`.
   */
  distributionSpeedPerDay: bigint;

  /**
   * Unix seconds. The `start_time` slot on-chain — but it is NOT the
   * stream's start.
   *
   * The contract REWRITES this slot to `now()` on every reward pass over
   * a still-running deposit (staking_pool/functions.fc:63-73: the
   * `else` branch re-stores the deposit with `time_now` in the
   * `start_time` position). It is therefore a moving accrual cursor:
   * "everything before this instant is already folded into
   * {@link RewardStream.distributedRewards}".
   *
   * Named `cursorTime` so no caller can mistake it for a start date.
   * The real start is {@link RewardStream.originalStartTime}.
   */
  cursorTime: number;

  /** Unix seconds. Fixed at funding time and never rewritten. */
  endTime: number;
}

/**
 * A staking pool's full on-chain state.
 * Mirrors `staking_pool/get_methods.fc::get_storage_data` (19-tuple).
 */
export interface Pool {
  address: string;
  /** uint32, unique per PoolFactory. Slot 1. */
  poolId: number;
  /**
   * Slot 0 (`init?`). `false` means the pool never received its
   * `TAKE_WALLET_ADDRESS` callback; every stake reverts with
   * `exc::NOT_INITED` = 60 (staking_pool/main.fc:49).
   */
  inited: boolean;
  /** Slot 2 — receives JVault's commissions. */
  adminAddress: string;
  /** Slot 3 — the pool owner; the only sender the owner ops accept. */
  creatorAddress: string;
  /** Slot 5 — the POOL'S OWN jetton wallet for the staked jetton. */
  lockWalletAddress: string;

  /** Resolved from {@link lockWalletAddress}; owns `decimals` for every jetton amount below. */
  stakedJetton: JettonRef;

  /** Slot 6. Total staked, unweighted. Base units. */
  tvl: bigint;
  /**
   * Slot 7. The denominator of every reward computation
   * (staking_pool/functions.fc:2-7). Base units.
   *
   * **Not simply `Σ(period.curTvl * multiplier / 1000)`.** The pool
   * maintains this slot as a running total from TWO sources: staker
   * balance changes weighted by their period's multiplier
   * (staking_pool/main.fc:351-356) and referrer invitee-weight changes
   * (:299). Deriving it from `lockPeriods` will not reproduce it — read
   * it, do not compute it.
   */
  tvlWithMultipliers: bigint;
  /** Slot 8. Checked against the RAW transfer, before commission (staking_pool/main.fc:73). Base units. */
  minDeposit: bigint;
  /**
   * Slot 9. Checked against the CREDITED amount, after commission
   * (staking_pool/main.fc:74). Base units.
   *
   * **`2**120-1` means UNLIMITED**, same sentinel and same rule as
   * {@link LockPeriod.tvlLimit}: raw here because it mirrors storage,
   * `null` in anything derived for display —
   * {@link PoolSummary.maxDeposit} and `maxAcceptableDeposit()`. Guard
   * it with `isUnlimited()` before rendering.
   */
  maxDeposit: bigint;

  /**
   * Slot 15 — **nanoGram (TON), not jetton base units.** The flat fee the
   * pool forwards to the admin on a commissioned instant unstake
   * (staking_pool/main.fc:363). It is the one amount in this interface
   * denominated in the coin rather than the staked jetton, which is why
   * it and only it carries the `Nano` suffix.
   */
  unstakeFeeNano: bigint;

  /** Slot 16. Deposit + unstake commissions awaiting `CLAIM_COMMISSIONS`. Base units. */
  collectedCommissions: bigint;
  /**
   * Slot 17. JVault's cut of every reward deposit, basis points
   * (`rewards_to_add = muldiv(sent, 10000, 10000 + this)`,
   * staking_pool/main.fc:111).
   */
  rewardsCommissionBps: number;
  /** Slot 18. Pool code version. */
  version: number;

  /** Slot 13, decoded. Ascending by {@link LockPeriod.seconds}. */
  lockPeriods: LockPeriod[];
  /** Slot 10, decoded. */
  rewardStreams: RewardStream[];

  /**
   * Slot 14 is non-empty: only whitelisted addresses may stake, and
   * `get_stake_wallet_address` returns `addr_none` for everyone else
   * (staking_pool/get_methods.fc:25-30).
   */
  whitelistEnabled: boolean;
}

/* ============================================================
 * The JVault directory (public API v1)
 * ============================================================
 *
 * There are exactly two things a third party cannot read off the chain:
 * WHICH POOLS EXIST, and a reward stream's ORIGINAL start time — the
 * contract overwrites its own copy of the latter on every reward sweep
 * (staking_pool/functions.fc:63-73). The types below are the decoded form
 * of the two endpoints that publish them.
 *
 * Everything else these types carry is convenience. Every money field in
 * here is superseded by the chain in `reconcile.ts`: the directory is an
 * indexer snapshot, and an indexer is always some seconds behind.
 *
 * Wire conventions they inherit from the documented v1 contract:
 * amounts are base units, `null` means UNKNOWN — never zero — commissions
 * are integer basis points, multipliers integer x1000, times unix seconds,
 * addresses canonical friendly, and **a float appears only inside an
 * `indicative` block**.
 */

/**
 * A jetton as the directory knows it.
 *
 * Distinct from {@link JettonRef} in one load-bearing way: every metadata
 * field, `decimals` included, may be `null`. The API refuses to guess an
 * exponent for a token its metadata cache could not resolve — it sends
 * `null` rather than a guess — and so does the
 * SDK — a defaulted `9` misprices a 6-decimal stablecoin by 1000x. A
 * consumer that needs a guaranteed `decimals` reads it off the chain.
 */
export interface JettonInfo {
  /** Jetton MINTER (master) address. Never a jetton wallet. */
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  image: string | null;
}

/** A reward jetton, carrying the one field that joins it to chain state. */
export interface RewardJettonInfo extends JettonInfo {
  /**
   * The pool's OWN jetton wallet for this reward token — the on-chain
   * `reward_jettons` dict key ({@link RewardStream.poolJettonWallet}) and
   * therefore the only safe join between this object and chain data.
   *
   * `null` when the backend could not invert wallet -> minter
   * unambiguously. A `null` here is a refusal to
   * guess, not a missing value: matching on {@link JettonInfo.address}
   * instead is exactly the ambiguous case, so it may carry metadata but
   * must never carry timings.
   */
  poolWallet: string | null;
}

/** One entry of a pool's `reward_jettons` array. */
export interface PoolRewardJetton extends RewardJettonInfo {
  /**
   * Reward deposits distributing right now. Counted on the CURSOR, as
   * `cursor <= now < end` — see the boundary note on
   * {@link RewardStreamStatus}, which this shares.
   */
  activeStreams: number;
  /** Deposits not yet over (`end > now`) — active plus scheduled. */
  liveStreams: number;
  /** Base units per day across the ACTIVE deposits only. */
  dailyDistribution: bigint;
}

/** One entry of a pool's `lock_periods` array. */
export interface LockPeriodInfo {
  /** The on-chain dict key. */
  seconds: number;
  /** `seconds / 86400`. Fractional for a period that is not whole days. */
  days: number;
  /** Raw uint16 weight, denominator 1000. 1000 = 1.0x. */
  rewardMultiplierPerMille: number;
  depositCommissionBps: number;
  /** Charged on the un-matured portion of an instant unstake. */
  instantUnstakeCommissionBps: number;
  /** The TEP-64 minter this period's StakeWallets report. */
  stJettonMinter: string;
  /** Staked in this period, unweighted. Base units. */
  tvl: bigint;
  /**
   * Hard cap. **`null` means UNLIMITED** — the chain's `2**120-1`
   * sentinel, which the API refuses to publish as a 37-digit integer
   * because a client would compute nonsense capacity from it. Never `0n`.
   * {@link LockPeriod.tvlLimit} keeps the raw sentinel because it mirrors
   * storage; `isUnlimited()` bridges the two.
   */
  tvlLimit: bigint | null;
  /** `tvlLimit - tvl`, floored at zero. `null` in lockstep with {@link tvlLimit}. */
  tvlAvailable: bigint | null;
}

/**
 * Everything in here is an ESTIMATE produced by JVault's indexer: prices,
 * conversions and a forward-looking APR, refreshed on a schedule and
 * therefore always somewhat stale. It is the only place in the SDK where
 * a money-adjacent number is a float.
 *
 * **Never let a value from this object decide an amount, a limit or a
 * transaction.** Money decisions use {@link Pool} (chain state) and
 * `math/`. This exists so a UI can render a number, and for nothing else.
 *
 * The whole object is `null` when the staked jetton has no usable price —
 * every figure in it is denominated through that one price.
 */
export interface PoolIndicative {
  /** Unix seconds. The OLDER of the chain-read and price clocks. */
  asOf: number;
  /** Unix seconds the price cache was last refreshed. */
  pricesAsOf: number;
  /** Gram per ONE WHOLE staked token. */
  stakedJettonPriceTon: number;
  /** `null` when the Gram/USD rate is unknown — never a stale default. */
  tonPriceUsd: number | null;
  tvlTon: number;
  tvlUsd: number | null;
  /**
   * {@link tvlTon}, capped at scraped DEX liquidity for the staked jetton.
   * This is JVault's own anti-inflation display measure for its pool
   * listing — not a property of the pool itself, and not derivable from
   * chain state — so it exists only here, alongside the uncapped figure.
   *
   * Always present whenever `indicative` itself is non-null. A small,
   * name-based set of pools is exempt from the cap and always has this
   * equal to {@link tvlTon} exactly: any pool named `STORM`, or whose name
   * contains `-SLP`.
   */
  tvlTonCapped: number;
  /**
   * {@link tvlTonCapped} converted at {@link tonPriceUsd}. `null` exactly
   * when {@link tonPriceUsd} is — same rule as {@link tvlUsd} deriving from
   * {@link tvlTon}.
   */
  tvlUsdCapped: number | null;
  /** Gram per day across all active reward streams. */
  dailyDistributionTon: number;
  /**
   * Estimated APR for a **1.0x** lock period, in basis points
   * (`1250` = 12.5%). `null` when nothing is staked — a pool with rewards
   * and no stakers has an UNDEFINED APR, not a zero one.
   */
  baseAprBps: number | null;
  /**
   * {@link baseAprBps} weighted per lock period, **keyed by the period's
   * SECONDS** — `LockPeriod.seconds` / `LockPeriodInfo.seconds`, not
   * `.days`. `null` whenever {@link baseAprBps} is.
   *
   * The unit is in the name because it is the exception: everywhere else
   * in this SDK a lock period is DAYS, so `map.get(period.days)` reads
   * like the obvious call and would return `undefined` on every pool.
   * The key comes straight off the wire, where the backend uses the
   * on-chain dict key (`apr_bp_by_lock_period`, keyed by `lock_period`),
   * and days would be a lossy key anyway — the chain permits any uint32,
   * so a sub-day period has no exact day representation.
   */
  aprBpsByLockPeriodSeconds: Map<number, number> | null;
}

/**
 * A pool as the JVault directory publishes it — one entry of
 * `GET /staking/pools`.
 *
 * Enough to render a card, search, sort and decide which pool to open.
 * NOT enough to stake: every amount here is an indexer snapshot. Read the
 * pool on-chain and merge with `mergePool()` before quoting a deposit.
 */
export interface PoolSummary {
  address: string;
  name: string;
  poolId: number;
  factoryAddress: string;
  /** Canonical jvault.xyz page for this pool. */
  url: string;
  /** Pool logo. `null` when none was uploaded. */
  image: string | null;
  creatorAddress: string;
  contractVersion: number;
  /** `false` -> the pool never got its `TAKE_WALLET_ADDRESS` callback and every stake reverts. */
  isInited: boolean;
  /** Listed in JVault's own directory. Unlisted pools are real but unpromoted. */
  isListed: boolean;
  isFeatured: boolean;
  hasActiveRewards: boolean;
  hasWhitelist: boolean;
  /** Unix seconds of the indexer's last chain read for this pool. */
  chainStateAsOf: number | null;
  stakedJetton: JettonInfo;
  minDeposit: bigint;
  /**
   * **`null` means UNLIMITED** (the `2**120-1` sentinel). Never `0n`.
   * {@link Pool.maxDeposit} keeps the sentinel because it mirrors
   * storage; `isUnlimited()` bridges the two.
   */
  maxDeposit: bigint | null;
  tvl: bigint;
  /** `Σ(period.tvl * multiplier / 1000)` — the reward denominator. */
  tvlWeighted: bigint;
  rewardsCommissionBps: number;
  /** Ascending by {@link LockPeriodInfo.seconds}. */
  lockPeriods: LockPeriodInfo[];
  /** Ascending by minter address. */
  rewardJettons: PoolRewardJetton[];
  /** Estimates only — see {@link PoolIndicative}. `null` when unpriced. */
  indicative: PoolIndicative | null;
}

/**
 * Where a reward deposit sits relative to now, as the directory reports
 * it. Derived from {@link RewardStreamInfo.lastProcessedAt}, the on-chain
 * slot, so it is stated even for the rare row whose original
 * {@link RewardStreamInfo.startTime} is unknown.
 *
 * `end == now` is over, as the sweep decides (functions.fc:66).
 * `cursor == now` reads `active` a second before the contract accrues
 * anything (it uses a strict `<`, functions.fc:64), which is why
 * `activeDistributionSpeed` can report `0n` for a deposit labelled
 * `active`. Use the maths for amounts, this for wording.
 *
 * No `finished` member: a stream that is over is dropped by the API
 * rather than labelled, so this type describes only what a directory row
 * can actually say. On a `getPool` read an expired-but-unswept deposit
 * still shows up — the chain decides existence there — as a stream whose
 * directory timings are null.
 */
export type RewardStreamStatus = 'active' | 'scheduled';

/** Per-stream estimates. Same rules as {@link PoolIndicative}. */
export interface StreamIndicative {
  asOf: number;
  /** Gram per ONE WHOLE reward token. */
  rewardJettonPriceTon: number;
  dailyDistributionTon: number;
  remainingRewardsTon: number;
}

/**
 * One reward distribution — one row of
 * `GET /staking/pools/{address}/reward-streams`, i.e. one entry of the
 * on-chain `rewards_deposits` dict.
 *
 * Every amount here is what **stakers receive**: the contract takes the
 * pool's cut off the transfer before deriving `distribution_speed`
 * (staking_pool/main.fc:111,117), so the creator's gross figure is not
 * observable at all. To recover it, invert with the pool's own
 * `rewardsCommissionBps` — {@link PoolSummary.rewardsCommissionBps} or
 * {@link Pool.rewardsCommissionBps}: `gross = net * (10000 + bps) / 10000`.
 */
export interface RewardStreamInfo {
  /** The on-chain uint32 deposit key. Unique per reward jetton, NOT per pool. */
  id: number;
  rewardJetton: RewardJettonInfo;
  status: RewardStreamStatus;
  /**
   * Unix seconds. ALWAYS the creator's intended start — the value their
   * `ADD_REWARDS` message carried — and never the contract's own copy of
   * it, which is overwritten with `now()` once the stream runs because
   * that slot doubles as the distribution cursor. The raw slot is
   * published separately as {@link lastProcessedAt}.
   *
   * `null` in the rare case where JVault could not establish the original.
   * It is an admission, never an estimate: the value is either the start
   * the creator sent or nothing at all.
   */
  startTime: number | null;
  endTime: number;
  /**
   * The raw on-chain time field, for cross-checking against your own read.
   * Equals the start until the stream begins, then becomes the last time
   * the pool credited rewards.
   */
  lastProcessedAt: number;
  distributionSpeedPerDay: bigint;
  /**
   * Everything this deposit will ever pay, over its whole life.
   *
   * `null` — never a synthesized number — exactly when {@link startTime}
   * is `null`, since the lifetime total is a function of the original
   * start. Derived from {@link lastProcessedAt} instead it would look
   * entirely reasonable and under-report by however long the stream has
   * been running, so it is not derived at all.
   *
   * Even when present it is a FLOOR: `distribution_speed` is itself a
   * truncating `muldiv`, so re-multiplying loses up to
   * `(end - start) / 86400` base units.
   */
  totalRewards: bigint | null;
  /** Still to be paid from now on. Exact — see the note on {@link totalRewards}. */
  remainingRewards: bigint;
  indicative: StreamIndicative | null;
}

/* ============================================================
 * Chain ⊕ directory
 * ============================================================ */

/**
 * How a chain-side reward stream was joined to the directory.
 *
 * - `wallet` — matched on the pool's jetton wallet, the on-chain dict key.
 *   Unambiguous, so directory timings are trusted.
 * - `minter` — the directory published no wallet for this token, which
 *   means its wallet -> minter inversion was AMBIGUOUS. Metadata (which is
 *   a property of the minter) is taken; timings are not.
 * - `none` — no directory row. Chain data only.
 */
export type StreamJoin = 'wallet' | 'minter' | 'none';

/** A {@link RewardDeposit} with the two facts only the directory has. */
export interface RewardDepositDetail extends RewardDeposit {
  /**
   * The creator's intended start, unix seconds. `null` whenever it is not
   * KNOWN — chain-only mode, no directory row, an ambiguous join, or the
   * rare row the directory itself publishes with a null start.
   *
   * Never fall back to {@link RewardDeposit.cursorTime}: that is an
   * accrual cursor and using it as a start date over-reports elapsed
   * progress and under-reports the total.
   */
  originalStartTime: number | null;
  /** `RewardStreamInfo.totalRewards`, and `null` under exactly the same conditions. */
  totalRewards: bigint | null;
}

/** A {@link RewardStream} after the directory has been layered on. */
export interface RewardStreamDetail extends RewardStream {
  deposits: RewardDepositDetail[];
  /**
   * The reward jetton MINTER, even when metadata could not be resolved
   * and {@link RewardStream.jetton} is therefore `null`.
   */
  minterAddress: string | null;
  /** Why {@link RewardStream.originalStartTime} is or is not populated. */
  apiJoin: StreamJoin;
}

/**
 * What the chain cannot tell you about a pool. `null` on a
 * {@link PoolDetail} means chain-only mode — the SDK was configured
 * without an API base URL, or the directory call failed and was degraded.
 */
export interface PoolListing {
  name: string;
  image: string | null;
  url: string;
  isListed: boolean;
  isFeatured: boolean;
  factoryAddress: string;
  /** Unix seconds of the indexer's snapshot the metadata came from. */
  chainStateAsOf: number | null;
}

/**
 * A pool as the SDK presents it: **on-chain truth**, with the directory's
 * metadata layered on top where — and only where — the chain has none.
 *
 * Every inherited {@link Pool} field is chain state and is safe to compute
 * money with. Everything added here is nullable, because all of it comes
 * from an API that a chain-only integration never calls.
 */
export interface PoolDetail extends Pool {
  rewardStreams: RewardStreamDetail[];
  /** `null` in chain-only mode. */
  listing: PoolListing | null;
  /** `null` in chain-only mode, and when the directory has no price. */
  indicative: PoolIndicative | null;
}

/* ============================================================
 * Positions
 * ============================================================ */

/**
 * One pending unstake request. Entry of `storage::unstake_requests`
 * (stake_wallet/storage.fc:8), keyed by the second the request landed.
 *
 * Requests made in the same second are merged into one entry
 * (stake_wallet/main.fc:198-205), so `requestedAt` is unique.
 */
export interface UnstakeRequest {
  /** uint32 dict key: unix seconds of `UNSTAKE_REQUEST`. */
  requestedAt: number;
  /** Jetton base units. */
  amount: bigint;
  /**
   * `requestedAt + LockPeriod.seconds`. Matured once `unlocksAt <= now`
   * — INCLUSIVE, because the contract selects with
   * `udict_get_preveq?(32, now() - lock_period)`
   * (stake_wallet/main.fc:223). See `math/unstake.ts`.
   */
  unlocksAt: number;
}

/** A pending reward for one reward token, projected to a given instant. */
export interface PendingReward {
  /** Joins to {@link RewardStream.poolJettonWallet} — a WALLET, not a master. */
  poolJettonWallet: string;
  /** Resolved from {@link poolJettonWallet}. `null` when unresolved. */
  jetton: JettonRef | null;
  /** Claimable base units at the instant this was projected. */
  amount: bigint;
}

/**
 * A user's stake in ONE lock period of ONE pool — i.e. one StakeWallet.
 * Mirrors `stake_wallet/get_methods.fc::get_storage_data` (15-tuple).
 *
 * A user staking the same pool at two lock periods has two Positions.
 */
export interface Position {
  poolAddress: string;
  ownerAddress: string;
  /**
   * The StakeWallet contract. Derived from its state-init, so it is
   * known even before the wallet exists on-chain — an undeployed wallet
   * is a Position with every amount at `0n`, not a missing address.
   */
  stakeWalletAddress: string;
  /** The period this StakeWallet is bound to. */
  lockPeriod: LockPeriod;

  /**
   * ── THE THREE BALANCES ──────────────────────────────────────────
   *
   * The StakeWallet keeps a staker's jettons in TWO DISJOINT slots, and
   * every field below is one of them, their sum, or a split of one of
   * them. Getting the relationship wrong is the single most common way
   * to render a position:
   *
   *     total  =  staked  +  requested            <- the whole holding
   *                  |           |
   *                  |           +- matured + maturing (a split of it)
   *                  +- available (the SAME number, under its verb)
   *
   * `storage::jetton_balance` — jettons staked and NOT in the unstake
   * queue. **This is not the staker's holding in the pool**; filing an
   * unstake request MOVES the amount out of here and into
   * {@link requested} (stake_wallet/main.fc:194-195), so a staker who
   * queued everything reads `staked: 0n` while still owning it all. Use
   * {@link total} for a balance line. Base units.
   */
  staked: bigint;
  /**
   * `storage::total_requested_jettons` — the whole queue, matured or
   * not. Disjoint from {@link staked}, never a subset of it. Base units.
   */
  requested: bigint;
  /**
   * **The staker's entire holding in this pool at this lock period**:
   * {@link staked} + {@link requested}, i.e. both storage slots.
   *
   * Nothing on chain stores it — the contract only ever keeps the two
   * halves (stake_wallet/storage.fc:5, :10) — so it is computed, and it
   * is the only field here that answers "how much do I have staked".
   * Base units.
   */
  total: bigint;
  /**
   * Queued and past its lock, withdrawable with no commission. A split
   * of {@link requested} together with {@link maturing}, and capped at
   * it. Base units. See `splitUnstakeRequests`.
   */
  matured: bigint;
  /**
   * Queued but still locked. The other half of {@link requested}, summed
   * independently of {@link matured} rather than derived from it. Base
   * units.
   */
  maturing: bigint;
  /**
   * The free balance — how much MORE can be queued, or force-unstaked
   * out of the un-queued balance. Base units.
   *
   * **Numerically identical to {@link staked}, always.** It is
   * `jetton_balance` under the verb that uses it, not a fourth quantity:
   * NOT `staked - requested`, because the two slots are disjoint buckets
   * the contract MOVES amounts between (stake_wallet/main.fc:194-195,
   * :285-286) and subtracting double-counts the queue. The contract's
   * own ceiling agrees — :219 permits `total_requested + jetton_balance`,
   * so the two ADD.
   */
  available: bigint;

  /** The queue itself, ascending by {@link UnstakeRequest.requestedAt}. */
  unstakeRequests: UnstakeRequest[];
  /** Rewards projected to the instant this Position was read. */
  pendingRewards: PendingReward[];

  /**
   * `storage::is_active`. **`false` means every action on this position
   * reverts with `exc::HAS_PENDING_REQUEST` = 56** — claim
   * (stake_wallet/main.fc:165), unstake request (:186), instant unstake
   * (:212), cancel (:268) and transfer (:292) all guard on it.
   *
   * It is cleared while a message to the pool is in flight and restored by
   * the pool's `UPDATE_REWARDS` reply (:117), so the normal remedy is to
   * wait a few seconds, not to retry.
   */
  isActive: boolean;

  /** Copy the StakeWallet holds of its period's unstake commission, basis points. */
  unstakeCommissionBps: number;
  /** Copy the StakeWallet holds of the pool's unstake fee. **nanoGram**, not jetton units. */
  unstakeFeeNano: bigint;
}

/* ============================================================
 * Referrals
 * ============================================================ */

/**
 * A resolved `?ref=` parameter, ready to ride in a stake forward payload.
 *
 * The payload stores the referrer's MAIN wallet, not their ReferrerWallet
 * (staking_pool/main.fc:56-60 -> `deploy_invitee_wallet`); the contract
 * derives the rest. An undeployed referrer must never be written into a
 * stake, hence {@link deployed}.
 */
export interface ReferralContext {
  /** The referrer's main wallet — what goes on the wire. */
  referrerMainWallet: string;
  /** Derived ReferrerWallet contract address. Informational. */
  referrerWalletAddress: string;
  /** `false` -> drop the referrer; do not put it in the payload. */
  deployed: boolean;
}

/** Per-pool referral accounting. Value of `storage::pools_dict` (referrer_wallet/storage.fc:4). */
export interface ReferrerPoolShare {
  /** uint32 dict key. Matches {@link Pool.poolId}. */
  poolId: number;
  /** `null` until the caller joins the id to a pool address. */
  poolAddress: string | null;
  /**
   * Sum of invitees' multiplier-weighted balances, already scaled by
   * `revenueShareBps` (referrer_wallet/main.fc:59). Feeds the referral
   * reward projection as the `balance` term. Base units of the staked jetton.
   */
  inviteesBalance: bigint;
  /**
   * An update to the pool is in flight; claiming reverts with exit 56
   * (referrer_wallet/main.fc:134).
   *
   * **Not the whole busy test.** The contract reads this bit and
   * {@link pendingChange} as ONE 122-bit signed integer (:133) and throws
   * on any non-zero, and `op::UPGRADE_REFERRER_WALLET` leaves a non-zero
   * `pendingChange` beside a `false` flag (:176-179). Claim-blocking
   * checks must test both — `claimReferralRewards` already does.
   */
  hasPendingRequest: boolean;
  /** Signed int121 balance delta waiting to be applied. Base units. */
  pendingChange: bigint;
  /** Claimable referral rewards for this pool, projected. */
  rewards: PendingReward[];
}

/**
 * A referrer's ReferrerWallet contract.
 * Mirrors `referrer_wallet/get_methods.fc::get_storage_data` (4-tuple).
 */
export interface ReferrerAccount {
  /** The referrer's MAIN wallet — this is also their public ref code. */
  ownerAddress: string;
  /** The ReferrerWallet contract address. */
  walletAddress: string;
  /**
   * `false` when the contract has no code, or has code but no data past
   * the owner address (`init?` in referrer_wallet/storage.fc:11-13, which
   * makes `get_storage_data` return zeros). Either way: nothing to claim
   * and nothing to link to.
   */
  deployed: boolean;
  /**
   * uint16, basis points (`REVENUE_SHARE_DIVIDER` = 10000,
   * imports/constants.fc:148). The share of an invitee's weighted balance
   * that counts toward the referrer.
   */
  revenueShareBps: number;
  pools: ReferrerPoolShare[];
}
