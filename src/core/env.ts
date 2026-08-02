import { ValidationError } from './errors.js';

/**
 * `@ton/core` serializes cells through Node's `Buffer`. Node, Bun, Deno
 * and every major bundler-with-polyfills provide one; a bare browser
 * bundle, a Vite app without `buffer` aliased, and some edge runtimes do
 * not — and the failure surfaces as `ReferenceError: Buffer is not
 * defined` from inside a dependency, which tells the caller nothing.
 *
 * We check once, cheaply, at the first serialization.
 */

let available = false;

export function assertBufferAvailable(): void {
  if (available) return;
  const globals = globalThis as { Buffer?: unknown };
  if (typeof globals.Buffer === 'undefined') {
    throw new ValidationError(
      'No global `Buffer`, which @ton/core needs to serialize cells. ' +
        "Install the `buffer` package and set `globalThis.Buffer = (await import('buffer')).Buffer` " +
        'before the first @jvault/sdk call (Vite: add `buffer` to optimizeDeps and alias it; ' +
        'Next.js/webpack 5: set resolve.fallback.buffer).',
    );
  }
  available = true;
}
