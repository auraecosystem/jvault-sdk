import { Cell } from '@ton/core';

/**
 * The two contract code cells the SDK must carry itself.
 *
 * Every other JVault address is derivable from data the chain hands back
 * — a StakeWallet's code comes from the pool's own storage
 * (staking_pool/get_methods.fc:50). The referral pair is different: a
 * ReferrerWallet's address is the input to finding out whether it exists,
 * so its code cannot be fetched from it. It has to be embedded, and that
 * makes these two constants the only place in the package where a bad
 * paste would produce a valid-looking address for a contract that does
 * not exist — silently dropping a referrer, or worse, pointing a claim at
 * an empty account.
 *
 * The base64 is verbatim the two codes JVault deploys, and each carries
 * its cell hash beside it: parse and compare —
 * `Cell.fromBase64(…).hash().toString('hex')` must equal the paired
 * `…_CODE_HASH` — and a truncated or re-wrapped paste fails there rather
 * than on a user's claim.
 *
 * **Neither code is permanent.** The code cell is an input to the
 * address, so a redeployment re-addresses every contract derived from it
 * — the referrer code has changed once already. Derive addresses, never
 * cache them across a code change.
 */

/**
 * ReferrerWallet code. Cell hash `0f79b3d9731534f59b2e4a8845ccdc60653de25b2b3e7539c99864ef982bf59e`.
 */
export const REFERRER_WALLET_CODE_B64 =
  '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';

/** ReferrerWallet code cell hash, hex. Equals `referrerWalletCode().hash().toString('hex')`. */
export const REFERRER_WALLET_CODE_HASH = '0f79b3d9731534f59b2e4a8845ccdc60653de25b2b3e7539c99864ef982bf59e';

/** InviteeWallet code. Cell hash `321291d3b4f8ac60c39297901493b9eff875a2ba0aac0b34f27b9f0c8d11e344`. */
export const INVITEE_WALLET_CODE_B64 =
  'te6cckECDwEAA2UAART/APSkE/S88sgLAQIBYgIOAgLLAwwBzdO2i7ftsIiDHAJFb4AHQ0wP6QDDtRND6QAH4YXD4ZCDXSZ1/+GT6QAH4YvQEMPhjkTDiAXGwkVvgAdMf0z/TH40IYADCW4B2xrQtfP2EuoSniBkQWNZ+hwi7E/m0VU9ySfopVFQQUoEAvQSyFjPFssfyYgBcCDIywET9AD0AMsAyfkAgwnIywrL/8nQAccF8rL4RLOORF8D0gABjibUAdAB9AQwyFjPFslwIMjLARP0APQAywDJ+QCDCcjLCsv/ydD4YpUwiwL4YuL4Q8j4Qc8W+ELPFvQAye1U4III5OHAcvsCIgUKART/APSkE/S88sgLBgICzwcIAKHZmY6DprkP0gGHaiaH0gGADjgvlZfSA4EEEIFjtcueRlj+Wf/BRni2WAZIk4AMAgOEAMZGWCqALniygB/QEJ5bSJegBkgP2EGGoA9qpqGH2CQBx7zNUhi5QYABHDC+BuDgAzj1UhlMYIYnSKIhgAHMYSWWD8nAomLgAzj1UhlMYIYnSKIhgAHMYSWWD8hDMGUEAw1AA1IJOmMEAw1AR0lQqEQhUwnFJqZBeSoE9VIIBdBgQyJjxhsJADaALgHLBwFwAZx6qQymMEMTpFEQwADmMJLLB+QBbIIQVcNbQLr4QosCxwWzsJMTXwPjDfhBAXCDBoIQ1TJ224AYyMsFUAXPFlj6AhPLiss/yQH7AAsA/APSeDD4Q1JAgCD0Dm+hk/oAMJIwcOJTAaAgwQCUMDGjcJEx4iHDAI5QA8jLHxLLP/hBzxZSMMsfynjJ+EJwWIMGcIAYyMsFUAXPFlAD+gITy2kS9ADJAfsIMMgB+gL4QxKAIPRD+GP4Q8j4Qc8W+ELPFvQAye1U2zHgECRfBAHDprNUhiiYuADOPVSGUxghidIoiGAAcxhJZYPyEeAASTYY8BDLQJOILFSCShjAk4hxOBJSClSCSZBhBM29VIIAvVSCAdIoGfQYEGAASYmvgfBJqZheSoG9VIIB9BgRcYE2EMANAGKWInqpCMAAlQJ6qQQC6IAuAcsHAZWAMAHLB+QBcAGceqkMpjBDE6RREMAA5jCSywfkAFOhYQPaiaH0gAPwwuHwyEGukzr/8Mn0gAPwxegIYfDHImHF8Inwg/CF8IfpsZ7i';

/** InviteeWallet code cell hash, hex. Equals `inviteeWalletCode().hash().toString('hex')`. */
export const INVITEE_WALLET_CODE_HASH = '321291d3b4f8ac60c39297901493b9eff875a2ba0aac0b34f27b9f0c8d11e344';

/**
 * Parsed lazily and memoized: a BOC parse of a ~2 kB cell tree is not
 * free, and importing this module must stay cheap for a caller that never
 * touches referrals. Cells are immutable in @ton/core, so one shared
 * instance is safe.
 */
let referrerCode: Cell | undefined;
let inviteeCode: Cell | undefined;

export function referrerWalletCode(): Cell {
  return (referrerCode ??= Cell.fromBase64(REFERRER_WALLET_CODE_B64));
}

export function inviteeWalletCode(): Cell {
  return (inviteeCode ??= Cell.fromBase64(INVITEE_WALLET_CODE_B64));
}
