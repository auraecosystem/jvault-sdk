/**
 * Every constant the SDK relies on, each traced to the line of frozen
 * contract source that defines it, or to the value production attaches.
 *
 * Contract source root used by the citations below — the public
 * staking-v2 repository, <https://github.com/JVault-app/staking-v2>:
 *   src/contracts/
 *
 * A citation that begins `src/` is relative to that REPOSITORY root
 * instead, and names something outside the contracts themselves (the
 * TypeScript wrappers). There is exactly one, on
 * {@link MAINNET_POOL_FACTORY}.
 *
 * Nothing outside this file may contain a bare numeric literal with
 * on-chain meaning. If you need a new number, add it here with its
 * `file:line`, or it is a guess.
 */

/* ============================================================
 * Op codes (uint32)
 *
 * Source: imports/constants.fc:70-130.
 *
 * DELIBERATELY OMITTED — declared in constants.fc but referenced by ZERO
 * live FunC code (verified by grepping `op::<NAME>` across every .fc file
 * outside constants.fc itself). Shipping them would imply the chain
 * accepts messages it silently bounces:
 *   op::GET_STATIC_DATA        0x2fcb26a2  (:73)
 *   op::REPORT_STATIC_DATA     0x8b771735  (:74)
 *   op::SEND_UNSTAKED_JETTONS  0xfb232bc3  (:98)
 *   op::APPROVE_STAKE          0x919de781  (:99)
 *   op::CONFIRM_TRANSFER       0xbc85eb11  (:112)
 *   op::UPDATE_UNINITED_CODE   0x7c2e94e0  (:122)
 *   op::SEND_COMMISSIONS       0xb96adaea  (:124)
 * ============================================================ */

/** Messages a JVault contract accepts or emits. */
export const OP = {
  /* Common — imports/constants.fc:72-77 */
  GET_STORAGE_DATA: 0x5b88e5cc, // :75
  REPORT_STORAGE_DATA: 0xaab4a8ef, // :76
  EXCESSES: 0xd53276db, // :77

  /* Jettons (TEP-74 / TEP-89) — imports/constants.fc:79-84 */
  TRANSFER_JETTON: 0x0f8a7ea5, // :80
  TRANSFER_NOTIFICATION: 0x7362d09c, // :81
  PROVIDE_WALLET_ADDRESS: 0x2c76b973, // :82
  TAKE_WALLET_ADDRESS: 0xd1735400, // :83
  BURN_JETTON: 0x595f07bc, // :84

  /* Admin — imports/constants.fc:86-92 */
  SEND_ANY_MESSAGE: 0xa47d989c, // :87
  SEND_MESSAGE_WITH_STATE_INIT: 0x17d4fa4c, // :88
  SET_CODE: 0xe2d2d211, // :89
  WITHDRAW_TON: 0x37726bdb, // :90
  WITHDRAW_JETTON: 0x11c09682, // :91
  DEACTIVATE_WALLET: 0x4b14c485, // :92

  /* StakingPool — imports/constants.fc:94-103 */
  /** Rides as the jetton-transfer forward_payload, NOT as a direct message. */
  STAKE_JETTONS: 0xe3a06989, // :95
  /** Also a forward_payload op: fund a reward stream. */
  ADD_REWARDS: 0xdb16ac95, // :96
  SEND_CLAIMED_REWARDS: 0x44bc1fe3, // :97
  CANCEL_STAKE: 0x9eada1d9, // :100
  ADD_REWARD_JETTONS: 0x10676ae7, // :101
  CLAIM_COMMISSIONS: 0xbca8f067, // :102
  REQUEST_UPDATE_REWARDS: 0xf5c5baa3, // :103

  /* StakeWallet — imports/constants.fc:105-111 */
  CLAIM_REWARDS: 0x78d9f109, // :106
  RECEIVE_JETTONS: 0xd68a4ac1, // :107
  UNSTAKE_JETTONS: 0x499a9262, // :108
  UNSTAKE_REQUEST: 0x0168d4b7, // :109
  CANCEL_UNSTAKE_REQUEST: 0xa4910f1a, // :110
  UPDATE_REWARDS: 0xae9307ce, // :111

  /* ReferrerWallet — imports/constants.fc:114-119 */
  REQUEST_UPDATE_REFERRER: 0x55c35b40, // :115
  SEND_REFERRER_REWARDS: 0xb80e71d2, // :116
  UPDATE_REFERRER: 0x076ee4e0, // :117
  UPGRADE_REFERRER_WALLET: 0x96c40718, // :118
  SET_DATA: 0x383411ea, // :119

  /* PoolFactory — imports/constants.fc:121-130 */
  DEPLOY_NEW_POOL: 0xda861f17, // :123
  DEPLOY_REFERRER_WALLETS: 0xdeb1d077, // :125
  UPDATE_POOLS_CODE: 0xdeb1d088, // :126
  CHANGE_CREATION_FEE: 0x66d5528b, // :127
  CHANGE_CONTENT: 0x0ec29200, // :128
  UPDATE_CODES: 0x85c923cf, // :129
  SEND_WITHDRAW_TON: 0xe5b8268f, // :130
} as const;

