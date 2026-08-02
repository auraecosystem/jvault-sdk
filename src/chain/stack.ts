import { TupleReader } from '@ton/core';
import type { Cell } from '@ton/core';
import { toFriendly } from '../core/address.js';
import { ProviderError } from '../core/errors.js';
import type { GetMethodResult, StackValue } from '../providers/types.js';

/**
 * Safe sequential reading of a returned TVM stack.
 *
 * `TupleReader` is a one-way cursor: every read pops the front slot. That
 * makes ONE miscounted slot shift everything after it, and the shift is
 * silent whenever the neighbouring types happen to line up. JVault has
 * exactly that hazard baked into its ABI —
 * `StakingPool.get_storage_data` sandwiches a CELL (`stake_wallet_code`)
 * between two addresses (staking_pool/get_methods.fc:49-51), and
 * `StakeWallet.get_storage_data` puts `minter_address` LAST, after a cell
 * (stake_wallet/get_methods.fc:29-30). Read either one slot short and the
 * next `readCell()` still succeeds; you just get the wrong contract.
 *
 * Two cheap defences, both applied on every read in this package:
 *
 *  1. {@link expectLength} — assert the tuple arity BEFORE decoding, and
 *     name the method in the failure. An RPC that changes shape then
 *     fails loudly at the boundary instead of producing plausible
 *     nonsense three layers up.
 *  2. {@link openStack} — a cursor that knows the slot index and field
 *     name of every read, so a type mismatch reports
 *     "slot 5 (lock_wallet_address)" rather than @ton/core's bare
 *     `Error: Not a cell`.
 *
 * Nothing here may branch on `slice` vs `cell`: toncenter v3 tags EVERY
 * slice it returns as `cell` (see the header of providers/toncenter.ts),
 * so that distinction does not survive the wire. `TupleReader` accepts
 * both spellings for a cell read, which is the only reason this is
 * survivable.
 */

/** Everything the error messages need to identify a stack. */
export interface StackSource {
  /** Get-method name, e.g. `get_storage_data`. */
  method: string;
  /**
   * The contract it was run against, for the error message only. Pass the
   * canonical form — this module never parses it, so that a malformed
   * address cannot turn a decoding failure into a `ValidationError` about
   * something else.
   */
  address: string;
  /** Slot count the method's FunC signature declares. */
  length: number;
}

/**
 * Assert a returned tuple's arity.
 *
 * Throws `ProviderError` — not `GetMethodError` — because the method ran
 * and exited zero; it is the RPC's rendering of the result that is
 * unusable.
 */
export function expectLength(
  stack: readonly StackValue[],
  expected: number,
  method: string,
  address?: string,
): void {
  if (stack.length === expected) return;
  const where = address === undefined ? '' : ` on ${address}`;
  throw new ProviderError(
    `\`${method}\`${where} returned ${String(stack.length)} stack slots, expected ${String(expected)}`,
  );
}

/**
 * A slot-aware cursor over one returned stack.
 *
 * Every method takes the FIELD NAME from the contract's storage
 * declaration. It is used only in error messages, and it is what turns a
 * decoder bug into a one-line diagnosis.
 */
export interface StackCursor {
  /** Signed big integer. Coins, uint256 accumulators, int121 deltas. */
  int(field: string): bigint;
  /**
   * As {@link int}, but `null` for a TVM **Null** in the slot.
   *
   * FunC returns one whenever a get method hands back a global the
   * contract's `load_data` never assigned — an unset global is
   * `GETGLOB` on a short c7 tuple, which is Null and not 0. Only use it
   * where the contract has a documented branch that skips the
   * assignment; everywhere else a Null is a decoder bug and {@link int}
   * failing loudly is the point.
   */
  intOpt(field: string): bigint | null;
  /**
   * A count / index / unix timestamp, as a JS number. Rejects anything
   * outside the safe-integer range instead of silently rounding — a
   * rounded uint256 read as a number is a money bug.
   */
  uint(field: string): number;
  /** As {@link uint}, with {@link intOpt}'s Null handling. */
  uintOpt(field: string): number | null;
  /**
   * A FunC `Bool`.
   *
   * FunC stores booleans with `store_int(x, 1)`, so `true` reads back as
   * **-1**, not 1 (`storage::is_active`, stake_wallet/storage.fc:40;
   * `storage::init?`, staking_pool/storage.fc:31). Any comparison against
   * `1` is wrong; the only correct test is `!== 0`.
   */
  boolInt(field: string): boolean;
  cell(field: string): Cell;
  /** `null` for an absent cell — including toncenter's empty-list spelling. */
  cellOpt(field: string): Cell | null;
  /** Canonical friendly-bounceable form. Throws on `addr_none`. */
  address(field: string): string;
  /** `null` for both a null slot and an `addr_none` (two zero bits). */
  addressOpt(field: string): string | null;
  /** Slots not yet read. Zero once a full decode is done. */
  readonly remaining: number;
}

/**
 * Open a cursor over a get-method result, asserting its arity first.
 *
 * The stack is COPIED before it is handed to `TupleReader`, which pops by
 * splicing the array it was given. Reading a result twice — or reading a
 * result some other layer still holds a reference to — would otherwise
 * see a half-drained stack.
 */
export function openStack(result: GetMethodResult, source: StackSource): StackCursor {
  expectLength(result.stack, source.length, source.method, source.address);
  return cursorOver(result.stack, source);
}

function safeUint(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${value.toString()} is not a safe non-negative integer`);
  }
  return Number(value);
}

function cursorOver(stack: readonly StackValue[], source: StackSource): StackCursor {
  const reader = new TupleReader([...stack]);
  let slot = 0;

  const label = (field: string, at: number): string =>
    `\`${source.method}\` on ${source.address}: slot ${String(at)} (${field})`;

  function read<T>(field: string, fn: () => T): T {
    const at = slot;
    slot += 1;
    try {
      return fn();
    } catch (cause) {
      throw new ProviderError(
        `${label(field, at)} could not be decoded: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }

  return {
    get remaining() {
      return reader.remaining;
    },
    int: (field) => read(field, () => reader.readBigNumber()),
    intOpt: (field) => read(field, () => reader.readBigNumberOpt()),
    uint: (field) => read(field, () => safeUint(reader.readBigNumber())),
    uintOpt: (field) =>
      read(field, () => {
        const value = reader.readBigNumberOpt();
        return value === null ? null : safeUint(value);
      }),
    boolInt: (field) => read(field, () => reader.readBigNumber() !== 0n),
    cell: (field) => read(field, () => reader.readCell()),
    cellOpt: (field) => read(field, () => reader.readCellOpt()),
    address: (field) =>
      read(field, () => {
        const parsed = reader.readAddressOpt();
        if (parsed === null) throw new Error('addr_none where an address is required');
        return toFriendly(parsed);
      }),
    addressOpt: (field) =>
      read(field, () => {
        const parsed = reader.readAddressOpt();
        return parsed === null ? null : toFriendly(parsed);
      }),
  };
}
