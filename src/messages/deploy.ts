import { Dictionary, beginCell } from '@ton/core';
import type { Cell } from '@ton/core';
import { parseAddress, toFriendly } from '../core/address.js';
import {
  assertNonEmptyArray,
  assertNonEmptyString,
  assertNonNegative,
  assertPositive,
  assertUintInRange,
} from '../core/assert.js';
import { buildContentDict } from '../core/content.js';
import {
  COMMISSION_DIVIDER,
  GAS_DEPLOY_POOL_V2,
  JVAULT_HOST,
  JVAULT_MEDIA_URL,
  MAX_COINS,
  OP,
  SECONDS_PER_DAY,
} from '../core/constants.js';
import { addressListDict } from '../core/dict.js';
import { ValidationError } from '../core/errors.js';
import { nextQueryId } from '../core/query-id.js';
import { buildJettonTransferBody } from './jetton.js';

/**
 * Pool creation: the two messages that bring a StakingPool into
 * existence, and the one place a third party can put THEIR OWN branding
 * on a JVault pool.
 *
 * ── WHAT THIS PORTS ──────────────────────────────────────────────────
 * The JVault web app's own deploy builder — the live one behind every
 * pool created on jvault.xyz — which in turn mirrors, verbatim,
 * JVault's server-side payload code: the op-code, gas and divider
 * table, the cell builders (`build_send_jettons`, `build_content_dict`,
 * `build_addr_list`), the factory's `get_deploy_pool_payload`, the
 * pool's `get_set_wallet_payload`, the `DeployLockPeriodsValue` dict
 * codec and the NFT / minter content helpers.
 *
 * That port is GATED, not merely asserted: a byte-for-byte comparison
 * against the web app's builder runs on JVault's side, in the repository
 * that owns it. It covers the canonical-image default and an explicit
 * canonical `imageUrl`, both deposit sentinels, a whitelist, a
 * 6-decimal jetton, a single-period pool with a fractional TVL cap, a
 * non-zero `query_id`, and `set_lock_wallet`. See `deploy.test.ts` for
 * what is checked from here.
 *
 * ── WHERE THE TWO DELIBERATELY DIVERGE ───────────────────────────────
 * In exactly one place, and it is pinned by its own case in that gate.
 * The web app takes each commission as a FLOAT FRACTION and truncates
 * `fraction * 10000` to get basis points. `0.0029` — 0.29% — is
 * `28.999999999999996` in IEEE 754, so it lands on 28 bp instead of 29.
 * This module takes the integer bps and writes it, so it writes 29.
 * The SDK is the correct one; do not "restore parity" by reintroducing
 * the float.
 *
 * Every OTHER input shape is byte-identical, and any new diff is a
 * chain-visible change.
 *
 * ── THE PAYLOAD IS READ BY A FROZEN CONTRACT ─────────────────────────
 * pool_factory/functions.fc:13-78 parses the inner payload field by
 * field in the order written below, then packs the pool's storage from
 * it. Every offset here is therefore load-bearing, and three of its
 * guards are re-run locally:
 *   - `max_deposit >= min_deposit`               (:18, exit 42)
 *   - `rewards_commission >= min_rewards_commission` (:49, exit 45)
 *   - the fee transfer must equal `creation_fee` exactly
 *     (pool_factory/main.fc:41, exit 46)
 *
 * ── DEPLOY IS ONE TRANSACTION ────────────────────────────────────────
 * A pool must learn its OWN jetton wallet for the staked token before it
 * will accept a stake, and it normally learns it WITHOUT any help:
 *
 *   1. The factory writes the jetton MASTER into the pool's
 *      `lock_wallet_address` slot with `init? = 0`
 *      (pool_factory/functions.fc:53-58).
 *   2. The pool's uninited code, still running inside the deploy
 *      message, sends that master a TEP-89 `provide_wallet_address`
 *      naming itself (other/staking_pool_uninited.fc:15-22).
 *   3. The master answers `take_wallet_address` straight to the pool.
 *      staking_pool/main.fc:195 accepts a sender that is either
 *      `lock_wallet_address` — which at that moment IS the master — or
 *      the creator, so the reply lands, the real wallet is stored,
 *      `init?` flips and the creator gets a "Deploy successfull" comment.
 *
 * So for any staked jetton with standard TEP-89 discovery,
 * `buildDeployPoolBody` is the whole deploy.
 * {@link buildSetLockWalletBody} is the RECOVERY path for the cases that
 * handshake cannot complete: a master that does not implement discovery,
 * or a reply that never arrived (the bounce is caught at main.fc:23-29).
 * Sending it to a pool that already inited is not a harmless extra
 * message — it throws `EXIT_CODES.ALREADY_INITED` (59, main.fc:197).
 */

