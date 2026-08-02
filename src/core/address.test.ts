import { describe, expect, it } from 'vitest';
import { Address } from '@ton/core';
import { addrEquals, addrKey, isAddress, parseAddress, toFriendly } from './address.js';
import { ValidationError } from './errors.js';
import { MAINNET_POOL_FACTORY } from './constants.js';

// The mainnet PoolFactory, in the four spellings a wallet or an API can
// hand us. All five strings below are the SAME account.
const RAW = '0:184b700ed8d685af9fb0975094f103220b1acfd0e117627f368aa9ee493f452a';
const BOUNCEABLE_URLSAFE = MAINNET_POOL_FACTORY;
const BOUNCEABLE_STANDARD = 'EQAYS3AO2NaFr5+wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I';
const NON_BOUNCEABLE = 'UQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKtKN';

describe('parseAddress', () => {
  it('accepts every spelling of the same account', () => {
    for (const form of [RAW, BOUNCEABLE_URLSAFE, BOUNCEABLE_STANDARD, NON_BOUNCEABLE]) {
      expect(parseAddress(form).toRawString(), form).toBe(RAW);
    }
  });

  it('throws ValidationError carrying the offending value', () => {
    let thrown: unknown;
    try {
      parseAddress('not-an-address');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ValidationError);
    expect((thrown as ValidationError).value).toBe('not-an-address');
    expect((thrown as Error).message).toContain('not-an-address');
  });

  it('rejects empty and non-string input', () => {
    expect(() => parseAddress('')).toThrow(ValidationError);
    expect(() => parseAddress(undefined as unknown as string)).toThrow(ValidationError);
  });

  it('truncates a hostile value in the message', () => {
    const long = 'x'.repeat(5000);
    expect(() => parseAddress(long)).toThrow(ValidationError);
    try {
      parseAddress(long);
    } catch (error) {
      expect((error as Error).message.length).toBeLessThan(200);
    }
  });
});

describe('toFriendly', () => {
  it('always emits the canonical bounceable url-safe mainnet form', () => {
    for (const form of [RAW, BOUNCEABLE_URLSAFE, BOUNCEABLE_STANDARD, NON_BOUNCEABLE]) {
      expect(toFriendly(form), form).toBe(BOUNCEABLE_URLSAFE);
    }
    expect(toFriendly(Address.parse(RAW))).toBe(BOUNCEABLE_URLSAFE);
    // Canonical means url-safe: no '+' or '/' can survive.
    expect(toFriendly(BOUNCEABLE_STANDARD)).not.toMatch(/[+/]/);
  });
});

describe('addrKey / addrEquals', () => {
  it('normalizes every spelling to one raw key', () => {
    const keys = new Set(
      [RAW, BOUNCEABLE_URLSAFE, BOUNCEABLE_STANDARD, NON_BOUNCEABLE].map((f) => addrKey(f)),
    );
    expect(keys).toEqual(new Set([RAW]));
  });

  it('is the difference between a working Map lookup and a broken one', () => {
    const byAddress = new Map<string, string>([[addrKey(BOUNCEABLE_URLSAFE), 'pool']]);
    expect(byAddress.get(addrKey(NON_BOUNCEABLE))).toBe('pool');
    // The naive version silently misses.
    expect(byAddress.get(NON_BOUNCEABLE)).toBeUndefined();
  });

  it('compares across forms', () => {
    expect(addrEquals(NON_BOUNCEABLE, RAW)).toBe(true);
    expect(addrEquals(BOUNCEABLE_STANDARD, BOUNCEABLE_URLSAFE)).toBe(true);
    expect(addrEquals(RAW, '0:' + '0'.repeat(64))).toBe(false);
  });
});

describe('isAddress', () => {
  it('never throws', () => {
    expect(isAddress(RAW)).toBe(true);
    expect(isAddress(NON_BOUNCEABLE)).toBe(true);
    expect(isAddress('')).toBe(false);
    expect(isAddress('nope')).toBe(false);
    expect(isAddress(null)).toBe(false);
    expect(isAddress(42)).toBe(false);
    expect(isAddress({})).toBe(false);
  });
});
