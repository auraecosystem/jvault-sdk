import { Dictionary } from '@ton/core';
import type { Cell, DictionaryValue, Slice } from '@ton/core';
import type { AddressLike } from '../core/address.js';
import { toFriendly } from '../core/address.js';
import { ContractNotDeployedError, ProviderError } from '../core/errors.js';
import type { RequestOptions, TonProvider } from '../providers/types.js';
import { deriveInviteeWalletAddress } from './derive.js';
import { openStack } from './stack.js';

/**
 * `InviteeWallet` reads — which referrer a staker is bound to.
 *
 * Authority: invitee_wallet/get_methods.fc:1-4 and
 * invitee_wallet/storage.fc:1-15.
 *
 * Once this contract is deployed its storage is the SOURCE OF TRUTH for
 * the staker's referrer: `invitee_wallet/main.fc:29` sets it under
 * `if (~ init?)`, so the binding is written exactly once and is immutable
 * afterwards. A `?ref=` link for an already-bound staker changes nothing
 * on-chain — showing them a different referrer would be a lie.
 *
 * The uninited shape is the same trap as the ReferrerWallet's: with only
 * the owner address in the data cell, `storage::referrer_wallet_address`
 * is never assigned and slot 2 comes back as a TVM null. It is read with
 * an optional read. `addr_none` in slot 2 is a THIRD state — deployed,
 * inited, bound to nobody — and it also maps to `null` here, because
 * "there is no referrer" is the same answer either way.
 */

/** The arity of `invitee_wallet::get_storage_data`. */
const INVITEE_TUPLE_LENGTH = 4;

export interface InviteeWalletState {
  /** The InviteeWallet contract address. */
  address: string;
  /**
   * The staker's main wallet. `null` only when the account has no code
   * and the read started from the contract address.
   */
  ownerAddress: string | null;
  /**
   * Slot 0 (`init?`) AND "has code". `false` means the staker has never
   * staked through a referral link, so a fresh `?ref=` is still free to
   * take effect.
   */
  deployed: boolean;
  /**
   * Slot 2 — the bound REFERRER WALLET **contract** address, not the
   * referrer's main wallet. `null` when unbound (`addr_none`) or not
   * deployed.
   */
  referrerWalletAddress: string | null;
  /**
   * Slot 3, decoded: pool_id -> the invitee's staked balance the referral
   * accounting is tracking for that pool. Empty when not deployed.
   */
  balances: Map<number, bigint>;
}

const BALANCE_VALUE: DictionaryValue<bigint> = {
  serialize: () => {
    throw new ProviderError('balances is decoded read-only; the SDK never writes invitee storage');
  },
  parse: (cs: Slice) => cs.loadCoins(),
};

/** Read a staker's InviteeWallet, deriving its address from their main wallet. */
export async function readInviteeWalletByOwner(
  provider: TonProvider,
  owner: AddressLike,
  opts?: RequestOptions,
): Promise<InviteeWalletState> {
  return read(provider, deriveInviteeWalletAddress(owner), toFriendly(owner), opts);
}

/** Read an InviteeWallet by its own contract address. */
export async function readInviteeWallet(
  provider: TonProvider,
  address: AddressLike,
  opts?: RequestOptions,
): Promise<InviteeWalletState> {
  return read(provider, toFriendly(address), null, opts);
}

async function read(
  provider: TonProvider,
  wallet: string,
  knownOwner: string | null,
  opts?: RequestOptions,
): Promise<InviteeWalletState> {
  const method = 'get_storage_data';

  let result;
  try {
    result = await provider.runGetMethod({ address: wallet, method }, opts);
  } catch (error) {
    if (error instanceof ContractNotDeployedError) {
      return {
        address: wallet,
        ownerAddress: knownOwner,
        deployed: false,
        referrerWalletAddress: null,
        balances: new Map<number, bigint>(),
      };
    }
    throw error;
  }

  const stack = openStack(result, { method, address: wallet, length: INVITEE_TUPLE_LENGTH });

  const inited = stack.boolInt('init?');
  const ownerAddress = stack.address('owner_address');
  const referrerWalletAddress = stack.addressOpt('referrer_wallet_address');
  const balances = stack.cellOpt('balances');

  return {
    address: wallet,
    ownerAddress,
    deployed: inited,
    // Never trust a referrer slot on an uninited contract: the global is
    // simply unassigned there (invitee_wallet/storage.fc:10-14).
    referrerWalletAddress: inited ? referrerWalletAddress : null,
    balances: decodeBalances(inited ? balances : null),
  };
}

function decodeBalances(root: Cell | null): Map<number, bigint> {
  const balances = new Map<number, bigint>();
  if (!root) return balances;

  const dict = Dictionary.loadDirect(Dictionary.Keys.Uint(32), BALANCE_VALUE, root);
  // Ascending by pool id, so a caller rendering the list gets a stable
  // order rather than BOC traversal order.
  for (const poolId of dict.keys().sort((a, b) => a - b)) {
    const balance = dict.get(poolId);
    if (balance !== undefined) balances.set(poolId, balance);
  }
  return balances;
}
