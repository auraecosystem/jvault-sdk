import { Dictionary, beginCell } from '@ton/core';
import type { Cell } from '@ton/core';

/**
 * TEP-64 on-chain content: the key table, and the writer.
 *
 * TEP-64 keys a content dictionary by `sha256(attribute name)` read as a
 * uint256. Computing that at runtime would mean a hash implementation in
 * the package — `@ton/crypto` is a native-ish dependency the SDK
 * deliberately does not carry (see package.json: `@ton/core` is the ONLY
 * runtime dependency, so the bundle stays usable in a Worker and in React
 * Native). The key space is closed and tiny, so the digests are PINNED as
 * literals below and `content.test.ts` recomputes each one with
 * `node:crypto` — a devDependency-free path that never ships.
 *
 * The reader lives in `chain/jetton.ts` (`parseJettonContent`); both
 * sides import this table, so a mistyped digit cannot make the SDK write
 * something it then reads back as absent.
 */

/**
 * `sha256(name)` as a uint256, for every attribute JVault reads or
 * writes.
 *
 * The first six are TEP-64 standard. `lock_jetton_address` is JVault's
 * own extension: the staking pool's NFT content carries the staked
 * jetton's MASTER under that key, and JVault's indexer reads it back at
 * pool discovery. It is not in any standard, which is precisely why it is
 * pinned AND regenerated in the test rather than trusted to a copy-paste.
 */
export const CONTENT_KEYS = {
  name: 0x82a3537ff0dbce7eec35d69edc3a189ee6f17d82f353a553f9aa96cb0be3ce89n,
  description: 0xc9046f7a37ad0ea7cee73355984fa5428982f8b37c8f7bcec91f7ac71a7cd104n,
  image: 0x6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3dn,
  symbol: 0xb76a7ca153c24671658335bbd08946350ffc621fa1c516e7123095d4ffd5c581n,
  decimals: 0xee80fd2f1e03480e2282363596ee752d7bb27f50776b95086a0279189675923en,
  uri: 0x70e5d7b6a29b392f85076fe15ca2f2053c56c2338728c4e33c9e8ddb1ee827ccn,
  lock_jetton_address: 0xf9e84772650bad16a33d9d1456151d9f0230f8a0375d49d1fc80dfa92f4a5089n,
} as const;

/** The attributes {@link buildContentDict} can write. */
export type ContentKey = keyof typeof CONTENT_KEYS;

/**
 * One content VALUE: `snake#00` followed by the UTF-8 bytes, spilling
 * into a chain of refs when they do not fit one cell.
 *
 * Written as `begin_cell().store_uint(0, 8).store_snake_string(s)`.
 */
export function snakeStringCell(text: string): Cell {
  return beginCell().storeUint(0, 8).storeStringTail(text).endCell();
}

/**
 * A TEP-64 on-chain content cell:
 *
 *   `onchain#00 data:(HashmapE 256 ^ContentData)`
 *
 * with every value behind a REF (`store_dict(...)` over
 * `Dictionary.Values.Cell()`), which is what `parseJettonContent`
 * reads back.
 *
 * Returns `null` for an empty map — the caller then writes a single
 * zero maybe-bit instead of a ref.
 * Entries whose value is `undefined` are skipped, so an optional
 * attribute can be passed straight through.
 */
export function buildContentDict(entries: Partial<Record<ContentKey, string>>): Cell | null {
  const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  for (const [key, value] of Object.entries(entries) as Array<[ContentKey, string | undefined]>) {
    if (value === undefined) continue;
    dict.set(CONTENT_KEYS[key], snakeStringCell(value));
  }
  // A hashmap's serialized layout is fixed by its key SET, never by
  // insertion order, so the object's property order above is irrelevant
  // to the resulting BOC.
  if (dict.size === 0) return null;
  return beginCell().storeUint(0, 8).storeDict(dict).endCell();
}
