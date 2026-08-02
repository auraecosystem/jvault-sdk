/**
 * `deploy_pool` — the SDK's own coverage.
 *
 * ── WHERE THE PARITY GATE LIVES ──────────────────────────────────────
 * The byte-for-byte comparison against the JVault web app's own deploy
 * builder — the live one behind every pool created on jvault.xyz — is a
 * MONEY-SAFETY GATE, and it exists, but it cannot run from here: it has
 * to BUILD both payloads, and one of the two builders is not in this
 * repository. So it runs on JVault's side, against the package published
 * from here, over every argument shape this module accepts.
 *
 * What stays here is everything the SDK can assert alone: the payload
 * decodes to what was asked for, the arguments a frozen contract would
 * bounce are refused up front, and the chain-unit API means what it says.
 *
 * The BOCs themselves are still pinned from this side too — see
 * `golden.test.ts`, which rebuilds the vendored fixture JVault generates
 * from those same production builders.
 */
import { describe, expect, it } from 'vitest';
import { Dictionary } from '@ton/core';
import type { Cell, DictionaryValue } from '@ton/core';
import { toBocBase64 } from '../core/boc.js';
import { OP } from '../core/constants.js';
import { ValidationError } from '../core/errors.js';
import { parseJettonContent } from '../chain/jetton.js';
import { buildDeployPoolBody, buildSetLockWalletBody } from './deploy.js';
import type { DeployPoolBodyArgs } from './deploy.js';

/* ── Pinned inputs ─────────────────────────────────────────────────────
 * Real mainnet addresses so a vector can be decoded against tonviewer.
 * They are the SAME inputs JVault's parity gate uses; keeping the two in
 * step is what lets a failure here be read next to a failure there.
 */
const FACTORY = 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I'; // MAINNET_POOL_FACTORY
const CREATOR = 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N';
const LOCK_JETTON = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'; // NOT
/** The pool's own jetton wallet under LOCK_JETTON — the set_lock_wallet arg. */
const POOL_LOCK_WALLET = 'EQCgSL36rB9Rrq4sEQDPXxwdHTFq1OATpAMPfi3ypK3mjUDm';

const QID = 0n;

/** `10 ** BASE.jettonDecimals`. */
const NANO = 1_000_000_000n;

const BASE: DeployPoolBodyArgs = {
  senderAddress: CREATOR,
  factoryAddress: FACTORY,
  lockJettonMaster: LOCK_JETTON,
  poolName: 'PARITY',
  jettonDecimals: 9,
  jettonSymbol: 'NOT',
  jettonFullName: 'Notcoin',
  minDeposit: 100n * NANO,
  maxDeposit: 1_000_000n * NANO,
  periods: [
    {
      days: 30,
      tvlLimit: null,
      rewardMultiplierPerMille: 1000,
      depositCommissionBps: 0,
      unstakeCommissionBps: 500,
    },
    {
      days: 90,
      tvlLimit: (3n * NANO) / 2n,
      rewardMultiplierPerMille: 2500,
      depositCommissionBps: 100,
      unstakeCommissionBps: 1000,
    },
  ],
  whitelist: [],
  rewardsCommissionBps: 200,
  creationFee: 250_000_000_000n,
  queryId: QID,
};

/* ── Decoding the payload back out ─────────────────────────────────── */

/**
 * The pool's own value of `lock_periods`, decoded with the inverse of
 * the codec `deploy.ts` writes — INLINE, never a ref. Reading it back
 * with `Dictionary.Values.Cell()` would fail, which is itself a check
 * that the inline serialization survived.
 */
interface DecodedPeriod {
  tvlLimit: bigint;
  rewardMultiplierPerMille: number;
  depositCommissionBps: number;
  unstakeCommissionBps: number;
  content: Cell | null;
}

const PERIOD_VALUE: DictionaryValue<DecodedPeriod> = {
  serialize: () => {
    throw new Error('read-only');
  },
  parse: (cs) => ({
    tvlLimit: cs.loadCoins(),
    rewardMultiplierPerMille: cs.loadUint(16),
    depositCommissionBps: cs.loadUint(16),
    unstakeCommissionBps: cs.loadUint(16),
    content: cs.loadMaybeRef(),
  }),
};

/** Everything the deploy body carries, decoded back out of the BOC. */
function decodeDeploy(body: Cell): {
  nft: ReturnType<typeof parseJettonContent>;
  minters: Array<ReturnType<typeof parseJettonContent>>;
  periodSeconds: number[];
  periods: DecodedPeriod[];
} {
  const transfer = body.beginParse();
  transfer.loadUint(32); // op::TRANSFER_JETTON
  transfer.loadUintBig(64); // query_id
  transfer.loadCoins(); // creation fee
  transfer.loadAddress(); // factory
  transfer.loadAddress(); // response destination
  transfer.loadMaybeRef(); // custom payload
  transfer.loadCoins(); // forward_ton_amount
  if (!transfer.loadBit()) throw new Error('expected a ref forward payload');

  const payload = transfer.loadRef().beginParse();
  payload.loadUint(32); // op::DEPLOY_NEW_POOL
  payload.loadAddress(); // lock jetton master
  payload.loadCoins(); // min_deposit
  payload.loadCoins(); // max_deposit
  const periods = payload.loadDict(Dictionary.Keys.Uint(32), PERIOD_VALUE);
  payload.loadMaybeRef(); // whitelist
  payload.loadUint(16); // rewards_commission
  const nft = payload.loadMaybeRef();
  if (!nft) throw new Error('expected an NFT content cell');

  return {
    nft: parseJettonContent(nft),
    minters: [...periods.values()].map((value) => {
      if (!value.content) throw new Error('expected minter content');
      return parseJettonContent(value.content);
    }),
    periodSeconds: [...periods.keys()],
    periods: [...periods.values()],
  };
}