/**
 * The pool's off-chain description, baked into the NFT content.
 *
 * **Deliberately not parameterized.** It is a provenance string, not
 * copy: a pool created through this SDK is a pool created on JVault, and
 * every consumer that reads the NFT content expects to find it. There is
 * no configuration story for it that is not just "write your own content
 * dict", and the field costs a caller nothing to ignore.
 */
const POOL_DESCRIPTION = 'This staking pool was created on JVault.xyz';

/**
 * TEP-64 `uri` of the pool NFT: JVault's per-index content endpoint.
 *
 * **Deliberately not parameterized either, and for a much harder
 * reason.** This URL is signed into IMMUTABLE on-chain metadata, and
 * `staking/v2/pool_content` is pinned as a PERMANENT route on JVault's
 * side, precisely because already minted pools point at it forever. A
 * caller who redirected it at their own host would be committing that
 * host to serving JVault's NFT
 * metadata contract for the life of the pool — with no way to correct it
 * afterwards. Branding belongs in {@link DeployPoolBodyArgs.imageUrl},
 * which is a leaf value nothing resolves against.
 *
 * The trailing `&i=` is not a typo: explorers append the NFT index.
 */
function poolContentUri(factoryAddress: string): string {
  return `${JVAULT_HOST}/staking/v2/pool_content?f=${toFriendly(factoryAddress)}&i=`;
}

/**
 * Longest `imageUrl` accepted. Snake encoding would happily spill a
 * megabyte across a ref chain; a URL this long is a mistake, and one
 * that can never be edited out of the pool's content.
 */
const MAX_IMAGE_URL_LENGTH = 512;

/**
 * One lock period offered by the new pool.
 *
 * Every field is the CHAIN'S OWN unit, the same one the read side reports
 * (`LockPeriod.rewardMultiplierPerMille`, `.depositCommissionBps`, …), so
 * a pool's configuration round-trips through read → deploy without a
 * conversion the caller has to get right. The one exception is `days`,
 * which the whole SDK speaks in place of the on-chain seconds.
 */
export interface DeployPoolPeriod {
  /**
   * DAYS — the SDK's public unit. The dict key on the wire is
   * `days * SECONDS_PER_DAY`, and it is what every later message keys by.
   */
  days: number;
  /**
   * TVL cap for this period, in the staked jetton's BASE units, or `null`
   * for uncapped — which writes {@link MAX_COINS}, the on-chain
   * "unlimited" sentinel the contract uses because it cannot spell "no
   * cap". `0n` is refused: it would deploy a period that rejects every
   * stake (staking_pool/main.fc:76-77), which is never what `0` meant.
   */
  tvlLimit: bigint | null;
  /**
   * Reward weight, PER MILLE: `1000` is 1.0x, `1500` is 1.5x. uint16.
   * Same unit as {@link import('../domain/types.js').LockPeriod.rewardMultiplierPerMille}.
   */
  rewardMultiplierPerMille: number;
  /** Deposit fee in BASIS POINTS: `100` is 1%. uint16, at most 10000. */
  depositCommissionBps: number;
  /** Early-exit fee in BASIS POINTS: `500` is 5%. uint16, at most 10000. */
  unstakeCommissionBps: number;
}

