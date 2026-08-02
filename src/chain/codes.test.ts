/**
 * The referral code cells are the SDK's only embedded contract code, and
 * a bad paste there is silent: `Cell.fromBase64` accepts any well-formed
 * BOC, `contractAddress` accepts any cell, and the result is a
 * perfectly-shaped address for a contract that does not exist. The
 * failure surfaces as "your referrer isn't deployed" for every user.
 *
 * Two independent pins, because either one alone can pass while the code
 * is wrong:
 *   1. The parsed cell HASH matches the value the chain has been using
 *      since 2026-06-01 — asserted below, from this repository alone.
 *   2. The base64 is byte-identical to the copy JVault itself deploys
 *      from. That copy is not in this repository, so that half of the
 *      pin runs on JVault's side, reading `REFERRER_WALLET_CODE_B64` /
 *      `INVITEE_WALLET_CODE_B64` off this package's published
 *      `lowLevel` surface — so those two exports must not be withdrawn
 *      without moving the pin.
 */
import { describe, expect, it } from 'vitest';
import {
  INVITEE_WALLET_CODE_B64,
  INVITEE_WALLET_CODE_HASH,
  REFERRER_WALLET_CODE_B64,
  REFERRER_WALLET_CODE_HASH,
  inviteeWalletCode,
  referrerWalletCode,
} from './codes.js';

describe('referral contract codes', () => {
  it('ReferrerWallet code parses to the deployed hash', () => {
    expect(referrerWalletCode().hash().toString('hex')).toBe(REFERRER_WALLET_CODE_HASH);
    expect(REFERRER_WALLET_CODE_HASH).toBe(
      '0f79b3d9731534f59b2e4a8845ccdc60653de25b2b3e7539c99864ef982bf59e',
    );
  });

  it('InviteeWallet code parses to the deployed hash', () => {
    expect(inviteeWalletCode().hash().toString('hex')).toBe(INVITEE_WALLET_CODE_HASH);
    expect(INVITEE_WALLET_CODE_HASH).toBe(
      '321291d3b4f8ac60c39297901493b9eff875a2ba0aac0b34f27b9f0c8d11e344',
    );
  });

  it('exposes the base64 JVault pins its deployed copy against', () => {
    // Not a tautology: it is the surface that check reads. If either
    // constant stops being exported, or stops being a plain base64
    // string, the pin over there breaks silently rather than loudly.
    for (const code of [REFERRER_WALLET_CODE_B64, INVITEE_WALLET_CODE_B64]) {
      expect(code).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    }
  });

  it('memoizes the parsed cells', () => {
    expect(referrerWalletCode()).toBe(referrerWalletCode());
    expect(inviteeWalletCode()).toBe(inviteeWalletCode());
  });
});
