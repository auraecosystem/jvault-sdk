# Changelog

All notable changes to `@jvault/sdk` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Because every export is an on-chain commitment, one extra rule applies on top
of semver: **a change to the bytes that reach a contract is breaking**, whatever
the type signature did. Two gates exist to make such a change visible in review
rather than in a user's wallet — `test/fixtures/staking-v2-golden.json` for the
staker messages, and a deploy-BOC comparison for pool creation.

Both are comparisons against the builders behind the live jvault.xyz web app,
which are not in this repository. The staker one runs here, from the vendored
fixture JVault generates with them. The pool-creation one cannot: it has to
BUILD both payloads, so it runs on JVault's side, against the package published
from here. A release that changes `buildDeployPoolBody` has to clear it there.

## 0.1.3 — 2026-08-03

**Breaking:** `indexedAt` is gone from `PoolSummary` and `PoolListing`. The
backend removed the wire field it decoded (`indexed_at` — unix seconds the
indexer first saw a pool, never the on-chain deploy time despite looking like
one) as deprecated; the live API has already stopped sending it. If you were
reading `pool.indexedAt`, there is no replacement — the fact it named is
gone, not renamed.

`PoolIndicative` gained two fields, published alongside `tvlTon`/`tvlUsd`:
`tvlTonCapped` and `tvlUsdCapped`. They carry `tvlTon` capped at the pool's
scraped DEX liquidity — JVault's own anti-inflation measure for its pool
listing, not a property of the pool itself — with `tvlUsdCapped` derived from
`tvlTonCapped` exactly the way `tvlUsd` derives from `tvlTon` (`null` iff
`tonPriceUsd` is). A small, name-based set of pools is exempt from the cap and
always has `tvlTonCapped === tvlTon`: any pool named `STORM`, or whose name
contains `-SLP`. Both fields are always present whenever `indicative` itself
is non-null — a server that omits either is rejected by the decoder like any
other missing wire field.

`PoolSort` accepts two new values, `tvl_capped` and `-tvl_capped`, ordering by
the capped valuation — parallel to the existing `tvl`/`-tvl`, which order by
the uncapped one.

## 0.1.2 — 2026-08-02

Documentation and comments, plus one error-message string. No export, no
signature, no control flow, no byte on the wire.

**Read this one thing: `ADD_REWARDS` is not creator-gated on chain, and
`messages/owner.ts` said it was.** The check is commented out in the frozen
source (`staking_pool/main.fc:105`); the only sender test in that branch is
`INCORRECT_JETTON` against the pool's registered reward-jetton wallets. Anyone
holding one can open a reward stream on any pool. If you gated a UI on the
contract rather than on your own check, fix that. `ADD_REWARD_JETTONS`
(`main.fc:147`) and `CLAIM_COMMISSIONS` (`:177`) are gated as documented.

Three other comments described the wrong machine:

- `Pool.tvlWithMultipliers` is a running total the pool feeds from staker
  balance changes AND the referrer path (`main.fc:299`), not a sum over
  `lockPeriods`. Read it; deriving it will not reproduce it.
- `partialSendOf` returns a `PartialSend` on a SINGLE-prompt failure too
  (`parts: []`, `remaining` = everything), not `undefined`.
- `useAsync`'s `AbortSignal` does not always reach the transport: a request
  shared with another caller runs without any one caller's signal.

Smaller corrections, each verified against the contract or the code: fourteen
contract citations that named the wrong line; `DepositRejectionReason`'s two
members that no live FunC can throw; `rewardsDepositsCount`, `AsyncState.data`,
`ReadOptions.fresh`, `DEFAULT_RETRY`'s backoff figure, `SendResult.confirm`'s
rejection set, `getPosition`'s `null`, `getRewardStreams`' scope,
`RewardStreamInfo.totalRewards`' inversion field, `rewardsCommissionBps`' floor,
`RewardStreamStatus`' boundary, and the deploy parity gate's silence about the
one input where the SDK and jvault.xyz deliberately disagree (the site truncates
`fraction * 10000`, so 0.29% lands on 28 bp; this package writes 29).

The one runtime change: `requireCreator`'s `ValidationError` no longer claims
"the contract rejects it with exit 50", which is false on the `addRewards` path.
Branch on `error.code` or `instanceof`, never on message text.

Comment prose that served the package's authors rather than its readers has been
cut back to what a reader can act on, and the release checklist moved out of this
file into `RELEASING.md`, which the package does not ship.

## 0.1.1 — 2026-08-02