export interface DeployPoolBodyArgs {
  /** The creator. Becomes the pool's `creator_address` and gets the excess. */
  senderAddress: string;
  /** The PoolFactory the pool descends from. See `MAINNET_POOL_FACTORY`. */
  factoryAddress: string;
  /** MASTER of the jetton to be staked. */
  lockJettonMaster: string;
  /**
   * The pool's name. Also the slug in its jvault.xyz URL and in the
   * default logo path, so it is conventionally UPPERCASE and unique —
   * the CONTRACT enforces neither (JVault's indexer de-duplicates by
   * appending `-2`, `-3`, …).
   */
  poolName: string;
  /**
   * Decimals of the staked jetton. Nothing here is scaled by it — every
   * amount is already in base units — but the st-jetton minters carry it
   * in their own TEP-64 content, so it still has to be right.
   */
  jettonDecimals: number;
  /** Ticker of the staked jetton, e.g. `JVT`. Used to name the st-jettons. */
  jettonSymbol: string;
  /** Display name of the staked jetton, used in the st-jetton description. */
  jettonFullName: string;
  /** Minimum stake in the staked jetton's BASE units. `0n` = no minimum. */
  minDeposit: bigint;
  /**
   * Maximum stake in BASE units, or `null` for uncapped ({@link MAX_COINS}).
   * `0n` is refused for the same reason as {@link DeployPoolPeriod.tvlLimit}:
   * it is a pool nobody can stake into, not an absent ceiling.
   */
  maxDeposit: bigint | null;
  /** At least one; the factory deploys one st-jetton minter per entry. */
  periods: readonly DeployPoolPeriod[];
  /**
   * Addresses allowed to stake. Empty (the default, and every mainnet
   * pool) means OPEN — the contract cannot express "nobody".
   */
  whitelist?: readonly string[];
  /**
   * JVault's cut of reward deposits, in BASIS POINTS (`200` = 2%).
   *
   * The factory's guard is `>= min_rewards_commission`
   * (pool_factory/functions.fc:49, exit 45) — that is
   * `FactoryStorage.minRewardsCommissionBps`, read it from
   * {@link import('../chain/factory.js').readFactoryStorage}.
   * `baseRewardsCommissionBps` is the SDK's own suggested default, never
   * below the floor, and is what `deployPool` passes when this is
   * omitted; it is safe but it is not the guard.
   */
  rewardsCommissionBps: number;
  /**
   * `factory.creationFee`, in JVT base units. The factory compares it for
   * EXACT equality (pool_factory/main.fc:41), so it must come from a
   * fresh read and not from a cache of unknown age.
   */
  creationFee: bigint;
  /**
   * **IMMUTABLE.** An absolute `https://` URL for the pool's logo,
   * written to the `image` key of the pool NFT's content and — unless
   * {@link minterImageUrl} overrides it — of every st-jetton minter's
   * content.
   *
   * Omit it and the canonical JVault path is used:
   * `https://jvault.xyz/media/staking_v2/images/mainnet_<POOL NAME>.webp`,
   * which is where jvault.xyz's own logo upload puts the file. The
   * default is byte-identical to what production writes.
   *
   * Two things are worth knowing before passing one:
   *  - It is IMMUTABLE. The content dict is packed into the pool's
   *    storage at deploy and there is no op that rewrites it.
   *  - JVault does not hotlink it. Its indexer mirrors the image onto
   *    JVault's own media host, and refuses anything that is not plain
   *    `https` — which is why this builder refuses it too, rather than
   *    letting an unusable URL become permanent.
   */
  imageUrl?: string;
  /**
   * Logo for the st-jetton minters (the receipt tokens a staker holds),
   * if it should differ from {@link imageUrl}. Defaults to `imageUrl`.
   */
  minterImageUrl?: string;
  /** Defaults to a fresh `nextQueryId()`. Pin it to make output deterministic. */
  queryId?: bigint;
}

/**
 * Reject anything that cannot be a fetchable image URL BEFORE it becomes
 * permanent.
 *
 * `https` only, no exceptions: a `data:` or `javascript:` value would be
 * a stored-XSS payload handed to every wallet and explorer that renders
 * the pool, and plain `http` is blocked by the mixed-content rules of
 * every browser that would display it. JVault's own mirror applies the
 * same rule server-side.
 */
