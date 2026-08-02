# `@jvault/sdk` examples

Runnable scripts against **mainnet**, driven entirely by environment
variables. Every one of them reads real chain state and **prints the
decoded transaction instead of sending it** — nothing here signs or
broadcasts, and no example needs a private key.

```sh
pnpm install
pnpm exec tsx examples/quickstart.ts
```

They import from `../src/index.js`, so they exercise the working tree
rather than a build. They are **not part of the published package**:
`package.json`'s `files` ships `dist/`, `README.md`, `CHANGELOG.md`
and `LICENSE`, and `tsconfig.build.json` narrows `include` to `["src"]`.
They ARE type-checked and linted, by the root `tsconfig.json` and
`eslint.config.js` — so a rename in `src/` that these files do not survive
fails `pnpm check`.

## The scripts

| Script | What it shows |
| --- | --- |
| `quickstart.ts` | List pools, read one pool's chain state and lock periods, read a staker's positions, then build a stake and decode the message a wallet would be asked to sign — op codes, lock period, referrer and all. |
| `positions.ts` | One staker across a pool: the whole holding split into free, queued, matured and maturing, the unstake queue with unlock times, an instant-unstake quote, labelled pending rewards, and a rewards claim built but not sent. |
| `referral.ts` | Parse a `?ref=` out of a link, derive both referral contract addresses, resolve whether the code applies (`valid` / `invalid` / `self` / `locked`), read the referrer's on-chain account, and build their cross-pool claim. |

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `TONCENTER_API_KEY` | all | Optional. Without one you are on toncenter's anonymous **1 rps** tier — the SDK respects it, so scripts just run slower. With a key the SDK goes to 9 rps. |
| `JVAULT_WALLET` | `quickstart` (optional), `positions` (**required**), `referral` (optional) | A mainnet address. In `referral.ts` it is the STAKER, and without it the `self` and `locked` verdicts cannot be reached. |
| `JVAULT_POOL` | `quickstart`, `positions` | Pin one pool instead of taking the largest by TVL. Required in `quickstart.ts` when `JVAULT_API=none`. |
| `JVAULT_API` | `quickstart` | `none` selects chain-only mode (`apiBaseUrl: null`). Everything except `getPools()` keeps working. |
| `JVAULT_REF` | `quickstart`, `referral` | A referral link, query string, Telegram `start_param` or bare address. Parsing never throws. |
| `JVAULT_REFERRER` | `referral` | Whose referral account to read and claim from. Defaults to the parsed `?ref=`. |
| `JVAULT_SCAN` | `positions` | How many pools (largest first) to look in when `JVAULT_POOL` is unset. Default `1`. |

## A note on `Clock`

None of these scripts passes one, and none needs to. The default
`systemClock` deliberately does **not** `unref()` the timers it schedules
(`systemClock` in `src/providers/clock.ts`): the rate limiter spaces requests out
with those timers, and un-refing them makes a short script vanish
mid-await — Node exits as soon as the event loop holds nothing ref'd,
with status 13, no output and no error. Ref'd timers keep the process
alive exactly as long as it is genuinely waiting on the SDK.

What releases a timer is **cancellation**, not un-refing: every wait in
the package invokes the canceller `Clock.setTimeout` returns, including
on abort, so nothing outlives its `await` by more than one retry backoff
(`DEFAULT_RETRY.maxDelayMs`, 4 s).

`ToncenterProviderOptions.clock` exists for tests — pass
`createManualClock()` and drive a hundred simulated seconds in a
millisecond, asserting the real request rate instead of trusting that a
`setTimeout` was probably called.
