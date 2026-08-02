/**
 * Read a wallet's positions in a pool: what is staked, what is queued for
 * withdrawal and when it matures, and what each position has earned.
 *
 * Run it:
 *
 *   JVAULT_WALLET=EQ… pnpm exec tsx examples/positions.ts
 *
 * Environment:
 *   JVAULT_WALLET      REQUIRED. The staker whose positions to read.
 *   TONCENTER_API_KEY  optional. Without one you are on toncenter's
 *                      anonymous 1 rps tier, which the SDK respects — the
 *                      script just takes longer.
 *   JVAULT_POOL        optional. Pin a pool instead of scanning the
 *                      biggest ones.
 *   JVAULT_SCAN        optional, default 1. How many pools (largest TVL
 *                      first) to look in when JVAULT_POOL is not set.
 *                      Each one costs a pool read plus one batched probe.
 *
 * NOTHING here signs or broadcasts. The last step builds a rewards claim
 * and prints it.
 *
 * Not part of the published package: `package.json`'s `files` ships
 * `dist/` and the licence and markdown files, and `tsconfig.build.json`
 * compiles only `src/`. It IS type-checked and linted, by
 * `tsconfig.json`.
 */
import {
  JVault,
  ToncenterProvider,
  formatAmount,
  instantUnstakeQuote,
  isJVaultError,
  splitUnstakeRequests,
} from '../src/index.js';
import type { PoolView, Position, PreparedTransaction } from '../src/index.js';

const apiKey = process.env.TONCENTER_API_KEY;
const wallet = process.env.JVAULT_WALLET;
const pinnedPool = process.env.JVAULT_POOL;
const scanCount = Number(process.env.JVAULT_SCAN ?? '1');

if (!wallet) throw new Error('Set JVAULT_WALLET to a mainnet address.');

// The default `systemClock` is what a script wants: its timers are NOT
// `unref`ed (`systemClock`, src/providers/clock.ts), so waiting behind the rate
// limiter keeps the process alive instead of letting Node exit with
// status 13 and no output. `ToncenterProviderOptions.clock` is there for
// tests (`createManualClock`), not for this.
const jvault = new JVault({
  provider: new ToncenterProvider({ ...(apiKey ? { apiKey } : {}) }),
});

/* ── 1. Which pools to look in ─────────────────────────────────────── */

const addresses = pinnedPool
  ? [pinnedPool]
  : (await jvault.getPools({ limit: scanCount, sort: '-tvl' })).map((summary) => summary.address);

if (addresses.length === 0) throw new Error('No pools to look in.');

for (const address of addresses) {
  /* ── 2. The pool ─────────────────────────────────────────────────
   *
   * Read FIRST, and not only for the header line: it resolves every
   * reward token's metadata into the client's memo, which is the only
   * way `position.pendingRewards[].jetton` comes back labelled. A
   * position read never pays a round trip for display.
   */
  const pool = await jvault.getPool(address);
  const decimals = pool.lockJetton.decimals;
  const symbol = pool.lockJetton.symbol ?? '';
  console.log(`\n══ ${pool.listing?.name ?? pool.address}`);
  console.log(`   ${pool.address}`);
  console.log(
    `   TVL ${formatAmount(pool.tvl, decimals, { maxDecimals: 2, groupSeparator: ' ' })} ${symbol}` +
      `   ${String(pool.lockPeriods.length)} lock period(s)`,
  );

  /* ── 3. The positions ────────────────────────────────────────────
   *
   * One entry per lock period this staker has on-chain state in;
   * periods they have never staked in are OMITTED, not zeroed. Costs
   * 1 + 1 + K round trips for a K-period staker whatever the pool's
   * period count is — the StakeWallet addresses are derived offline
   * from the pool read, and one batched probe says which exist.
   */
  const positions = await jvault.getPositions(pool.address, wallet);
  if (positions.length === 0) {
    console.log(`   ${wallet} holds nothing here.`);
    continue;
  }

  for (const position of positions) describePosition(position, pool);

  /* ── 4. Build a claim, and DON'T send it ─────────────────────────
   *
   * `claimRewards` with no `jettons` claims every reward token with a
   * pending amount right now. It throws a `ValidationError` when there
   * is nothing to claim, which is an ordinary state and not a failure.
   */
  const earning = positions.find((position) =>
    position.pendingRewards.some((reward) => reward.amount > 0n),
  );
  if (!earning) continue;

  try {
    const claim = await jvault.claimRewards({
      pool: pool.address,
      owner: wallet,
      lockPeriodDays: earning.lockPeriod.days,
    });
    console.log('\n   The claim a wallet would be asked to sign:');
    describeTransaction(claim);
  } catch (error) {
    if (!isJVaultError(error)) throw error;
    console.log(`\n   No claim built: ${error.message}`);
  }
}

