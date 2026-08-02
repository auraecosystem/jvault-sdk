import { Dictionary, beginCell } from '@ton/core';
import type { Cell, DictionaryValue } from '@ton/core';
import { assertNonEmptyArray, assertUintInRange } from '../core/assert.js';
import { OP } from '../core/constants.js';
import { addressListDict } from '../core/dict.js';
import { nextQueryId } from '../core/query-id.js';
import { referralClaimPerPoolNano } from './gas.js';

/** `pool_id` is the outer dict's uint32 key. */
const MAX_UINT32 = 0xffff_ffff;

export interface ReferralClaimEntry {
  /** The pool's on-chain id, as stored in the ReferrerWallet's own dict. */
  poolId: number;
  /**
   * The POOL'S OWN JETTON WALLET for each reward token being claimed from
   * that pool — same key space as `buildClaimRewardsBody`, and the same
   * silent-zero failure if masters are passed instead.
   */
  poolJettonWallets: readonly string[];
}

/**
 * The claim's outer dict value: how much Gram this pool's leg gets,
 * followed by the wallets to pay out.
 *
 *   value := coins:(VarUInteger 16) wallets:(HashmapE 267 Unit)
 *
 * `storeDict` on a non-empty dict writes bit 1 + a ref, matching pytoniq's
 * `store_dict(AddressList(...).to_cell())`. The list is never empty — a
 * pool only appears in the claim when at least one wallet was selected —
 * so the `HashmapE` absent-case never arises here.
 *
 * Write-only: nothing in the SDK parses a claim body back.
 */
const CLAIM_ENTRY_VALUE: DictionaryValue<ReferralClaimEntry> = {
  serialize: (src, builder) => {
    builder.storeCoins(referralClaimPerPoolNano(src.poolJettonWallets.length));
    builder.storeDict(addressListDict(src.poolJettonWallets));
  },
  parse: () => {
    throw new Error('ReferralClaimEntry is write-only');
  },
};

/**
 * Claim referral revenue share across one or more pools, sent directly to
 * the caller's ReferrerWallet.
 *
 * TL-B (ReferrerWallet::get_claim_rewards_payload):
 *   claim_rewards#78d9f109 query_id:uint64
 *     pools:(HashmapE 32 [coins (HashmapE 267 Unit)])
 *
 * The op is the same 0x78d9f109 a StakeWallet claim uses; the two are
 * distinguished by which contract receives the message, not by the code.
 *
 * Key order is chain-visible: the ReferrerWallet walks the dict with
 * `udict_get_min?`/`udict_get_next?`, and a hashmap's binary layout is
 * determined by its key SET, so `Dictionary` canonicalizes ascending
 * `pool_id` no matter what order `entries` arrives in. Byte parity with
 * any other builder of this message depends on exactly that.
 */
export function buildClaimRefRewardsBody(
  entries: readonly ReferralClaimEntry[],
  queryId?: bigint,
): Cell {
  assertNonEmptyArray(entries, 'entries');
  const pools = Dictionary.empty<number, ReferralClaimEntry>(
    Dictionary.Keys.Uint(32),
    CLAIM_ENTRY_VALUE,
  );
  for (const entry of entries) {
    assertUintInRange(entry.poolId, MAX_UINT32, 'poolId');
    assertNonEmptyArray(entry.poolJettonWallets, `poolJettonWallets for pool ${String(entry.poolId)}`);
    pools.set(entry.poolId, entry);
  }
  return beginCell()
    .storeUint(OP.CLAIM_REWARDS, 32)
    .storeUint(queryId ?? nextQueryId(), 64)
    .storeDict(pools)
    .endCell();
}
