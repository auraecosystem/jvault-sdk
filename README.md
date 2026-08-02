# @jvault/sdk

Embed [JVault](https://jvault.xyz) staking-v2 on TON in any app — read pools and
positions, and build every stake, unstake, claim and referral transaction — with
no backend of your own. Every action returns a `PreparedTransaction` and never
sends it; broadcasting is a separate, explicit call.

```ts
import { JVault, ToncenterProvider, tonConnectSender, toUnits } from '@jvault/sdk';

const jvault = new JVault({ provider: new ToncenterProvider({ apiKey }) });

const [summary] = await jvault.getPools({ limit: 1, sort: '-tvl' });
const pool = await jvault.getPool(summary.address);   // chain state, authoritative

const tx = await jvault.stake({                       // builds it; sends nothing
  pool: pool.address,
  owner: myWallet,
  amount: toUnits('100', pool.lockJetton.decimals),
  lockPeriodDays: pool.lockPeriods[0].days,
});

const result = await jvault.send(tonConnectSender(tonConnectUI), tx);
await result.confirm();   // → { status: 'confirmed' | 'sent' | 'unknown' }; an abort throws
```

---

## Install

```sh
npm install @jvault/sdk        # pnpm add / yarn add
```

`@ton/core` is the only runtime dependency. `@ton/ton` and `@tonconnect/*` are
**not** dependencies at any version — the provider and the wallet are both
duck-typed, so you keep whichever versions your app already has.

### The `Buffer` polyfill (browser bundlers)

`@ton/core` serializes cells through Node's `Buffer`. Node, Bun, Deno and most
bundler defaults provide one; a bare browser bundle, a Vite app without `buffer`
aliased and some edge runtimes do not. Rather than let that surface as
`ReferenceError: Buffer is not defined` thrown from inside a dependency, the SDK
checks once at the first serialization and throws one actionable sentence
(`assertBufferAvailable()` in `src/core/env.ts`). The fix:

```ts
// Before the first @jvault/sdk call.
globalThis.Buffer = (await import('buffer')).Buffer;
```

Vite: add `buffer` to `optimizeDeps.include` and alias it. Next.js / webpack 5:
set `resolve.fallback.buffer`.

### The toncenter API key

**Without a key, toncenter's public quota is 1 request per second.** That single
fact is the most likely reason an integration looks broken, so the SDK's default
rate limiter is set to it: `ToncenterProvider` will queue rather than produce a
429 storm on your first page load, and a six-lock-period pool read simply takes
several seconds. With a key it runs at 9 rps and 6 concurrent requests.

```ts
new ToncenterProvider({ apiKey: process.env.TONCENTER_API_KEY });
```

Get one from [@tonapibot](https://t.me/tonapibot). Or skip toncenter entirely and
pass the `TonClient` you already have (see [Providers](#providers)).

---

## Core concepts

**Actions never send.** `stake`, `requestUnstake`, `withdrawUnstaked`,
`unstakeInstantly`, `cancelUnstakeRequests`, `claimRewards`,
`registerRewardJettons`, `addRewards`, `claimCommissions` and
`referral.claimRewards` all return a `PreparedTransaction`. Building one costs no
wallet prompt, so you can call it speculatively to price an operation or render a
confirmation screen. `jvault.send(sender, tx)` is the only method that talks to a
wallet.

**Amounts are `bigint` base units.** Never a `number`, never a decimal string. A
field denominated in Gram (TON) ends in `Nano` — `unstakeFeeNano`,
`totalValueNano`, `valueNano`; a field denominated in a jetton carries no suffix
and its `decimals` lives on the owning `JettonRef`. Cross the boundary with
`toUnits` / `fromUnits` / `formatAmount` and nothing else. `decimals` is never
defaulted for you: guessing 9 misprices a 6-decimal stablecoin by 1000x.

**Lock periods are DAYS in this API and SECONDS on chain.** `LockPeriod` carries
both (`days`, `seconds`) so no call site has to remember which one it is holding.
Every public parameter is named `lockPeriodDays`. The one exception carries the
unit in its name: `PoolIndicative.aprBpsByLockPeriodSeconds` is keyed by
`period.seconds`, because that key comes off the wire as the contract's own dict
key — and days would be lossy, since the chain permits a period that is not a
whole number of them.

**The chain is authoritative for money; the directory is authoritative for
identity.** Reads answer from chain state. The JVault public API contributes
exactly four things chain state does not contain — which pools exist, names and
logos, indicative prices, and a reward stream's *original* start time (with the
total size that depends on it) — and nothing else. Every money field it also carries is superseded by the chain in
`mergePool`.

**`apiBaseUrl: null` is chain-only mode, and it is supported, not degraded.**

```ts
const jvault = new JVault({ provider, apiBaseUrl: null });
```

No HTTP is ever sent to JVault. `getPools()` throws a `ValidationError` naming
`apiBaseUrl` — which pools exist is not derivable from the chain without walking
the factory's whole history, and unlike a missing name it has no null to degrade
into. *Every other read and every action still works*: `PoolDetail.listing`,
`PoolDetail.indicative` and each reward deposit's `originalStartTime` and
`totalRewards` come back `null`, and everything else is chain state. A live
directory that simply fails lands in the same place, per read — `getPool()`
degrades rather than throwing, because an outage here must not make the SDK less
available than the chain it reads.

An integration that already knows its pool addresses keeps every money path —
balances, limits, accrual, remaining rewards, and every action. What it gives up
is the descriptive layer. A UI that renders a stream's start date, its total
size, or its progress from inception needs the directory; one that renders
positions and lets people stake does not.

**Anything under `indicative` is an ESTIMATE.** `PoolIndicative` and
`StreamIndicative` are the only place in the SDK where a money-adjacent number is
a float: prices, conversions and a forward-looking APR, produced by JVault's
indexer on a refresh schedule and therefore always somewhat stale. Render them.
Never let one decide an amount, a limit or a transaction.

**The provider is pluggable.** `TonProvider` requires one property and two
methods — `readonly network: 'mainnet'`, `runGetMethod` and `getAccountState` —
plus three optional fast paths (`getAccountStates` for batching,
`getJettonMetadata`, and `findTransactionByInMessage` for confirmation polling)
that callers must degrade without. A liteserver or private-indexer adapter is
about sixty lines; there is [a skeleton below](#a-provider-of-your-own).

---

## Recipes

Every snippet below uses the real exports with their real signatures. They are
excerpts, not files: identifiers the SDK does not own (`apiKey`, `tonConnectUI`,
`myWallet`, `useTonAddress`, `Spinner`) stand in for whatever your app already
has, so a snippet is not compilable as-is. The hello-world at the top of this
file is the exception: `src/client/jvault.test.ts` runs it verbatim against
committed captures.

### Stake, with a referral

```ts
import { JVault, ToncenterProvider, tonConnectSender, toUnits } from '@jvault/sdk';

const jvault = new JVault({ provider: new ToncenterProvider({ apiKey }) });
const pool = await jvault.getPool(poolAddress);
const period = pool.lockPeriods[0];

// A referrer's MAIN wallet address. For an integration that earns from
// the referral this is simply your own; reading somebody else's link
// format is your app's job, not this SDK's.
const code = MY_REFERRAL_WALLET;

// Applies the same rules jvault.xyz does: 'valid' | 'invalid' | 'self' |
// 'locked' | 'none'. At most two round trips, none when there is no code.
const referral = await jvault.referral.resolve({ code, owner: myWallet });

const tx = await jvault.stake({
  pool: pool.address,
  owner: myWallet,
  amount: toUnits('100', pool.lockJetton.decimals),
  lockPeriodDays: period.days,
  // Pass the RESOLUTION and it is trusted as-is. Passing the raw string
  // works too and is validated on chain first, because an undeployed
  // referrer written into a stake is not an error the chain reports — it
  // is a referral that silently never pays.
  referrer: referral,
});

// `summary.referrerAddress` is absent when the referral was dropped, so
// the outcome is observable without a second call.
const result = await jvault.send(tonConnectSender(tonConnectUI), tx);
await result.confirm();
```

Before prompting, check what the pool would actually credit:

```ts
import { validateDepositAmount, maxAcceptableDeposit } from '@jvault/sdk';

const check = validateDepositAmount(pool, period.days, amount);
if (!check.ok) {
  // A `DepositRejection`: every contract guard —
  // 'below-min-deposit' | 'above-max-deposit' | 'tvl-limit' |
  // 'invalid-lock-period' | 'pool-not-inited' | … — plus the SDK's own
  // 'non-positive-amount', which is what `stake()` refuses up front.
  showError(check.reason);
} else {
  const { credited, commission } = check.quote;   // same as quoteStake(period, amount)
}

// The largest transfer this period still accepts. `0n` means it accepts
// nothing at all; NULL means there is no upper bound — an uncapped pool
// stores the 2**120-1 sentinel in both ceilings, and a 37-digit number in
// a "Max" button is not an answer. Handle the null before the bigint.
const ceiling: bigint | null = maxAcceptableDeposit(pool, period.days);
```

`min_deposit` is compared against the **raw** transfer and `max_deposit` against
the **credited** amount, so on a pool with a 5% deposit fee, `min = 1000` and
`max = 10000`, a transfer of exactly 1000 is accepted (it credits 950) and so is
a transfer of 10526 (it credits exactly 10000). `validateDepositAmount` runs the
guards in the contract's own order, so the reason it reports is the exit code the
chain would have thrown.

### Show a position, with pending rewards

```ts
import { formatAmount } from '@jvault/sdk';

// Read the pool FIRST. It files every reward token's metadata into the
// client's memo — from the directory where that covers the token, off the
// chain where it does not — and that memo is the only way
// `pendingRewards[].jetton` comes back labelled: a position read never
// pays a round trip for display, so an unlabelled reward stays `null`.
const pool = await jvault.getPool(poolAddress);

// One entry per lock period this staker has on-chain state in. Periods they
// have never staked in are OMITTED, not returned as zeroed placeholders.
// Costs 1 + 1 + K round trips for a K-period staker whatever the pool's
// period count is: the StakeWallet addresses are derived offline from the
// pool read, and one batched probe says which of them exist.
const positions = await jvault.getPositions(pool.address, myWallet);

for (const position of positions) {
  const decimals = pool.lockJetton.decimals;
  console.log(position.lockPeriod.days, 'days');
  // `total` is the balance line: staked + requested, the two disjoint
  // storage slots added. `staked` is the FREE slot alone — see Gotchas.
  console.log('total   ', formatAmount(position.total, decimals, { maxDecimals: 4 }));
  console.log('free    ', formatAmount(position.staked, decimals, { maxDecimals: 4 }));
  console.log('queued  ', formatAmount(position.requested, decimals, { maxDecimals: 4 }));
  console.log('matured ', formatAmount(position.matured, decimals, { maxDecimals: 4 }));
  console.log('maturing', formatAmount(position.maturing, decimals, { maxDecimals: 4 }));

  for (const reward of position.pendingRewards) {
    if (reward.amount <= 0n) continue;
    const jetton = reward.jetton;
    console.log(
      jetton
        ? `${formatAmount(reward.amount, jetton.decimals)} ${jetton.symbol ?? ''}`
        : `${reward.amount.toString()} base units of ${reward.poolJettonWallet}`,
    );
  }
}
```

`getPosition(pool, owner, lockPeriodDays)` returns one position or `null`. `null`
means "no StakeWallet deployed", which is the normal state for almost every
(pool, period, staker) triple — it is never interchangeable with a throw.

The reward amounts are projected to the instant the position was read. To
re-project as the clock moves without another round trip, use
`projectPendingRewards` with the pool's streams and the position's checkpoints.

### Request an unstake, then withdraw when it matures

```ts
// Queues jettons: they stop earning now and become withdrawable one
// `lock_period` later. The amount comes out of the FREE balance.
const request = await jvault.requestUnstake({
  pool: pool.address,
  owner: myWallet,
  // The free slot, which is `position.staked` — NOT `position.total`,
  // which includes what is already queued. See Gotchas.
  amount: position.available,
  lockPeriodDays: position.lockPeriod.days,
});
await jvault.send(sender, request);
```

Later, when `position.matured > 0n`:

```ts
// No commission, no Gram fee. Refuses anything past `matured` on purpose.
const withdraw = await jvault.withdrawUnstaked({
  pool: pool.address,
  owner: myWallet,
  amount: position.matured,
  lockPeriodDays: position.lockPeriod.days,
});
await jvault.send(sender, withdraw);
```

The contract's own ceiling here is the whole queue, not the matured part, and
asking for more than has matured does **not** fail — it serves what it can from
matured requests and takes the shortfall out of the free balance, charging the
early-exit commission on it. A "withdraw" that quietly becomes a commissioned
exit is the worst thing this SDK could ship, so the cap is enforced client-side.
Use `unstakeInstantly` to opt into paying.

To project the queue forward — "how much will be withdrawable next Friday" —
without another read:

```ts
import { splitUnstakeRequests } from '@jvault/sdk';

const { matured, maturing } = splitUnstakeRequests({
  requests: position.unstakeRequests,
  totalRequested: position.requested,
  lockPeriodSeconds: position.lockPeriod.seconds,
  nowSec: futureUnixSeconds,
});
```

Cancelling instead of waiting:

```ts
const cancel = await jvault.cancelUnstakeRequests({
  pool: pool.address,
  owner: myWallet,
  lockPeriodDays: position.lockPeriod.days,
  // The REQUEST times — `UnstakeRequest.requestedAt`, not `unlocksAt`.
  // Omit to cancel every pending request.
  requestTimes: position.unstakeRequests.map((request) => request.requestedAt),
});
```

### Instant unstake, with its quote

```ts
import { instantUnstakeQuote } from '@jvault/sdk';

// `Position` already satisfies the view this takes.
const quote = instantUnstakeQuote(position, amount);
// quote.received    — base units the staker actually gets
// quote.commission  — kept by the pool, charged on `forced` only
// quote.fromMatured — served from matured requests, free of charge
// quote.forced      — taken from the free balance ahead of schedule
// quote.feeNano     — the pool's flat Gram fee, owed on ANY positive
//                     amount; `jvault.unstakeInstantly` funds the message
//                     from this figure, so the two cannot drift

const tx = await jvault.unstakeInstantly({
  pool: pool.address,
  owner: myWallet,
  amount,
  lockPeriodDays: position.lockPeriod.days,
});
```

Matured requests are served first and free of charge, so the commission covers
only the shortfall. The SDK caps `amount` at `matured + staked`: the contract
permits more by cancelling the *newest* pending requests to cover the gap, which
destroys requests the staker is still waiting on, and that path is deliberately
not offered.

**`feeNano` is not conditional on the commission.** The StakeWallet's own guard
is `msg_value >= …required_gas + force_unstake * storage::unstake_fee`
(`stake_wallet/main.fc:218`) — keyed off the `force_unstake` bit, which
`unstakeInstantly` always sets, and never off what the commission turns out to
be. So an exit that `matured` covers completely still has to front the fee, and
a quote of `0n` there would under-fund the message into exit 13. A staker in
that position wants `withdrawUnstaked` instead: it sends `force_unstake = 0`, so
the fee is never asked for.

### Claim rewards

```ts
// No `jettons`: claims every reward token with a non-zero pending amount
// right now. Throws a ValidationError when there is nothing to claim,
// which is an ordinary state and not a failure.
const claim = await jvault.claimRewards({
  pool: pool.address,
  owner: myWallet,
  lockPeriodDays: position.lockPeriod.days,
});

// Or name reward jetton MASTERS. The SDK translates each one into the
// pool's own jetton wallet, which is what the claim dict must carry.
const usdtOnly = await jvault.claimRewards({
  pool: pool.address,
  owner: myWallet,
  lockPeriodDays: position.lockPeriod.days,
  jettons: [usdtMasterAddress],
});
```

### Referral rewards

```ts
// The referrer's own account: revenue share, and per pool the invitees'
// weighted balance and unclaimed rewards. ONE round trip.
const account = await jvault.referral.getAccount(referrerMainWallet);

// Claim across pools. Pools with an update in flight are excluded
// automatically — one of them aborts the entire claim on chain.
const tx = await jvault.referral.claimRewards({ owner: referrerMainWallet });
```

`account.pools[].poolAddress` is always `null`: the ReferrerWallet keys its dict
by `pool_id`, and turning an id into an address needs the directory — join it
yourself from `getPools()`. And `rewards[].amount` is the *settled* checkpoint,
a lower bound on what a claim pays; `projectReferralPendingReward` with a
`getPool()` result gives the exact figure.

### The React hooks

`@jvault/sdk/react` is a separate entry point and `react` is an **optional** peer
dependency (>= 18) — the core entry never imports it, so a Node, Workers or React
Native consumer pays nothing for its existence.

```tsx
import { JVault, ToncenterProvider, toUnits } from '@jvault/sdk';
import { JVaultProvider, usePool, usePositions, useSend } from '@jvault/sdk/react';

// Build the client OUTSIDE render — a module constant, a `useMemo`, your own
// container. A new instance every render is a new identity in every hook's
// dependency key, which refetches everything, every render.
const client = new JVault({ provider: new ToncenterProvider({ apiKey }) });

export function App() {
  return (
    <JVaultProvider client={client}>
      <PoolCard address={poolAddress} />
    </JVaultProvider>
  );
}

function PoolCard({ address }: { address: string }) {
  const wallet = useTonAddress();                    // your wallet library
  const pool = usePool(address);
  // Idle until the wallet connects: no request is issued at all, and it
  // starts the moment an address arrives. That is what lets you call every
  // hook unconditionally, which is the one rule React itself imposes.
  const positions = usePositions(address, wallet);
  const { send, status, error } = useSend(tonConnectUI);

  if (pool.loading) return <Spinner />;
  if (pool.error) return <Failed message={pool.error.message} />;

  const detail = pool.data;
  if (!detail) return null;

  const stake = async () => {
    const tx = await client.stake({
      pool: detail.address,
      owner: wallet,
      amount: toUnits('100', detail.lockJetton.decimals),
      lockPeriodDays: detail.lockPeriods[0].days,
    });
    // Rejects on failure so `try`/`catch` works, and mirrors the same
    // failure into `error` for rendering — so a dismissed wallet must not
    // become an unhandled rejection.
    await send(tx).catch(() => {});
    positions.refresh();
  };

  return <button onClick={stake} disabled={status === 'signing'}>Stake</button>;
}
```

Every read hook returns the same `AsyncState<T>`: `{ data, error, loading,
refresh }`. `data` is the most recent successful value — and `undefined`
again after a failed attempt, so render `error` rather than assuming stale
data survives; `error` is always a
`JVaultError`; `refresh()` has a stable identity, keeps the current data on
screen while it re-runs, and is safe in a dependency array or an event handler.

**It is the same taxonomy, not a copy.** `@jvault/sdk/react` imports the core
entry rather than inlining it, and the build keeps that import in the shipped
bundle, so `error instanceof WalletError` and `isJVaultError(error)` hold for an
error a hook put in state — under ESM and CJS alike (`test/dist-identity.test.ts`
asserts it against the built `dist/`, in a fresh Node process per format). The
one class this entry adds is `UnknownError` (`code: 'UNKNOWN'`), for a throw
that did not come from this SDK — a hook cannot rethrow, and dropping a
caller's own `TypeError` would leave a stopped spinner with nothing on screen.
The original is on `cause`.

The hooks are **bindings and nothing else** — none of them fetches, decodes or
calculates anything of its own, so a React consumer and a plain-TypeScript
consumer cannot get different answers out of this SDK. What they do own is the
part React makes hard: aborting on unmount and on a dependency change,
swallowing the abort that produces, never writing state after unmount, dropping
a stale response when the arguments changed mid-flight, sitting idle until a
required argument exists, and comparing dependencies **by value** so
`usePools({ limit: 10 })` does not refetch on every render.

`useSend` reports `status` (`'idle' | 'signing' | 'pending' | 'done' | 'error'`)
and `progress` in internal **messages**, not prompts — a claim split across two
wallet prompts reports `4/7` rather than `0/1`.

Pass `{ fresh: true }` to any read hook to bypass the SDK's own caches after a
confirmed transaction; the directory call becomes a conditional request, so a
`304` still costs nothing.

### A pool owner funding a reward stream

```ts
import { LIMITS, toUnits } from '@jvault/sdk';

// 1. Register the reward token. IRREVERSIBLE: the contract only ever adds
//    to `reward_jettons`, so a token registered by mistake occupies one of
//    the LIMITS.REWARD_JETTONS (10) slots forever.
const register = await jvault.registerRewardJettons({
  pool: pool.address,
  owner: creatorAddress,
  jettons: [rewardMasterAddress],       // MASTERS; the SDK derives the wallets
});
await jvault.send(sender, register);

// 2. Fund a linear stream between two instants, unix SECONDS.
const fund = await jvault.addRewards({
  pool: pool.address,
  owner: creatorAddress,
  jetton: rewardMasterAddress,
  amount: toUnits('50000', rewardDecimals),   // INCLUSIVE of JVault's commission
  startTime: Math.floor(Date.now() / 1000) + 3600,
  endTime: Math.floor(Date.now() / 1000) + 3600 + 30 * 86_400,
});
await jvault.send(sender, fund);

// 3. Withdraw the deposit and unstake commissions the pool has accrued.
const commissions = await jvault.claimCommissions({
  pool: pool.address,
  owner: creatorAddress,
});
```

The pool skims `rewards_commission` off the top *before* deriving the
distribution speed, so stakers receive `amount * 10000 / (10000 +
rewardsCommissionBps)` over the window — always less than `amount`. Register
first: an unregistered token is bounced back with exit 43, and the two steps
cannot be batched because step 2 depends on step 1 having landed.

### Creating a pool, with your own logo

Pool creation is **one transaction**. The pool inits itself: the factory seeds
its `lock_wallet_address` slot with the staked jetton's *master*, and the pool's
uninited code — still running inside the deploy message — sends that master a
TEP-89 `provide_wallet_address` naming itself. The master's `take_wallet_address`
reply is what stores the real wallet and flips `init?`.

```ts
// What the factory currently charges, and what it will call the pool.
const factory = await jvault.getFactory();          // MAINNET_POOL_FACTORY
// factory.creationFee              — JVT base units, compared for EXACT equality
// factory.baseRewardsCommissionBps — the floor for `rewardsCommissionBps`
// factory.nextPoolId               — the index the new pool will take

const deploy = await jvault.deployPool({
  owner: creatorAddress,
  lockJetton: stakedJettonMaster,
  name: 'MYPOOL',
  jettonDecimals: 9,
  jettonSymbol: 'MYT',
  jettonFullName: 'My Token',
  // Base units, like every other amount in this SDK: `toUnits('100', 9)`.
  minDeposit: 100_000_000_000n,
  maxDeposit: null,         // null = uncapped
  periods: [
    // tvlLimit: base units or null. Commissions in BPS (500 = 5%), the
    // reward weight per mille (1000 = 1.0x) — the same units `getPool()`
    // reports back, so a pool's config round-trips without conversion.
    { days: 30, tvlLimit: null, rewardMultiplierPerMille: 1000, depositCommissionBps: 0, unstakeCommissionBps: 500 },
    { days: 90, tvlLimit: null, rewardMultiplierPerMille: 2000, depositCommissionBps: 0, unstakeCommissionBps: 1000 },
  ],
  // ── The logo. Any https URL you control. ──────────────────────────
  imageUrl: 'https://cdn.example.com/logos/mypool.png',
});

const sent = await jvault.send(sender, deploy);
await sent.confirm();
const poolAddress = deploy.summary.poolAddress;     // see the caveat below

// That is usually the whole deploy. Verify, and only repair if it is not:
const pool = await jvault.getPool(poolAddress);
if (!pool.inited) {
  // The staked jetton's master does not implement TEP-89 discovery, or
  // its reply never arrived. Send the fallback yourself.
  const repair = await jvault.setPoolLockWallet({ pool: poolAddress, owner: creatorAddress });
  await jvault.send(sender, repair);
}
```

**Test `inited`, never `lockWalletAddress`.** The factory seeds
`lock_wallet_address` with the jetton master, so it is non-empty from the moment
the pool exists — it tells you nothing about whether the handshake landed. And
do not "just send it anyway": on an already-inited pool the contract throws
`EXIT_CODES.ALREADY_INITED` (59) and keeps the gas. (`setPoolLockWallet` reads
the pool and refuses before the prompt, but the round trip is still yours to
avoid.)

**`imageUrl` is written into immutable on-chain content.** It goes into the
`image` key of the pool NFT's TEP-64 dictionary and of every st-jetton minter's
(pass `minterImageUrl` to give the receipt tokens a different one). No contract
op rewrites it — a typo is permanent, so the builder refuses anything that is
not a plain `https://` URL under 512 characters, and rejects `data:`,
`javascript:`, protocol-relative and whitespace-bearing values outright.

Omit it and you get JVault's canonical path,
`https://jvault.xyz/media/staking_v2/images/mainnet_<NAME>.webp` — which is
where jvault.xyz's own logo upload stores a creator's file, and which is
byte-for-byte what the site itself deploys.

jvault.xyz **mirrors** an external image onto its own media host rather than
hotlinking it, so the URL has to be reachable around deploy time for the pool to
render with your logo on jvault.xyz. The SDK itself never fetches it.

Three more things worth knowing before you spend a creation fee:

- **`summary.poolAddress` is a prediction, and it races.** It is
  `get_nft_address_by_index(factory.nextPoolId)` — the factory's own state-init
  hash for the *next* index. If somebody else's deploy lands first the index
  moves. Re-read it after confirmation before addressing anything to it —
  including the `getPool(...).inited` check above.
- **The fee must match exactly.** The factory compares the transferred amount
  to `creation_fee` for equality and bounces the whole transfer otherwise, so
  read the factory rather than caching the number.
- **`jettonDecimals` is not guessed.** Omit it (with `jettonSymbol` /
  `jettonFullName`) and the SDK reads the staked jetton's own TEP-64 content;
  if the chain does not publish it you get a `ValidationError`, never TEP-64's
  default of 9. Nothing here is scaled by it — every amount is already in base
  units — but each st-jetton minter carries it in its own immutable content,
  where a wrong value can never be edited.

### A provider of your own

Everything above this line reads through `TonProvider`. Implementing it against
a liteserver, a private indexer or an internal gateway is one property and two
methods — the optional fast paths only save round trips, and the SDK degrades
without every one of them.

```ts
import { ContractNotDeployedError, GetMethodError, toFriendly } from '@jvault/sdk';
import type {
  AccountState,
  GetMethodRequest,
  GetMethodResult,
  RequestOptions,
  TonProvider,
} from '@jvault/sdk';

// `myRpc` is whatever you already have.
export class MyProvider implements TonProvider {
  // REQUIRED, and the member that is easiest to miss: a property, not a
  // method. The SDK is mainnet-only — the pool factory and every derived
  // address mean something else on testnet — and this is what says so.
  readonly network = 'mainnet';

  async runGetMethod(req: GetMethodRequest, opts?: RequestOptions): Promise<GetMethodResult> {
    const res = await myRpc.runGetMethod(req.address, req.method, req.stack ?? [], opts?.signal);

    // Throw, never return, for both failures — and throw these two
    // classes, because the layers above branch on them: a missing
    // StakeWallet is an empty position, and a non-zero exit is a real
    // error. Returning a failing `exitCode` would be read as success.
    if (res.status !== 'active') {
      throw new ContractNotDeployedError(`No code at ${req.address}`, { address: req.address });
    }
    if (res.exitCode !== 0) {
      throw new GetMethodError(`${req.method} exited ${String(res.exitCode)}`, {
        address: req.address,
        method: req.method,
        exitCode: res.exitCode,
      });
    }
    return { exitCode: 0, stack: res.stack };
  }

  // A missing account is NOT an error here: it is `status: 'nonexist'`.
  async getAccountState(address: string, opts?: RequestOptions): Promise<AccountState> {
    const account = await myRpc.getAccount(address, opts?.signal);
    return {
      address: toFriendly(address),        // canonical, whatever came in
      status: account.status,
      balanceNano: BigInt(account.balance),
      lastTransactionLt: BigInt(account.lastLt),
    };
  }
}
```

`stack` values are `@ton/core` `TupleItem`s (re-exported as `StackValue`) —
`TupleReader` above this layer only accepts the real thing. Implementations must
be safe to call concurrently and must apply their own rate limiting; the layers
above fan out freely. `network` is `'mainnet'` and nothing else on purpose: this
SDK pins one chain rather than half-supporting another.

### Error handling, by class

```ts
import {
  InsufficientTonError,
  PositionBusyError,
  PreconditionError,
  RateLimitError,
  TransactionAbortedError,
  WalletError,
  isJVaultError,
  partialSendOf,
} from '@jvault/sdk';

try {
  const result = await jvault.send(sender, tx);
  const outcome = await result.confirm();
  // 'confirmed' — indexed and succeeded.
  // 'sent'      — the poll window expired before it was indexed. NOT a
  //               failure; a TON transaction almost always lands after this.
  // 'unknown'   — nothing was polled (the provider has no lookup).
  if (outcome.status === 'confirmed') refresh();
} catch (error) {
  if (error instanceof WalletError && error.reason === 'rejected') {
    return;                                  // the user dismissed the prompt
  }
  if (error instanceof InsufficientTonError) {
    // Raised BEFORE the wallet prompt: TON Connect represents network fees
    // nowhere, so a wallet holding exactly the attached value cannot pay.
    showTopUp(error.requiredNano, error.balanceNano);
    return;
  }
  if (error instanceof PositionBusyError) {
    // A message to the pool is in flight and every op would revert with
    // exit 56. The remedy is to wait a few seconds, not to retry now.
    showBusy();
    return;
  }
  if (error instanceof TransactionAbortedError) {
    // The ONLY failure that cost the user gas: signed, broadcast, and
    // aborted on-chain.
    report(error.txHash, error.exitCode);
    return;
  }
  if (error instanceof PreconditionError) {
    // Everything we stopped before signing: DepositRejectedError,
    // InsufficientBalanceError, LimitExceededError, InsufficientTonError.
    showValidation(error.message);
    return;
  }
  if (error instanceof RateLimitError) {
    retryAfter(error.retryAfterMs);
    return;
  }
  if (!isJVaultError(error)) throw error;
}
```

When a send needed several wallet prompts and one was refused part-way through,
the surviving progress is attached to the thrown error:

```ts
const partial = partialSendOf(error);
if (partial) {
  // `partial.parts` are already broadcast — re-sending them WOULD double-send.
  // `partial.remaining` is exactly what a retry should re-send, and nothing more.
  await sender.send({ ...tx, messages: partial.remaining });
}
```

---

## API reference

The authoritative list is `src/index.ts`, and `src/client/public-surface.test.ts`
snapshots it so nothing is added or removed by accident.

### The facade

| Export | Description |
| --- | --- |
| `JVault` | The client. `new JVault({ provider, apiBaseUrl?, fetch?, apiCacheTtlMs?, now?, gasHeadroomNano?, cache? })`. |
| `JVault#getPools(query?, opts?)` | The pools JVault publishes. The one call that needs the directory. |
| `JVault#getPool(address, opts?)` | One pool's full chain state, with directory metadata layered on. → `PoolView`. |
| `JVault#getLockPeriods(pool, opts?)` | A pool's lock periods, straight off the chain. One round trip. |
| `JVault#getPositions(pool, owner, opts?)` | Every position a staker holds in one pool. `1 + 1 + K` round trips. |
| `JVault#getPosition(pool, owner, days, opts?)` | One position, or `null` when the StakeWallet is not deployed. |
| `JVault#getJetton(master, opts?)` | Jetton metadata by MINTER address. Memoized with a TTL. |
| `JVault#getJettonBalance(master, owner, opts?)` | A holder's balance in base units. `0n` when they hold none. |
| `JVault#getTonBalance(owner, opts?)` | A wallet's Gram balance, in nanoton. |
| `JVault#stake(params)` | Stake jettons into one lock period. |
| `JVault#requestUnstake(params)` | Queue jettons for withdrawal one `lock_period` from now. |
| `JVault#withdrawUnstaked(params)` | Withdraw matured jettons. No commission, no fee. Capped at `matured`. |
| `JVault#unstakeInstantly(params)` | Exit now, paying the commission on the un-matured part plus the Gram fee. |
| `JVault#cancelUnstakeRequests(params)` | Return queued jettons to the earning balance. |
| `JVault#claimRewards(params)` | Claim staking rewards. `jettons` are reward MASTERS. |
| `JVault#registerRewardJettons(params)` | Owner op. Register reward tokens the pool will accept. Irreversible. |
| `JVault#addRewards(params)` | Owner op. Fund a linear reward stream between two instants. |
| `JVault#claimCommissions(params)` | Owner op. Withdraw the commissions the pool has accrued. |
| `JVault#getFactory(factory?, opts?)` | The PoolFactory's state: creation fee, next pool id, commission floor. → `FactoryStorage`. |
| `JVault#deployPool(params)` | Create a pool. `imageUrl` puts an arbitrary https logo in its immutable content. |
| `JVault#setPoolLockWallet(params)` | RECOVERY: hand the pool its own jetton wallet when the deploy's TEP-89 handshake did not land. |
| `JVault#send(sender, tx \| txs, opts?)` | Sign and broadcast, with a Gram preflight and confirmation polling. |
| `JVault#referral` | `referrerWalletOf`, `inviteeWalletOf`, `resolve`, `getAccount`, `claimRewards`. |
| `JVault#provider` | The `TonProvider` this client reads through. |
| `lowLevel` | Everything that speaks `@ton/core`, behind one name. See below. |
| `DEFAULT_TX_VALID_FOR_SECONDS` | `300`. The signing window a built transaction carries. |

Option and parameter types: `JVaultOptions`, `ReadOptions`, `GetPoolOptions`,
`PoolView`, `JVaultSendOptions`, `ReferralApi`, `ActionOptions`, `StakeParams`,
`UnstakeParams`, `CancelUnstakeParams`, `ClaimRewardsParams`,
`RegisterRewardJettonsParams`, `AddRewardsParams`, `ClaimCommissionsParams`,
`DeployPoolParams`, `SetLockWalletParams`, `DeployPoolBodyArgs`,
`DeployPoolPeriod`, `ReferralInput`, `ReferralResolution`, `ReferralStatus`,
`ResolveReferralParams`, `ClaimReferralRewardsParams`.

### Providers

| Export | Description |
| --- | --- |
| `ToncenterProvider` | `TonProvider` over toncenter v3. Rate-limited to 1 rps anonymous / 9 rps with a key, with retry, coalescing, batched account reads and a cache for immutable derivations. |
| `toncenterProvider(options?)` | Factory form of the above. |
| `tonClientProvider(client)` | `TonProvider` over a `@ton/ton` `TonClient` you already have. `@ton/ton` is not a dependency. |
| `createMemoryCache(maxEntries?, clock?)` | An LRU `CacheStore`. The default backing store. |
| `systemClock` | The real clock, and the default. Its timers are **deliberately not `unref`ed**: every wait in this package is one somebody is awaiting, and un-refing them made a plain Node script exit mid-await with status 13 and no error. Cancellation, not un-refing, is what releases them — every call site invokes the canceller, including on abort. A script needs no `Clock` of its own. |
| `createManualClock(startMs?)` | A `Clock` you advance by hand, for tests: drive a hundred simulated seconds in a millisecond and assert the real request rate. |
| `DEFAULT_RETRY` | `{ maxAttempts: 4, baseDelayMs: 300, maxDelayMs: 4000, jitter: 'full', respectRetryAfter: true }`. |

Types: `TonProvider`, `ToncenterProviderOptions`, `TonClientLike`, `AccountState`,
`AccountStatus`, `CacheStore`, `Clock`, `ManualClock`, `GetMethodRequest`,
`GetMethodResult`, `JettonMetadata`, `RequestOptions`, `RetryPolicy`,
`StackValue`, `FetchLike`, `HttpRequestInit`, `HttpResponse`.

### Wallets

| Export | Description |
| --- | --- |
| `tonConnectSender(ui, options?)` | Wrap any `TonConnectLike` as a `Sender`. Duck-typed; reads `ui.account` / `ui.wallet` live on every send. |
| `addressOf(source)` | The connected account's address, from a UI, a wallet or an account object. |
| `chainOf(source)` | The connected TON Connect CHAIN id. |
| `maxMessagesOf(source)` | Messages the connected wallet will sign per prompt, from its feature advertisement. |
| `toTonConnect(tx, options?)` | `PreparedTransaction` → TON Connect request. |
| `toTonConnectRequest(messages, options)` | The same, from a raw message list. |
| `classifyWalletError(error)` | Any thrown wallet error → a `WalletErrorReason`. |
| `normalizeWalletError(error)` | Any thrown wallet error → a `WalletError`. |
| `partialSendOf(error)` | The `PartialSend` attached to a failed multi-prompt send, or `undefined`. |
| `DEFAULT_MAX_MESSAGES` | `4`. Used when a wallet advertises no cap. |
| `DEFAULT_VALID_FOR_SECONDS` | `300`. |
| `FEE_BUFFER_NANO` | `30_000_000n`. Network-fee headroom the preflight adds. |
| `TON_CONNECT_MAINNET` | `'-239'`. |
| `DEFAULT_CONFIRMATION_TIMEOUT_MS` / `DEFAULT_CONFIRMATION_POLL_MS` | `15_000` / `1_500`. |

Types: `TonConnectSender`, `TonConnectSenderOptions`, `TonConnectSendOptions`,
`ToTonConnectOptions`, `WalletSource`, `SendTransactionFeature`, `PreflightMode`,
`BatchProgress`, `PartialSend`, `PartialSendCarrier`.

### The JVault directory (public API v1)

| Export | Description |
| --- | --- |
| `JVaultApi` | Typed client for the two public endpoints. Surfaces failures, unlike `JVault`'s reads, which degrade. |
| `JVaultApi#getPools(query?, opts?)` | `GET /staking/pools` → `PoolsPage`. |
| `JVaultApi#getRewardStreams(pool, query?, opts?)` | `GET /staking/pools/{address}/reward-streams` → `StreamsPage`. |
| `jvaultApi(options?)` | Factory form. |
| `DEFAULT_API_BASE_URL` | `'https://jvault.xyz/api/v1'`. |
| `DEFAULT_CACHE_TTL_MS` | `30_000`. A **ceiling**, not a fixed window — the client honours the server's `Cache-Control: max-age` when it is shorter, so it never out-caches the API. |

Types: `JVaultApiOptions`, `PoolsQuery`, `PoolsPage`, `PoolSort`, `StreamsQuery`,
`StreamsPage`, `StreamStatusFilter`.

### Maths — quotes, projections, APR

| Export | Description |
| --- | --- |
| `quoteStake(period, amount)` | Split a transfer into credited stake and deposit commission. |
| `validateDepositAmount(pool, days, amount)` | Would the pool accept this stake? Returns a typed `DepositRejection`, never throws. |
| `maxAcceptableDeposit(pool, days)` | The largest transfer this period still accepts. `0n` = none; **`null` = no upper bound**. |
| `isUnlimited(cap)` | Is this cap the on-chain `2**120-1` "no cap" sentinel? Use it before showing or dividing by `maxDeposit` / `tvlLimit`. |
| `instantUnstakeQuote(position, amount)` | Received / commission / Gram fee / matured / forced split of an early exit. |
| `splitUnstakeRequests(params)` | The queue split into `matured` and `maturing` at a given instant. |
| `isMatured(request, lockPeriodSeconds, nowSec)` | Has this request cleared its lock? **Inclusive**, as the contract selects. |
| `projectPendingReward(input)` | Claimable base units for one holder against one stream. |
| `projectPendingRewards(params)` | The same across every stream of a pool. |
| `projectReferralPendingReward(input)` | The referral variant: flat 1.0x, on `inviteesBalance`. |
| `projectStreamDistributed(stream, tvlWithMultipliers, nowSec)` | A stream's accumulator projected past the last on-chain sweep. |
| `activeDistributionSpeed(stream, nowSec)` | Reward base units per day flowing out right now. |
| `estimateAprPercent(params)` | APR for a **1.0x** period, as a percentage. `null` when undefined. |
| `DAYS_PER_YEAR` | `365`. Compounding is not modelled. |

Types: `StakeQuote`, `DepositValidation`, `DepositRejection`, `DepositPoolView`,
`InstantUnstakeQuote`, `InstantUnstakeView`, `UnstakeSplit`, `UnstakeSplitParams`,
`UnstakeRequestView`, `PendingRewardInput`, `ProjectPendingRewardsParams`,
`UserRewardCheckpoint`, `RewardStreamView`, `RewardDepositView`, `AprParams`,
`PricedJetton`.

`DepositRejection` is `DepositRejectionReason` — one member per named exit code
on the deposit path, three of which no guard can raise — widened with `'non-positive-amount'`, which is the SDK's own refusal rather than
the chain's: a zero transfer would be *accepted* on a pool whose `min_deposit`
is 0, credit nothing and burn the gas, so `stake()` refuses it and this reports
the same verdict. It surfaces as a `ValidationError`, not a
`DepositRejectedError`.

### Units, addresses, and the chain ⊕ directory merge

| Export | Description |
| --- | --- |
| `toUnits(value, decimals)` | Decimal string → base units. Rejects anything lossy. |
| `fromUnits(value, decimals)` | Base units → exact decimal string. |
| `formatAmount(value, decimals, options?)` | Display formatting. **Truncates**, never rounds. Presentational only. |
| `parseBaseUnits(value)` | A base-unit integer that arrived as a JSON string. Stricter than `BigInt()`. |
| `addrKey(value)` | Canonical comparison key for an address. Use it on both sides of any lookup. |
| `addrEquals(a, b)` | Address equality across spellings. |
| `isAddress(value)` | Type guard. Never throws. |
| `toFriendly(value)` | Canonical friendly-bounceable url-safe mainnet form. |
| `floorDiv(a, b)` | TVM's FLOOR division. JavaScript's BigInt `/` truncates, which differs for negatives. |
| `muldiv(a, b, c)` | `floor(a * b / c)` without intermediate loss — the contracts' own primitive. |
| `mergePool(chainPool, apiPool, apiStreams?)` | Chain truth ⊕ directory metadata → `PoolDetail`. |
| `mergeRewardStreams(chain, apiJettons, apiStreams)` | The stream-level merge. The chain list is authoritative for existence. |
| `mergeJettonRef(chain, api)` | The jetton-level merge. |

Type: `FormatAmountOptions`.

### Contract constants

| Export | Value / meaning |
| --- | --- |
| `OP` | Every operation code, named. `OpCode` is the union of its values. |
| `EXIT_CODES` | Every named TVM exit code the contracts throw. `ExitCode` is the union. |
| `LIMITS` | `{ REWARD_JETTONS: 10, REWARD_DEPOSITS: 60, UNSTAKE_REQUESTS: 15 }`. |
| `COMMISSION_DIVIDER` | `10_000n` — commissions are basis points. |
| `REVENUE_SHARE_DIVIDER` | `10_000n` — referral revenue share, basis points. |
| `REWARD_MULTIPLIER_DIVIDER` | `1_000n` — lock-period weights are integer x1000. |
| `DISTRIBUTION_SPEED_DIVIDER` | `86_400n` — `distribution_speed` is per DAY. |
| `DISTRIBUTED_REWARDS_DIVIDER` | `10n ** 38n` — the reward accumulator's scale. |
| `SECONDS_PER_DAY` | `86_400`. |
| `MAX_COINS` | `(1n << 120n) - 1n` — the "no cap" sentinel for `max_deposit` / `tvl_limit`. |
| `MAINNET_POOL_FACTORY` | The one factory a JVault pool descends from. |

Every one of these is traced in the source to the line of contract that defines
it, and **those contracts are public**: a citation like `staking_pool/main.fc:50`
is a path under `src/contracts/` of
<https://github.com/JVault-app/staking-v2>, the frozen staking-v2 tree the
mainnet factory deploys. Read it there when a number here has to be justified
rather than trusted.

### React — `@jvault/sdk/react`

A separate entry point. `react` is an optional peer dependency (>= 18); the core
entry never imports it.

| Export | Description |
| --- | --- |
| `JVaultProvider` | Puts a `JVault` client in scope. Props: `{ client, children }`. |
| `useJVault()` | The client the nearest provider holds. Throws outside one, naming the missing provider. |
| `usePools(query?, options?)` | → `AsyncState<PoolSummary[]>`. Needs the directory, like `getPools`. |
| `usePool(address, options?)` | → `AsyncState<PoolView>`. Idle until `address` is known. |
| `usePositions(pool, owner, options?)` | → `AsyncState<Position[]>`. Idle until both addresses are known. |
| `usePosition(pool, owner, days, options?)` | → `AsyncState<Position \| null>`. `null` is data, not an error. |
| `useReferral(owner, code?, options?)` | → `AsyncState<ReferralResolution>`. Runs before a wallet connects; zero round trips with no code. |
| `useReferrerAccount(owner, options?)` | → `AsyncState<ReferrerAccount>`. `deployed: false` is data. |
| `useSend(ui, options?)` | → `UseSendResult`: `{ send, status, error, progress, reset }`. `ui` is duck-typed TON Connect. |
| `useAsync(run, deps, options?)` | The primitive the read hooks are built on. Abort-safe, value-compared deps. |
| `UnknownError` | `code: 'UNKNOWN'`. The one error class this entry adds: a throw that did not come from this SDK, kept inside the taxonomy because a hook cannot rethrow. Original on `cause`. |

Types: `AsyncState`, `UseAsyncOptions`, `UseReadOptions`, `UsePoolOptions`,
`JVaultProviderProps`, `SendFn`, `SendStatus`, `SendProgress`, `UseSendOptions`,
`UseSendResult`.

Everything else — `JVault`, the errors, the maths, the domain types — comes from
`@jvault/sdk` itself, and this entry point imports it rather than carrying a
second copy, so there is exactly one of each class whichever entry an object
came through.

### Domain and transaction types

Pools and jettons: `Pool`, `PoolDetail`, `PoolSummary`, `PoolListing`,
`PoolIndicative`, `PoolRewardJetton`, `LockPeriod`, `LockPeriodInfo`,
`JettonRef`, `JettonInfo`, `RewardJettonInfo`.

Rewards: `RewardStream`, `RewardStreamDetail`, `RewardStreamInfo`,
`RewardStreamStatus`, `RewardDeposit`, `RewardDepositDetail`, `StreamIndicative`,
`StreamJoin`, `PendingReward`.

Positions and referrals: `Position`, `UnstakeRequest`, `ReferralContext`,
`ReferrerAccount`, `ReferrerPoolShare`.

Transactions: `PreparedTransaction`, `TxSummaryOf`, `TonMessage`, `TxSummary`,
`TxKind`, `Sender`, `SendOptions`, `SendResult`, `SendPart`,
`SendTransactionRequest`, `ConfirmOptions`, `ConfirmationResult`,
`TxConfirmation`, `TonConnectLike`, `TonConnectWalletLike`,
`TonConnectAccountLike`.

`PreparedTransaction<S extends TxSummary = TxSummary>` is generic in its summary,
and every action narrows it: `jvault.stake(...)` returns
`PreparedTransaction<TxSummaryOf<'stake'>>`, so `tx.summary.referrerAddress`
type-checks with no cast and no `if (summary.kind === 'stake')` first — while
`tx.summary.rewardJettonWallets`, which belongs to the claim summary, is
rejected on the same object. The default keeps
`Sender`, `jvault.send` and every `tonconnect`/`react` signature unchanged, and
every action result is still assignable to a bare `PreparedTransaction` — so a
function that stores or forwards transactions of mixed kinds keeps working.

### `lowLevel`

The escape hatch, and the only place `@ton/core` types appear in a VALUE
position — a caller who never writes `lowLevel.` never has to install or
version-match `@ton/core`. A handful of exported result types name a `Cell`
in a field (`PoolStorage.stakeWalletCode`, `FactoryStorage.collectionContent`,
`ReferrerWalletState.inviteeWalletCode`), and `StackValue` is `@ton/core`'s
`TupleItem`; you only meet those if you reach for a raw chain read.
Reaching in is supported and stable; it just marks the call site as one that has
taken on the job of getting the wire format right.

- **Message bodies** (`Cell`): `buildJettonTransferBody`,
  `buildStakeForwardPayload`, `buildStakeBody`, `buildUnstakeRequestBody`,
  `buildUnstakeJettonsBody`, `buildCancelUnstakeBody`, `buildClaimRewardsBody`,
  `buildAddRewardJettonsBody`, `buildAddRewardsBody`,
  `buildClaimCommissionsBody`, `buildClaimRefRewardsBody`,
  `buildDeployPoolPayload`, `buildDeployPoolBody`, `buildSetLockWalletBody`.
- **Gas table** (nanoGram to attach): `stakeGasNano`, `unstakeRequestGasNano`,
  `instantUnstakeGasNano`, `claimRewardsGasNano`, `cancelUnstakeGasNano`,
  `addRewardJettonsGasNano`, `addRewardsGasNano`, `claimCommissionsGasNano`,
  `referralClaimPerPoolNano`, `claimReferralRewardsGasNano`,
  `deployPoolGasNano`, `setLockWalletGasNano`.
- **Address derivation** (pure, and the SDK's biggest RPC saving):
  `stakeWalletData`, `deriveStakeWalletAddress`, `resolveStakeWalletAddress`,
  `deriveReferrerWalletAddress`, `deriveInviteeWalletAddress`.
- **Contract codes**: `REFERRER_WALLET_CODE_B64`, `REFERRER_WALLET_CODE_HASH`,
  `INVITEE_WALLET_CODE_B64`, `INVITEE_WALLET_CODE_HASH`, `referrerWalletCode`,
  `inviteeWalletCode`.
- **Raw chain reads**: `readPoolStorage`, `readFactoryStorage`,
  `getPoolAddressByIndex`, `getStakeWalletAddressOnChain`,
  `readStakeWallet`, `readReferrerWallet`, `readReferrerWalletByOwner`,
  `readInviteeWallet`, `readInviteeWalletByOwner`, `getJettonWalletAddress`,
  `readJettonWalletData`, `getJettonMaster`, `readJettonMasterData`,
  `readJettonMetadata`, `parseJettonContent`.
- **Dicts and BOC framing**, pinned to `{ idx: false, crc32: false }`:
  `addressDictKey`, `addressListDict`, `uint32FlagDict`, `toBocBase64`,
  `fromBocBase64`, `bocHashBase64`, `nextQueryId`.

Result types these return: `PoolStorage`, `FactoryStorage`, `StakeWalletState`,
`StakeWalletRewardCheckpoint`, `StakeWalletDerivation`,
`StakeWalletResolutionSource`, `ReferrerWalletState`, `ReferrerPoolEntry`,
`ReferrerRewardCheckpoint`, `InviteeWalletState`, `JettonMasterData`,
`JettonWalletData`, `JettonMetadataResult`, `JettonMasterLookupOptions`,
`QueryIdSource`.

---

## Error taxonomy

Every throw the SDK performs lands in one of these classes. Branch on
`error.code` (a stable, serializable string) or on `instanceof` — never on the
message text.

```
JVaultError                     abstract root; isJVaultError(x) narrows to it
├── ValidationError             VALIDATION      a caller argument or the host environment is unusable
├── NetworkError                NETWORK         the request never produced a usable response
├── RateLimitError              RATE_LIMIT      HTTP 429 from any upstream; carries retryAfterMs
├── ProviderError               PROVIDER        an RPC answered, but malformed or with an error object
├── ApiError                    API             non-2xx, non-429 from the JVault public API; status, endpoint
├── ContractNotDeployedError    CONTRACT_NOT_DEPLOYED   no code at that account; carries address
├── GetMethodError              GET_METHOD      ran and exited non-zero; exitCode, method, address
├── PreconditionError           abstract        "we simulated the guards and this would revert"
│   ├── PositionBusyError       POSITION_BUSY   a pool round trip is in flight (exit 56)
│   ├── DepositRejectedError    DEPOSIT_REJECTED  carries `reason`; see the note below
│   ├── InsufficientBalanceError  INSUFFICIENT_BALANCE  jetton shortfall; required, available
│   ├── LimitExceededError      LIMIT_EXCEEDED  a dict would exceed a contract cap; limit, actual
│   └── InsufficientTonError    INSUFFICIENT_TON  Gram shortfall; requiredNano, balanceNano
├── WalletError                 WALLET          carries `reason`: rejected | not-connected |
│                                               wrong-network | unsupported | timeout |
│                                               bad-request | unknown
├── TransactionAbortedError     TX_ABORTED      signed, broadcast, and aborted on chain; txHash, exitCode
└── UnknownError                UNKNOWN         from `@jvault/sdk/react` only: a throw that did NOT
                                                come from this SDK, original on `cause`
```

Fifteen concrete classes — fourteen from `@jvault/sdk` and `UnknownError` from
`@jvault/sdk/react` — under one abstract root (`JVaultError`) and one abstract
intermediate (`PreconditionError`). The two entry points share one copy of the
taxonomy, so `instanceof` holds across them; `JVaultErrorCode` is the union of
every `code`, and `switch`ing on it exhaustively means handling `'UNKNOWN'` too.

What each group means for the caller:

- **`PreconditionError` and its subclasses** — nothing was signed and nothing was
  spent. Catching the base class catches every avoidable revert. These are UI
  states, not exceptions to report.
- **`ContractNotDeployedError`** — for a StakeWallet this is the normal "has
  never staked here" state, not a failure. `getPosition` already turns it into
  `null` for you.
- **`WalletError`** — the wallet refused, could not, or was never asked.
  `reason === 'rejected'` is a user dismissing a prompt and deserves no error UI
  at all.
- **`TransactionAbortedError`** — the **only** failure that cost the user gas.
  It is deliberately a separate class from everything above, which all stopped
  you before signing.
- **`RateLimitError`** — check `retryAfterMs`. If you see these steadily, you are
  on toncenter's keyless 1 rps tier.

`DepositRejectedError.reason` is one member per named exit code on the deposit
path: `below-min-deposit` (41), `above-max-deposit` (42), `wrong-jetton` (43),
`tvl-limit` (44), `invalid-lock-period` (47), `not-started` (48),
`premint-closed` (52), `not-whitelisted` (50), `pool-not-inited` (60). Six of
the nine name a guard that exists AND that the SDK raises; read the next
paragraph before you branch on the other three.

Six of those are what the SDK actually raises — `below-min-deposit`,
`above-max-deposit`, `tvl-limit`, `invalid-lock-period`, `not-whitelisted`,
`pool-not-inited` — and `validateDepositAmount` adds `non-positive-amount`,
which surfaces as a `ValidationError` instead. The other three are inherited
from the contracts' exit-code list and are not producible here:
`exc::STAKING_NOT_STARTED` (48) and `exc::PREMINT_CLOSED` (52) are **declared
and never thrown** anywhere in the frozen tree (`imports/constants.fc:13,:15`),
and on the deposit path `exc::INCORRECT_JETTON` (43) guards the pool's *own*
staked-jetton wallet (`staking_pool/main.fc:50`), which every SDK-built stake
derives from that same `lock_wallet_address`. (The chain does throw 43 elsewhere
— `main.fc:107`, an unregistered reward token on `addRewards` — but the SDK
pre-checks that one and raises a `ValidationError`.) Handle all three if you
`switch` exhaustively; do not build UI for them.

**Constructing these classes yourself** — writing a `TonProvider`, or a test
double — is what the `…Options` types are for: `JVaultErrorOptions` (`cause`) is
the base, and `ValidationErrorOptions`, `RateLimitErrorOptions`, `ApiErrorOptions`,
`ContractNotDeployedErrorOptions`, `GetMethodErrorOptions`,
`InsufficientBalanceErrorOptions`, `LimitExceededErrorOptions`,
`InsufficientTonErrorOptions` and `TransactionAbortedErrorOptions` add the typed
fields their class exposes. `WalletError` and `DepositRejectedError` take
`JVaultErrorOptions & { reason }`, with `WalletErrorReason` and
`DepositRejectionReason` naming the two vocabularies.

---

## Gotchas that will bite you

**`isActive === false` means every action on that position reverts.** The
StakeWallet clears the flag while a message to the pool is in flight and the
pool's reply restores it, so it is a transient state that lasts seconds. Claim,
unstake request, instant unstake, cancel and transfer all guard on it with
`exc::HAS_PENDING_REQUEST` (exit 56). The SDK raises `PositionBusyError` before
the wallet prompt rather than letting the user pay gas to find out. The remedy is
to wait and re-read, not to retry immediately.

**"Not indexed yet" is not a failure.** `confirm()` resolves
`{ status: 'sent' }` when the poll window expires before the transaction shows
up, and a TON transaction almost always lands after that. Treating `'sent'` as an
error is how a UI tells a user their stake was rejected while it is still being
included. `{ status: 'unknown' }` means nothing was polled at all, because the
provider has no `findTransactionByInMessage`. Only a *positive* on-chain abort
throws — as `TransactionAbortedError`, which is a rejection and not a value
precisely so it cannot be ignored.

**Wallets cap messages per transaction.** The cap is advertised per wallet in
`wallet.device.features`, and it varies widely between wallets — read the live
value, never assume one. TON Connect's documented maximum from before that
advertisement existed was 4, which is what `DEFAULT_MAX_MESSAGES` falls back to
when a wallet says nothing. `tonConnectSender` reads the live value with `maxMessagesOf` and
batches, which means a large claim can require several prompts. A
multi-prompt send is **not atomic**: the user can approve two and dismiss the
third. Re-sending the whole transaction would then repeat the first two on-chain
— for a claim that is a second claim, for a stake a second deposit. The surviving
progress is attached to the thrown error; read it with `partialSendOf(error)` and
re-send only `partial.remaining`.

**`Position.staked` is not the staker's balance — `Position.total` is.**
`jetton_balance` and `total_requested_jettons` are two *disjoint* storage slots,
and filing an unstake request MOVES an amount from the first to the second
(`stake_wallet/main.fc:194-195`), so a staker who has queued everything reads
`staked: 0n` while still owning it all. Three fields, three questions:

```
total  =  staked  +  requested            "how much do I have here"
             |           +- matured + maturing (a split of requested)
             +- available (the SAME number as `staked`, under its verb)
```

`available` is the free balance itself and **never** `staked - requested`:
subtracting double-counts the queue and under-reports what the staker can still
act on — exactly the bug live in the JVault web app's own per-period position
panel. Put `total` on the balance line and `available` in the amount field of an
unstake form.

For the same reason, `maturing` is summed independently and is never
`requested - matured`: when the `min()` cap against `total_requested_jettons`
binds, that subtraction collapses to zero and the staker's locked jettons vanish
from the UI while still being locked on-chain.

**Reward dict keys are the POOL's jetton wallet, never the master.** The pool
keys `reward_jettons` by the jetton-transfer `sender_address`, which is the
pool's own wallet for that token — while every human-facing source names a reward
token by its minter. A claim built with masters is a message the chain happily
accepts, that matches nothing, that sends zero jettons, and that still burns the
gas: `send_rewards` looks the key up and silently skips a miss. Every SDK action
takes **masters** and derives the wallets itself, and `claimRewards` refuses a
token the pool does not distribute rather than building a claim worth nothing. If
you hand-roll a claim through `lowLevel`, this is the step you must not skip.

**A reward deposit's `start_time` slot is not a start date.** The contract
rewrites it to `now()` on every sweep over a still-running deposit
(`staking_pool/functions.fc:63-73`), so it is a moving accrual cursor — the SDK
calls it `cursorTime` for that reason. The real start is
`RewardStream.originalStartTime`, which only the JVault directory has, and which
is `null` in chain-only mode. Using `cursorTime` as a start date over-reports
elapsed progress and under-reports the total.

The directory's `startTime` is always that original: the value the creator's
`ADD_REWARDS` message carried, never the contract's copy of it — the raw slot
comes back under its own name, `lastProcessedAt`. It is `number | null`, and the
`null` is an admission rather than an estimate; `totalRewards` is `null` under
exactly that condition, since a lifetime total is a function of the original
start. Both are rare. `remainingRewards` is always exact, and `status` is
derived from `lastProcessedAt`, so it is stated even when the start is not.

`totalRewards` is a FLOOR even when present: `distribution_speed` is itself a
truncating `muldiv`, so re-multiplying it by the duration under-reports by up to
one duration's worth of rounding. Like every amount on this endpoint it is net
of the pool's rewards commission, which is a markup on the distributed amount
(`rewards_to_add = muldiv(sent, 10000, 10000 + commission_bp)`).

**"No cap" has two spellings, and which one you get is a rule, not an
accident.** *A field that mirrors contract storage keeps the on-chain
`2**120-1` sentinel (`MAX_COINS`); anything derived for a caller reports
`null`.* So `Pool.maxDeposit` and `LockPeriod.tvlLimit` — read straight off the
pool, and what the contract's own `>` guards compare against — are the sentinel,
while `maxAcceptableDeposit()` returns `null` and the directory's
`PoolSummary.maxDeposit` / `LockPeriodInfo.tvlLimit` are `null`. `mergePool`
keeps the two apart on purpose. Call `isUnlimited(cap)` before rendering a cap
or dividing by one: `1.33e36` in a "Max" button, or as a progress-bar
denominator, is nonsense a user cannot interpret. Neither spelling is ever `0n`.

More generally, on the public API wire `null` means UNKNOWN and never zero: the
serializer refuses to guess a decimals exponent or a price rather than
publishing a default that would misprice a token by orders of magnitude.

**`registerRewardJettons` is irreversible.** There is no removal op; a token
registered by mistake occupies one of the pool's ten slots forever.

**One `JVault` per app.** It owns the rate limiter, the request coalescer and the
caches. A second instance doubles your RPC bill and halves your cache hit rate.

---

## Contributing

Source, issues and pull requests:
<https://github.com/JVault-app/jvault-sdk>.

```sh
pnpm install
pnpm check       # typecheck → lint → build → test → publint + attw
```

Individual steps: `pnpm test`, `typecheck`, `lint`, `build`, `verify:pkg`. The
build runs **before** the tests, not after: two suites
(`src/react/bundle.test.ts` and `test/dist-identity.test.ts`) assert against the
built `dist/` — that React never reaches the core bundle, and that both entry
points share one error taxonomy — and a stale `dist/` makes them measure the
previous commit. Everything runs from a bare clone; nothing here needs a JVault
service, an API key or a wallet.

**Two fixtures are vendored, and neither is editable by hand.** Both are
generated from things this repository cannot see — the JVault web app's live
transaction builders, and the live public API — so JVault regenerates them and
ships the result here. If one looks wrong, that is an issue to file, not a diff
to write; correcting a capture by editing it destroys the only property that
makes it worth having.

- `test/fixtures/staking-v2-golden.json` — transaction vectors produced by the
  builders behind every live stake, unstake and claim on jvault.xyz.
  `src/messages/golden.test.ts` rebuilds each one through the SDK and asserts
  the BOCs are byte-identical. A vector the SDK cannot express is a hole in the
  SDK's API, not a reason to edit the fixture, and any diff in this file is a
  chain-visible change.
- `test/fixtures/api-live-capture.json` — a byte-for-byte capture of what the
  public API v1 actually returns, decoded by `src/api/contract.test.ts`. It
  exists because the endpoint once emitted `reward_streams` while the decoder
  read `streams` and every hand-written test passed on both sides. See
  `test/fixtures/README-api-capture.md`.

Pool creation has a third gate that cannot live here at all: it builds the same
deploy payload with the SDK and with the JVault web app's own builder and
compares the BOCs byte for byte, so it has to run where both builders exist — on
JVault's side, against the published package. A change to `buildDeployPoolBody`
is a change that gate has to clear.

**The public surface.** `src/index.ts` is curated by hand — no `export *` — and
`src/client/public-surface.test.ts` writes the list out longhand. Adding a name
is a promise to keep it working; removing one is a breaking change for somebody.
Both should show up in review, which is what that test is for.

Runnable examples live in `examples/` — `quickstart.ts`, `positions.ts` and
`referral.ts`, each reading real mainnet state and printing the decoded
transaction instead of sending it. They are source-tree only, like everything
else in this section: the published tarball is `dist/`, this file, `CHANGELOG.md`
and `LICENSE`, and nothing else — so a path named on this page is a path in the
repository, not in the package you installed.

---

## License

MIT © JVault. The full text ships in the package, as `LICENSE`.

Full documentation: <https://jvault.xyz/docs/>
