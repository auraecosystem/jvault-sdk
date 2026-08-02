import { pathToFileURL } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Keep `import.meta.url` a FILE url inside the fixture helpers.
 *
 * The React entry's tests run under `// @vitest-environment jsdom`, and a
 * jsdom test file is transformed by Vite's CLIENT pipeline, where
 * `new URL('./x', import.meta.url)` is rewritten into a dev-server asset
 * URL (`http://localhost:3000/test/fixtures/…`). `test/mock-provider.ts`
 * loads its captures with exactly that expression and `readFileSync`,
 * which then fails with ENOENT on a path that never existed — the same
 * module works perfectly under the node environment every other test file
 * uses.
 *
 * Substituting the module's real file URL is not a workaround for the
 * rewrite so much as an undo of it: `import.meta.url` in a Node ESM module
 * IS `pathToFileURL(id)`, which is what these helpers were written
 * against. Scoped to `test/*.ts` — the fixture helpers, never `src/`.
 */
const fileUrlsInTestHelpers = {
  name: 'jvault:file-urls-in-test-helpers',
  // Ahead of Vite's own asset handling, which is what does the rewrite.
  enforce: 'pre' as const,
  // Typed by hand: `vite` is not a dependency of this package (vitest
  // carries its own copy), so `import type { Plugin } from 'vite'` would
  // not resolve. The shape is checked structurally by `plugins` below.
  transform(code: string, id: string): { code: string; map: null } | null {
    const path = id.split('?')[0] ?? id;
    if (path.includes('/node_modules/')) return null;
    if (!/\/test\/[^/]+\.ts$/.test(path)) return null;
    if (!code.includes('import.meta.url')) return null;
    return {
      code: code.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path).href)),
      map: null,
    };
  },
};

export default defineConfig({
  plugins: [fileUrlsInTestHelpers],
  test: {
    environment: 'node',
    pool: 'threads',
    // The SDK's tests exercise BOC/byte parity; a single worker keeps
    // failures deterministic and the output readable.
    fileParallelism: false,
    // `test/**/*.test.ts` covers the suites that assert on the BUILT
    // `dist/` rather than on a module graph — they live outside `src/`
    // precisely because they are not unit tests of any one module.
    include: ['src/**/*.test.ts', 'test/**/*.spec.ts', 'test/**/*.test.ts'],
  },
});
