/**
 * The coercion every hook puts its failures through.
 *
 * Two things have to hold. An SDK error must come out of it byte for
 * byte the same object — the class, the `code` and the typed fields are
 * what a caller branches on, and this function is the last thing that
 * touches an error before it lands in `AsyncState.error`. And a foreign
 * throw must not be given a diagnosis the SDK cannot support.
 */
import { describe, expect, it } from 'vitest';
import {
  InsufficientTonError,
  RateLimitError,
  WalletError,
  isJVaultError,
} from '../core/errors.js';
import { UnknownError, asJVaultError } from './errors.js';

describe('asJVaultError', () => {
  it('returns an SDK error unchanged, with its class and its fields', () => {
    const rejected = new WalletError('the user dismissed the prompt', { reason: 'rejected' });
    const coerced = asJVaultError(rejected);

    expect(coerced).toBe(rejected);
    expect(coerced).toBeInstanceOf(WalletError);
    expect((coerced as WalletError).reason).toBe('rejected');
    expect(coerced.code).toBe('WALLET');
  });

  it('keeps every typed field of a precondition failure', () => {
    // The fields ARE the error: a UI renders "you need 0.35 more Gram"
    // from them. A re-wrap that turned this into a generic transport
    // error would leave the user reading "provider error" instead.
    const short = new InsufficientTonError('not enough Gram for gas', {
      requiredNano: 350_000_000n,
      balanceNano: 120_000_000n,
    });
    const coerced = asJVaultError(short);

    expect(coerced).toBe(short);
    expect((coerced as InsufficientTonError).requiredNano).toBe(350_000_000n);
    expect((coerced as InsufficientTonError).balanceNano).toBe(120_000_000n);
  });

  it('leaves a rate limit as a rate limit, retry hint included', () => {
    const limited = new RateLimitError('slow down', { retryAfterMs: 4_000 });
    expect((asJVaultError(limited) as RateLimitError).retryAfterMs).toBe(4_000);
  });

  it('wraps a foreign throw as UnknownError, keeping the original as cause', () => {
    const foreign = new TypeError('fetch is not a function');
    const coerced = asJVaultError(foreign);

    expect(coerced).toBeInstanceOf(UnknownError);
    expect(coerced.code).toBe('UNKNOWN');
    expect(coerced.message).toBe('fetch is not a function');
    expect(coerced.cause).toBe(foreign);
    expect(coerced.name).toBe('UnknownError');
  });

  it('wraps a thrown non-Error too — wallet extensions throw strings', () => {
    const coerced = asJVaultError('user closed the popup');

    expect(coerced).toBeInstanceOf(UnknownError);
    expect(coerced.message).toBe('user closed the popup');
    expect(coerced.cause).toBe('user closed the popup');
  });

  it('produces something the taxonomy recognizes', () => {
    // `isJVaultError` is the documented escape hatch for callers who do
    // not want to import a class. It must accept what this function
    // returns, including the wrapper.
    expect(isJVaultError(asJVaultError(new Error('boom')))).toBe(true);
    expect(isJVaultError(asJVaultError(new WalletError('x', { reason: 'timeout' })))).toBe(true);
  });
});
