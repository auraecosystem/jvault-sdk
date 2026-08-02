/**
 * InviteeWallet decoding — the contract that answers "is this staker
 * already bound to a referrer?".
 *
 * Two real mainnet invitees cover the states that change behaviour: one
 * bound to a referrer with balances in two pools, and one that is
 * deployed and inited but whose referrer slot is `addr_none`. The third
 * state — deployed but uninited, where slot 2 is a TVM null rather than
 * an addr_none — is synthesized.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, beginCell } from '@ton/core';
import { describe, expect, it } from 'vitest';
import { toBocBase64 } from '../core/boc.js';
import type { FixtureCall } from '../../test/mock-provider.js';
import { createMockProvider } from '../../test/mock-provider.js';
import { deriveInviteeWalletAddress } from './derive.js';
import { readInviteeWallet, readInviteeWalletByOwner } from './invitee-wallet.js';

const BOUND = 'EQBfQvVbyq2jigPYJiaTCkYib6iBf5fKmz8PJk1X0-klMy16';
const BOUND_OWNER = 'EQDtZ91HL9fRGJlGyceT2OEVLXfH3qCAaVUgRA6nz5ZuZRSu';
const BOUND_REFERRER_WALLET = 'EQCoKuGCu6bh8AK1l67iGxqQhDrxplzycWK6cEZHjxkq1ghE';
const UNBOUND = 'EQCy9pn5S1E6SKh136UHBpJx8nKY3WQhgu5Qk5lwpiiaxAOR';
const UNBOUND_OWNER = 'EQDe6J4LVALgZfcpZEs74cGWLzO70Ctmi-YVEdLHVDXNyTXm';
/** A staker who has never staked through a referral link. */
const UNUSED_OWNER = 'EQAZLiHpmKTj59JeNIJTddkcn-viZcl2dhU9kcfxKxoBvf1x';
const SYNTHETIC = `0:${'44'.repeat(32)}`;

const overrides = (
  JSON.parse(
    readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures/derive-vectors.json'),
      'utf8',
    ),
  ) as { calls: FixtureCall[] }
).calls;

describe('readInviteeWallet', () => {
  it('reads the bound referrer and per-pool balances', async () => {
    const provider = createMockProvider({ overrides });
    const invitee = await readInviteeWallet(provider, BOUND);

    expect(invitee.deployed).toBe(true);
    expect(invitee.ownerAddress).toBe(BOUND_OWNER);
    // Slot 2 is the referrer's WALLET CONTRACT, not their main wallet —
    // putting this into a stake payload would bind the next invitee to a
    // contract instead of a person.
    expect(invitee.referrerWalletAddress).toBe(BOUND_REFERRER_WALLET);
    expect(invitee.balances).toEqual(
      new Map([
        [51, 23_818_922_000_000n],
        [235, 900_000_000n],
      ]),
    );
  });

  it('reads addr_none as "bound to nobody"', async () => {
    const provider = createMockProvider({ overrides });
    const invitee = await readInviteeWallet(provider, UNBOUND);

    // Deployed and inited, but with no referrer. The binding is written
    // once at deploy (invitee_wallet/main.fc:29 `if (~ init?)`), so this
    // staker can never acquire one — a `?ref=` link is now a no-op.
    expect(invitee.deployed).toBe(true);
    expect(invitee.ownerAddress).toBe(UNBOUND_OWNER);
    expect(invitee.referrerWalletAddress).toBeNull();
    expect(invitee.balances.size).toBe(0);
  });

  it('resolves by owner and reports a missing contract as not deployed', async () => {
    const provider = createMockProvider({ overrides });
    const invitee = await readInviteeWalletByOwner(provider, UNUSED_OWNER);

    expect(invitee.address).toBe(deriveInviteeWalletAddress(UNUSED_OWNER));
    expect(invitee.deployed).toBe(false);
    expect(invitee.ownerAddress).toBe(UNUSED_OWNER);
    expect(invitee.referrerWalletAddress).toBeNull();
    // Not deployed is the state where a fresh `?ref=` can still take
    // effect, which is the only reason this read exists.
    expect(invitee.balances.size).toBe(0);
  });

  it('ignores an unassigned referrer slot on an uninited contract', async () => {
    const provider = createMockProvider({
      overrides: [
        {
          label: 'invitee/uninited',
          why:
            'Deployed with only the owner in its data cell (imports/state_inits.fc:31-34), so ' +
            '`storage::referrer_wallet_address` is never assigned and slot 2 is a TVM null — the ' +
            'shape `readCell()`/`readAddress()` throws on.',
          request: {
            kind: 'runGetMethod',
            address: SYNTHETIC,
            method: 'get_storage_data',
            stack: [],
          },
          response: {
            status: 200,
            body: {
              gas_used: 962,
              exit_code: 0,
              stack: [
                { type: 'num', value: '0x0' },
                {
                  type: 'cell',
                  value: toBocBase64(
                    beginCell().storeAddress(Address.parse(BOUND_OWNER)).endCell(),
                  ),
                },
                { type: 'list', value: [] },
                { type: 'list', value: [] },
              ],
            },
          },
        },
      ],
    });

    const invitee = await readInviteeWallet(provider, SYNTHETIC);
    expect(invitee.deployed).toBe(false);
    expect(invitee.ownerAddress).toBe(BOUND_OWNER);
    expect(invitee.referrerWalletAddress).toBeNull();
    expect(invitee.balances.size).toBe(0);
  });
});
