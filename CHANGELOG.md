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

## 0.1.2 — 2026-08-02

Documentation, comments, and one error-message string. No export, no signature,
no control flow and no byte on the wire changed — `src/client/public-surface.test.ts`
and `test/fixtures/staking-v2-golden.json` are both untouched.

The one runtime change is the text of `requireCreator`'s `ValidationError`, which
asserted "the contract rejects it with exit 50" — false on the `addRewards` path
it guards (see below). Messages are not part of this package's contract; branch
on `error.code` or `instanceof`.

An audit of every claim the package makes about itself and about the frozen
contracts, then a second, independent audit of the result. Fourteen distinct
contract citations pointed at the wrong line — five began on a BLANK line, one
on a closing brace — and a number of comments asserted more than the code or the
chain supports. Everything below is a correction to prose that a reader could
have acted on.

The most consequential one: **`ADD_REWARDS` is not creator-gated on chain**, and
`messages/owner.ts` said it was.

### Fixed — contract citations

Each of these now resolves to the line it names, verified against
`src/contracts/` of <https://github.com/JVault-app/staking-v2>:

- The `op::STAKE_JETTONS` gas guard is `staking_pool/main.fc:48`, not `:47` (a
  blank line). Was wrong in `messages/gas.ts` and `client/preconditions.ts`,
  while `math/deposit.ts` had it right — the package contradicted itself.
- The instant-unstake ceiling is `stake_wallet/main.fc:219`, not `:216`
  (`end_parse()`). `math/unstake.ts` cited `:219` correctly twice elsewhere in
  the same file.
- The unstake-request slot move is `:194-195`, not `:193-195` (blank).
- The cancel path moves the amount back at `:285-286`, not `:286-287` (`:287`
  is `save_data()`).
- `storage::pools_dict` is `referrer_wallet/storage.fc:4`, not `:3` (blank).
- `store_slice(in_msg_body)` on the claim path is `stake_wallet/main.fc:174`,
  not `:173`.
- The pool copies its `max_deposit` into a credit at `staking_pool/main.fc:87`,
  not `:85` — the citation that justifies inferring `StakeWalletState.configured`.
- The reward-jetton walk's `dict_get_next?` is `functions.fc:85`, not `:86` (a
  closing brace).
- `get_pool_data` spans `pool_factory/functions.fc:13-78`; the uninited pool's
  TEP-89 discovery spans `other/staking_pool_uninited.fc:15-22`; the
  `RECEIVE_JETTONS` payload is `staking_pool/main.fc:83-93`;
  `referrer_wallet/get_methods.fc` is 7 lines.

In-repo citations (`providers/toncenter.ts:444`, `providers/dedupe.ts:82-95`,
`src/providers/clock.ts:11-27`) now name the SYMBOL rather than a line number.
Two of the three had already drifted; a line number inside this repository rots
on the next edit and cannot be checked by anything.

### Fixed — claims that overstated the code

- **`DepositRejectionReason` no longer claims nine live guards.** The old
  comment said every member maps to a guard in the TRANSFER_NOTIFICATION
  handler at `main.fc:35-70`; the range excluded three of them (`:73`, `:74`,
  `:77`), and `not-started` (48) and `premint-closed` (52) map to constants
  referenced by ZERO live FunC anywhere in the frozen tree. Each member now
  carries its real line, and the three the SDK cannot raise say so. `README.md`
  and this file already had it right.
- **`RewardStreamStatus`'s boundary.** It claimed `start == now` is "already
  distributing (main.fc:116)" — but `:116` is the ADD_REWARDS creation guard,
  not a distribution boundary, and the accrual branch is a strict `start_time <
  time_now` (`functions.fc:64`). The status is one second ahead of the contract
  and contributes zero; that, and why `activeDistributionSpeed` uses the strict
  form instead, is now stated.
- **`buildDeployPoolBody`'s parity gate.** The header claimed a byte-for-byte
  comparison "over every argument shape this module accepts". It is eight named
  cases, now enumerated — and there is one input on which the two builders
  DELIBERATELY disagree: the web app takes each commission as a float FRACTION
  and truncates `fraction * 10000`, so `0.0029` (0.29%) is `28.999999999999996`
  and lands on 28 bp, while this module writes the integer 29. That divergence
  has its own case in the gate and is now documented at the top of
  `messages/deploy.ts` instead of being invisible.
