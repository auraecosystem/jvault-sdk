import { describe, expect, it } from 'vitest';
import { beginCell } from '@ton/core';
import { addrKey } from '../core/address.js';
import { OP } from '../core/constants.js';
import { ValidationError } from '../core/errors.js';
import { buildJettonTransferBody } from './jetton.js';

const POOL = 'EQCqXC2ctGm-y4dDEseavJ2mwuZMksEI_jGi8msA2BNM19Br';
const SENDER = 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N';
const PAYLOAD = beginCell().storeUint(0xdeadbeef, 32).endCell();

const base = {
  amount: 1_000n,
  destination: POOL,
  responseDestination: SENDER,
  forwardTonAmount: 42n,
  queryId: 7n,
};

describe('buildJettonTransferBody', () => {
  it('lays out the TEP-74 header in order', () => {
    const s = buildJettonTransferBody({ ...base, forwardPayload: PAYLOAD }).beginParse();
    expect(s.loadUint(32)).toBe(OP.TRANSFER_JETTON);
    expect(s.loadUintBig(64)).toBe(7n);
    expect(s.loadCoins()).toBe(1_000n);
    expect(addrKey(s.loadAddress())).toBe(addrKey(POOL));
    expect(addrKey(s.loadAddress())).toBe(addrKey(SENDER));
    expect(s.loadMaybeRef()).toBeNull();
    expect(s.loadCoins()).toBe(42n);
    expect(s.loadBit()).toBe(true);
    expect(s.loadRef().equals(PAYLOAD)).toBe(true);
    s.endParse();
  });

  it("defaults the forward payload to the 'ref' form", () => {
    const body = buildJettonTransferBody({ ...base, forwardPayload: PAYLOAD });
    expect(body.refs.length).toBe(1);
    expect(body.equals(buildJettonTransferBody({ ...base, forwardPayload: PAYLOAD, forwardPayloadMode: 'ref' }))).toBe(true);
  });

  it("'inline' flips the Either bit and embeds the payload", () => {
    const inline = buildJettonTransferBody({
      ...base,
      forwardPayload: PAYLOAD,
      forwardPayloadMode: 'inline',
    });
    const ref = buildJettonTransferBody({ ...base, forwardPayload: PAYLOAD });
    expect(inline.equals(ref)).toBe(false);
    expect(inline.refs.length).toBe(0);
    // Same header, then bit 0 and the payload's 32 bits rather than a ref.
    expect(inline.bits.length).toBe(ref.bits.length + PAYLOAD.bits.length);
  });

  it("'inline' carries the payload's own refs into the body", () => {
    // The case that makes inlining non-trivial: a stake with a referrer
    // has a payload that itself holds a reference.
    const nested = beginCell().storeUint(1, 8).storeRef(PAYLOAD).endCell();
    const inline = buildJettonTransferBody({
      ...base,
      forwardPayload: nested,
      forwardPayloadMode: 'inline',
    });
    expect(inline.refs.length).toBe(1);
    expect(inline.refs[0]?.equals(PAYLOAD)).toBe(true);
  });

  it('writes a bare Either-left bit when there is no payload', () => {
    const body = buildJettonTransferBody(base);
    expect(body.refs.length).toBe(0);
    const s = body.beginParse();
    s.skip(32 + 64);
    s.loadCoins();
    s.loadAddress();
    s.loadAddress();
    expect(s.loadMaybeRef()).toBeNull();
    s.loadCoins();
    expect(s.loadBit()).toBe(false);
    s.endParse();
  });

  it('stores a custom payload as a Maybe ref when given one', () => {
    const body = buildJettonTransferBody({ ...base, customPayload: PAYLOAD });
    const s = body.beginParse();
    s.skip(32 + 64);
    s.loadCoins();
    s.loadAddress();
    s.loadAddress();
    expect(s.loadMaybeRef()?.equals(PAYLOAD)).toBe(true);
  });

  it('rejects a non-positive amount and a negative forward amount', () => {
    expect(() => buildJettonTransferBody({ ...base, amount: 0n })).toThrow(ValidationError);
    expect(() => buildJettonTransferBody({ ...base, forwardTonAmount: -1n })).toThrow(
      ValidationError,
    );
  });

  it('generates a distinct query id when none is pinned', () => {
    const a = buildJettonTransferBody({ amount: 1n, destination: POOL, responseDestination: SENDER, forwardTonAmount: 0n });
    const s = a.beginParse();
    s.skip(32);
    const queryId = s.loadUintBig(64);
    expect(queryId).toBeGreaterThan(0n);
    expect(queryId).toBeLessThan(1n << 64n);
  });
});
