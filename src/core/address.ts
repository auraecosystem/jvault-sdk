import { Address } from '@ton/core';
import { ValidationError } from './errors.js';

/**
 * Address handling has exactly one rule: parse on the way in, canonical
 * friendly form on the way out, RAW form for every comparison.
 *
 * The same account has four friendly spellings (bounceable/non-bounceable
 * x url-safe/standard base64) plus a raw one, and they are not equal as
 * strings. Comparing a wallet-supplied `UQ...` to a stored `EQ...` is the
 * classic way to lose a user's position — always go through `addrKey`.
 */

/** Anything the SDK will accept where an address is expected. */
export type AddressLike = string | Address;

/** Keeps a hostile input from being echoed wholesale into an error message. */
function preview(value: string): string {
  return value.length > 80 ? `${value.slice(0, 77)}...` : value;
}

/**
 * Parse any TON address spelling — raw `0:<hex>`, or friendly base64 in
 * either alphabet, bounceable or not.
 */
export function parseAddress(value: string): Address {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError('Address must be a non-empty string', { value });
  }
  try {
    return Address.parse(value);
  } catch (cause) {
    throw new ValidationError(`Not a TON address: ${preview(value)}`, { value, cause });
  }
}

function coerce(value: AddressLike): Address {
  return typeof value === 'string' ? parseAddress(value) : value;
}

/**
 * The SDK's canonical output form: friendly, bounceable, url-safe,
 * mainnet (`EQ...`). Every address the SDK returns or puts in a message
 * recipient field goes through here, so callers can compare SDK output
 * to SDK output directly.
 */
export function toFriendly(value: AddressLike): string {
  return coerce(value).toString({ urlSafe: true, bounceable: true, testOnly: false });
}

/**
 * The comparison / Map-key form: raw `<workchain>:<64 hex chars>`, which
 * is the only spelling with no flag bits in it. Use this and nothing else
 * as an object key or equality operand.
 */
export function addrKey(value: AddressLike): string {
  return coerce(value).toRawString();
}

export function addrEquals(a: AddressLike, b: AddressLike): boolean {
  return addrKey(a) === addrKey(b);
}

/** Non-throwing probe, for validating user input before committing to it. */
export function isAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    Address.parse(value);
    return true;
  } catch {
    return false;
  }
}
