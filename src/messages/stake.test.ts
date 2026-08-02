import { describe, expect, it } from 'vitest';
import { addrKey } from '../core/address.js';
import { GAS_STAKE_JETTONS, OP, SECONDS_PER_DAY } from '../core/constants.js';
import { ValidationError } from '../core/errors.js';
import { buildStakeBody, buildStakeForwardPayload } from './stake.js';

const POOL = 'EQCqXC2ctGm-y4dDEseavJ2mwuZMksEI_jGi8msA2BNM19Br';
const SENDER = 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N';
const REFERRER = 'EQCkimYcKHtjb2hCC8htnAx74tMbhPlf891zKP773aaQ4Vq1';

const stakeArgs = {
  jettonAmount: 100n,
  poolAddress: POOL,
  senderAddress: SENDER,
  lockPeriodDays: 30,
  queryId: 1n,
};

describe('buildStakeForwardPayload', () => {
  it('carries op + lock_period and NO query_id', () => {
    const payload = buildStakeForwardPayload({ lockPeriodDays: 30 });
    // op:uint32 + lock_period:uint32 + maybe:1 == 65 bits. A query_id
    // would make it 129 and shift lock_period out of the pool's reach.
    expect(payload.bits.length).toBe(65);
    const s = payload.beginParse();
    expect(s.loadUint(32)).toBe(OP.STAKE_JETTONS);
    expect(s.loadUint(32)).toBe(30 * SECONDS_PER_DAY);
    expect(s.loadBit()).toBe(false);
    s.endParse();
  });

  it('converts DAYS to SECONDS', () => {
    const s = buildStakeForwardPayload({ lockPeriodDays: 365 }).beginParse();
    s.skip(32);
    expect(s.loadUint(32)).toBe(31_536_000);
  });

  it('stores the referrer as a Maybe ref holding one address', () => {
    const payload = buildStakeForwardPayload({ lockPeriodDays: 7, referrerAddress: REFERRER });
    const s = payload.beginParse();
    s.skip(64);
    const ref = s.loadMaybeRef();
    expect(ref).not.toBeNull();
    s.endParse();
    const inner = ref!.beginParse();
    expect(addrKey(inner.loadAddress())).toBe(addrKey(REFERRER));
    inner.endParse();
  });

  it('treats an empty-string referrer as absent', () => {
    expect(
      buildStakeForwardPayload({ lockPeriodDays: 7, referrerAddress: '' }).equals(
        buildStakeForwardPayload({ lockPeriodDays: 7 }),
      ),
    ).toBe(true);
  });

  it('rejects a lock period that will not fit uint32 seconds', () => {
    expect(() => buildStakeForwardPayload({ lockPeriodDays: 50_000 })).toThrow(ValidationError);
    expect(() => buildStakeForwardPayload({ lockPeriodDays: -1 })).toThrow(ValidationError);
    expect(() => buildStakeForwardPayload({ lockPeriodDays: 1.5e-9 })).toThrow(ValidationError);
  });
});

describe('buildStakeBody', () => {
  it('forwards GAS_STAKE_JETTONS to the pool and names the sender as response', () => {
    const s = buildStakeBody(stakeArgs).beginParse();
    s.skip(32 + 64);
    s.loadCoins();
    expect(addrKey(s.loadAddress())).toBe(addrKey(POOL));
    expect(addrKey(s.loadAddress())).toBe(addrKey(SENDER));
    s.loadMaybeRef();
    expect(s.loadCoins()).toBe(GAS_STAKE_JETTONS);
  });

  it("defaults to the 'ref' forward-payload form production has always sent", () => {
    const body = buildStakeBody(stakeArgs);
    expect(body.equals(buildStakeBody({ ...stakeArgs, forwardPayloadMode: 'ref' }))).toBe(true);
    expect(body.refs.length).toBe(1);
    expect(body.refs[0]?.equals(buildStakeForwardPayload(stakeArgs))).toBe(true);
  });

  it("'inline' changes the bytes but not the payload the pool reads", () => {
    const ref = buildStakeBody({ ...stakeArgs, referrerAddress: REFERRER });
    const inline = buildStakeBody({
      ...stakeArgs,
      referrerAddress: REFERRER,
      forwardPayloadMode: 'inline',
    });
    expect(inline.equals(ref)).toBe(false);

    // Decode both the way staking_pool/main.fc:42 does and compare.
    const decode = (body: typeof ref) => {
      const s = body.beginParse();
      s.skip(32 + 64);
      s.loadCoins();
      s.loadAddress();
      s.loadAddress();
      s.loadMaybeRef();
      s.loadCoins();
      return s.loadBit() ? s.loadRef().beginParse() : s;
    };
    const a = decode(ref);
    const b = decode(inline);
    expect(a.loadUint(32)).toBe(b.loadUint(32));
    expect(a.loadUint(32)).toBe(b.loadUint(32));
    expect(addrKey(a.loadMaybeRef()!.beginParse().loadAddress())).toBe(
      addrKey(b.loadMaybeRef()!.beginParse().loadAddress()),
    );
  });

  it('rejects a zero stake', () => {
    expect(() => buildStakeBody({ ...stakeArgs, jettonAmount: 0n })).toThrow(ValidationError);
  });
});
