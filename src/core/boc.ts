import { Cell } from '@ton/core';
import { assertBufferAvailable } from './env.js';
import { ValidationError } from './errors.js';

/**
 * BOC serialization, pinned.
 *
 * `@ton/core`'s `toBoc()` defaults to `crc32: true`, which appends four
 * framing bytes and changes the base64 entirely. The JVault backend
 * (pytoniq `Cell.to_boc()`) and every golden fixture in this repo use
 * `idx: false, crc32: false`, so the SDK pins the same options in one
 * place.
 *
 * The framing does not affect the cell HASH, so confirmation still works
 * either way — but byte parity with the backend does depend on it, and
 * silently emitting a different BOC than the reference implementation is
 * exactly the kind of divergence nobody notices until a parity test.
 */
const BOC_OPTIONS = { idx: false, crc32: false } as const;

export function toBocBase64(cell: Cell): string {
  assertBufferAvailable();
  return cell.toBoc(BOC_OPTIONS).toString('base64');
}

export function fromBocBase64(boc: string): Cell {
  assertBufferAvailable();
  if (typeof boc !== 'string' || boc.length === 0) {
    throw new ValidationError('BOC must be a non-empty base64 string', { value: boc });
  }
  try {
    return Cell.fromBase64(boc);
  } catch (cause) {
    throw new ValidationError('Not a valid base64 BOC', { value: boc, cause });
  }
}

/**
 * Hash of a BOC's root cell, base64.
 *
 * For the BOC a wallet returns from `sendTransaction`, the root cell IS
 * the signed external-in message, so this hash is the message hash the
 * indexers key transactions by — it is how a send gets confirmed without
 * the wallet telling us anything else.
 */
export function bocHashBase64(boc: string): string {
  return fromBocBase64(boc).hash().toString('base64');
}
