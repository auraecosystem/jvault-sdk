import type { Cell } from '@ton/core';
import type { AddressLike } from '../core/address.js';
import { toFriendly } from '../core/address.js';
import { assertSafeUint } from '../core/assert.js';
import type { RequestOptions, TonProvider } from '../providers/types.js';
import { openStack } from './stack.js';

/**
 * `PoolFactory` reads — the two a deploy needs.
 *
 * The factory is the only JVault contract whose address a caller cannot
 * derive: it is the ROOT of every derivation (`MAINNET_POOL_FACTORY`).
 * Everything else about a pending pool comes out of these two methods.
 */

/** Arity of `pool_factory::get_storage_data` (get_methods.fc:23-40). */
const FACTORY_STORAGE_TUPLE_LENGTH = 13;
/** Arity of `pool_factory::get_nft_address_by_index`. */
const NFT_ADDRESS_TUPLE_LENGTH = 1;

/**
 * The floor JVault puts under a pool's rewards commission, in BASIS
 * POINTS.
 *
 * The factory's own check is only `rewards_commission >=
 * storage::min_rewards_commission` (pool_factory/functions.fc:49), but
 * jvault.xyz has always offered 2% as the lowest selectable value and
 * JVault's own factory service applied the same floor. Reproduced here
 * so a pool created through the SDK is not quietly cheaper than one
 * created through the site.
 *
 * JVault also grants some addresses a discount below this floor, held
 * off-chain. Nothing on chain exposes it, so this default cannot account
 * for it and a pool created here may carry a higher commission than the
 * same creator would get on the site.
 */
const MIN_REWARDS_COMMISSION_BPS = 200;

/** Decoded `pool_factory::get_storage_data`. */
export interface FactoryStorage {
  /** Canonical friendly form of the factory that was read. */
  address: string;

  /** Slot 0. Receives the creation fees and every pool's commissions. */
  adminAddress: string;
  /** Slot 1. */
  ownerAddress: string;
  /**
   * Slot 2. The index the NEXT pool gets — feed it to
   * {@link getPoolAddressByIndex} to learn a pool's address before
   * deploying it. It increments on every successful deploy, so a value
   * read too early races other creators.
   */
  nextPoolId: number;
  /** Slot 3. The collection's own TEP-64 content. */
  collectionContent: Cell;
  /** Slot 4, raw uint16 basis points. See {@link baseRewardsCommissionBps}. */
  minRewardsCommissionBps: number;
  /** Slot 5, nanoGram. Copied into every pool it deploys. */
  unstakeFeeNano: bigint;
  /**
   * Slot 6 — the factory's OWN jetton wallet for the fee token (JVT),
   * not the master. `readJettonWalletData(...).masterAddress` inverts it,
   * which is how `deployPool` finds the master to build the fee transfer
   * from without hard-coding it.
   */
  feesWalletAddress: string;
  /**
   * Slot 7. JVT base units, and the factory compares the transferred
   * amount to it for EXACT equality (pool_factory/main.fc:41) — so a
   * deploy built against a stale value bounces.
   */
  creationFee: bigint;
  /** Slot 12. */
  version: number;

  /**
   * `max(200, minRewardsCommissionBps)` — the value to pass as
   * `DeployPoolBodyArgs.rewardsCommissionBps`. Basis points, like every
   * other commission the SDK reports.
   */
  baseRewardsCommissionBps: number;
}

/**
 * Read the factory's storage.
 *
 * Slots 8-11 (`pool_uninited_codes`, `pool_inited_code`,
 * `stake_wallet_code`, `jetton_minter_code`) are skipped rather than
 * returned: they are contract code cells worth tens of kilobytes each,
 * the SDK derives no address from them, and holding them would make this
 * read expensive to cache. Nothing here needs them — pool addresses come
 * from {@link getPoolAddressByIndex}, which lets the FACTORY do the
 * state-init hashing on-chain.
 */
export async function readFactoryStorage(
  provider: TonProvider,
  factory: AddressLike,
  opts?: RequestOptions,
): Promise<FactoryStorage> {
  const address = toFriendly(factory);
  const method = 'get_storage_data';
  const result = await provider.runGetMethod({ address, method }, opts);
  const stack = openStack(result, {
    method,
    address,
    length: FACTORY_STORAGE_TUPLE_LENGTH,
  });

  const adminAddress = stack.address('admin_address');
  const ownerAddress = stack.address('owner_address');
  const nextPoolId = stack.uint('next_pool_id');
  const collectionContent = stack.cell('collection_content');
  const minRewardsCommissionBps = stack.uint('min_rewards_commission');
  const unstakeFeeNano = stack.int('unstake_fee');
  const feesWalletAddress = stack.address('fees_wallet_address');
  const creationFee = stack.int('creation_fee');
  stack.cell('pool_uninited_codes');
  stack.cell('pool_inited_code');
  stack.cell('stake_wallet_code');
  stack.cell('jetton_minter_code');
  const version = stack.uint('version');

  return {
    address,
    adminAddress,
    ownerAddress,
    nextPoolId,
    collectionContent,
    minRewardsCommissionBps,
    unstakeFeeNano,
    feesWalletAddress,
    creationFee,
    version,
    baseRewardsCommissionBps: Math.max(MIN_REWARDS_COMMISSION_BPS, minRewardsCommissionBps),
  };
}

/**
 * The address a pool at `index` has — or WILL have.
 *
 * This is deliberately a chain call rather than an offline derivation.
 * The factory computes `calculate_pool_state_init(my_address(), index)`
 * itself (pool_factory/get_methods.fc:13-17), which is the SAME function
 * it uses when it actually deploys — so the answer cannot disagree with
 * reality, and the pool's (large, versioned) code cell never has to ship
 * inside this package.
 *
 * Answers for an index that has not been deployed yet, which is the
 * whole point: `getPoolAddressByIndex(provider, factory, nextPoolId)`
 * gives the address of the pool a deploy is ABOUT to create, so the
 * follow-up `set_lock_wallet` can be prepared before the deploy is even
 * signed. If another creator's deploy lands first, `nextPoolId` moves and
 * the prediction is stale — re-read it after the deploy confirms rather
 * than trusting a pre-flight value.
 */
export async function getPoolAddressByIndex(
  provider: TonProvider,
  factory: AddressLike,
  index: number,
  opts?: RequestOptions,
): Promise<string> {
  const address = toFriendly(factory);
  const method = 'get_nft_address_by_index';
  assertSafeUint(index, 'index');

  const result = await provider.runGetMethod(
    {
      address,
      method,
      stack: [{ type: 'int', value: BigInt(index) }],
    },
    opts,
  );
  return openStack(result, { method, address, length: NFT_ADDRESS_TUPLE_LENGTH }).address(
    'pool_address',
  );
}

/*
 * NOT wrapped, on purpose:
 *   `get_collection_data` returns a strict subset of the storage read.
 *   `get_nft_content(index, individual_content)` is an identity function
 *     on this factory (pool_factory/get_methods.fc:7-9) — calling it
 *     spends a round trip to be handed back the cell that was passed in.
 */
