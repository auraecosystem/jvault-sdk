/**
 * TEP-74 / TEP-64 reads.
 *
 * The four `get_jetton_data` captures were chosen to cover every TEP-64
 * layout that exists on mainnet, because the spec's three layouts are
 * really four in practice:
 *   - off-chain  (tag 0x01, a bare URI)          — the STON.fi LP token
 *   - semi-chain (tag 0x00 dict carrying `uri`)  — jUSDT and NOT
 *   - on-chain   (tag 0x00 dict, all fields)     — a JVault period minter
 *   - chunked values inside an on-chain dict     — synthesized; rare, legal
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cell, Dictionary, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { createMemoryCache } from '../providers/cache.js';
import { ToncenterProvider } from '../providers/toncenter.js';
import type { TonProvider } from '../providers/types.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createFixtureFetch, createMockProvider } from '../../test/mock-provider.js';
import {
  getJettonMaster,
  getJettonWalletAddress,
  parseJettonContent,
  readJettonMasterData,
  readJettonMetadata,
  readJettonWalletData,
} from './jetton.js';

const LP_MASTER = 'EQCgLnpHs2Cer8zoRPII_sb5W6t1LaXExPnBXJDg8-GXuHVM';
const POOL_JETTON_WALLET = 'EQCqsmxllL1urwkWL0ond4SxNX7ZXd7fbScwo-txc6BRXPDg';
const POOL = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
/** A JVault period minter: fully on-chain TEP-64 content. */
const PERIOD_MINTER = 'EQCp27P5CnMd_q6DtZ0HkE5vKF5yB5l2mGWF4_VRfi4GAUvt';
const NOT = 'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT';
const JUSDT = 'EQBynBO23ywHy_CgarY9NK9FTz0yDsG82PtcbSTQgGoXwiuA';

const overrides = (
  JSON.parse(
    readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures/derive-vectors.json'),
      'utf8',
    ),
  ) as { calls: FixtureCall[] }
).calls;

/** A provider that does NOT implement the optional metadata fast path. */
function withoutIndexedMetadata(provider: TonProvider): TonProvider {
  return {
    network: provider.network,
    runGetMethod: (req, opts) => provider.runGetMethod(req, opts),
    getAccountState: (address, opts) => provider.getAccountState(address, opts),
  };
}

describe('jetton wallet reads', () => {
  it('derives a holder\'s wallet through the master', async () => {
    const provider = createMockProvider();
    expect(await getJettonWalletAddress(provider, LP_MASTER, OWNER)).toBe(
      'EQBV0HR40RX-D0p52k94aQxeTQ9Fv1aIsF-dJuVEea83URr_',
    );
  });

  it('reads the master out of slot 2 of get_wallet_data', async () => {
    const provider = createMockProvider();
    const data = await readJettonWalletData(provider, POOL_JETTON_WALLET);

    expect(data.balance).toBe(55_823_830_874_000n);
    expect(data.ownerAddress).toBe(POOL);
    // The reverse lookup the pool's reward_jettons dict needs: its keys
    // are wallets like this one, while every price feed is keyed by the
    // master this slot carries.
    expect(data.masterAddress).toBe(LP_MASTER);
    expect(data.walletCode.hash().toString('hex')).toBe(
      'bf13041750f2beeb688859c75689e2c18b9c90bd78e97b197aad7ad6bc520c84',
    );
  });

  it('borrows the provider\'s own store for the wallet -> master projection', async () => {
    // A real `ToncenterProvider`, not the counting mock, because the point
    // under test is that this layer picks up `provider.cache` without the
    // `TonProvider` interface having to mention it.
    const transport = createFixtureFetch();
    const provider = new ToncenterProvider({
      fetch: transport.fetch,
      rps: 1_000_000,
      maxConcurrent: 1_000_000,
    });

    expect(await getJettonMaster(provider, POOL_JETTON_WALLET)).toBe(LP_MASTER);
    expect(transport.requests).toBe(1);

    // Immutable: a wallet's `jetton` slot is written from its state init
    // and no TEP-74 op changes it, so the second read must not go out.
    expect(await getJettonMaster(provider, POOL_JETTON_WALLET)).toBe(LP_MASTER);
    expect(transport.requests).toBe(1);
  });

  it('accepts an explicit store, and honours cache: null', async () => {
    const provider = createMockProvider();
    const cache = createMemoryCache();
    await getJettonMaster(provider, POOL_JETTON_WALLET, { cache });
    await getJettonMaster(provider, POOL_JETTON_WALLET, { cache });
    expect(provider.httpRequests).toBe(1);

    provider.reset();
    await getJettonMaster(provider, POOL_JETTON_WALLET, { cache: null });
    await getJettonMaster(provider, POOL_JETTON_WALLET, { cache: null });
    expect(provider.httpRequests).toBe(2);
  });

  it('degrades to no caching when the provider exposes no store', async () => {
    // A minimal third-party provider — two methods, no cache. It must
    // still answer, just without the saving.
    const provider = withoutIndexedMetadata(createMockProvider());
    expect(await getJettonMaster(provider, POOL_JETTON_WALLET)).toBe(LP_MASTER);
    expect(await getJettonMaster(provider, POOL_JETTON_WALLET)).toBe(LP_MASTER);
  });
});

