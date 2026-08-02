// @vitest-environment jsdom
/**
 * The provider and `useJVault`.
 *
 * One rule is worth a test of its own: a hook called outside the
 * provider must say so. The failure mode it replaces is a `null` client
 * surfacing three frames later as "cannot read properties of null",
 * which names neither the hook nor the missing provider.
 */
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { ValidationError } from '../core/errors.js';
import { JVault } from '../client/jvault.js';
import { createMockProvider } from '../../test/mock-provider.js';
import { JVaultProvider, useJVault } from './context.js';

beforeAll(() => {
  // Vitest runs with `globals: false`, so @testing-library/react's own
  // afterEach/beforeAll auto-setup never fires. Both halves of it are
  // done by hand here: the act environment, and cleanup.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(cleanup);

function client(): JVault {
  return new JVault({ provider: createMockProvider(), apiBaseUrl: null });
}

/** React logs a render error to `console.error` before rethrowing it. */
function quietRender<T>(render: () => T): T {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    return render();
  } finally {
    spy.mockRestore();
  }
}

describe('useJVault', () => {
  it('hands back the exact client the provider was given', () => {
    const jvault = client();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(JVaultProvider, { client: jvault, children });

    const { result } = renderHook(() => useJVault(), { wrapper });
    expect(result.current).toBe(jvault);
  });

  it('throws a JVaultError naming the provider when called outside one', () => {
    expect(() => quietRender(() => renderHook(() => useJVault()))).toThrow(ValidationError);
    expect(() => quietRender(() => renderHook(() => useJVault()))).toThrow(/JVaultProvider/);
  });
});

describe('JVaultProvider', () => {
  it('rejects a missing or non-client `client` prop by name', () => {
    const bad = [undefined, null, {}, 'EQAA'];
    for (const value of bad) {
      expect(() =>
        quietRender(() =>
          renderHook(() => null, {
            wrapper: ({ children }: { children: ReactNode }) =>
              createElement(JVaultProvider, { client: value as JVault, children }),
          }),
        ),
      ).toThrow(ValidationError);
    }
  });

  it('accepts a client that is not an instance of JVault at all', () => {
    // The provider duck-types on purpose: a test double, a decorated
    // client, or a second copy of `@jvault/sdk` in the tree are all
    // legitimate, and an `instanceof` check would reject every one of
    // them. This is the shape that proves it does not.
    const duck = { getPool: () => Promise.resolve(null) } as unknown as JVault;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(JVaultProvider, { client: duck, children });

    const { result } = renderHook(() => useJVault(), { wrapper });
    expect(result.current).toBe(duck);
  });
});