- **`skipPreconditions`** said it "suppresses the CHECKS, not the reads", but
  three actions raise before their guarded block. The three exceptions, and why
  each is about what goes IN the message rather than whether it would succeed,
  are now listed on the option.
- **`isBusy`** said the flag and `pending_change` cannot disagree. They can, on
  an ordinary path: `op::UPGRADE_REFERRER_WALLET` recomputes `pending_change`
  for every pool and writes `has_pending_request` back unchanged
  (referrer_wallet/main.fc:176-179), so every referrer with invitees is busy-
  by-the-bits and idle-by-the-flag from the moment their revenue share is
  upgraded. The code always tested both; `ReferrerPoolShare.hasPendingRequest`
  and `ReferrerPoolEntry.hasPendingRequest` now say so too.
- **`math/unstake.ts::availableToUnstake` and `summarizeUnstake`** are marked
  `@internal`. Two public doc comments pointed integrators at them, and neither
  is on the barrel or on `lowLevel` — the reachable spelling is
  `Position.available`, which those comments now name.
- **`maxAcceptableDeposit`** said its correction walk takes "at most a couple of
  iterations". Neither walk iterates at all: the closed-form estimate is exact
  across every commission from 0 to 9999 bps, so they are a guard, not a cost.
- **`deployPoolGasNano`** claimed "production has never deployed enough periods
  to reach that ceiling". Replaced with what is actually knowable: the factory's
  requirement includes a `get_compute_fee` term sampled at execution time, so
  the ceiling is not computable locally at all.
- **`forwardPayloadMode`** said `'inline'` "has never been used on mainnet".
  Both modes are pinned by `staking-v2-golden.json` (two `stakeBody` vectors
  each); what the default decides is which BOC a caller who passes nothing gets.
- Undated facts about mainnet now carry their date and their source, matching
  the pattern `PoolStorage.whitelist` already used.

### Fixed — what a second, independent audit caught

The corrections above were made first and then audited by a separate pass, which
found more of the same — including two errors the first pass had introduced.
Both are recorded here rather than quietly folded into the bullets above.

- **`messages/owner.ts` claimed all three pool-owner ops are creator-gated.**
  `ADD_REWARD_JETTONS` (main.fc:147) and `CLAIM_COMMISSIONS` (:177) are.
  `ADD_REWARDS` is **not**: the creator check is commented out in the frozen
  source (`;; throw_unless(exc::INCORRECT_SENDER, …)`, main.fc:105) and the only
  sender test in that branch is `exc::INCORRECT_JETTON` against the pool's
  registered reward-jetton wallets. Anyone holding a registered reward jetton
  can open a stream on any pool. `requireCreator`'s error message no longer
  claims "the contract rejects it with exit 50" either, because on that path it
  does not.
- **`Pool.tvlWithMultipliers` is not a sum over lock periods.** Both it and
  `PoolStorage.tvlWithMultipliers` documented it as
  `Σ(period.curTvl * multiplier / 1000)`. The pool maintains the slot as a
  running total fed from TWO places — staker balance changes (main.fc:351-356)
  and referrer invitee-weight changes (:299) — so deriving it from `lockPeriods`
  does not reproduce it. Read it; do not compute it.
- **`PoolStorage.rewardsDepositsCount`** was documented as "routinely SMALLER"
  than the decoded deposit list because of lazy sweeping. The sweep deletes the
  deposit and decrements the counter in the same branch
  (functions.fc:67-68), so the two agree — and both still count a finished
  deposit nothing has swept yet.
- **`partialSendOf`** documented `undefined` for a single-prompt failure. The
  sender attaches a `PartialSend` to every failure, so a single-prompt failure
  yields one with `parts: []` and `remaining` set to the whole message list.
  Re-sending `partial.remaining` was always the right move; the doc said the
  value would not be there.
- **`useAsync`'s abort promise.** "The `AbortSignal` reaches the transport" is
  not true for a request being shared with another caller — `withSignal` in
  `providers/dedupe.ts` deliberately runs the shared fetch without any one
  caller's signal, so leaving a page ends your wait, not necessarily the fetch.
- **`AsyncState.data`** was "the last successful value". A failed refetch clears
  it, so a UI cannot assume stale data stays on screen beside an error.
- **`DeployPoolBodyArgs.rewardsCommissionBps`** named the wrong floor: the
  factory's guard is `min_rewards_commission`
  (`FactoryStorage.minRewardsCommissionBps`, pool_factory/functions.fc:49), not
  the SDK's own suggested `baseRewardsCommissionBps`.
