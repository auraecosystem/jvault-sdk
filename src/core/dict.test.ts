import { describe, expect, it } from 'vitest';
import { Dictionary, beginCell } from '@ton/core';
import type { DictionaryKey, DictionaryKeyTypes, DictionaryValue } from '@ton/core';
import { addressDictKey, addressListDict, uint32FlagDict } from './dict.js';
import { parseAddress } from './address.js';

const ADDRESSES = [
  'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I',
  'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c',
  'EQC8FoZMlBcZhZ6Pr9sHGyHzkFv9y2B5X9tN61RvucLRzFZz',
  'EQBzJqs5YOVS-olbSKIv3sMaYsV89ds7eKqGW9kkCLC3jb5s',
];

const FLAG_VALUE: DictionaryValue<boolean> = {
  serialize: (src, builder) => {
    builder.storeBit(src);
  },
  parse: (slice) => slice.loadBit(),
};

/** Round-trip a dict through a cell; the parser yields keys in tree order. */
function serializedKeys<K extends DictionaryKeyTypes>(
  dict: Dictionary<K, boolean>,
  keyType: DictionaryKey<K>,
): K[] {
  const cell = beginCell().storeDictDirect(dict).endCell();
  return [...Dictionary.loadDirect<K, boolean>(keyType, FLAG_VALUE, cell.beginParse()).keys()];
}

describe('addressDictKey', () => {
  it('is the full 267-bit MsgAddressStd slice, not the 256-bit account id', () => {
    const address = parseAddress(ADDRESSES[0]!);
    const key = addressDictKey(address);
    // addr_std$10 (2 bits) + anycast nothing$0 (1) + workchain int8 (8)
    // + uint256 => the 11-bit prefix for basechain is 0b100_0000_0000.
    const accountId = BigInt(`0x${address.hash.toString('hex')}`);
    expect(key).toBe((0b100_00000000n << 256n) | accountId);
    expect(key).not.toBe(accountId);
    expect(key >> 256n).toBe(0b100_00000000n);
  });

  it('accepts any spelling of the same address', () => {
    expect(addressDictKey(ADDRESSES[0]!)).toBe(addressDictKey(parseAddress(ADDRESSES[0]!)));
  });
});

describe('addressListDict', () => {
  it('serializes keys in ASCENDING order regardless of insertion order', () => {
    // Byte parity with the backend depends on this: a hashmap's binary
    // layout is determined by key order, so two dicts with the same keys
    // inserted differently must produce identical cells.
    const ascending = [...ADDRESSES].sort((a, b) =>
      addressDictKey(a) < addressDictKey(b) ? -1 : 1,
    );
    const forward = serializedKeys(addressListDict(ADDRESSES), Dictionary.Keys.BigUint(267));
    const reversed = serializedKeys(
      addressListDict([...ADDRESSES].reverse()),
      Dictionary.Keys.BigUint(267),
    );

    expect(forward).toEqual(ascending.map((a) => addressDictKey(a)));
    expect(reversed).toEqual(forward);
    expect(forward).toEqual([...forward].sort((a, b) => (a < b ? -1 : 1)));
  });

  it('produces byte-identical cells for any insertion order', () => {
    const a = beginCell().storeDict(addressListDict(ADDRESSES)).endCell();
    const b = beginCell().storeDict(addressListDict([...ADDRESSES].reverse())).endCell();
    expect(a.equals(b)).toBe(true);
  });

  it('stores one bit per entry and nothing else', () => {
    const cell = beginCell().storeDictDirect(addressListDict([ADDRESSES[0]!])).endCell();
    const parsed = Dictionary.loadDirect(
      Dictionary.Keys.BigUint(267),
      FLAG_VALUE,
      cell.beginParse(),
    );
    expect(parsed.size).toBe(1);
    expect(parsed.get(addressDictKey(ADDRESSES[0]!))).toBe(false);
  });

  it('returns an empty dict for an empty list (storeDict writes a single 0 bit)', () => {
    const dict = addressListDict([]);
    expect(dict.size).toBe(0);
    expect(beginCell().storeDict(dict).endCell().bits.length).toBe(1);
  });
});

describe('uint32FlagDict', () => {
  it('serializes keys in ASCENDING order regardless of insertion order', () => {
    const times = [1_700_000_300, 1_600_000_000, 1_700_000_000, 42];
    const forward = serializedKeys(uint32FlagDict(times), Dictionary.Keys.Uint(32));
    const reversed = serializedKeys(uint32FlagDict([...times].reverse()), Dictionary.Keys.Uint(32));

    expect(forward).toEqual([...times].sort((a, b) => a - b));
    expect(reversed).toEqual(forward);
  });

  it('deduplicates repeated keys', () => {
    expect(uint32FlagDict([7, 7, 7]).size).toBe(1);
  });
});
