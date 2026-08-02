/**
 * Referrals end to end: decide whether a referrer applies to a staker,
 * look at what that referrer has earned, and build their claim.
 *
 * Run it:
 *
 *   JVAULT_REF='EQ…' pnpm exec tsx examples/referral.ts
 *
 * Environment:
 *   JVAULT_REF         optional. A referrer's MAIN wallet address — for a
 *                      real integration, its own. Getting it out of a
 *                      link is the host app's job; the SDK takes the
 *                      address.
 *   JVAULT_WALLET      optional. The STAKER. Without it the `self` and
 *                      `locked` verdicts cannot be reached, so pass it as
 *                      soon as a wallet connects in a real integration.
 *   JVAULT_REFERRER    optional. Whose referral account to read and claim
 *                      from. Defaults to the parsed `?ref=`.
 *   TONCENTER_API_KEY  optional; without one you are on the anonymous
 *                      1 rps tier.
 *
 * NOTHING here signs or broadcasts. The claim is printed, not sent.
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
  isAddress,
  isJVaultError,
} from '../src/index.js';
import type { PreparedTransaction } from '../src/index.js';

const apiKey = process.env.TONCENTER_API_KEY;
const staker = process.env.JVAULT_WALLET;

// The default clock is the right one here — see the note in positions.ts.
const jvault = new JVault({
  provider: new ToncenterProvider({ ...(apiKey ? { apiKey } : {}) }),
});

/* ── 1. The referrer ───────────────────────────────────────────────
 *
 * Whatever your app calls a referral link, what reaches the SDK is an
 * address. `resolve` below tolerates a malformed one (verdict
 * `'invalid'`), but the pure derivations in step 2 do not, so this
 * example filters first.
 */
const raw = process.env.JVAULT_REF?.trim();
const code = raw && isAddress(raw) ? raw : null;
console.log(`\nJVAULT_REF ${raw ?? '(none)'}`);
console.log(`referrer   ${code ?? '(not an address)'}`);

/* ── 2. Derive ─────────────────────────────────────────────────────
 *
 * Both derivations are pure — a hash of the owner address against code
 * this package carries — so they answer for contracts that do not exist
 * yet. That is the point: a referral contract's address is the input to
 * finding out whether it exists.
 */
if (code) {
  console.log(`ReferrerWallet  ${jvault.referral.referrerWalletOf(code)}`);
}
if (staker) {
  console.log(`InviteeWallet   ${jvault.referral.inviteeWalletOf(staker)}`);
}

/* ── 3. Resolve ────────────────────────────────────────────────────
 *
 * The website's own rules, in the website's own order, so an embedded
 * integration credits exactly the referrer jvault.xyz would. At most two
 * round trips, and none when the code is absent or is the staker.
 */
const resolution = await jvault.referral.resolve({
  code,
  ...(staker ? { owner: staker } : {}),
});
console.log(`\nverdict   ${resolution.status}  — ${explain(resolution.status)}`);
if (resolution.referrer) {
  // `referrerMainWallet` is what rides in the stake payload. The pool
  // derives the ReferrerWallet itself.
  console.log(`  on the wire   ${resolution.referrer.referrerMainWallet}`);
}
if (resolution.boundReferrerWallet) {
  console.log(`  already bound ${resolution.boundReferrerWallet}`);
}

/* Pass the RESOLUTION, not the raw string, into `stake()` when you have
 * already resolved: it is trusted as-is and costs no further round trip.
 *
 *   await jvault.stake({ pool, owner: staker, amount, lockPeriodDays,
 *                        referrer: resolution });
 *
 * A bare string works too and is validated on chain first — writing an
 * undeployed referrer into a stake is not an error the chain reports, it
 * is a referral that silently never pays.
 */

/* ── 4. The referrer's account ─────────────────────────────────────
 *
 * ONE round trip: revenue share, and per pool the invitees' weighted
 * balance and the settled unclaimed rewards.
 */
const referrer = process.env.JVAULT_REFERRER ?? code;
if (!referrer) {
  console.log('\nSet JVAULT_REF or JVAULT_REFERRER to read a referral account.');
} else {
  const account = await jvault.referral.getAccount(referrer);
  console.log(`\nreferrer  ${account.ownerAddress}`);
  console.log(`  contract      ${account.walletAddress}`);
  console.log(`  deployed      ${String(account.deployed)}`);
  console.log(`  revenue share ${String(account.revenueShareBps / 100)}%`);

  for (const share of account.pools) {
    // `poolAddress` is always null: the ReferrerWallet keys its dict by
    // `pool_id`, and turning an id into an address needs the directory.
    // Join it yourself from `getPools()` when you need a name.
    console.log(
      `  · pool #${String(share.poolId)}  invitees ${share.inviteesBalance.toString()} base units` +
        (share.hasPendingRequest || share.pendingChange !== 0n ? '  [update in flight]' : ''),
    );
    for (const reward of share.rewards) {
      if (reward.amount <= 0n) continue;
      // The SETTLED checkpoint — a LOWER BOUND on what a claim pays. The
      // exact figure needs the pool's own accumulator; see
      // `projectReferralPendingReward`.
      const shown = reward.jetton
        ? `${formatAmount(reward.amount, reward.jetton.decimals, { maxDecimals: 6 })} ${reward.jetton.symbol ?? ''}`
        : `${reward.amount.toString()} base units of ${reward.poolJettonWallet}`;
      console.log(`      settled ${shown}`);
    }
  }

  /* ── 5. Build the claim, and DON'T send it ───────────────────────
   *
   * Pools with an update in flight are excluded automatically, because a
   * single one of them aborts the whole claim (exit 56 from inside the
   * contract's loop). Naming them explicitly via `pools` turns that into
   * a `PositionBusyError` instead of a silent drop.
   */
  try {
    const claim = await jvault.referral.claimRewards({ owner: referrer });
    console.log('\nThe claim a wallet would be asked to sign:');
    describeTransaction(claim);
  } catch (error) {
    if (!isJVaultError(error)) throw error;
    console.log(`\nNo claim built: ${error.message}`);
  }
}

/* ============================================================
 * Rendering
 * ============================================================ */

function explain(status: string): string {
  switch (status) {
    case 'none':
      return 'no code was supplied';
    case 'valid':
      return 'credit this referrer';
    case 'invalid':
      return 'not an address, or its ReferrerWallet is not deployed and inited';
    case 'self':
      return 'a staker cannot refer themselves';
    case 'locked':
      return "the staker's InviteeWallet exists, so their referrer is fixed on chain";
    default:
      return '';
  }
}

function describeTransaction(tx: PreparedTransaction): void {
  console.log(`  summary     ${JSON.stringify(tx.summary, replacer)}`);
  console.log(`  valid until ${new Date(tx.validUntil * 1000).toISOString()}`);
  console.log(`  total value ${formatAmount(tx.totalValueNano, 9, { maxDecimals: 4 })} GRAM`);
  for (const [index, message] of tx.messages.entries()) {
    console.log(
      `  message ${String(index)}   ${message.to}  ` +
        `${formatAmount(message.valueNano, 9, { maxDecimals: 4 })} GRAM`,
    );
  }
}

/** `JSON.stringify` cannot serialize a bigint; base units print raw. */
function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
