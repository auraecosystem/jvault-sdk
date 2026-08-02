/**
 * `@jvault/sdk/react` — the same client, bound to React's lifecycle.
 *
 * ```tsx
 * import { JVault, ToncenterProvider } from '@jvault/sdk';
 * import { JVaultProvider, usePool, usePositions, useSend } from '@jvault/sdk/react';
 *
 * const client = new JVault({ provider: new ToncenterProvider() });
 *
 * function App() {
 *   return (
 *     <JVaultProvider client={client}>
 *       <PoolCard address="EQBuoYNW8oszPQoi16HHRVkYe9OLmHm7Z85xZUVqIpB8hE68" />
 *     </JVaultProvider>
 *   );
 * }
 *
 * function PoolCard({ address }: { address: string }) {
 *   const wallet = useTonAddress();                    // your wallet library
 *   const pool = usePool(address);
 *   const positions = usePositions(address, wallet);   // idle until connected
 *   const { send, status } = useSend(tonConnectUI);
 *   …
 * }
 * ```
 *
 * ── WHAT THIS ENTRY POINT IS ─────────────────────────────────────────
 * Bindings, and only bindings. **No hook fetches, decodes or calculates
 * anything**: each one hands a `JVault` method to {@link useAsync} and
 * renders what comes back, so React and non-React consumers of this SDK
 * cannot disagree about a balance, a quote or a gas figure. Anything a
 * hook would need that the client does not already do belongs in the
 * client, where the rest of the suite can see it.
 *
 * What IS here is the part React makes hard, done once in {@link useAsync}:
 * aborting on unmount and on a dependency change, swallowing the abort
 * that produces, never writing state after unmount, dropping a stale
 * response when the arguments changed mid-flight, sitting idle until a
 * required argument exists, and comparing dependencies by VALUE so
 * `usePools({ limit: 10 })` does not refetch on every render.
 *
 * `react` is an OPTIONAL peer dependency (>=18) and the core entry point
 * never imports it — `bundle.test.ts` asserts that against the built
 * bundle — so a Node, Workers or React Native consumer of `@jvault/sdk`
 * pays nothing for this file's existence.
 *
 * It goes the other way too: this entry point IMPORTS `@jvault/sdk`
 * rather than carrying its own copy, so there is exactly one `JVault`,
 * one error taxonomy and one of everything else, whichever entry point
 * an error or an object came through. Every module here therefore
 * reaches the core through `../index.js` — the public barrel — and never
 * past it (`tsup.config.ts`, `test/dist-identity.test.ts`).
 */

/* ── The provider ──────────────────────────────────────────────── */

export { JVaultProvider, useJVault } from './context.js';
export type { JVaultProviderProps } from './context.js';

/* ── The primitive every read hook is built on ─────────────────── */

export { useAsync } from './use-async.js';
export type { AsyncState, UseAsyncOptions } from './use-async.js';

/* ── Reads ─────────────────────────────────────────────────────── */

export {
  usePools,
  usePool,
  usePositions,
  usePosition,
  useReferral,
  useReferrerAccount,
} from './reads.js';
export type { UsePoolOptions, UseReadOptions } from './reads.js';

/* ── Errors ────────────────────────────────────────────────────── */

/**
 * The rest of the taxonomy is exported by `@jvault/sdk`, and it is the
 * SAME taxonomy: this entry point imports the core's classes rather than
 * inlining a second copy, so `error instanceof WalletError` holds for an
 * error a hook put in state. `UnknownError` is the one class that only
 * exists here — see `errors.ts` for why.
 */
export { UnknownError } from './errors.js';

/* ── Broadcast ─────────────────────────────────────────────────── */

export { useSend } from './use-send.js';
export type { SendFn, SendProgress, SendStatus, UseSendOptions, UseSendResult } from './use-send.js';
