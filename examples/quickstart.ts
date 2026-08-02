/**
 * `@jvault/sdk` quickstart — read a pool, read a position, build a stake,
 * and print the transaction DECODED instead of sending it.
 *
 * Run it:
 *
 *   pnpm exec tsx examples/quickstart.ts
 *
 * Environment:
 *   TONCENTER_API_KEY  optional. Without one you are on toncenter's
 *                      anonymous 1 rps tier, which the SDK respects — the
 *                      script just takes a few seconds longer.
 *   JVAULT_WALLET      optional. Any mainnet address. With one the script
 *                      also reads that wallet's positions and builds a
 *                      real (unsent) stake transaction for it.
 *   JVAULT_POOL        optional. Pin a specific pool instead of taking
 *                      the first one the directory lists.
 *   JVAULT_API=none    optional. Chain-only mode. `getPools()` is then
 *                      the ONE call that cannot work — set JVAULT_POOL
 *                      and everything below still runs off the chain.
 *
 * NOTHING here signs or broadcasts. The last step prints the op codes and
 * fields of the message a wallet WOULD be asked to sign — which is also
 * the fastest way to see what the SDK actually puts on the wire.
 *
 * This file is not part of the published package: `package.json`'s
 * `files` ships `dist/` and the licence and markdown files, and
 * `tsconfig.build.json` compiles only `src/`. It IS type-checked and
 * linted, by `tsconfig.json`.
 */
import {
  JVault,
  OP,
  ToncenterProvider,
  formatAmount,
  fromUnits,
  isUnlimited,
  lowLevel,
  toUnits,
} from '../src/index.js';
import type { PoolView, PreparedTransaction, TonMessage } from '../src/index.js';

/** `OP` inverted: op code -> the name `core/constants.ts` gives it. */
const OP_NAMES = new Map<number, string>(
  Object.entries(OP).map(([name, code]) => [code, name]),
);

const apiKey = process.env.TONCENTER_API_KEY;
const wallet = process.env.JVAULT_WALLET;
const chainOnly = process.env.JVAULT_API === 'none';

// No custom `Clock` is needed here, and none should be: `systemClock`
// does NOT `unref()` its timers (`systemClock`, src/providers/clock.ts), so the
// rate limiter's spacing timer keeps the process alive while a script
// waits behind it. Un-refing them is what used to make a plain script
// like this one vanish mid-await with status 13 and no output.
const jvault = new JVault({
  provider: new ToncenterProvider({ ...(apiKey ? { apiKey } : {}) }),
  // Omitted by default, so the JVault directory at
  // https://jvault.xyz/api/v1 is used. `apiBaseUrl: null` is chain-only
  // mode: everything below except `getPools()` keeps working.
  ...(chainOnly ? { apiBaseUrl: null } : {}),
});

/* ── 1. Which pools exist ──────────────────────────────────────────
 *
 * The one thing the chain cannot answer without walking the factory's
 * whole history, and the only reason the directory exists.
 */

let poolAddress = process.env.JVAULT_POOL;

if (!chainOnly) {
  const pools = await jvault.getPools({ limit: 5, sort: '-tvl' });
  console.log(`\n${String(pools.length)} pools, biggest first:`);
  for (const summary of pools) {
    const decimals = summary.stakedJetton.decimals ?? 9;
    console.log(
      `  ${summary.name.padEnd(24)} ` +
        `TVL ${formatAmount(summary.tvl, decimals, { maxDecimals: 2, groupSeparator: ' ' })} ` +
        `${summary.stakedJetton.symbol ?? '?'}  ${summary.address}`,
    );
  }
  poolAddress ??= pools[0]?.address;
}

if (!poolAddress) {
  throw new Error(
    chainOnly
      ? 'Chain-only mode cannot list pools. Set JVAULT_POOL to an address.'
      : 'The directory returned no pools.',
  );
}

/* ── 2. The pool itself ────────────────────────────────────────────
 *
 * Chain state, with the directory's name/logo/prices layered on. Every
 * amount below is read from the contract — safe to compute with.
 */

const pool: PoolView = await jvault.getPool(poolAddress);
console.log(`\n${pool.listing?.name ?? pool.address}`);
console.log(`  staked jetton   ${pool.lockJetton.symbol ?? pool.lockJetton.address}`);
console.log(`  decimals        ${String(pool.lockJetton.decimals)}`);
console.log(`  TVL             ${fromUnits(pool.tvl, pool.lockJetton.decimals)}`);
// `maxDeposit` mirrors contract storage, so an uncapped pool reads
// `2**120-1` here rather than null — `isUnlimited` is the one way to
// tell that apart from a real ceiling before showing it to anyone.
console.log(`  min / max       ${fromUnits(pool.minDeposit, pool.lockJetton.decimals)} / ` +
  `${isUnlimited(pool.maxDeposit) ? 'unlimited' : fromUnits(pool.maxDeposit, pool.lockJetton.decimals)}`);
console.log(`  inited          ${String(pool.inited)}`);
console.log(`  reward streams  ${String(pool.rewardStreams.length)}`);
for (const period of pool.lockPeriods) {
  console.log(
    `  · ${String(period.days).padStart(4)} days  ` +
      `x${(period.rewardMultiplierPerMille / 1000).toFixed(2)}  ` +
      `deposit fee ${String(period.depositCommissionBps / 100)}%  ` +
      `early-exit fee ${String(period.unstakeCommissionBps / 100)}%`,
  );
}

const period = pool.lockPeriods[0];
if (!period) throw new Error(`Pool ${pool.address} offers no lock periods.`);

