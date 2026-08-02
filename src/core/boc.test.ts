import { describe, expect, it } from 'vitest';
import { beginCell } from '@ton/core';
import { bocHashBase64, fromBocBase64, toBocBase64 } from './boc.js';
import { ValidationError } from './errors.js';

const CELL = beginCell().storeUint(0xe3a06989, 32).storeUint(86_400, 32).storeBit(0).endCell();

describe('toBocBase64', () => {
  it('pins idx:false, crc32:false', () => {
    // @ton/core defaults to crc32:true, which appends four framing bytes
    // and produces a different string for the same cell. The backend's
    // pytoniq to_boc() does not, so the pinned form is the parity one.
    expect(toBocBase64(CELL)).toBe(CELL.toBoc({ idx: false, crc32: false }).toString('base64'));
    expect(toBocBase64(CELL)).not.toBe(CELL.toBoc().toString('base64'));
  });

  it('round-trips', () => {
    expect(fromBocBase64(toBocBase64(CELL)).equals(CELL)).toBe(true);
  });
});

describe('bocHashBase64', () => {
  it('is the root cell hash, independent of the framing options', () => {
    const hash = bocHashBase64(toBocBase64(CELL));
    expect(hash).toBe(CELL.hash().toString('base64'));
    // The hash is what identifies a broadcast message, so it must NOT
    // change with serialization options.
    expect(bocHashBase64(CELL.toBoc().toString('base64'))).toBe(hash);
  });
});

describe('fromBocBase64', () => {
  it('rejects junk with a ValidationError', () => {
    for (const bad of ['', 'not-base64!!', 'aGVsbG8=']) {
      expect(() => fromBocBase64(bad), bad).toThrow(ValidationError);
    }
  });
});
