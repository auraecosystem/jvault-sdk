import { describe, expect, it } from 'vitest';
import {
  DepositRejectedError,
  GetMethodError,
  JVaultError,
  PositionBusyError,
  PreconditionError,
  RateLimitError,
  ValidationError,
  isJVaultError,
} from './errors.js';

describe('error taxonomy', () => {
  it('keeps instanceof working down the whole chain', () => {
    const error = new PositionBusyError('busy');
    expect(error).toBeInstanceOf(PositionBusyError);
    expect(error).toBeInstanceOf(PreconditionError);
    expect(error).toBeInstanceOf(JVaultError);
    expect(error).toBeInstanceOf(Error);
    expect(isJVaultError(error)).toBe(true);
    expect(isJVaultError(new Error('plain'))).toBe(false);
    expect(isJVaultError(null)).toBe(false);
  });

  it('carries a stable code and an explicit name', () => {
    expect(new ValidationError('x').code).toBe('VALIDATION');
    expect(new ValidationError('x').name).toBe('ValidationError');
    expect(new PositionBusyError('x').code).toBe('POSITION_BUSY');
    // The name must not come from constructor.name, which minifiers rewrite.
    expect(String(new ValidationError('bad input'))).toBe('ValidationError: bad input');
  });

  it('preserves cause and the structured fields', () => {
    const cause = new Error('socket hang up');
    expect(new RateLimitError('slow down', { cause, retryAfterMs: 1500 }).cause).toBe(cause);
    expect(new RateLimitError('slow down').retryAfterMs).toBeUndefined();

    const getMethod = new GetMethodError('exit 47', {
      exitCode: 47,
      method: 'get_storage_data',
      address: 'EQAYS3AO2NaFr5-wl1CU8QMiCxrP0OEXYn82iqnuST9FKo9I',
    });
    expect(getMethod.exitCode).toBe(47);
    expect(getMethod.method).toBe('get_storage_data');

    expect(new DepositRejectedError('locked', { reason: 'tvl-limit' }).reason).toBe('tvl-limit');
  });
});