/* ============================================================
 * Rendering
 * ============================================================ */

function describePosition(position: Position, pool: PoolView): void {
  const decimals = pool.lockJetton.decimals;
  const amount = (value: bigint): string =>
    formatAmount(value, decimals, { maxDecimals: 4, groupSeparator: ' ' });

  console.log(
    `\n   · ${String(position.lockPeriod.days)}-day period ` +
      `(x${(position.lockPeriod.rewardMultiplierPerMille / 1000).toFixed(2)} rewards)`,
  );
  console.log(`     StakeWallet   ${position.stakeWalletAddress}`);
  // `total` = `staked + requested`, the two disjoint storage slots added,
  // and the only field here that answers "how much do I have in this
  // pool". `staked` is the free slot alone — `available` IS `staked`,
  // never `staked - requested`, because filing a request MOVES an amount
  // from one slot to the other, so subtracting double-counts the queue.
  console.log(`     total         ${amount(position.total)}`);
  console.log(`       free        ${amount(position.staked)}  (to queue or force out)`);
  console.log(`       queued      ${amount(position.requested)}`);
  console.log(`       matured     ${amount(position.matured)}  (withdrawable, no commission)`);
  console.log(`       maturing    ${amount(position.maturing)}`);

  if (!position.isActive) {
    // stake_wallet/main.fc guards every op on `is_active`. It is cleared
    // while a message to the pool is in flight and restored by the
    // pool's reply, so the remedy is to wait, not to retry.
    console.log('     BUSY — a pool round trip is in flight; every action reverts (exit 56)');
  }

  for (const request of position.unstakeRequests) {
    const when = new Date(request.unlocksAt * 1000).toISOString();
    const state = request.unlocksAt <= nowSec() ? 'matured' : `unlocks ${when}`;
    console.log(`       request     ${amount(request.amount)}  ${state}`);
  }

  // The same split at a future instant — how much of the queue will have
  // matured a week from now. `Position.matured` is this projected to the
  // moment the position was read.
  const inAWeek = splitUnstakeRequests({
    requests: position.unstakeRequests,
    totalRequested: position.requested,
    lockPeriodSeconds: position.lockPeriod.seconds,
    nowSec: nowSec() + 7 * 86_400,
  });
  if (inAWeek.matured > position.matured) {
    console.log(`     in 7 days     ${amount(inAWeek.matured)} matured`);
  }

  // What leaving right now would cost. Matured requests are served first
  // and free of charge; the commission is charged only on the shortfall.
  // The Gram fee is NOT conditional on that commission — stake_wallet
  // /main.fc:218 requires it for every `force_unstake = 1` call — so it
  // is quoted even for an exit that `matured` covers completely. Such a
  // staker should be steered to `withdrawUnstaked`, which sends
  // `force_unstake = 0` and never fronts it.
  if (position.matured + position.staked > 0n) {
    const quote = instantUnstakeQuote(position, position.matured + position.staked);
    console.log(
      `     exit now      receive ${amount(quote.received)}, ` +
        `commission ${amount(quote.commission)}, ` +
        `plus ${formatAmount(quote.feeNano, 9, { maxDecimals: 3 })} GRAM fee`,
    );
  }

  for (const reward of position.pendingRewards) {
    if (reward.amount <= 0n) continue;
    // `jetton` is populated because `getPool()` ran first. Falling back
    // to the wallet address keeps the line honest rather than guessing a
    // symbol or a decimals exponent.
    const label = reward.jetton?.symbol ?? reward.poolJettonWallet;
    const shown =
      reward.jetton === null
        ? `${reward.amount.toString()} base units`
        : formatAmount(reward.amount, reward.jetton.decimals, { maxDecimals: 6 });
    console.log(`     pending       ${shown} ${label}`);
  }
}

function describeTransaction(tx: PreparedTransaction): void {
  console.log(`     summary     ${JSON.stringify(tx.summary, replacer)}`);
  console.log(`     valid until ${new Date(tx.validUntil * 1000).toISOString()}`);
  console.log(`     total value ${formatAmount(tx.totalValueNano, 9, { maxDecimals: 4 })} GRAM`);
  for (const [index, message] of tx.messages.entries()) {
    console.log(
      `     message ${String(index)}   ${message.to}  ` +
        `${formatAmount(message.valueNano, 9, { maxDecimals: 4 })} GRAM`,
    );
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** `JSON.stringify` cannot serialize a bigint; base units print raw. */
function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
