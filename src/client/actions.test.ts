/**
 * Actions: what goes on the wire, and what never reaches a wallet
 * prompt.
 *
 * Two things are being asserted throughout. First, the MESSAGE — its
 * recipient, its attached Gram and its summary — because a stake sent to
 * the pool instead of to the staker's own jetton wallet, or a claim
 * keyed by masters instead of by the pool's jetton wallets, is a
 * perfectly valid transaction that does nothing and still costs gas.
 * Second, the PRECONDITIONS: every guard the frozen contracts run that
 * is knowable from state the SDK already read, raised as a typed error
 * before the user is asked to sign.
 */
import { Address, Dictionary, beginCell } from '@ton/core';
import type { Builder } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { addrKey } from '../core/address.js';
import { toBocBase64 } from '../core/boc.js';
import { MAX_COINS } from '../core/constants.js';
import { addressListDict } from '../core/dict.js';
import {
  DepositRejectedError,
  InsufficientBalanceError,
  LimitExceededError,
  PositionBusyError,
  ValidationError,
} from '../core/errors.js';
import {
  deriveInviteeWalletAddress,
  deriveReferrerWalletAddress,
  resolveStakeWalletAddress,
} from '../chain/derive.js';
import { readPoolStorage } from '../chain/pool.js';
import type { PreparedTransaction } from '../core/tx-types.js';
import { validateDepositAmount } from '../math/deposit.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider, fixtureCall } from '../../test/mock-provider.js';
import type { MockProvider } from '../../test/mock-provider.js';
import { buildDeployPoolBody } from '../messages/deploy.js';
import {
  addRewards,
  cancelUnstakeRequests,
  claimCommissions,
  claimRewards,
  deployPool,
  registerRewardJettons,
  requestUnstake,
  setPoolLockWallet,
  stake,
  unstakeInstantly,
  withdrawUnstaked,
} from './actions.js';
import { createContext } from './options.js';
import type { ClientContext } from './options.js';

/** ARNI_STONFI: inited, one 2-day period, seven reward jettons. */
const POOL = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const CREATOR = 'EQCBc0qq4qd3BnAS90AZOheQ_sHItHsC7nrJfODZq5w1dzzA';
/** SAUD: deployed, never inited. */
const UNINITED_POOL = 'EQBQBgjJJfnfshWaDrIznO4DM8nPhBzVXS0BpdvnNzqYH-Qw';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
/** That owner's jetton wallet under the pool's staked jetton, per the capture. */
const OWNER_JETTON_WALLET = 'EQBV0HR40RX-D0p52k94aQxeTQ9Fv1aIsF-dJuVEea83URr_';
/** Their StakeWallet for the 2-day period, per `derive-vectors.json`. */
const STAKE_WALLET = 'EQC-C2bgpHXXlbmE2dOg4GdT7-ZzmtfJ5Hj7Es4Cb4sCwgxM';
const PERIOD_SECONDS = 172_800;
const PERIOD_DAYS = 2;
const PERIOD_MINTER = 'EQBluv4-w4vIZXieM1Rqw7uK3AJP7wuF7cPtCSyoj_byx5LH';
/** The pool's own jetton wallet for the staked jetton. */
const LOCK_WALLET = 'EQCqsmxllL1urwkWL0ond4SxNX7ZXd7fbScwo-txc6BRXPDg';
/** The second the fixture's single unstake request was filed. */
const REQUESTED_AT = 1_781_998_409;
const REQUESTED_AMOUNT = 1_435_605_908_700_000n;

/** Gas budgets, restated from `core/constants.ts` so a drift is visible. */
const GAS = {
  stake: 390_000_000n + 55_000_000n + 10_000_000n,
  unstakeRequest: 350_000_000n + 10_000_000n,
  unstakeJettons: 450_000_000n + 10_000_000n,
  cancel: 350_000_000n + 10_000_000n,
  claim: (count: number) => 350_000_000n + 55_000_000n * BigInt(count) + 10_000_000n,
  registerRewardJettons: 50_000_000n + 10_000_000n,
  addRewards: 100_000_000n + 55_000_000n + 10_000_000n,
  claimCommissions: 70_000_000n + 10_000_000n,
};
/** The pool's flat Gram fee for a commissioned instant unstake. */
const UNSTAKE_FEE_NANO = 300_000_000n;

interface WireItem {
  type: string;
  value: unknown;
}

function addressSlot(value: string): WireItem {
  return {
    type: 'cell',
    value: toBocBase64(beginCell().storeAddress(Address.parse(value)).endCell()),
  };
}

function cellSlot(cell: ReturnType<typeof beginCell>['endCell'] extends () => infer C ? C : never): WireItem {
  return { type: 'cell', value: toBocBase64(cell) };
}

function poolBody(): { stack: WireItem[] } {
  return fixtureCall('pool/multi-stream').response.body as { stack: WireItem[] };
}

/** A copy of the ARNI_STONFI capture with one or more slots rewritten. */
function patchedPool(label: string, patch: (stack: WireItem[]) => WireItem[]): FixtureCall {
  const body = poolBody();
  return {
    label,
    why: 'Synthesized from pool/multi-stream; every slot but the patched ones is real mainnet data.',
    request: { kind: 'runGetMethod', address: POOL, method: 'get_storage_data', stack: [] },
    response: { status: 200, body: { ...body, stack: patch([...body.stack]) } },
  };
}

interface PeriodValue {
  curTvl: bigint;
  tvlLimit: bigint;
}

/** The pool's `lock_periods` dict — staking_pool/storage.fc:18. */
function lockPeriodsSlot(value: PeriodValue): WireItem {
  const dict = Dictionary.empty(Dictionary.Keys.Uint(32), {
    serialize: (src: PeriodValue, builder: Builder) => {
      builder
        .storeCoins(src.curTvl)
        .storeCoins(src.tvlLimit)
        .storeUint(1000, 16) // reward_multiplier
        .storeUint(200, 16) // deposit_commission
        .storeUint(200, 16) // unstake_commission
        .storeAddress(Address.parse(PERIOD_MINTER));
    },
    parse: (): PeriodValue => {
      throw new Error('write-only');
    },
  });
  dict.set(PERIOD_SECONDS, value);
  return cellSlot(beginCell().storeDictDirect(dict).endCell());
}