Documentation and comments only. No export, signature or byte on the wire
changed.

## 0.1.0 — 2026-08-02

First release. `@jvault/sdk` embeds JVault staking-v2 (TON) in any app, with no
backend of the integrator's own. `README.md` is the reference; this is the
inventory of what that first version ships.

### Added

- **`JVault` facade.** Reads (`getPools`, `getPool`, `getLockPeriods`,
  `getPositions`, `getPosition`, `getJetton`, `getJettonBalance`,
  `getTonBalance`, `getFactory`), staker actions (`stake`, `requestUnstake`,
  `withdrawUnstaked`, `unstakeInstantly`, `cancelUnstakeRequests`,
  `claimRewards`), pool-owner actions (`registerRewardJettons`, `addRewards`,
  `claimCommissions`, `deployPool`, `setPoolLockWallet`) and one broadcast
  method (`send`). Every action returns a `PreparedTransaction` and never
  touches a wallet, narrowed to the summary that action produces —
  `PreparedTransaction<TxSummaryOf<'stake'>>` — so `tx.summary.referrerAddress`
  needs no cast, while `PreparedTransaction` without an argument still means
  "any of them" for anything that stores or forwards them.
- **Local precondition checks.** Every contract guard that is knowable from
  state already read is re-run before the wallet prompt, so a user is not asked
  to sign a transaction that will revert and cost them gas. Failures are typed
  (`PreconditionError` and its subclasses), never string-matched.
- **The chain's own units, everywhere.** Amounts are base-unit `bigint`s,
  commissions are basis points, reward weights are per mille — on the way in as
  well as out, so a pool's configuration round-trips from `getPool()` into
  `deployPool()` without a conversion the caller has to get right. Lock periods
  are the one human unit: DAYS, in every signature. `null` is how a caller
  spells "no ceiling" and `2**120-1` is how storage does; `isUnlimited` tells
  them apart.
- **Pool creation with a logo of your own.** `deployPool` is ONE transaction:
  the pool completes its own TEP-89 wallet discovery from inside the deploy
  message, and is live once that confirms. `setPoolLockWallet` is the recovery
  path for a staked jetton whose master has no discovery (or whose reply
  bounced) and refuses a pool that already reports `init?`, rather than letting
  the contract throw `ALREADY_INITED`. `imageUrl` — any absolute `https://` URL
  — becomes the `image` key of the pool NFT's immutable TEP-64 content and of
  every st-jetton minter's (`minterImageUrl` splits the two); omitted, it falls
  back to JVault's canonical `…/staking_v2/images/mainnet_<NAME>.webp` path.
  Because that content can never be edited, a URL that could not render is
  refused rather than made permanent.
- **`jvault.referral`.** `referrerWalletOf`, `inviteeWalletOf`, `resolve` (the
  website's own attribution rules, reproduced, over a referrer address the host
  app supplies), `getAccount` and `claimRewards`.
- **Providers.** `ToncenterProvider` (rate-limited to toncenter's real quotas —
  1 rps anonymous, 9 rps with a key — with retry, request coalescing, batched
  account reads and a cache for immutable derivations), `tonClientProvider` for
  a `@ton/ton` client the app already has, and the `TonProvider` interface for
  anything else. `@ton/ton` is not a dependency.
- **`tonConnectSender`.** Duck-typed against `@tonconnect/ui`,
  `@tonconnect/ui-react` and the headless `@tonconnect/sdk` — no
  `@tonconnect/*` dependency at any version. Batches messages to the wallet's
  advertised `maxMessages`, refreshes `validUntil` at send time, runs a Gram
  balance preflight (TON Connect represents network fees nowhere), polls for
  confirmation, and reports partial progress via `partialSendOf(error)` so a
  retry after a mid-sequence rejection cannot double-send.
- **Public API v1 client** (`JVaultApi`, `jvaultApi`) over
  `GET /api/v1/staking/pools` and
  `GET /api/v1/staking/pools/{address}/reward-streams`, with ETag-conditional
  requests and a 30 s freshness window. `apiBaseUrl: null` selects chain-only
  mode, in which only `getPools` is unavailable.
- **Pure maths**, all integer, all mirroring the contracts' own `muldiv`
  ordering: `quoteStake`, `validateDepositAmount`, `maxAcceptableDeposit`,
  `isUnlimited`, `instantUnstakeQuote`, `splitUnstakeRequests`, `isMatured`,
  `projectPendingReward(s)`, `projectReferralPendingReward`,
  `projectStreamDistributed`, `activeDistributionSpeed`, `estimateAprPercent`.
