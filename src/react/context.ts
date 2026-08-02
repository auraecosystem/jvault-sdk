import { createContext, createElement, useContext } from 'react';
import type { ReactElement, ReactNode } from 'react';
// The package's own public barrel, NOT the modules behind it: the build
// externalizes this one specifier so `dist/react/` imports `dist/index.js`
// instead of inlining a second copy of it (tsup.config.ts). Reaching past
// it — `../core/errors.js` — would duplicate the error taxonomy and break
// `instanceof` across entry points.
import { ValidationError } from '../index.js';
import type { JVault } from '../index.js';

/**
 * One `JVault` client, shared by every hook below it.
 *
 * The client is created by the APP, not by this package: it owns the
 * provider, the API base URL, the cache and the clock, and a library
 * that constructed one for you would be guessing at all five. So the
 * context carries an instance and nothing else — there is no
 * `<JVaultProvider apiKey=…>`, because that would be a second, worse
 * spelling of {@link JVault}'s own options.
 *
 * `null` is the "no provider above me" sentinel, so `useJVault()` can
 * tell "outside the tree" from "inside, with a client" and say which.
 */
const JVaultContext = createContext<JVault | null>(null);

// The component in this file is written with `createElement` rather than
// JSX for one mechanical reason: the entry point tsup builds is
// `src/react/index.ts`, and `tsconfig.build.json` excludes only
// `src/**/*.test.ts` from the declaration build — so a `.tsx` test file
// would ship its declarations inside the published `dist/`. Keeping the
// whole directory `.ts` keeps both of those honest. It is one call.

export interface JVaultProviderProps {
  /** The client every hook under this provider reads through. */
  client: JVault;
  children?: ReactNode;
}

/**
 * Put a {@link JVault} client in scope.
 *
 * ```tsx
 * const client = useMemo(() => new JVault({ provider }), [provider]);
 * <JVaultProvider client={client}>
 *   <App />
 * </JVaultProvider>
 * ```
 *
 * Build the client OUTSIDE render (a `useMemo`, a module constant, your
 * own DI container): a new instance on every render is a new identity in
 * every hook's dependency key, which refetches everything, every render.
 */
export function JVaultProvider({ client, children }: JVaultProviderProps): ReactElement {
  // Duck-typed rather than `instanceof JVault`. This guard exists to name
  // the CALLER's mistake — `<JVaultProvider>` with no client, or with an
  // options object where the client goes — and `instanceof` would answer
  // a different question: whether the client came from this exact copy of
  // the package. A test double, a decorated client, or a second copy of
  // `@jvault/sdk` that npm hoisted differently would all fail it while
  // being perfectly usable.
  const supplied: unknown = client;
  if (
    typeof supplied !== 'object' ||
    supplied === null ||
    typeof (supplied as { getPool?: unknown }).getPool !== 'function'
  ) {
    throw new ValidationError(
      '<JVaultProvider> needs a `client` prop holding a JVault instance: ' +
        '`new JVault({ provider: new ToncenterProvider() })`.',
      { value: client },
    );
  }
  return createElement(JVaultContext.Provider, { value: client }, children);
}

/**
 * The client the nearest {@link JVaultProvider} holds.
 *
 * Throws a `ValidationError` outside a provider rather than returning
 * `null`: every hook in this entry point calls it, and a `null` client
 * would surface three frames away as "cannot read properties of null",
 * naming neither the hook nor the missing provider.
 */
export function useJVault(): JVault {
  const client = useContext(JVaultContext);
  if (client === null) {
    throw new ValidationError(
      'useJVault() was called outside <JVaultProvider>. Wrap the part of your tree ' +
        'that uses JVault hooks: `<JVaultProvider client={client}>…</JVaultProvider>`.',
    );
  }
  return client;
}
