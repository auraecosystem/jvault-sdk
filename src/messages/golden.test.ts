/**
 * Byte parity with production.
 *
 * Every vector in `test/fixtures/staking-v2-golden.json` was produced by
 * the transaction builders behind every live stake, unstake and claim on
 * jvault.xyz. This test rebuilds each one through the SDK and asserts the
 * BOCs are identical.
 *
 * The fixture carries the INPUTS as well as the expected output, so this
 * file restates nothing: a vector the SDK cannot express is a hole in the
 * SDK's API, not a reason to edit the fixture.
 *
 * ── IT IS A VENDORED COPY ────────────────────────────────────────────
 * Those builders are not in this repository, so the fixture is a vendored
 * copy of the one JVault generates from them — vendored so this suite
 * runs from a bare clone with nothing else checked out. It is NOT
 * editable by hand: JVault regenerates it from the live builders and
 * ships the result here, and the generator fails on its side if the two
 * copies ever drift apart. Treat any diff in it as a chain-visible
 * change, and a vector the SDK cannot rebuild as a bug in the SDK.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Cell } from '@ton/core';
import { toBocBase64 } from '../core/boc.js';
import { buildClaimRewardsBody } from './claim.js';
import {
  buildAddRewardJettonsBody,
  buildAddRewardsBody,
  buildClaimCommissionsBody,
} from './owner.js';
import { buildClaimRefRewardsBody } from './referral.js';
import { buildStakeBody } from './stake.js';
import {
  buildCancelUnstakeBody,
  buildUnstakeJettonsBody,
  buildUnstakeRequestBody,
} from './unstake.js';

const fixturePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../test/fixtures/staking-v2-golden.json',
);

type Vector =
  | {
      kind: 'stakeBody';
      args: {
        jettonAmount: string;
        poolAddress: string;
        senderAddress: string;
        lockPeriodDays: number;
        referrerAddress: string | null;
        forwardPayloadMode: 'ref' | 'inline';
        queryId: string;
      };
    }
  | { kind: 'unstakeRequestBody'; args: { jettonAmount: string; queryId: string } }
  | {
      kind: 'unstakeJettonsBody';
      args: { jettonAmount: string; forceUnstake: boolean; queryId: string };
    }
  | { kind: 'cancelUnstakeBody'; args: { requestTimes: number[]; queryId: string } }
  | { kind: 'claimRewardsBody'; args: { poolJettonWallets: string[]; queryId: string } }
  | { kind: 'addRewardJettonsBody'; args: { poolJettonWallets: string[]; queryId: string } }
  | {
      kind: 'addRewardsBody';
      args: {
        jettonAmount: string;
        poolAddress: string;
        senderAddress: string;
        startTime: number;
        endTime: number;
        queryId: string;
      };
    }
  | { kind: 'claimCommissionsBody'; args: { queryId: string } }
  | {
      kind: 'claimRefRewardsBody';
      args: { entries: Array<{ poolId: number; poolJettonWallets: string[] }>; queryId: string };
    };

interface GoldenFile {
  generatedFrom: string;
  bocOptions: { idx: boolean; crc32: boolean };
  vectors: Array<Vector & { key: string; boc: string }>;
}

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as GoldenFile;

function build(vector: Vector): Cell {
  switch (vector.kind) {
    case 'stakeBody':
      return buildStakeBody({
        jettonAmount: BigInt(vector.args.jettonAmount),
        poolAddress: vector.args.poolAddress,
        senderAddress: vector.args.senderAddress,
        lockPeriodDays: vector.args.lockPeriodDays,
        referrerAddress: vector.args.referrerAddress,
        forwardPayloadMode: vector.args.forwardPayloadMode,
        queryId: BigInt(vector.args.queryId),
      });
    case 'unstakeRequestBody':
      return buildUnstakeRequestBody(BigInt(vector.args.jettonAmount), BigInt(vector.args.queryId));
    case 'unstakeJettonsBody':
      return buildUnstakeJettonsBody(
        BigInt(vector.args.jettonAmount),
        vector.args.forceUnstake,
        BigInt(vector.args.queryId),
      );
    case 'cancelUnstakeBody':
      return buildCancelUnstakeBody(vector.args.requestTimes, BigInt(vector.args.queryId));
    case 'claimRewardsBody':
      return buildClaimRewardsBody(vector.args.poolJettonWallets, BigInt(vector.args.queryId));
    case 'addRewardJettonsBody':
      return buildAddRewardJettonsBody(vector.args.poolJettonWallets, BigInt(vector.args.queryId));
    case 'addRewardsBody':
      return buildAddRewardsBody({
        jettonAmount: BigInt(vector.args.jettonAmount),
        poolAddress: vector.args.poolAddress,
        senderAddress: vector.args.senderAddress,
        startTime: vector.args.startTime,
        endTime: vector.args.endTime,
        queryId: BigInt(vector.args.queryId),
      });
    case 'claimCommissionsBody':
      return buildClaimCommissionsBody(BigInt(vector.args.queryId));
    case 'claimRefRewardsBody':
      return buildClaimRefRewardsBody(vector.args.entries, BigInt(vector.args.queryId));
  }
}

describe('staking-v2 golden vectors', () => {
  it('pins the BOC options the fixture was generated with', () => {
    // `toBocBase64` hard-codes these; if the fixture ever says otherwise,
    // every comparison below is meaningless.
    expect(fixture.bocOptions).toEqual({ idx: false, crc32: false });
  });

  for (const vector of fixture.vectors) {
    it(`${vector.key} — SDK output equals production's`, () => {
      expect(toBocBase64(build(vector))).toBe(vector.boc);
    });
  }

  it('covers every builder the fixture exercises', () => {
    const kinds = new Set(fixture.vectors.map((v) => v.kind));
    expect([...kinds].sort()).toEqual([
      'addRewardJettonsBody',
      'addRewardsBody',
      'cancelUnstakeBody',
      'claimCommissionsBody',
      'claimRefRewardsBody',
      'claimRewardsBody',
      'stakeBody',
      'unstakeJettonsBody',
      'unstakeRequestBody',
    ]);
  });
});