- **Units and addresses**: `toUnits`, `fromUnits`, `formatAmount`,
  `parseBaseUnits`, `addrKey`, `addrEquals`, `isAddress`, `toFriendly`,
  `floorDiv`, `muldiv`.
- **A `Position` that names the two disjoint storage slots rather than
  conflating them**: `total` (`jetton_balance + total_requested_jettons`, the
  whole holding and the only balance line), `staked` / `available` (the free
  slot — never `staked - requested`, which double-counts the queue), and
  `matured` / `maturing` summed independently of each other. A staker who has
  queued everything reads `staked: 0n` while still owning it all.
- **`lowLevel` namespace** — the `Cell`-returning body builders, the gas table,
  the address derivations, the raw chain reads and the BOC/dict codecs. It is
  the only place `@ton/core` types appear in the public surface, so a caller who
  never writes `lowLevel.` never has to version-match `@ton/core`.
- **One error taxonomy**: fifteen concrete classes — fourteen from
  `@jvault/sdk` plus `UnknownError` from `@jvault/sdk/react` — under the
  abstract `JVaultError` root and the abstract `PreconditionError` intermediate,
  each with a stable serializable `code`, plus the `isJVaultError` guard. Both
  entry points share one copy of it, so `error instanceof WalletError` holds for
  an error that came out of a hook.
- **React bindings** at `@jvault/sdk/react`: `JVaultProvider`, `useJVault`,
  `usePools`, `usePool`, `usePositions`, `usePosition`, `useReferral`,
  `useReferrerAccount`, `useSend`, and the `useAsync` primitive they are built
  on. Bindings only — no hook fetches, decodes or calculates anything of its
  own, so React and non-React consumers cannot disagree about a balance, a quote
  or a gas figure. `react` is an OPTIONAL peer dependency (>= 18) and the core
  entry never imports it.
- **Dual ESM/CJS build** with per-format type declarations, verified by
  `publint` and `attw`; both `.` and `./react` subpaths resolve under node10,
  node16 (CJS and ESM) and bundler. The tarball carries full `*.js.map` source
  maps and no `*.d.ts.map`, which could only have pointed into a `src/` the
  package does not ship.
- **Documentation**: `README.md`, and runnable examples under `examples/`
  (`quickstart.ts`, `positions.ts`, `referral.ts`) that print the decoded
  transaction instead of sending it.

### Verified against

- **Byte parity with production.** `src/messages/golden.test.ts` rebuilds every
  vector in `test/fixtures/staking-v2-golden.json` — generated by the builders
  behind every live stake, unstake and claim on jvault.xyz — and asserts the
  BOCs are identical. A second gate does the same for pool creation, comparing
  `buildDeployPoolBody` against the web app's own deploy builder across the
  default image path, both deposit sentinels, a whitelist, a 6-decimal jetton,
  a fractional TVL cap, a max `query_id` and `set_lock_wallet`. That one has to
  build both payloads, so it runs on JVault's side, against the package
  published from here, rather than in this repository.
- **The real wire, not the docs.** `src/api/contract.test.ts` decodes
  `test/fixtures/api-live-capture.json`, a byte-for-byte capture of the public
  API v1 answering its live production database.
- **The frozen contracts.** Reward projection, the matured/maturing split, the
  deposit guards and their ordering, and the instant-unstake commission split
  are each cited at the call site to a line of the public staking-v2 tree
  (<https://github.com/JVault-app/staking-v2>, `src/contracts/`), and the places
  where JVault's own web app and indexer diverge from the contract are
  documented in the code rather than copied.

### Known limitations

- Mainnet only. `MAINNET_POOL_FACTORY` is the one factory the SDK recognises,
  and `tonConnectSender` pins TON Connect's `-239` network by default.
- `ReferrerAccount.pools[].poolAddress` is always `null`: the ReferrerWallet
  keys its dict by `pool_id`, and turning an id into an address needs the
  directory. Join it yourself from `getPools()`.
- `jvault.referral.getAccount` reports the SETTLED `unclaimed` checkpoint, a
  lower bound on what a claim pays. The exact figure needs each pool's own
  accumulator — one chain read per pool — via `projectReferralPendingReward`.
- Instant unstake is capped at `matured + staked`. The contract permits more by
  cancelling the newest pending requests to cover the gap; that path destroys
  requests the staker is still waiting on and is deliberately not offered.
- `DepositRejectionReason` names three guards the SDK never raises, kept so an
  exhaustive `switch` stays exhaustive. See the README.
