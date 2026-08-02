/**
 * The TEP-64 key table, regenerated.
 *
 * `core/content.ts` carries `sha256(attribute)` as bigint LITERALS
 * because the package must not take a crypto dependency at runtime. That
 * makes every one of those digits load-bearing and unreviewable by eye:
 * a wrong key writes an attribute nothing can find, and the message still
 * serializes and still costs the gas. So this test computes them the
 * honest way with `node:crypto` — available to a Node test runner,
 * never imported by `src/` — and pins the literals against it.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Dictionary } from '@ton/core';
import { CONTENT_KEYS, buildContentDict, snakeStringCell } from './content.js';

function sha256Uint256(name: string): bigint {
  return BigInt(`0x${createHash('sha256').update(name, 'ascii').digest('hex')}`);
}

describe('TEP-64 content keys', () => {
  for (const name of Object.keys(CONTENT_KEYS) as Array<keyof typeof CONTENT_KEYS>) {
    it(`${name} is sha256 of its own attribute name`, () => {
      expect(CONTENT_KEYS[name]).toBe(sha256Uint256(name));
    });
  }

  it('covers exactly the attributes JVault reads or writes', () => {
    // A new key added without a matching regeneration above would be
    // unpinned; a key removed would silently stop being written.
    expect(Object.keys(CONTENT_KEYS).sort()).toEqual([
      'decimals',
      'description',
      'image',
      'lock_jetton_address',
      'name',
      'symbol',
      'uri',
    ]);
  });

  it('pins JVault’s non-standard `lock_jetton_address` key', () => {
    // Not in TEP-64: the pool NFT's content carries the staked jetton's
    // master under this key and the JVault indexer reads it back at
    // discovery. Stated separately from the loop so a reviewer sees the
    // literal next to its source string.
    expect(CONTENT_KEYS.lock_jetton_address).toBe(sha256Uint256('lock_jetton_address'));
    expect(CONTENT_KEYS.lock_jetton_address).toBe(
      0xf9e84772650bad16a33d9d1456151d9f0230f8a0375d49d1fc80dfa92f4a5089n,
    );
  });
});

describe('buildContentDict', () => {
  it('writes the on-chain layout tag and one ref per attribute', () => {
    const cell = buildContentDict({ name: 'ALPHA', image: 'https://example.test/a.webp' });
    if (!cell) throw new Error('expected a content cell');

    const cs = cell.beginParse();
    expect(cs.loadUint(8)).toBe(0x00); // onchain#00
    const dict = cs.loadDict(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
    expect(dict.size).toBe(2);

    const image = dict.get(CONTENT_KEYS.image);
    if (!image) throw new Error('expected an image entry');
    const value = image.beginParse();
    expect(value.loadUint(8)).toBe(0x00); // snake#00
    expect(value.loadStringTail()).toBe('https://example.test/a.webp');
  });

  it('is null for an empty map, and skips undefined values', () => {
    expect(buildContentDict({})).toBeNull();
    expect(buildContentDict({ name: undefined })).toBeNull();
  });

  it('serializes independently of property order', () => {
    const a = buildContentDict({ name: 'A', symbol: 'B', decimals: '9' });
    const b = buildContentDict({ decimals: '9', name: 'A', symbol: 'B' });
    expect(a?.hash().toString('hex')).toBe(b?.hash().toString('hex'));
  });

  it('spills a long value into a snake chain rather than throwing', () => {
    const long = `https://example.test/${'x'.repeat(400)}.webp`;
    const cell = snakeStringCell(long);
    const cs = cell.beginParse();
    expect(cs.loadUint(8)).toBe(0x00);
    expect(cs.loadStringTail()).toBe(long);
  });
});
