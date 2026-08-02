/**
 * PoolFactory reads.
 *
 * `get_storage_data` is a 13-slot tuple whose slots 8-11 are contract
 * CODE cells sitting between two plain integers (pool_factory/
 * get_methods.fc:23-40). Skipping one too few or one too many reads
 * `version` off a code cell — or, worse, reads `creation_fee` off
 * `unstake_fee` and builds a deploy the factory bounces for the wrong
 * amount. So the decode is pinned slot by slot against a synthesized
 * stack whose every value is distinct.
 */
import { Address, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { toBocBase64 } from '../core/boc.js';
import { ProviderError } from '../core/errors.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider } from '../../test/mock-provider.js';
import { getPoolAddressByIndex, readFactoryStorage } from './factory.js';

const FACTORY = 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I';
const ADMIN = 'EQCkimYcKHtjb2hCC8htnAx74tMbhPlf891zKP773aaQ4Vq1';
const OWNER = 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N';
/** The factory's OWN jetton wallet for JVT — slot 6, not a master. */
const FEES_WALLET = 'EQCgSL36rB9Rrq4sEQDPXxwdHTFq1OATpAMPfi3ypK3mjUDm';
/** What `get_nft_address_by_index(41)` answers with below. */
const POOL_41 = 'EQCqXC2ctGm-y4dDEseavJ2mwuZMksEI_jGi8msA2BNM19Br';

const NEXT_POOL_ID = 41;
const CREATION_FEE = 250_000_000_000n;
const UNSTAKE_FEE = 300_000_000n;
const MIN_COMMISSION_BPS = 500;
const VERSION = 7;

function addressSlot(value: string): { type: string; value: string } {
  return {
    type: 'cell',
    value: toBocBase64(beginCell().storeAddress(Address.parse(value)).endCell()),
  };
}

/** A stand-in for one of the four code cells — distinct, so a misread shows. */
function codeSlot(tag: number): { type: string; value: string } {
  return { type: 'cell', value: toBocBase64(beginCell().storeUint(tag, 32).endCell()) };
}

function num(value: bigint | number): { type: string; value: string } {
  return { type: 'num', value: `0x${value.toString(16)}` };
}

function factoryStorage(patch: (stack: Array<{ type: string; value: string }>) => void = () => {
  /* unpatched */
}): FixtureCall {
  const stack = [
    addressSlot(ADMIN), // 0
    addressSlot(OWNER), // 1
    num(NEXT_POOL_ID), // 2
    codeSlot(0xc0), // 3 collection_content
    num(MIN_COMMISSION_BPS), // 4
    num(UNSTAKE_FEE), // 5
    addressSlot(FEES_WALLET), // 6
    num(CREATION_FEE), // 7
    codeSlot(0xc8), // 8 pool_uninited_codes
    codeSlot(0xc9), // 9 pool_inited_code
    codeSlot(0xca), // 10 stake_wallet_code
    codeSlot(0xcb), // 11 jetton_minter_code
    num(VERSION), // 12
  ];
  patch(stack);
  return {
    label: 'factory/get_storage_data',
    why: 'Synthesized: the mainnet factory read, with every slot given a distinct value.',
    request: { kind: 'runGetMethod', address: FACTORY, method: 'get_storage_data', stack: [] },
    response: { status: 200, body: { gas_used: 2000, exit_code: 0, stack } },
  };
}

function nftAddressByIndex(index: number, answer: string): FixtureCall {
  return {
    label: `factory/get_nft_address_by_index/${String(index)}`,
    why: 'Synthesized: the factory hashing a pool state init on-chain.',
    request: {
      kind: 'runGetMethod',
      address: FACTORY,
      method: 'get_nft_address_by_index',
      // `encodeStackArg` puts an `int` on the wire as a DECIMAL `num`.
      stack: [{ type: 'num', value: String(index) }],
    },
    response: { status: 200, body: { gas_used: 800, exit_code: 0, stack: [addressSlot(answer)] } },
  };
}

describe('readFactoryStorage', () => {
  it('decodes every slot the deploy path needs', async () => {
    const provider = createMockProvider({ overrides: [factoryStorage()] });
    const storage = await readFactoryStorage(provider, FACTORY);

    expect(storage).toMatchObject({
      address: FACTORY,
      adminAddress: ADMIN,
      ownerAddress: OWNER,
      nextPoolId: NEXT_POOL_ID,
      minRewardsCommissionBps: MIN_COMMISSION_BPS,
      unstakeFeeNano: UNSTAKE_FEE,
      feesWalletAddress: FEES_WALLET,
      creationFee: CREATION_FEE,
      version: VERSION,
    });
    // Slot 3 is a CELL between two integers: reading it as a number would
    // shift `min_rewards_commission` into `unstake_fee`'s place.
    expect(storage.collectionContent.beginParse().loadUint(32)).toBe(0xc0);
  });

  it('applies JVault’s 2% floor to the commission, and only upward', async () => {
    // 500 bps = 5%, comfortably above the floor: reported verbatim.
    const high = await readFactoryStorage(
      createMockProvider({ overrides: [factoryStorage()] }),
      FACTORY,
    );
    expect(high.baseRewardsCommissionBps).toBe(500);

    // 100 bps = 1% — below what jvault.xyz has ever offered. The factory
    // would accept it, but a pool created here must not be cheaper than
    // one created on the site.
    const low = await readFactoryStorage(
      createMockProvider({
        overrides: [
          factoryStorage((stack) => {
            stack[4] = num(100);
          }),
        ],
      }),
      FACTORY,
    );
    expect(low.baseRewardsCommissionBps).toBe(200);
    expect(low.minRewardsCommissionBps).toBe(100);
  });

  it('fails loudly when the tuple is not 13 slots', async () => {
    const provider = createMockProvider({
      overrides: [
        {
          ...factoryStorage(),
          response: { status: 200, body: { gas_used: 0, exit_code: 0, stack: [num(1), num(2)] } },
        },
      ],
    });
    await expect(readFactoryStorage(provider, FACTORY)).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('getPoolAddressByIndex', () => {
  it('asks the factory for an index that does not exist yet', async () => {
    const provider = createMockProvider({
      overrides: [nftAddressByIndex(NEXT_POOL_ID, POOL_41)],
    });
    expect(await getPoolAddressByIndex(provider, FACTORY, NEXT_POOL_ID)).toBe(POOL_41);
  });

  it('rejects a non-integer index before it reaches the encoder', async () => {
    const provider = createMockProvider();
    await expect(getPoolAddressByIndex(provider, FACTORY, 1.5)).rejects.toThrow(/safe integer/);
    expect(provider.calls.runGetMethod).toBe(0);
  });
});