- **`ReadOptions.fresh`** does not reach the provider's caches; `ToncenterProvider`
  still answers jetton metadata from its own 6-hour memo.
- **`DEFAULT_RETRY`** was described as "~5 s of worst-case backoff". Its own
  numbers give 300 + 600 + 1200 ms ≈ 2.1 s.
- **`SendResult.confirm`** rejects "only with" `TransactionAbortedError` — it
  also rejects with the caller's abort reason.
- **`getPosition`** documented `null` as "no StakeWallet code"; it also returns
  `null` for a lock period the pool does not offer and for an owner a whitelist
  excludes.
- **`getRewardStreams`** was "every reward distribution in one pool"; the
  endpoint never serves a finished stream.
- **`RewardStreamInfo.totalRewards`** told readers to invert the commission with
  "the envelope's `rewardsCommissionBp`", a field the SDK does not surface. It
  now names `Pool.rewardsCommissionBps` and gives the formula.
- Two more stale contract citations (`stake_wallet/main.fc:244` for the
  instant-unstake commission, which is `:238-241`; `staking_pool/main.fc:176`
  for the `CLAIM_COMMISSIONS` gate, which is `:177`) and two sites of already-
  corrected ones that the first pass missed.

Two corrections above were themselves wrong on the first attempt and are
recorded as fixed here: the `isBusy` note (the original comment was right — the
flag and `pending_change` DO come apart, on `op::UPGRADE_REFERRER_WALLET`), and
the deploy-divergence arithmetic (the web app's unit is a fraction, so the
failing case is `0.0029 * 10000`, not `0.29 * 10000`, which is exact).

### Fixed — README

- "Every snippet below type-checks against the real exports" promised a gate
  that does not exist. The snippets are excerpts using real signatures with
  app-supplied identifiers standing in; only the first is executed, by
  `src/client/jvault.test.ts`. That is now what it says.
- `DepositRejectedError.reason` is introduced as one member per named exit code
  rather than "one-to-one onto a contract guard", which the paragraph under it
  then had to walk back.
- The wallet `maxMessages` range is no longer quoted as a specific span from the
  TON Connect wallets list, which this package cannot verify or keep current.
- Two further copies of "one per contract guard" survived the first pass and are
  corrected.
- "`lowLevel` … the only place `@ton/core` types appear" is now "the only place
  they appear in a VALUE position": `PoolStorage.stakeWalletCode`,
  `FactoryStorage.collectionContent` and `ReferrerWalletState.inviteeWalletCode`
  are exported types with a `Cell` field, and `StackValue` is `TupleItem`.
- The provider example is a "skeleton", not "a compiling skeleton" — by the same
  rule the section above it states, it is an excerpt.

### Removed — prose that did not serve its reader

Doc comments on exported symbols survive into `dist/**/*.d.ts` — 3,615 comment
lines of them — and are what a consumer sees on IDE hover, in a popup, mid-
keystroke. Some of it was written for the people who built the package:

- Superlatives about the package's own importance, which cost a hover its first
  line and told the reader nothing: "the SDK's single most valuable job", "the
  single most load-bearing piece of the provider layer", "the single most
  important mapping in the SDK". The facts under them are unchanged.
- References an integrator cannot resolve: `useAsync`'s `refresh()` was
  explained as a replacement for a `refreshNonce` integer in jvault.xyz's own
  frontend. It now says what `refresh()` does.
- "See the module header" in two `messages/deploy.ts` hovers, where there is no
  module header to see — a hover shows one symbol.
- Test and CI bookkeeping quoted at consumers: which suite pins the public
  surface, which one proves React stays out of the core bundle, which fixture a
  measurement was recorded in. The measurements themselves stay.
- Design rationale a caller cannot act on ("declared structurally so this module
  never depends on the RPC layer", "kept as a named function rather than
  inlined"), and a restatement of the `2**120-1` rule that its own sibling field
  already made.
- Specific third-party wallets named with specific message caps, which this
  package can neither verify nor keep current.

**`CHANGELOG.md` no longer carries the release checklist.** It ships to every
consumer inside the tarball; it is repository process. It moved verbatim to
`RELEASING.md`, which is not in `files`, and `.github/workflows/release.yml`
now cites it there.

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