function whitelistSlot(addresses: string[]): WireItem {
  return cellSlot(beginCell().storeDictDirect(addressListDict(addresses)).endCell());
}

/** The staker's own jetton wallet, with a chosen balance. */
function jettonWalletCapture(address: string, balance: bigint): FixtureCall {
  const body = fixtureCall('jetton-wallet/get_wallet_data').response.body as { stack: WireItem[] };
  const stack = [...body.stack];
  stack[0] = { type: 'num', value: `0x${balance.toString(16)}` };
  return {
    label: `jetton-wallet/${address}`,
    why: 'Synthesized from jetton-wallet/get_wallet_data with a chosen balance.',
    request: { kind: 'runGetMethod', address, method: 'get_wallet_data', stack: [] },
    response: { status: 200, body: { ...body, stack } },
  };
}

/** The staker's StakeWallet for the 2-day period. */
function stakeWalletCapture(patch: (stack: WireItem[]) => WireItem[] = (s) => s): FixtureCall {
  const body = fixtureCall('stake-wallet/with-requests-and-rewards').response.body as {
    stack: WireItem[];
  };
  const stack = [...body.stack];
  stack[0] = addressSlot(POOL);
  stack[1] = addressSlot(OWNER);
  stack[2] = { type: 'num', value: `0x${PERIOD_SECONDS.toString(16)}` };
  return {
    label: 'stake-wallet/arni-stonfi',
    why: 'Synthesized from stake-wallet/with-requests-and-rewards; identity slots re-pointed.',
    request: { kind: 'runGetMethod', address: STAKE_WALLET, method: 'get_storage_data', stack: [] },
    response: { status: 200, body: { ...body, stack: patch(stack) } },
  };
}

/** An account with no code: HTTP 200 carrying `exit_code: -13`. */
function notDeployedAt(address: string): FixtureCall {
  return {
    label: `not-deployed/${address}`,
    why: 'A never-deployed account, replayed from the real pool/not-deployed capture.',
    request: { kind: 'runGetMethod', address, method: 'get_storage_data', stack: [] },
    response: fixtureCall('pool/not-deployed').response,
  };
}

/** `get_wallet_address(owner)` on a jetton master, answering `wallet`. */
function walletAddressCapture(master: string, owner: string, wallet: string): FixtureCall {
  return {
    label: `get_wallet_address/${master}/${owner}`,
    why: 'Synthesized: the pool-side jetton wallet a reward master resolves to.',
    request: {
      kind: 'runGetMethod',
      address: master,
      method: 'get_wallet_address',
      stack: [
        {
          type: 'slice',
          value: toBocBase64(beginCell().storeAddress(Address.parse(owner)).endCell()),
        },
      ],
    },
    response: {
      status: 200,
      body: {
        gas_used: 500,
        exit_code: 0,
        stack: [addressSlot(wallet)],
      },
    },
  };
}

function ctx(provider: MockProvider, nowSec = 1_782_000_000): ClientContext {
  return createContext({ provider, apiBaseUrl: null, now: () => nowSec * 1000 });
}

function withOverrides(overrides: FixtureCall[]): MockProvider {
  return createMockProvider({ overrides });
}

/* ============================================================
 * stake
 * ============================================================ */