describe('readJettonMasterData', () => {
  it('decodes the 5-tuple, admin included', async () => {
    const provider = createMockProvider({ overrides });
    const data = await readJettonMasterData(provider, PERIOD_MINTER);

    expect(data.totalSupply).toBe(0n);
    expect(data.mintable).toBe(true);
    // A period minter's admin is the pool that owns it.
    expect(data.adminAddress).toBe('EQCf6BfYF6a_C8ErumBLMMZyVJ_SKQp_xYwTYs8ecK3ATA7n');
  });

  it('reads a renounced admin as null, not as a bogus address', async () => {
    const provider = createMockProvider({ overrides });
    // NOT's admin slot is `addr_none`.
    expect((await readJettonMasterData(provider, NOT)).adminAddress).toBeNull();
  });
});

describe('readJettonMetadata', () => {
  it('prefers the provider\'s indexed answer', async () => {
    const provider = createMockProvider();
    const metadata = await readJettonMetadata(provider, LP_MASTER);

    expect(metadata).toEqual({
      address: LP_MASTER,
      source: 'provider',
      symbol: 'GRAM-ARNI LP',
      name: 'LP Token for GRAM-ARNI',
      decimals: 9,
      image:
        'https://meta.ston.fi/lp/v1/img/0:a02e7a47b3609eafcce844f208fec6f95bab752da5c4c4f9c15c90e0f3e197b8.png',
      description: 'Liquidity pool token for pGRAM and Arnold investment on STON.fi DEX',
    });
    // No get method needed at all when the indexer has it.
    expect(provider.getMethodCalls).toEqual({});
  });

  it('falls back to the chain when the indexer has nothing', async () => {
    // toncenter answers HTTP 200 with `{}` for an unindexed master —
    // captured, and it must not read as an outage.
    const provider = createMockProvider({ overrides });
    const metadata = await readJettonMetadata(provider, PERIOD_MINTER);

    expect(metadata.source).toBe('on-chain');
    expect(metadata.symbol).toBe('st-LP-28D');
    expect(metadata.name).toBe('LP staked on JVault.xyz');
    expect(metadata.decimals).toBe(9);
    expect(metadata.image).toBe(
      'https://jvault.xyz/media/staking_v2/images/mainnet_ARNI-FARM.webp',
    );
    expect(metadata.description).toContain('JVault.xyz');
  });

  it('works for a provider that never implements getJettonMetadata', async () => {
    const provider = withoutIndexedMetadata(createMockProvider({ overrides }));
    const metadata = await readJettonMetadata(provider, LP_MASTER);

    // The off-chain layout: a URI and nothing else. The chain layer
    // returns it and performs no HTTP.
    expect(metadata).toEqual({
      address: LP_MASTER,
      source: 'off-chain',
      contentUri:
        'https://meta.ston.fi/lp/v1/0:A02E7A47B3609EAFCCE844F208FEC6F95BAB752DA5C4C4F9C15C90E0F3E197B8.json',
    });
    expect(metadata.decimals).toBeUndefined();
  });
});

describe('parseJettonContent', () => {
  const contentOf = async (master: string): Promise<Cell> => {
    const provider = createMockProvider({ overrides });
    return (await readJettonMasterData(provider, master)).content;
  };

  it('decodes the semi-chain layout: an on-chain dict carrying a uri', async () => {
    expect(parseJettonContent(await contentOf(NOT))).toEqual({
      source: 'on-chain',
      decimals: 9,
      contentUri: 'https://cdn.joincommunity.xyz/clicker/not.json',
    });

    expect(parseJettonContent(await contentOf(JUSDT))).toEqual({
      source: 'on-chain',
      // 6, not the TEP-64 default of 9. Substituting the default here
      // would render every jUSDT amount 1000x too large.
      decimals: 6,
      image: 'https://bridge.ton.org/token/1/0xdac17f958d2ee523a2206206994597c13d831ec7.png',
      contentUri: 'https://bridge.ton.org/token/1/0xdac17f958d2ee523a2206206994597c13d831ec7.json',
    });
  });

  it('decodes chunked values', () => {
    const chunks = Dictionary.empty(Dictionary.Keys.Uint(32), Dictionary.Values.Cell());
    chunks.set(1, beginCell().storeStringTail('CHAIN').endCell());
    chunks.set(0, beginCell().storeStringTail('ON-').endCell());

    const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
    dict.set(
      // sha256("symbol")
      0xb76a7ca153c24671658335bbd08946350ffc621fa1c516e7123095d4ffd5c581n,
      beginCell().storeUint(0x01, 8).storeDict(chunks).endCell(),
    );

    const content = beginCell().storeUint(0x00, 8).storeDict(dict).endCell();
    // Chunks concatenate in KEY order, not insertion order.
    expect(parseJettonContent(content).symbol).toBe('ON-CHAIN');
  });

  it('degrades instead of throwing on content it cannot read', () => {
    // An unknown layout tag, and a truncated cell. Neither may take down
    // the page that was only trying to label a token.
    expect(parseJettonContent(beginCell().storeUint(0x7f, 8).endCell())).toEqual({
      source: 'on-chain',
    });
    expect(parseJettonContent(beginCell().endCell())).toEqual({ source: 'on-chain' });
  });

  it('drops a decimals value that is not a plain uint8', () => {
    const build = (raw: string): Cell => {
      const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
      dict.set(
        0xee80fd2f1e03480e2282363596ee752d7bb27f50776b95086a0279189675923en,
        beginCell().storeUint(0x00, 8).storeStringTail(raw).endCell(),
      );
      return beginCell().storeUint(0x00, 8).storeDict(dict).endCell();
    };

    expect(parseJettonContent(build('9')).decimals).toBe(9);
    expect(parseJettonContent(build(' 6 ')).decimals).toBe(6);
    expect(parseJettonContent(build('9.5')).decimals).toBeUndefined();
    expect(parseJettonContent(build('nine')).decimals).toBeUndefined();
    expect(parseJettonContent(build('999')).decimals).toBeUndefined();
  });
});

