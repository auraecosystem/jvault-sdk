/**
 * The stack cursor is the layer that turns "the RPC changed shape" into a
 * loud, located failure instead of a plausible wrong number. These tests
 * are mostly about the failure modes, since the happy paths are exercised
 * end to end by every other file here.
 */
import { Address, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../core/errors.js';
import type { GetMethodResult, StackValue } from '../providers/types.js';
import { expectLength, openStack } from './stack.js';

const POOL = 'EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68';
const OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';

const result = (stack: StackValue[]): GetMethodResult => ({ exitCode: 0, stack });

/** `null` builds an `addr_none` (two zero bits) — the contract's "no address". */
const addressSlot = (address: string | null): StackValue => ({
  type: 'cell',
  cell: beginCell()
    .storeAddress(address === null ? null : Address.parse(address))
    .endCell(),
});

describe('expectLength', () => {
  it('names the method and both counts', () => {
    expect(() => {
      expectLength([{ type: 'int', value: 1n }], 19, 'get_storage_data', POOL);
    }).toThrow(ProviderError);

    try {
      expectLength([{ type: 'int', value: 1n }], 19, 'get_storage_data', POOL);
    } catch (error) {
      expect((error as Error).message).toContain('get_storage_data');
      expect((error as Error).message).toContain('returned 1 stack slots, expected 19');
      expect((error as Error).message).toContain(POOL);
    }
  });

  it('passes silently on an exact match', () => {
    expect(() => {
      expectLength([], 0, 'anything');
    }).not.toThrow();
  });
});

describe('openStack', () => {
  const source = { method: 'get_storage_data', address: POOL, length: 3 };

  it('rejects a wrong-length tuple before decoding anything', () => {
    expect(() => openStack(result([{ type: 'int', value: 0n }]), source)).toThrow(
      /get_storage_data.*returned 1 stack slots, expected 3/s,
    );
  });

  it('reads FunC booleans stored as -1', () => {
    const stack = openStack(result([{ type: 'int', value: -1n }]), {
      ...source,
      length: 1,
    });
    // The trap: `-1 === 1` is false, so a naive `=== 1` reports every
    // active StakeWallet as frozen.
    expect(stack.boolInt('is_active')).toBe(true);
  });

  it('reads 0 as false', () => {
    const stack = openStack(result([{ type: 'int', value: 0n }]), { ...source, length: 1 });
    expect(stack.boolInt('init?')).toBe(false);
  });

  it('maps a null slot and an addr_none to the same null', () => {
    const stack = openStack(
      result([{ type: 'null' }, addressSlot(null)]),
      { ...source, length: 2 },
    );
    expect(stack.addressOpt('whitelist')).toBeNull();
    expect(stack.addressOpt('referrer_wallet_address')).toBeNull();
  });

  it('canonicalizes an address slot', () => {
    const stack = openStack(result([addressSlot(OWNER)]), { ...source, length: 1 });
    expect(stack.address('owner_address')).toBe(OWNER);
  });

  it('refuses addr_none where an address is required, naming the slot', () => {
    const stack = openStack(result([{ type: 'int', value: 0n }, addressSlot(null)]), {
      ...source,
      length: 2,
    });
    stack.int('tvl');
    expect(() => stack.address('lock_wallet_address')).toThrow(
      /slot 1 \(lock_wallet_address\).*addr_none/s,
    );
  });

  it('names the slot when the type is wrong', () => {
    const stack = openStack(result([{ type: 'int', value: 7n }]), { ...source, length: 1 });
    expect(() => stack.cell('stake_wallet_code')).toThrow(ProviderError);
    // A cell read on slot 4 that silently succeeded would shift every
    // later slot of the pool tuple — the reason the slot index is in the
    // message at all.
    expect(() =>
      openStack(result([{ type: 'int', value: 7n }]), { ...source, length: 1 }).cell(
        'stake_wallet_code',
      ),
    ).toThrow(/slot 0 \(stake_wallet_code\)/);
  });

  it('refuses to narrow a uint256 into a JS number', () => {
    const huge = 719963732553522131700669351758139951n;
    const stack = openStack(result([{ type: 'int', value: huge }]), { ...source, length: 1 });
    expect(() => stack.uint('distributed_rewards')).toThrow(/not a safe non-negative integer/);
  });

  it('does not drain the caller\'s array', () => {
    const stack: StackValue[] = [
      { type: 'int', value: 1n },
      { type: 'int', value: 2n },
    ];
    const cursor = openStack(result(stack), { ...source, length: 2 });
    cursor.int('a');
    cursor.int('b');
    expect(stack).toHaveLength(2);
    expect(cursor.remaining).toBe(0);
  });
});