function assertImageUrl(url: string, name: string): string {
  assertNonEmptyString(url, name);
  if (url.length > MAX_IMAGE_URL_LENGTH) {
    throw new ValidationError(
      `${name} must be at most ${String(MAX_IMAGE_URL_LENGTH)} characters; it is written into ` +
        'immutable on-chain content and cannot be edited afterwards',
      { value: url },
    );
  }
  if (!url.startsWith('https://')) {
    throw new ValidationError(
      `${name} must be an absolute https:// URL (got ${url.slice(0, 32)}…). Wallets and ` +
        'explorers will not load anything else, and JVault will not mirror it.',
      { value: url },
    );
  }
  // Whitespace and control characters survive `startsWith` but break
  // every consumer that parses the URL, so they are refused here rather
  // than baked in.
  if (/[\s<>"]/.test(url)) {
    throw new ValidationError(`${name} must not contain whitespace or <>" characters`, {
      value: url,
    });
  }
  return url;
}

/** Where jvault.xyz's own logo upload puts a pool's file. */
function canonicalImageUrl(poolName: string): string {
  return `${JVAULT_MEDIA_URL}staking_v2/images/mainnet_${poolName}.webp`;
}

/**
 * The pool NFT's content — what an explorer shows for the pool itself,
 * and what JVault's indexer reads `name` and `lock_jetton_address` out of
 * at discovery.
 */
function nftContent(args: DeployPoolBodyArgs, imageUrl: string): Cell | null {
  return buildContentDict({
    name: args.poolName,
    description: POOL_DESCRIPTION,
    image: imageUrl,
    uri: poolContentUri(args.factoryAddress),
    // JVault's own extension: the staked jetton's MASTER. The indexer
    // has no other way to learn it (the pool's own storage slot holds a
    // jetton WALLET), so an absent or wrong value leaves the pool
    // pointing at the burn address in the directory.
    lock_jetton_address: toFriendly(args.lockJettonMaster),
  });
}

/** One st-jetton minter's content: the receipt token for one lock period. */
function minterContent(
  args: DeployPoolBodyArgs,
  periodSeconds: number,
  imageUrl: string,
): Cell | null {
  const days = Math.floor(periodSeconds / SECONDS_PER_DAY);
  return buildContentDict({
    name: `${args.jettonSymbol} staked on JVault.xyz`,
    symbol: `st-${args.jettonSymbol}-${String(days)}D`,
    decimals: String(args.jettonDecimals),
    image: imageUrl,
    description:
      `These jettons confirm ownership of ${args.jettonFullName} staked on JVault.xyz.\n` +
      `Staking pool link: ${JVAULT_HOST}/staking/v2/stake/${args.poolName}`,
  });
}

/**
 * `lock_periods`, `uint32 -> DeployLockPeriodsValue`.
 *
 * The value is serialized **INLINE** into the dict leaf, not behind a
 * ref. That is what pytoniq's `HashMap` with a `value_serializer` does
 * (JVault's own `DeployLockPeriodsValue` serializer writes straight onto
 * `dest`), and what the factory reads back with a bare
 * `period_info~load_coins()` (pool_factory/functions.fc:23). Using
 * `Dictionary.Values.Cell()` would add one ref cell per period, change
 * the whole cell tree, and produce a BOC the factory parses as garbage.
 *
 * TL-B:
 *   `tvl_limit:(VarUInteger 16) reward_multiplier:uint16
 *    deposit_commission:uint16 unstake_commission:uint16
 *    jetton_content:(Maybe ^Cell)`
 */
function lockPeriodsDict(
  args: DeployPoolBodyArgs,
  minterImageUrl: string,
): Dictionary<number, Cell> {
  const dict = Dictionary.empty<number, Cell>(Dictionary.Keys.Uint(32), {
    serialize: (src, dest) => {
      dest.storeSlice(src.beginParse());
    },
    parse: (src) => src.asCell(),
  });

  for (const period of args.periods) {
    const periodSeconds = assertUintInRange(
      period.days * SECONDS_PER_DAY,
      0xffff_ffff,
      'period.days * 86400',
    );

    const value = beginCell()
      .storeCoins(uncappedOr(period.tvlLimit, `period ${String(period.days)}d tvlLimit`))
      .storeUint(
        assertUintInRange(period.rewardMultiplierPerMille, 0xffff, 'rewardMultiplierPerMille'),
        16,
      )
      .storeUint(assertCommissionBps(period.depositCommissionBps, 'depositCommissionBps'), 16)
      .storeUint(assertCommissionBps(period.unstakeCommissionBps, 'unstakeCommissionBps'), 16)
      .storeMaybeRef(minterContent(args, periodSeconds, minterImageUrl))
      .endCell();
    dict.set(periodSeconds, value);
  }
  return dict;
}

/**
 * A ceiling: `null` becomes the on-chain "unlimited" sentinel, a positive
 * value passes through, and `0n` is refused.
 *
 * Zero is refused rather than reinterpreted because the previous API took
 * human units where `0` MEANT uncapped. Silently keeping that meaning for
 * `0n` would make a real zero unexpressible; silently taking it
 * literally would turn a ported call into a pool that rejects every
 * stake. Neither is a good failure, so it is a loud one.
 */
function uncappedOr(limit: bigint | null | undefined, field: string): bigint {
  if (limit === null || limit === undefined) return MAX_COINS;
  if (limit === 0n) {
    throw new ValidationError(
      `${field} is 0 — pass null for "no cap". A zero ceiling deploys a pool ` +
        `nothing can be staked into.`,
      { value: limit },
    );
  }
  assertPositive(limit, field);
  return limit;
}

/**
 * A uint16 commission, capped at 100%.
 *
 * The contract has no upper guard of its own: it computes
 * `muldiv(amount, commission, 10000)` (staking_pool/main.fc:72) and
 * subtracts the result, so anything past 10000 takes more than was sent
 * and the arithmetic goes negative.
 */
function assertCommissionBps(bps: number, field: string): number {
  return assertUintInRange(bps, Number(COMMISSION_DIVIDER), field);
}

/**
 * The inner payload the factory acts on, carried as the
 * `forward_payload` of the creation-fee transfer.
 *
 * TL-B (pool_factory/functions.fc:13-51):
 *   `deploy_new_pool#da861f17 lock_jetton:MsgAddress
 *      min_deposit:(VarUInteger 16) max_deposit:(VarUInteger 16)
 *      lock_periods:(HashmapE 32 LockPeriod) whitelist:(HashmapE 267 Unit)
 *      rewards_commission:uint16 nft_content:(Maybe ^Cell)`
 *
 * The first address field is named `lock_wallet_address` in the contract
 * and the factory copies it straight into that storage slot — but what
 * belongs there at deploy time is the jetton MASTER. The pool overwrites
 * it with its real jetton wallet when `set_lock_wallet` lands; until
 * then it is `init? = 0` and rejects every stake.
 */
export function buildDeployPoolPayload(args: DeployPoolBodyArgs): Cell {
  assertNonEmptyString(args.poolName, 'poolName');
  assertNonEmptyString(args.jettonSymbol, 'jettonSymbol');
  assertNonEmptyString(args.jettonFullName, 'jettonFullName');
  assertUintInRange(args.jettonDecimals, 255, 'jettonDecimals');
  assertNonEmptyArray(args.periods, 'periods');

  const imageUrl =
    args.imageUrl === undefined
      ? canonicalImageUrl(args.poolName)
      : assertImageUrl(args.imageUrl, 'imageUrl');
  const minterImageUrl =
    args.minterImageUrl === undefined
      ? imageUrl
      : assertImageUrl(args.minterImageUrl, 'minterImageUrl');

  const minDeposit = args.minDeposit;
  assertNonNegative(minDeposit, 'minDeposit');
  const maxDeposit = uncappedOr(args.maxDeposit, 'maxDeposit');
  if (maxDeposit < minDeposit) {
    // pool_factory/functions.fc:18 — the factory bounces the whole
    // creation fee back with exit 42 rather than deploying.
    throw new ValidationError(
      `maxDeposit (${String(args.maxDeposit)}) must be at least minDeposit ` +
        `(${String(args.minDeposit)}); the factory rejects the deploy with exit 42`,
      { value: args.maxDeposit },
    );
  }

  return beginCell()
    .storeUint(OP.DEPLOY_NEW_POOL, 32)
    .storeAddress(parseAddress(args.lockJettonMaster))
    .storeCoins(minDeposit)
    .storeCoins(maxDeposit)
    // `storeDict` already writes the HashmapE maybe-bit (1 + ref, or a
    // single 0 for an empty dict) — the same thing pytoniq's
    // `store_dict(HashMap.serialize())` does. Never add a manual bit.
    .storeDict(lockPeriodsDict(args, minterImageUrl))
    .storeDict(addressListDict(args.whitelist ?? []))
    .storeUint(assertCommissionBps(args.rewardsCommissionBps, 'rewardsCommissionBps'), 16)
    .storeMaybeRef(nftContent(args, imageUrl))
    .endCell();
}

/**
 * The complete body the creator signs: a TEP-74 transfer of exactly
 * `creationFee` JVT to the factory, carrying the deploy payload.
 *
 * It is addressed to the CREATOR'S OWN fee-jetton wallet, not to the
 * factory — resolving that wallet is a chain read and lives a layer up
 * (`client/actions.ts::deployPool`).
 *
 * This is normally the ONLY transaction a deploy needs: the pool
 * completes its own TEP-89 wallet discovery from inside this message.
 *
 * A `creationFee` of zero is refused: the factory requires the
 * transferred amount to EQUAL its `creation_fee` (pool_factory/main.fc:41)
 * and a zero-amount TEP-74 transfer is not a thing every jetton wallet
 * will even emit.
 */
export function buildDeployPoolBody(args: DeployPoolBodyArgs): Cell {
  assertPositive(args.creationFee, 'creationFee');
  return buildJettonTransferBody({
    amount: args.creationFee,
    destination: args.factoryAddress,
    responseDestination: args.senderAddress,
    forwardTonAmount: GAS_DEPLOY_POOL_V2,
    forwardPayload: buildDeployPoolPayload(args),
    forwardPayloadMode: 'ref',
    ...(args.queryId === undefined ? {} : { queryId: args.queryId }),
  });
}

/**
 * **Recovery only.** Tell a pool its own jetton wallet for the staked
 * token, flipping `init?` by hand.
 *
 * A deploy does this for itself — the pool asks the staked jetton's
 * master for its own wallet over TEP-89 from inside the deploy message —
 * so this is needed only when the pool is still `init? == false` after the deploy
 * has confirmed, which happens when the staked jetton's master does not
 * implement TEP-89 discovery or its reply never arrived. **Check `init?`
 * first** (`readPoolStorage(...).inited`, or `JVault#getPool(...).inited`):
 * sending this to a pool that already inited throws
 * `EXIT_CODES.ALREADY_INITED` (59, staking_pool/main.fc:197) and burns
 * the gas.
 *
 * `init?` is the ONLY correct test. A non-empty `lock_wallet_address` is
 * not one — the factory seeds that slot with the jetton MASTER, so it is
 * populated from the moment the pool exists.
 *
 * TL-B (staking_pool/main.fc, `op::TAKE_WALLET_ADDRESS`):
 *   `take_wallet_address#d1735400 query_id:uint64 wallet:MsgAddress`
 *
 * It reuses TEP-89's opcode but is sent by the creator rather than by a
 * jetton master; main.fc:195 accepts either sender.
 *
 * @param lockWalletAddress the POOL'S OWN jetton wallet under the staked
 *   jetton's master — `get_wallet_address(master, pool)`, NOT the
 *   creator's wallet and NOT the master. There is no on-chain check that
 *   catches a wrong one, and it cannot be corrected afterwards.
 */
export function buildSetLockWalletBody(lockWalletAddress: string, queryId?: bigint): Cell {
  return beginCell()
    .storeUint(OP.TAKE_WALLET_ADDRESS, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .storeAddress(parseAddress(lockWalletAddress))
    .endCell();
}