export type OpCode = (typeof OP)[keyof typeof OP];

/* ============================================================
 * Exit codes
 *
 * Source: imports/constants.fc:3-29. A get-method or transaction that
 * exits non-zero reports one of these; `GetMethodError.exitCode` and the
 * TVM's compute phase both use them.
 * ============================================================ */

export const EXIT_CODES = {
  /** Not enough Gram attached to cover the contract's own gas estimate. */
  OUT_OF_GAS: 13, // :3
  WRONG_SIGNATURE: 35, // :5
  LESS_THAN_MIN_DEPOSIT: 41, // :7
  MORE_THAN_MAX_DEPOSIT: 42, // :8
  INCORRECT_JETTON: 43, // :9
  TVL_LIMIT_EXCEEDED: 44, // :10
  INCORRECT_REWARDS_COMMISSION: 45, // :23
  /** StakeWallet balance too low for the requested unstake / transfer. */
  NOT_ENOUGH_JETTONS: 46, // :11
  INCORRECT_LOCK_PERIOD: 47, // :12
  STAKING_NOT_STARTED: 48, // :13
  INCORRECT_SENDER: 50, // :14
  PREMINT_CLOSED: 52, // :15
  /** A second unstake request while one is still pending. */
  HAS_PENDING_REQUEST: 56, // :16
  USER_NOT_IN_WL: 57, // :17
  /** add_rewards window is empty or inverted (end_time <= start_time). */
  INCORRECT_DISTRIBUTION_PERIOD: 58, // :18
  ALREADY_INITED: 59, // :19
  NOT_INITED: 60, // :20
  /** A dict hit its cap — see `LIMITS`. */
  HASHMAP_OVERFLOW: 61, // :21
  INCORRECT_LOCK_PERIODS: 62, // :24
  DISCOVERY_FEE_NOT_MATCHED: 75, // :26
  WRONG_CHAIN: 333, // :28
  UNSUPPORTED_OP: 0xffff, // :29
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/* ============================================================
 * Gas budgets — nanoGram attached to the outgoing message
 *
 * The values JVault attaches in production. These are the *attached value*, not
 * the TVM gas units in imports/constants.fc:47-68 — the contract computes
 * its own `stake_required_gas(fwd_fee)` from the latter and throws
 * EXIT_CODES.OUT_OF_GAS if the attached value is short.
 * ============================================================ */

/** Forwarded to the pool with a stake. */
export const GAS_STAKE_JETTONS = 390_000_000n;
/**
 * The jetton transfer itself — identical to `tons::JETTON_TRANSFER`
 * (imports/constants.fc:35), which is what the contract reserves.
 */
export const GAS_SEND_JETTON = 55_000_000n;
/** Unstake request. */
export const GAS_REQUEST_UNSTAKE = 350_000_000n;
/** Unstake with force=true (pays the pool's unstake commission). */
export const GAS_INSTANT_UNSTAKE = 450_000_000n;
/** Rewards claim. */
export const GAS_CLAIM_REWARDS = 350_000_000n;
/** Cancelling queued unstake requests. */
export const GAS_CANCEL_UNSTAKE = 350_000_000n;
/** Owner op — (0.04 + 0.06) Gram. */
export const GAS_ADD_REWARDS = 100_000_000n;
/** Owner op. */
export const GAS_ADD_REWARD_JETTONS = 50_000_000n;
/** Owner op — (0.01 + 0.06) Gram. */
export const GAS_CLAIM_COMMISSIONS = 70_000_000n;
/** Safety margin added on top of a direct-to-contract budget. */
export const GAS_HEADROOM = 10_000_000n;

/**
 * Forwarded to the PoolFactory with the creation-fee jetton transfer that
 * deploys a pool — 0.15 Gram. The factory pays for the pool's state
 * init, its per-period st-jetton minters and the callbacks out of this.
 */
export const GAS_DEPLOY_POOL_V2 = 150_000_000n;
/**
 * `set_lock_wallet`, sent straight to the freshly deployed pool.
 * The requirement is `10**7 + 10**7`, of which only
 * `required - MIN_EXCESS_NANO` goes on the wire, which is this. There is no separate GAS_HEADROOM term for the same reason.
 */
export const GAS_SET_LOCK_WALLET = 10_000_000n;

/** ReferrerWallet deploy — (0.05 + 0.05) Gram. */
export const GAS_CREATE_REFERRER_WALLET = 100_000_000n;
/** ReferrerWallet code upgrade. */
export const GAS_UPGRADE_REFERRER_WALLET = 100_000_000n;
/** Per-pool component of a referral claim. */
export const GAS_CLAIM_REFERRER_REWARDS = 300_000_000n;
/**
 * Flat base of a referral claim, on top of the per-pool sums. The
 * contract's requirement is this plus the wallet's own `MIN_EXCESS`
 * stipend, so only this figure goes on the wire.
 */
export const GAS_CLAIM_REFERRAL_BASE = 100_000_000n;

/**
 * The stipend a TON wallet adds on top of the declared amount, and the
 * value the contracts reserve for the excess message.
 * `tons::MIN_EXCESS`, imports/constants.fc:39. The gas figures in this
 * file are what goes ON THE WIRE, i.e. the contract's requirement minus
 * this stipend — which is why some of them carry no headroom term.
 */
export const MIN_EXCESS_NANO = 10_000_000n;

/* ============================================================
 * Fixed-point dividers
 *
 * Every ratio on-chain is an integer scaled by one of these. Divide with
 * `muldiv`/`floorDiv` from bigint.ts — never with `Number`.
 * ============================================================ */

/** deposit/unstake commission, basis points. imports/constants.fc:147. */
export const COMMISSION_DIVIDER = 10_000n;
/** Referrer revenue share, basis points. imports/constants.fc:148. */
export const REVENUE_SHARE_DIVIDER = 10_000n;
/** Per-lock-period reward weight. imports/constants.fc:149. */
export const REWARD_MULTIPLIER_DIVIDER = 1_000n;
/** distribution_speed is "units per day"; divide by this for per-second. imports/constants.fc:150 (24*60*60). */
export const DISTRIBUTION_SPEED_DIVIDER = 86_400n;
/**
 * The accumulator scale for `distributed_rewards`. imports/constants.fc:151
 * — the literal there is 1 followed by 38 zeros, i.e. exactly 10^38.
 */
export const DISTRIBUTED_REWARDS_DIVIDER = 10n ** 38n;

/* ============================================================
 * Hard caps and time
 * ============================================================ */

/**
 * Dict caps enforced on-chain; overflowing one throws
 * EXIT_CODES.HASHMAP_OVERFLOW. imports/constants.fc:157-159.
 *
 * The gas comment at imports/constants.fc:49 quotes different numbers
 * (76 / 16 / 20) — those were the values the gas budgets were sized for,
 * not the limits. The consts below are what the code actually checks.
 */
export const LIMITS = {
  /** Reward jettons registered on one pool. imports/constants.fc:157. */
  REWARD_JETTONS: 10,
  /** Live reward deposits (streams) on one pool. imports/constants.fc:158. */
  REWARD_DEPOSITS: 60,
  /** Pending unstake requests on one StakeWallet. imports/constants.fc:159. */
  UNSTAKE_REQUESTS: 15,
} as const;

/**
 * The SDK's public API speaks lock periods in DAYS; every dict key and
 * message field on-chain is in SECONDS. Convert at exactly one place per
 * message. Numerically the same as DISTRIBUTION_SPEED_DIVIDER, but the
 * two are unrelated concepts — keep them separate.
 */
export const SECONDS_PER_DAY = 86_400;

/**
 * The largest value `store_coins` (TL-B VarUInteger 16) can hold, and the
 * sentinel the pool stores for "no cap" on tvl_limit / max_deposit.
 */
export const MAX_COINS = (1n << 120n) - 1n;

/**
 * Mainnet PoolFactory. Hardcoded into the frozen contract code as
 * `FACTORY_ADDRESS`, imports/constants.fc:153 — a pool that does not
 * descend from this address is not a JVault pool.
 *
 * NOTE: src/wrappers/imports/constants.ts:88 carries a different, STALE
 * factory address. It is test-harness leftover; do not use it.
 */
export const MAINNET_POOL_FACTORY = 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I';

/** Basechain. imports/constants.fc:155. */
export const WORKCHAIN = 0;

/* ============================================================
 * Canonical JVault origins
 *
 * These two strings are BAKED INTO THE SIGNED BOC of a pool deploy (the
 * NFT/minter content dictionaries), so they are wire format, not
 * configuration. They are the media root and host JVault serves that
 * content from, and must stay byte-identical to what production writes,
 * or the deploy parity gate breaks.
 * ============================================================ */

/** Absolute media root. Note the TRAILING SLASH: paths are appended raw. */
export const JVAULT_MEDIA_URL = 'https://jvault.xyz/media/';
/** Site origin, NO trailing slash. */
export const JVAULT_HOST = 'https://jvault.xyz';
