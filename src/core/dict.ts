import { Dictionary, beginCell } from '@ton/core';
import type { DictionaryValue } from '@ton/core';
import type { AddressLike } from './address.js';
import { parseAddress } from './address.js';

/**
 * The two dict shapes JVault messages carry.
 *
 * Both are SETS: the contract only ever tests key presence and never
 * reads the value back, so each entry stores one throwaway bit. Getting
 * the key encoding wrong is silent — the message serializes fine, the
 * contract finds no match, and the operation is a no-op that still costs
 * gas.
 */

/** `true`/`false` are interchangeable as values; the contract ignores them. */
const FLAG_VALUE: DictionaryValue<boolean> = {
  serialize: (src, builder) => {
    builder.storeBit(src);
  },
  parse: (slice) => slice.loadBit(),
};

/**
 * Key derivation for an address-keyed dict: the full 267-bit
 * MsgAddressStd slice (`addr_std$10 anycast:nothing workchain:int8
 * address:uint256`) read back as one big unsigned integer.
 *
 * It must be the whole 267 bits, not the 256-bit account id — the two
 * differ by the 11-bit tag+workchain prefix, and a 256-bit key produces a
 * dict the contract will never match.
 */
export function addressDictKey(address: AddressLike): bigint {
  const parsed = typeof address === 'string' ? parseAddress(address) : address;
  return beginCell().storeAddress(parsed).endCell().beginParse().loadUintBig(267);
}

/**
 * An address SET, used for reward-jetton selection in CLAIM_REWARDS,
 * ADD_REWARD_JETTONS and the referral claim.
 *
 * The addresses are the pool's OWN jetton wallets for each reward token,
 * never the jetton masters — that wallet is the `sender_address` the pool
 * sees when reward jettons arrive, so it is the key it stores. Passing
 * masters builds a valid message that claims exactly nothing.
 *
 * Returns an empty `Dictionary` for an empty list; `storeDict` writes
 * that as a single zero bit, which is a legal "no dict" — reject empty
 * input at the call site if the operation needs at least one entry.
 */
export function addressListDict(addresses: readonly AddressLike[]): Dictionary<bigint, boolean> {
  const dict = Dictionary.empty<bigint, boolean>(Dictionary.Keys.BigUint(267), FLAG_VALUE);
  for (const address of addresses) {
    dict.set(addressDictKey(address), false);
  }
  return dict;
}

/**
 * A uint32 SET. Used for CANCEL_UNSTAKE_REQUEST, whose keys are the
 * REQUEST times of the unstake requests to cancel.
 *
 * A request is filed under `now()` at the moment it is created
 * (stake_wallet/main.fc:198-205) — not under its unlock time — and
 * cancellation deletes by that same key (stake_wallet/main.fc:272-279).
 */
export function uint32FlagDict(keys: readonly number[]): Dictionary<number, boolean> {
  const dict = Dictionary.empty<number, boolean>(Dictionary.Keys.Uint(32), FLAG_VALUE);
  for (const key of keys) {
    dict.set(key, false);
  }
  return dict;
}