describe('stake', () => {
  const BALANCE = 10_000_000_000_000n;
  const AMOUNT = 1_000_000_000_000n;

  function staking(balance = BALANCE): MockProvider {
    return withOverrides([jettonWalletCapture(OWNER_JETTON_WALLET, balance)]);
  }

  it('addresses the STAKER’S jetton wallet, not the pool', async () => {
    const provider = staking();
    const tx = await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
    });

    expect(tx.messages).toHaveLength(1);
    // TEP-74: the transfer goes to the sender's own wallet, which moves
    // the jettons and notifies the pool with the forward payload.
    expect(tx.messages[0]?.to).toBe(OWNER_JETTON_WALLET);
    expect(tx.messages[0]?.valueNano).toBe(GAS.stake);
    expect(tx.totalValueNano).toBe(GAS.stake);
    expect(tx.summary).toEqual({
      kind: 'stake',
      poolAddress: POOL,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
    });
    expect(tx.validUntil).toBe(1_782_000_000 + 300);
  });

  it('narrows `summary` to the one member the action produces', async () => {
    // A TYPE regression, checked by `pnpm typecheck` (which compiles the
    // test files). While `PreparedTransaction.summary` was the whole
    // `TxSummary` union, every line below that touches a kind-specific
    // field was a compile error — the discriminant was there but the
    // caller could only reach it through a manual cast or a redundant
    // `if (tx.summary.kind === 'stake')`.
    const stakeTx = await stake(ctx(staking()), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
      skipPreconditions: true,
    });

    const kind: 'stake' = stakeTx.summary.kind;
    const referrer: string | undefined = stakeTx.summary.referrerAddress;
    const days: number = stakeTx.summary.lockPeriodDays;
    expect(kind).toBe('stake');
    expect(referrer).toBeUndefined();
    expect(days).toBe(PERIOD_DAYS);

    // …and the narrowing is TIGHT: a stake summary is not a withdraw
    // summary, so the wrong field still does not compile.
    // @ts-expect-error `commission` belongs to 'instant-unstake'.
    void stakeTx.summary.commission;

    // Still assignable to the un-parameterised type every consumer
    // (`Sender.send`, `JVault.send`, a batch array) is written against.
    const anyTx: PreparedTransaction = stakeTx;
    expect(anyTx.summary.kind).toBe('stake');
  });

  it('costs four round trips cold, and three of them are cached forever', async () => {
    const provider = staking();
    // pool storage, the pool's lock wallet -> master, master+owner ->
    // wallet, and the staker's balance.
    await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
    });
    expect(provider.httpRequests).toBe(4);
  });

  it('skips the balance read when preconditions are skipped', async () => {
    const provider = withOverrides([]);
    await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
      skipPreconditions: true,
    });
    expect(provider.httpRequests).toBe(3);
  });

  it('adds the client’s extra gas headroom to every message', async () => {
    const provider = staking();
    const client = createContext({
      provider,
      apiBaseUrl: null,
      gasHeadroomNano: 25_000_000n,
    });
    const tx = await stake(client, {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
    });
    expect(tx.messages[0]?.valueNano).toBe(GAS.stake + 25_000_000n);
    expect(tx.totalValueNano).toBe(GAS.stake + 25_000_000n);
  });

  it('rejects a pool that was deployed but never inited, after ONE read', async () => {
    const provider = withOverrides([]);
    await expect(
      stake(ctx(provider), {
        pool: UNINITED_POOL,
        owner: OWNER,
        amount: AMOUNT,
        lockPeriodDays: 90,
      }),
    ).rejects.toMatchObject({ code: 'DEPOSIT_REJECTED', reason: 'pool-not-inited' });
    // The pool's own guards run before the two jetton-wallet
    // derivations, so a doomed stake costs one round trip, not four.
    expect(provider.httpRequests).toBe(1);
  });

  it('refuses a zero amount, and `validateDepositAmount` says the same thing', async () => {
    // A pool with `min_deposit = 0` would wave 0 through every contract
    // guard — main.fc:73 compares with `<`. `stake()` refuses it anyway,
    // so the documented pre-check has to agree or a caller who gated
    // their UI on it sees a throw they were told could not happen.
    const provider = staking();
    const error = await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: 0n,
      lockPeriodDays: PERIOD_DAYS,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ValidationError);
    // Refused before the pool is even read.
    expect(provider.httpRequests).toBe(0);

    const pool = await readPoolStorage(staking(), POOL);
    const verdict = validateDepositAmount({ ...pool, minDeposit: 0n }, PERIOD_DAYS, 0n);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok ? null : verdict.reason).toBe('non-positive-amount');
  });

  it('rejects a lock period the pool does not offer', async () => {
    const error = await stake(ctx(staking()), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: 999,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(DepositRejectedError);
    expect((error as DepositRejectedError).reason).toBe('invalid-lock-period');
  });

  it('rejects an amount below the pool’s minimum, measured on the RAW transfer', async () => {
    // 400 tokens against a 500-token minimum. The commission is NOT
    // deducted first — staking_pool/main.fc:73 compares
    // `transferred_jettons`, before the fee.
    const error = await stake(ctx(staking()), {
      pool: POOL,
      owner: OWNER,
      amount: 400_000_000_000n,
      lockPeriodDays: PERIOD_DAYS,
    }).catch((cause: unknown) => cause);

    expect((error as DepositRejectedError).reason).toBe('below-min-deposit');
  });

  it('rejects an amount whose CREDITED part exceeds the maximum', async () => {
    // 60 000 tokens credits 58 800 after the 2% fee, over the 50 000 cap
    // — and :74 compares the credited amount, not the transfer.
    const error = await stake(ctx(staking(1_000_000_000_000_000n)), {
      pool: POOL,
      owner: OWNER,
      amount: 60_000_000_000_000n,
      lockPeriodDays: PERIOD_DAYS,
    }).catch((cause: unknown) => cause);

    expect((error as DepositRejectedError).reason).toBe('above-max-deposit');
  });

  it('rejects an amount that would breach the period’s TVL cap', async () => {
    const provider = withOverrides([
      jettonWalletCapture(OWNER_JETTON_WALLET, BALANCE),
      patchedPool('pool/tvl-capped', (stack) => {
        const patched = [...stack];
        patched[13] = lockPeriodsSlot({ curTvl: 999n, tvlLimit: 1_000n });
        return patched;
      }),
    ]);

    const error = await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
    }).catch((cause: unknown) => cause);

    expect((error as DepositRejectedError).reason).toBe('tvl-limit');
  });

  it('rejects a staker who is not on the pool’s whitelist', async () => {
    // No mainnet pool has ever had a whitelist, so slot 14 is
    // synthesized — but the guard is real (staking_pool/main.fc:51-54).
    const provider = withOverrides([
      jettonWalletCapture(OWNER_JETTON_WALLET, BALANCE),
      patchedPool('pool/whitelisted', (stack) => {
        const patched = [...stack];
        patched[14] = whitelistSlot([CREATOR]);
        return patched;
      }),
    ]);

    const error = await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
    }).catch((cause: unknown) => cause);

    expect((error as DepositRejectedError).reason).toBe('not-whitelisted');
  });

  it('rejects an amount the staker does not hold', async () => {
    await expect(
      stake(ctx(staking(1_000n)), {
        pool: POOL,
        owner: OWNER,
        amount: AMOUNT,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
  });

  it('drops a referrer whose ReferrerWallet is not deployed', async () => {
    // An undeployed referrer written into the payload is not an error the
    // chain reports — it is a referral that silently never pays. The
    // summary says what happened by omitting `referrerAddress`.
    const provider = withOverrides([
      jettonWalletCapture(OWNER_JETTON_WALLET, BALANCE),
      notDeployedAt(deriveReferrerWalletAddress(CREATOR)),
      notDeployedAt(deriveInviteeWalletAddress(OWNER)),
    ]);

    const tx = await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
      referrer: CREATOR,
    });

    expect(tx.summary.kind).toBe('stake');
    if (tx.summary.kind !== 'stake') throw new Error('unreachable');
    expect(tx.summary.referrerAddress).toBeUndefined();
  });

  it('trusts a pre-resolved referral context without a chain read', async () => {
    const provider = staking();
    const tx = await stake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
      referrer: {
        referrerMainWallet: CREATOR,
        referrerWalletAddress: 'EQCoKuGCu6bh8AK1l67iGxqQhDrxplzycWK6cEZHjxkq1ghE',
        deployed: true,
      },
    });

    if (tx.summary.kind !== 'stake') throw new Error('unreachable');
    expect(tx.summary.referrerAddress).toBe(CREATOR);
    // Still four: nothing extra was read to validate it.
    expect(provider.httpRequests).toBe(4);
  });
});

