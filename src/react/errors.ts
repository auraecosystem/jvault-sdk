// See context.ts: the build externalizes this specifier, so `UnknownError`
// below extends the SAME `JVaultError` the core throws — which is what
// makes `error instanceof WalletError` and `isJVaultError(error)` work on
// an error that came out of a hook.
import { JVaultError, isJVaultError } from '../index.js';
import type { JVaultErrorOptions } from '../index.js';

/**
 * A throw that did not come from this SDK, kept inside the taxonomy.
 *
 * The one error class this entry point owns — because a hook cannot
 * rethrow. An error that arrives after the component has committed has
 * nowhere to go but state, and state is typed `JVaultError | undefined`;
 * dropping the odd `TypeError` from a caller's own `fetch` shim, or the
 * bare string a wallet extension threw, would leave a component with a
 * stopped spinner and nothing on screen to explain it.
 *
 * `UNKNOWN` is the honest code for those: the SDK genuinely does not know
 * what happened, and the original is on `cause`. It is deliberately NOT
 * `ProviderError` — "an RPC provider answered, but the answer was
 * malformed" is a specific diagnosis that sends the reader to check their
 * endpoint, which is the wrong place to look when the fault was in their
 * own code.
 */
export class UnknownError extends JVaultError {
  readonly code = 'UNKNOWN';

  constructor(message: string, options?: JVaultErrorOptions) {
    super(message, options);
    this.name = 'UnknownError';
  }
}

/**
 * Whatever was thrown, as a `JVaultError`.
 *
 * Every read and every action in this SDK already throws inside the
 * taxonomy, and this entry point shares one copy of that taxonomy with
 * the core (see the import above), so an SDK error is returned UNCHANGED
 * — same class, same `code`, same typed fields. Only a genuinely foreign
 * throw is wrapped, with the original kept as `cause`.
 */
export function asJVaultError(error: unknown): JVaultError {
  if (isJVaultError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new UnknownError(message, { cause: error });
}