/* ── What the SDK adds: an arbitrary image URL ──────────────────────── */

const EXTERNAL = 'https://cdn.example.test/logos/parity-pool.png';

describe('deploy_pool with an external image', () => {
  it('changes the BOC and round-trips through the content parser', () => {
    const withDefault = buildDeployPoolBody(BASE);
    const withExternal = buildDeployPoolBody({ ...BASE, imageUrl: EXTERNAL });
    expect(toBocBase64(withExternal)).not.toBe(toBocBase64(withDefault));

    const { nft, periodSeconds } = decodeDeploy(withExternal);
    expect(nft.image).toBe(EXTERNAL);
    // Everything else is untouched — in particular the `uri` a pool's
    // off-chain metadata resolves through, and the lock periods.
    expect(nft.name).toBe(BASE.poolName);
    expect(nft.description).toBe('This staking pool was created on JVault.xyz');
    expect(nft.contentUri).toBe(`https://jvault.xyz/staking/v2/pool_content?f=${FACTORY}&i=`);
    expect(periodSeconds).toEqual([30 * 86_400, 90 * 86_400]);

    expect(decodeDeploy(withDefault).nft.image).toBe(
      'https://jvault.xyz/media/staking_v2/images/mainnet_PARITY.webp',
    );
  });

  it('applies `imageUrl` to every st-jetton minter, and `minterImageUrl` overrides it', () => {
    const shared = decodeDeploy(buildDeployPoolBody({ ...BASE, imageUrl: EXTERNAL }));
    expect(shared.minters.map((minter) => minter.image)).toEqual([EXTERNAL, EXTERNAL]);
    // The minters differ from the pool NFT in every other respect.
    expect(shared.minters.map((minter) => minter.symbol)).toEqual(['st-NOT-30D', 'st-NOT-90D']);

    const split = decodeDeploy(
      buildDeployPoolBody({
        ...BASE,
        imageUrl: EXTERNAL,
        minterImageUrl: 'https://cdn.example.test/logos/st-token.png',
      }),
    );
    expect(split.nft.image).toBe(EXTERNAL);
    expect(split.minters.map((minter) => minter.image)).toEqual([
      'https://cdn.example.test/logos/st-token.png',
      'https://cdn.example.test/logos/st-token.png',
    ]);
  });

  it('refuses a URL that could never be rendered — it would be permanent', () => {
    for (const bad of [
      'http://cdn.example.test/a.png',
      'data:image/png;base64,AAAA',
      'javascript:alert(1)',
      '//cdn.example.test/a.png',
      'https://cdn.example.test/a b.png',
      `https://cdn.example.test/${'x'.repeat(600)}.png`,
    ]) {
      expect(() => buildDeployPoolBody({ ...BASE, imageUrl: bad })).toThrow(ValidationError);
    }
    // …and the same rule applies to the minters' own image.
    expect(() => buildDeployPoolBody({ ...BASE, minterImageUrl: 'javascript:alert(1)' })).toThrow(
      ValidationError,
    );
  });

  it('refuses a deploy the factory would bounce', () => {
    // max_deposit < min_deposit — pool_factory/functions.fc:18, exit 42.
    expect(() => buildDeployPoolBody({ ...BASE, minDeposit: 10n, maxDeposit: 5n })).toThrow(
      ValidationError,
    );
    // The fee must EQUAL factory.creation_fee — main.fc:41, exit 46.
    expect(() => buildDeployPoolBody({ ...BASE, creationFee: 0n })).toThrow(ValidationError);
    // A pool with no lock periods deploys no minters and accepts nothing.
    expect(() => buildDeployPoolBody({ ...BASE, periods: [] })).toThrow(ValidationError);
  });
});

/* ── What the chain-unit API buys ──────────────────────────────────── */

describe("deploy_pool in the chain's own units", () => {
  it('refuses 0 as a ceiling — `null` is how "uncapped" is spelled', () => {
    // The previous API took human units where `0` MEANT uncapped, so a
    // ported call must fail loudly rather than deploy a pool that
    // rejects every stake.
    expect(() => buildDeployPoolBody({ ...BASE, maxDeposit: 0n })).toThrow(ValidationError);
    expect(() =>
      buildDeployPoolBody({ ...BASE, periods: [{ ...BASE.periods[0]!, tvlLimit: 0n }] }),
    ).toThrow(ValidationError);
  });

  it('writes the exact bps it was handed', () => {
    // The site's float path does NOT: `0.0029 * 10000` is
    // 2899.9999999999995 in IEEE 754 and it truncates, so a creator who
    // asks jvault.xyz for a 0.29% fee gets 0.28%. 1271 of the 10000
    // two-decimal percentages land that way, and taking the integer here
    // is what removes the whole failure mode. JVault's own gate pins the
    // site's half of that divergence; this pins the SDK's.
    const periods = decodeDeploy(
      buildDeployPoolBody({
        ...BASE,
        periods: [{ ...BASE.periods[0]!, unstakeCommissionBps: 29 }],
      }),
    ).periods;
    expect(periods[0]?.unstakeCommissionBps).toBe(29);
  });
});

/* ── The recovery path ─────────────────────────────────────────────── */

describe('set_lock_wallet', () => {
  it('is a bare take_wallet_address the pool can init from', () => {
    const cs = buildSetLockWalletBody(POOL_LOCK_WALLET, QID).beginParse();
    expect(cs.loadUint(32)).toBe(OP.TAKE_WALLET_ADDRESS);
    expect(cs.loadUintBig(64)).toBe(QID);
    expect(cs.loadAddress().toString({ urlSafe: true, bounceable: true })).toBe(POOL_LOCK_WALLET);
    expect(cs.remainingBits).toBe(0);
  });
});