/* ============================================================
 * Unstaking
 * ============================================================ */

describe('requestUnstake', () => {
  it('builds a message to the StakeWallet with the right unlock estimate', async () => {
    const provider = withOverrides([stakeWalletCapture()]);
    const tx = await requestUnstake(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      amount: 5_000n,
      lockPeriodDays: PERIOD_DAYS,
    });

    expect(tx.messages[0]?.to).toBe(STAKE_WALLET);
    expect(tx.messages[0]?.valueNano).toBe(GAS.unstakeRequest);
    expect(tx.summary).toEqual({
      kind: 'unstake-request',
      poolAddress: POOL,
      amount: 5_000n,
      unlockTime: 1_782_000_000 + PERIOD_SECONDS,
    });
    // The pool and the StakeWallet, and nothing else.
    expect(provider.httpRequests).toBe(2);
  });

  it('refuses more than the FREE balance, which is `jetton_balance`', async () => {
    // 8749 free, 1.43e15 already queued. The queued part is in a
    // different bucket and is not available to queue again.
    await expect(
      requestUnstake(ctx(withOverrides([stakeWalletCapture()])), {
        pool: POOL,
        owner: OWNER,
        amount: 8_750n,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);

    // …and accepts the whole of it.
    await expect(
      requestUnstake(ctx(withOverrides([stakeWalletCapture()])), {
        pool: POOL,
        owner: OWNER,
        amount: 8_749n,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).resolves.toBeDefined();
  });

  it('refuses while a pool round-trip is in flight', async () => {
    const provider = withOverrides([
      stakeWalletCapture((stack) => {
        const patched = [...stack];
        patched[8] = { type: 'num', value: '0x0' }; // is_active = false
        return patched;
      }),
    ]);

    await expect(
      requestUnstake(ctx(provider), {
        pool: POOL,
        owner: OWNER,
        amount: 1_000n,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(PositionBusyError);
  });

  it('refuses a sixteenth pending request', async () => {
    const provider = withOverrides([
      stakeWalletCapture((stack) => {
        const patched = [...stack];
        patched[6] = { type: 'num', value: '0xf' }; // requests_count = 15
        return patched;
      }),
    ]);

    await expect(
      requestUnstake(ctx(provider), {
        pool: POOL,
        owner: OWNER,
        amount: 1_000n,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(LimitExceededError);
  });

  it('refuses a position that does not exist', async () => {
    const provider = withOverrides([
      {
        label: 'stake-wallet/absent',
        why: 'Nothing deployed at the derived address.',
        request: {
          kind: 'runGetMethod',
          address: STAKE_WALLET,
          method: 'get_storage_data',
          stack: [],
        },
        response: fixtureCall('pool/not-deployed').response,
      },
    ]);

    await expect(
      requestUnstake(ctx(provider), {
        pool: POOL,
        owner: OWNER,
        amount: 1_000n,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('withdrawUnstaked', () => {
  /** The instant the single queued request matures under a 2-day lock. */
  const MATURED_AT = REQUESTED_AT + PERIOD_SECONDS;

  it('withdraws matured jettons with force=0 and no fee', async () => {
    const provider = withOverrides([stakeWalletCapture()]);
    const tx = await withdrawUnstaked(ctx(provider, MATURED_AT), {
      pool: POOL,
      owner: OWNER,
      amount: REQUESTED_AMOUNT,
      lockPeriodDays: PERIOD_DAYS,
    });

    // No `unstake_fee` on top: the contract only requires it for a
    // forced call (stake_wallet/main.fc:218).
    expect(tx.messages[0]?.valueNano).toBe(GAS.unstakeJettons);
    expect(tx.summary).toEqual({
      kind: 'withdraw',
      poolAddress: POOL,
      amount: REQUESTED_AMOUNT,
    });
  });

  it('refuses to exceed what has matured, because the chain would NOT', async () => {
    // The contract's own ceiling is `total_requested_jettons`, and the
    // shortfall past `matured` is served out of the free balance WITH
    // the unstake commission charged (:238-241) even though force=0.
    // A "withdraw" that silently becomes a commissioned early exit is
    // the worst thing this SDK could ship.
    await expect(
      withdrawUnstaked(ctx(withOverrides([stakeWalletCapture()]), REQUESTED_AT), {
        pool: POOL,
        owner: OWNER,
        amount: REQUESTED_AMOUNT,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
  });
});

describe('unstakeInstantly', () => {
  it('carries the pool’s Gram fee on top of the gas and quotes the commission', async () => {
    const provider = withOverrides([stakeWalletCapture()]);
    const tx = await unstakeInstantly(ctx(provider, REQUESTED_AT), {
      pool: POOL,
      owner: OWNER,
      amount: 8_749n,
      lockPeriodDays: PERIOD_DAYS,
    });

    expect(tx.messages[0]?.valueNano).toBe(GAS.unstakeJettons + UNSTAKE_FEE_NANO);
    expect(tx.summary.kind).toBe('instant-unstake');
    if (tx.summary.kind !== 'instant-unstake') throw new Error('unreachable');
    // Nothing has matured yet, so the whole amount is forced and pays
    // the wallet's own 28% commission.
    expect(tx.summary.commission).toBe((8_749n * 2_800n) / 10_000n);
  });

  it('still attaches the fee when the whole amount has already matured', async () => {
    // The queued 1.4355e15 has just matured, so this call pays NO
    // commission — and stake_wallet/main.fc:218 still demands the fee,
    // because the requirement is keyed off `force_unstake` (which this
    // action always sets) and not off the commission. Under-funding it
    // by 0.3 Gram reverts the message with exit 13.
    const provider = withOverrides([stakeWalletCapture()]);
    const tx = await unstakeInstantly(ctx(provider, REQUESTED_AT + PERIOD_SECONDS), {
      pool: POOL,
      owner: OWNER,
      amount: 1_000n,
      lockPeriodDays: PERIOD_DAYS,
    });

    expect(tx.summary.commission).toBe(0n);
    expect(tx.messages[0]?.valueNano).toBe(GAS.unstakeJettons + UNSTAKE_FEE_NANO);
  });

  it('refuses more than matured + the free balance', async () => {
    await expect(
      unstakeInstantly(ctx(withOverrides([stakeWalletCapture()]), REQUESTED_AT), {
        pool: POOL,
        owner: OWNER,
        amount: 8_750n,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
  });
});

describe('cancelUnstakeRequests', () => {
  it('cancels every pending request when none are named', async () => {
    const provider = withOverrides([stakeWalletCapture()]);
    const tx = await cancelUnstakeRequests(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      lockPeriodDays: PERIOD_DAYS,
    });

    expect(tx.messages[0]?.to).toBe(STAKE_WALLET);
    expect(tx.messages[0]?.valueNano).toBe(GAS.cancel);
    expect(tx.summary).toEqual({
      kind: 'cancel-unstake',
      poolAddress: POOL,
      // The REQUEST times — the seconds each was filed — not the unlock
      // times (stake_wallet/main.fc:272-279 deletes by that key).
      requestTimes: [REQUESTED_AT],
      amount: REQUESTED_AMOUNT,
    });
  });

  it('refuses a request time the wallet does not hold', async () => {
    // A stale key is silently SKIPPED on chain, so the transaction would
    // succeed while cancelling less than the caller was shown.
    await expect(
      cancelUnstakeRequests(ctx(withOverrides([stakeWalletCapture()])), {
        pool: POOL,
        owner: OWNER,
        lockPeriodDays: PERIOD_DAYS,
        requestTimes: [REQUESTED_AT, 1],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

/* ============================================================
 * claimRewards — the master -> pool-wallet translation
 * ============================================================ */

describe('claimRewards', () => {
  const REWARD_MASTER = 'EQBynBO23ywHy_CgarY9NK9FTz0yDsG82PtcbSTQgGoXwiuA';

  /** A StakeWallet with a large balance, so the projections are non-zero. */
  function funded(): FixtureCall {
    return stakeWalletCapture((stack) => {
      const patched = [...stack];
      patched[3] = { type: 'num', value: `0x${(50_000_000_000_000n).toString(16)}` };
      patched[4] = { type: 'list', value: [] }; // never settled against any stream
      return patched;
    });
  }

  it('claims every stream with a pending amount when `jettons` is omitted', async () => {
    const provider = withOverrides([funded()]);
    const storage = await readPoolStorage(createMockProvider(), POOL);

    const tx = await claimRewards(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      lockPeriodDays: PERIOD_DAYS,
    });

    if (tx.summary.kind !== 'claim-rewards') throw new Error('unreachable');
    const claimed = tx.summary.rewardJettonWallets;
    expect(claimed.length).toBeGreaterThan(0);
    // Every key is one of the pool's own reward-jetton wallets — the
    // dict key `storage::reward_jettons` is built from, and the ONLY
    // thing a claim can match.
    const registered = new Set(
      storage.rewardStreams.map((stream) => addrKey(stream.poolJettonWallet)),
    );
    expect(claimed.every((wallet) => registered.has(addrKey(wallet)))).toBe(true);
    // Every stream carries a non-zero accumulator, and this wallet has
    // never been settled against any of them, so all seven pay out.
    expect(claimed).toHaveLength(storage.rewardStreams.length);
    expect(tx.messages[0]?.valueNano).toBe(GAS.claim(claimed.length));
  });

  it('costs two round trips when `jettons` is omitted, plus one per named master', async () => {
    const bare = withOverrides([funded()]);
    await claimRewards(ctx(bare), { pool: POOL, owner: OWNER, lockPeriodDays: PERIOD_DAYS });
    // The pool and the StakeWallet. Deciding WHICH streams have
    // something pending is arithmetic over what those two returned.
    expect(bare.httpRequests).toBe(2);

    const storage = await readPoolStorage(createMockProvider(), POOL);
    const named = withOverrides([
      funded(),
      walletAddressCapture(REWARD_MASTER, POOL, storage.rewardStreams[0]?.poolJettonWallet ?? ''),
    ]);
    await claimRewards(ctx(named), {
      pool: POOL,
      owner: OWNER,
      lockPeriodDays: PERIOD_DAYS,
      jettons: [REWARD_MASTER],
    });
    // One `get_wallet_address` per master — a pure derivation, so the
    // provider caches it forever.
    expect(named.httpRequests).toBe(3);
  });

  it('translates a reward MASTER into the pool’s own jetton wallet', async () => {
    const storage = await readPoolStorage(createMockProvider(), POOL);
    const target = storage.rewardStreams[2]?.poolJettonWallet ?? '';
    const provider = withOverrides([
      funded(),
      walletAddressCapture(REWARD_MASTER, POOL, target),
    ]);

    const tx = await claimRewards(ctx(provider), {
      pool: POOL,
      owner: OWNER,
      lockPeriodDays: PERIOD_DAYS,
      jettons: [REWARD_MASTER],
    });

    if (tx.summary.kind !== 'claim-rewards') throw new Error('unreachable');
    // The caller passed a MASTER; the message carries the WALLET.
    expect(tx.summary.rewardJettonWallets).toEqual([target]);
    expect(tx.messages[0]?.valueNano).toBe(GAS.claim(1));
  });

  it('refuses a jetton the pool does not distribute', async () => {
    // A claim keyed by an unregistered wallet is a valid message that
    // matches nothing: it sends zero jettons and still spends the gas.
    const provider = withOverrides([
      funded(),
      walletAddressCapture(REWARD_MASTER, POOL, OWNER_JETTON_WALLET),
    ]);

    await expect(
      claimRewards(ctx(provider), {
        pool: POOL,
        owner: OWNER,
        lockPeriodDays: PERIOD_DAYS,
        jettons: [REWARD_MASTER],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses when there is nothing pending, rather than burning the gas', async () => {
    // A position with no earning balance accrues nothing: every
    // projection is `muldiv(delta, 0, 10^38) == 0`.
    const empty = stakeWalletCapture((stack) => {
      const patched = [...stack];
      patched[3] = { type: 'num', value: '0x0' };
      patched[4] = { type: 'list', value: [] };
      return patched;
    });

    await expect(
      claimRewards(ctx(withOverrides([empty])), {
        pool: POOL,
        owner: OWNER,
        lockPeriodDays: PERIOD_DAYS,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

/* ============================================================
 * Pool-owner actions
 * ============================================================ */

describe('owner actions', () => {
  const MASTERS = [
    'EQBynBO23ywHy_CgarY9NK9FTz0yDsG82PtcbSTQgGoXwiuA',
    'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT',
    'EQCp27P5CnMd_q6DtZ0HkE5vKF5yB5l2mGWF4_VRfi4GAUvt',
    'EQCgLnpHs2Cer8zoRPII_sb5W6t1LaXExPnBXJDg8-GXuHVM',
  ];
  /** Four real addresses nobody has registered on this pool. */
  const FRESH_WALLETS = [
    'EQAndUWj6mDwe4D34u3Mg-i3NvHzsd67mcIg3rtHDy2IT134',
    'EQDjTbjXACnnQEqvg9wNJCV1ofbowFG4t5ux7FZDsEHaYlHt',
    'EQBfQvVbyq2jigPYJiaTCkYib6iBf5fKmz8PJk1X0-klMy16',
    'EQCy9pn5S1E6SKh136UHBpJx8nKY3WQhgu5Qk5lwpiiaxAOR',
  ];

  function registrations(count: number): FixtureCall[] {
    return MASTERS.slice(0, count).map((master, index) =>
      walletAddressCapture(master, POOL, FRESH_WALLETS[index] ?? ''),
    );
  }

  it('registers reward jettons by MASTER and sends WALLETS', async () => {
    const provider = withOverrides(registrations(2));
    const tx = await registerRewardJettons(ctx(provider), {
      pool: POOL,
      owner: CREATOR,
      jettons: MASTERS.slice(0, 2),
    });

    expect(tx.messages[0]?.to).toBe(POOL);
    expect(tx.messages[0]?.valueNano).toBe(GAS.registerRewardJettons);
    expect(tx.summary).toEqual({
      kind: 'register-reward-jettons',
      poolAddress: POOL,
      rewardJettonWallets: FRESH_WALLETS.slice(0, 2),
    });
  });

  it('refuses to take the pool past ten reward jettons', async () => {
    // Seven are already registered; four more would be eleven, and the
    // contract's check runs AFTER a partial apply
    // (staking_pool/main.fc:155).
    await expect(
      registerRewardJettons(ctx(withOverrides(registrations(4))), {
        pool: POOL,
        owner: CREATOR,
        jettons: MASTERS,
      }),
    ).rejects.toBeInstanceOf(LimitExceededError);
  });

  it('refuses an owner op from anyone but the pool creator', async () => {
    await expect(
      registerRewardJettons(ctx(withOverrides(registrations(1))), {
        pool: POOL,
        owner: OWNER,
        jettons: MASTERS.slice(0, 1),
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      claimCommissions(ctx(withOverrides([])), { pool: POOL, owner: OWNER }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('claims commissions straight from the pool', async () => {
    const tx = await claimCommissions(ctx(withOverrides([])), { pool: POOL, owner: CREATOR });
    expect(tx.messages[0]?.to).toBe(POOL);
    expect(tx.messages[0]?.valueNano).toBe(GAS.claimCommissions);
    expect(tx.summary).toEqual({ kind: 'claim-commissions', poolAddress: POOL });
  });

  it('funds a reward stream through the creator’s own jetton wallet', async () => {
    const storage = await readPoolStorage(createMockProvider(), POOL);
    const registered = storage.rewardStreams[0]?.poolJettonWallet ?? '';
    const creatorWallet = 'EQBV0HR40RX-D0p52k94aQxeTQ9Fv1aIsF-dJuVEea83URr_';
    const provider = withOverrides([
      walletAddressCapture(MASTERS[0] ?? '', POOL, registered),
      walletAddressCapture(MASTERS[0] ?? '', CREATOR, creatorWallet),
      jettonWalletCapture(creatorWallet, 10_000_000_000n),
    ]);

    const tx = await addRewards(ctx(provider), {
      pool: POOL,
      owner: CREATOR,
      jetton: MASTERS[0] ?? '',
      amount: 1_000_000_000n,
      startTime: 1_782_000_600,
      endTime: 1_782_600_600,
    });

    expect(tx.messages[0]?.to).toBe(creatorWallet);
    expect(tx.messages[0]?.valueNano).toBe(GAS.addRewards);
    expect(tx.summary).toEqual({
      kind: 'add-rewards',
      poolAddress: POOL,
      rewardJettonMaster: MASTERS[0],
      amount: 1_000_000_000n,
      startTime: 1_782_000_600,
      endTime: 1_782_600_600,
    });
  });

  it('refuses to fund an unregistered reward jetton', async () => {
    const provider = withOverrides([
      walletAddressCapture(MASTERS[0] ?? '', POOL, FRESH_WALLETS[0] ?? ''),
      walletAddressCapture(MASTERS[0] ?? '', CREATOR, OWNER_JETTON_WALLET),
      jettonWalletCapture(OWNER_JETTON_WALLET, 10_000_000_000n),
    ]);

    await expect(
      addRewards(ctx(provider), {
        pool: POOL,
        owner: CREATOR,
        jetton: MASTERS[0] ?? '',
        amount: 1_000_000_000n,
        startTime: 1_782_000_600,
        endTime: 1_782_600_600,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a distribution window the pool would bounce', async () => {
    const storage = await readPoolStorage(createMockProvider(), POOL);
    const registered = storage.rewardStreams[0]?.poolJettonWallet ?? '';
    const provider = withOverrides([
      walletAddressCapture(MASTERS[0] ?? '', POOL, registered),
      walletAddressCapture(MASTERS[0] ?? '', CREATOR, OWNER_JETTON_WALLET),
      jettonWalletCapture(OWNER_JETTON_WALLET, 10_000_000_000n),
    ]);

    // `now() <= start_time` is checked when the message LANDS, so a
    // start in the past is refused here (staking_pool/main.fc:116).
    await expect(
      addRewards(ctx(provider), {
        pool: POOL,
        owner: CREATOR,
        jetton: MASTERS[0] ?? '',
        amount: 1_000_000_000n,
        startTime: 1_781_999_000,
        endTime: 1_782_600_600,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a sixty-first live reward deposit', async () => {
    const storage = await readPoolStorage(createMockProvider(), POOL);
    const registered = storage.rewardStreams[0]?.poolJettonWallet ?? '';
    const provider = withOverrides([
      patchedPool('pool/deposits-full', (stack) => {
        const patched = [...stack];
        patched[12] = { type: 'num', value: '0x3c' }; // rewards_deposits_count = 60
        return patched;
      }),
      walletAddressCapture(MASTERS[0] ?? '', POOL, registered),
      walletAddressCapture(MASTERS[0] ?? '', CREATOR, OWNER_JETTON_WALLET),
      jettonWalletCapture(OWNER_JETTON_WALLET, 10_000_000_000n),
    ]);

    await expect(
      addRewards(ctx(provider), {
        pool: POOL,
        owner: CREATOR,
        jetton: MASTERS[0] ?? '',
        amount: 1_000_000_000n,
        startTime: 1_782_000_600,
        endTime: 1_782_600_600,
      }),
    ).rejects.toBeInstanceOf(LimitExceededError);
  });
});

/* ============================================================
 * deployPool / setPoolLockWallet
 * ============================================================ */

/** The mainnet PoolFactory, and the fee/pool identities the captures answer with. */
const FACTORY = 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I';
const JVT = 'EQC8FoZMlBcZhZ6Pr9sHGyHzkFv9y2B5X9tN61RvucLRzFZz';
/** The factory's OWN JVT wallet — the slot the fee master is inverted from. */
const FACTORY_FEE_WALLET = 'EQCgSL36rB9Rrq4sEQDPXxwdHTFq1OATpAMPfi3ypK3mjUDm';
/** The creator's own JVT wallet — where the deploy message is addressed. */
const CREATOR_FEE_WALLET = 'EQAphZFHAEY5spxJ9zIrYIX9uMvRGBwLyOaW_NqL_zeMy_d8';
const NEXT_POOL_ID = 41;
const PREDICTED_POOL = 'EQCqXC2ctGm-y4dDEseavJ2mwuZMksEI_jGi8msA2BNM19Br';
const CREATION_FEE = 250_000_000_000n;
/** SAUD's identities, from the `pool/uninited` capture. */
const UNINITED_CREATOR = 'EQCeVK__PrAX0L_IarGw2gaMj8ip5TQBcW6PlxKO7XLWWeu5';
const UNINITED_LOCK_MASTER = 'EQDJngD-Asl1OngNYy7Wnlcx5BpMHHbr1otNKPjLD28ENHxn';
const UNINITED_LOCK_WALLET = 'EQCgXfWDJY7vjDUnhdeZOtqflttF_NKmUHMru62zyLDJPmcL';

function numSlot(value: bigint | number): WireItem {
  return { type: 'num', value: `0x${value.toString(16)}` };
}

function factoryStorageCapture(minCommissionBps = 200): FixtureCall {
  return {
    label: 'factory/get_storage_data',
    why: 'Synthesized: pool_factory/get_methods.fc:23-40, with distinct values per slot.',
    request: { kind: 'runGetMethod', address: FACTORY, method: 'get_storage_data', stack: [] },
    response: {
      status: 200,
      body: {
        gas_used: 2000,
        exit_code: 0,
        stack: [
          addressSlot(CREATOR),
          addressSlot(CREATOR),
          numSlot(NEXT_POOL_ID),
          cellSlot(beginCell().storeUint(0xc0, 32).endCell()),
          numSlot(minCommissionBps),
          numSlot(300_000_000),
          addressSlot(FACTORY_FEE_WALLET),
          numSlot(CREATION_FEE),
          cellSlot(beginCell().storeUint(0xc8, 32).endCell()),
          cellSlot(beginCell().storeUint(0xc9, 32).endCell()),
          cellSlot(beginCell().storeUint(0xca, 32).endCell()),
          cellSlot(beginCell().storeUint(0xcb, 32).endCell()),
          numSlot(7),
        ],
      },
    },
  };
}

function poolAddressCapture(index: number, answer: string): FixtureCall {
  return {
    label: `factory/get_nft_address_by_index/${String(index)}`,
    why: 'Synthesized: the factory hashing a pool state init for an index it has not reached.',
    request: {
      kind: 'runGetMethod',
      address: FACTORY,
      method: 'get_nft_address_by_index',
      stack: [{ type: 'num', value: String(index) }],
    },
    response: { status: 200, body: { gas_used: 800, exit_code: 0, stack: [addressSlot(answer)] } },
  };
}

/** A jetton wallet whose slot-2 MASTER is `master` — what `getJettonMaster` reads. */
function jettonWalletOfCapture(address: string, master: string, balance: bigint): FixtureCall {
  const capture = jettonWalletCapture(address, balance);
  const body = capture.response.body as { stack: WireItem[] };
  const stack = [...body.stack];
  stack[2] = addressSlot(master);
  return { ...capture, response: { ...capture.response, body: { ...body, stack } } };
}

function deployProvider(feeBalance = CREATION_FEE, minCommissionBps = 200): MockProvider {
  return withOverrides([
    factoryStorageCapture(minCommissionBps),
    poolAddressCapture(NEXT_POOL_ID, PREDICTED_POOL),
    jettonWalletOfCapture(FACTORY_FEE_WALLET, JVT, 0n),
    walletAddressCapture(JVT, CREATOR, CREATOR_FEE_WALLET),
    jettonWalletOfCapture(CREATOR_FEE_WALLET, JVT, feeBalance),
  ]);
}

const DEPLOY_PARAMS = {
  owner: CREATOR,
  factory: FACTORY,
  lockJetton: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs',
  name: 'SDKPOOL',
  jettonDecimals: 9,
  jettonSymbol: 'NOT',
  jettonFullName: 'Notcoin',
  minDeposit: 1_000_000_000n,
  maxDeposit: null,
  periods: [
    {
      days: 30,
      tvlLimit: null,
      rewardMultiplierPerMille: 1000,
      depositCommissionBps: 0,
      unstakeCommissionBps: 500,
    },
  ],
  queryId: 0n,
};

describe('deployPool', () => {
  it('pays the fee from the CREATOR’s own fee-jetton wallet, not the factory', async () => {
    const tx = await deployPool(ctx(deployProvider()), DEPLOY_PARAMS);

    // The fee is a TEP-74 transfer, so the message goes to the sender's
    // jetton wallet; addressing the factory directly would move nothing.
    expect(tx.messages).toHaveLength(1);
    expect(tx.messages[0]?.to).toBe(CREATOR_FEE_WALLET);
    expect(tx.messages[0]?.valueNano).toBe(150_000_000n + 55_000_000n + 10_000_000n);
    expect(tx.summary).toMatchObject({
      kind: 'deploy-pool',
      factoryAddress: FACTORY,
      poolAddress: PREDICTED_POOL,
      poolId: NEXT_POOL_ID,
      poolName: 'SDKPOOL',
      creationFee: CREATION_FEE,
      lockPeriodDays: [30],
    });
  });

  it('builds the same payload the pure builder does, fee and commission from chain', async () => {
    const tx = await deployPool(ctx(deployProvider()), DEPLOY_PARAMS);
    expect(tx.messages[0]?.payloadBoc).toBe(
      toBocBase64(
        buildDeployPoolBody({
          senderAddress: CREATOR,
          factoryAddress: FACTORY,
          lockJettonMaster: DEPLOY_PARAMS.lockJetton,
          poolName: DEPLOY_PARAMS.name,
          jettonDecimals: 9,
          jettonSymbol: 'NOT',
          jettonFullName: 'Notcoin',
          minDeposit: 1_000_000_000n,
          maxDeposit: null,
          periods: DEPLOY_PARAMS.periods,
          whitelist: [],
          // 100 bps is below JVault's 2% floor, so the floor is what a
          // caller who did not specify one gets.
          rewardsCommissionBps: 200,
          creationFee: CREATION_FEE,
          queryId: 0n,
        }),
      ),
    );
  });

  it('carries an external imageUrl through to the signed payload', async () => {
    const imageUrl = 'https://cdn.example.test/pool.png';
    const tx = await deployPool(ctx(deployProvider()), { ...DEPLOY_PARAMS, imageUrl });
    const plain = await deployPool(ctx(deployProvider()), DEPLOY_PARAMS);

    expect(tx.messages[0]?.payloadBoc).not.toBe(plain.messages[0]?.payloadBoc);
    expect(tx.summary.imageUrl).toBe(imageUrl);
  });

  it('refuses before the prompt when the creator cannot cover the fee', async () => {
    await expect(
      deployPool(ctx(deployProvider(CREATION_FEE - 1n)), DEPLOY_PARAMS),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
  });

  it('refuses a commission the factory would bounce with exit 45', async () => {
    // Factory minimum 5%; asking for 3% builds a deploy that returns the
    // whole creation fee and creates nothing.
    await expect(
      deployPool(ctx(deployProvider(CREATION_FEE, 500)), {
        ...DEPLOY_PARAMS,
        rewardsCommissionBps: 300,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('will not guess a missing `jettonDecimals`', async () => {
    // The lock jetton publishes no metadata through this provider, and a
    // wrong scale would mislabel every st-jetton the pool mints — so it
    // is an error, not a TEP-64 default of 9.
    const params = { ...DEPLOY_PARAMS } as Partial<typeof DEPLOY_PARAMS>;
    delete params.jettonDecimals;
    await expect(
      deployPool(ctx(deployProvider()), params as typeof DEPLOY_PARAMS),
    ).rejects.toThrow();
  });
});

describe('setPoolLockWallet', () => {
  function provider(): MockProvider {
    return withOverrides([
      walletAddressCapture(UNINITED_LOCK_MASTER, UNINITED_POOL, UNINITED_LOCK_WALLET),
    ]);
  }

  it('reads the provisional MASTER off the pool and derives the pool’s own wallet', async () => {
    const tx = await setPoolLockWallet(ctx(provider()), {
      pool: UNINITED_POOL,
      owner: UNINITED_CREATOR,
    });

    expect(tx.messages[0]?.to).toBe(UNINITED_POOL);
    expect(tx.messages[0]?.valueNano).toBe(10_000_000n);
    expect(tx.summary).toEqual({
      kind: 'set-lock-wallet',
      poolAddress: UNINITED_POOL,
      // The POOL's wallet, never the creator's — there is no on-chain
      // check that would catch the difference, and it is written once.
      lockWalletAddress: UNINITED_LOCK_WALLET,
    });
  });

  it('refuses a pool that is already inited (exit 59) and a non-creator (exit 50)', async () => {
    await expect(
      setPoolLockWallet(ctx(provider()), { pool: POOL, owner: CREATOR }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      setPoolLockWallet(ctx(provider()), { pool: UNINITED_POOL, owner: OWNER }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

/* A guard on the fixture itself: the derivation the tests lean on. */
describe('fixture sanity', () => {
  it('derives the StakeWallet address the vectors pinned', async () => {
    const storage = await readPoolStorage(createMockProvider(), POOL);
    expect(resolveStakeWalletAddress(storage, OWNER, PERIOD_SECONDS)).toBe(STAKE_WALLET);
    expect(storage.lockPeriods[0]?.tvlLimit).toBe(MAX_COINS);
    expect(storage.lockWalletAddress).toBe(LOCK_WALLET);
  });
});