/* ── 3. A staker's positions ───────────────────────────────────────
 *
 * One entry per lock period that has on-chain state. Costs 1 + 1 + K
 * round trips whatever the pool's period count is: the StakeWallet
 * addresses are derived offline from the pool read.
 */

if (wallet) {
  const positions = await jvault.getPositions(pool.address, wallet);
  console.log(`\n${wallet} holds ${String(positions.length)} position(s) here:`);
  for (const position of positions) {
    const decimals = pool.lockJetton.decimals;
    console.log(
      `  · ${String(position.lockPeriod.days)} days  ` +
        // `total` is the whole holding — the two disjoint storage slots
        // added. `staked` is the FREE slot alone and reads 0 for a
        // staker who has queued everything, so it is not a balance line.
        `total ${fromUnits(position.total, decimals)}  ` +
        `free ${fromUnits(position.staked, decimals)}  ` +
        `queued ${fromUnits(position.requested, decimals)}  ` +
        `matured ${fromUnits(position.matured, decimals)}  ` +
        `${position.isActive ? 'idle' : 'BUSY (a pool round-trip is in flight)'}`,
    );
    for (const reward of position.pendingRewards.filter((entry) => entry.amount > 0n)) {
      // `jetton` is null unless a `getPool()` already labelled it: a
      // position read never pays a round trip for display.
      const label = reward.jetton?.symbol ?? reward.poolJettonWallet;
      console.log(`      pending ${reward.amount.toString()} of ${label}`);
    }
  }

  const balance = await jvault.getJettonBalance(pool.lockJetton.address, wallet);
  console.log(`  wallet balance  ${fromUnits(balance, pool.lockJetton.decimals)}`);
}

/* ── 4. Build a stake, and DON'T send it ───────────────────────────
 *
 * Every action returns a `PreparedTransaction` and nothing else — no
 * wallet prompt, no broadcast. Handing it to `jvault.send(sender, tx)`
 * is the separate, explicit step.
 */

const staker = wallet ?? pool.creatorAddress;
const amount = pool.minDeposit > 0n ? pool.minDeposit : toUnits('1', pool.lockJetton.decimals);

const transaction = await jvault.stake({
  pool: pool.address,
  owner: staker,
  amount,
  lockPeriodDays: period.days,
  // A referrer's MAIN wallet address — normally the integrator's own.
  // `undefined` simply means "no referrer".
  referrer: process.env.JVAULT_REF,
  // The guards need the staker's jetton balance, which a demo wallet
  // may not have. Skipping them keeps the script printable; a real
  // integration leaves them on.
  skipPreconditions: true,
});

console.log('\nThe transaction a wallet would be asked to sign:');
describeTransaction(transaction, pool);

/* ============================================================
 * Decoding, so the output is fields and not base64
 * ============================================================ */

function describeTransaction(tx: PreparedTransaction, context: PoolView): void {
  console.log(`  summary       ${JSON.stringify(tx.summary, replacer)}`);
  console.log(`  valid until   ${new Date(tx.validUntil * 1000).toISOString()}`);
  console.log(`  total value   ${fromUnits(tx.totalValueNano, 9)} GRAM`);
  for (const [index, message] of tx.messages.entries()) {
    console.log(`  message ${String(index)}`);
    console.log(`    to          ${message.to}`);
    console.log(`    value       ${fromUnits(message.valueNano, 9)} GRAM`);
    describeBody(message, context);
  }
}

function describeBody(message: TonMessage, context: PoolView): void {
  if (!message.payloadBoc) {
    console.log('    body        (none — a bare value transfer)');
    return;
  }
  const slice = lowLevel.fromBocBase64(message.payloadBoc).beginParse();
  const op = slice.loadUint(32);
  console.log(`    op          0x${op.toString(16)} (${OP_NAMES.get(op) ?? 'unknown'})`);

  if (op !== OP.TRANSFER_JETTON) {
    console.log(`    query_id    ${slice.loadUintBig(64).toString()}`);
    return;
  }

  // TEP-74 transfer#0f8a7ea5 — the envelope a stake and a reward deposit
  // both ride in. The pool never sees this message; it sees the forward
  // payload, after the jettons have moved.
  console.log(`    query_id    ${slice.loadUintBig(64).toString()}`);
  console.log(
    `    amount      ${fromUnits(slice.loadCoins(), context.lockJetton.decimals)} ` +
      `${context.lockJetton.symbol ?? ''}`,
  );
  console.log(`    destination ${slice.loadAddress().toString()}`);
  console.log(`    response_to ${slice.loadAddress().toString()}`);
  slice.loadMaybeRef();
  console.log(`    forward_ton ${fromUnits(slice.loadCoins(), 9)} GRAM`);

  const inner = slice.loadBit() ? slice.loadRef().beginParse() : slice;
  const innerOp = inner.loadUint(32);
  console.log(`    payload op  0x${innerOp.toString(16)} (${OP_NAMES.get(innerOp) ?? 'unknown'})`);
  if (innerOp === OP.STAKE_JETTONS) {
    // No query_id here: the pool reuses the transfer's. A second one
    // would shift `lock_period` by 64 bits and the pool would read
    // garbage.
    const seconds = inner.loadUint(32);
    console.log(`    lock_period ${String(seconds)} s (${String(seconds / 86_400)} days)`);
    const referrer = inner.loadMaybeRef();
    console.log(
      `    referrer    ${referrer ? referrer.beginParse().loadAddress().toString() : '(none)'}`,
    );
  }
}

/** `JSON.stringify` cannot serialize a bigint; base units print raw. */
function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
