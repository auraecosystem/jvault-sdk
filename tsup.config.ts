import { defineConfig } from 'tsup';

/**
 * The specifier every module under `src/react/` uses to reach the rest of
 * the SDK — `src/index.ts`, the package's own public barrel.
 */
const CORE_ENTRY = '../index.js';

/** Where that import is allowed to come from. Anything else is a cycle. */
const REACT_DIR = '/src/react/';

// Types are NOT emitted here: tsup's `dts` bundler mangles multi-entry
// packages (it re-bundles shared types per entry and loses declaration
// maps). `tsc -p tsconfig.build.json` runs after tsup and writes the
// real .d.ts tree — see package.json `build`.
export default defineConfig({
  entry: ['src/index.ts', 'src/react/index.ts'],
  format: ['esm', 'cjs'],
  target: 'es2022',
  sourcemap: true,
  clean: true,
  // Code splitting is not the mechanism here: esbuild does not support it
  // for `cjs` at all, so it would leave the CJS pair duplicated, and the
  // chunks it emits for `esm` have generated names the exports map cannot
  // describe. `jvault:share-core-entry` below does the job for both
  // formats, with one import the package layout already names.
  splitting: false,
  dts: false,
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  esbuildOptions(options) {
    options.jsx = 'automatic';
  },
  esbuildPlugins: [
    {
      /**
       * ONE copy of the SDK across both published bundles.
       *
       * `dist/index.js` and `dist/react/index.js` are separate esbuild
       * builds, so anything they both reach is inlined into both — and a
       * duplicated `class JVaultError` is not a size problem, it is a
       * CORRECTNESS one: `error instanceof WalletError` and
       * `isJVaultError(error)` compare class identity, and both silently
       * answer `false` for an error that crossed an entry point.
       * `test/dist-identity.test.ts` is that regression.
       *
       * So the react build does not inline the core: it keeps the import
       * of `../index.js` in its output, pointing at the sibling entry
       * that Node — and every bundler — resolves to exactly one module
       * instance. A RELATIVE path rather than the self-referencing
       * `@jvault/sdk` specifier, because `src/react/` and `dist/react/`
       * sit at the same depth: `../index.js` is then correct in the
       * source tree AND in the output tree, which keeps `tsc`, vitest and
       * every consumer's resolver on one answer — with no `paths`
       * mapping, no self-link in `node_modules`, and no dependency on a
       * resolver implementing package self-reference.
       *
       * The extension is the only thing that differs per format: the
       * package is `"type": "module"`, so tsup writes CJS as `.cjs`.
       */
      name: 'jvault:share-core-entry',
      setup(build) {
        const { format } = build.initialOptions;
        if (format !== 'esm' && format !== 'cjs') {
          throw new Error(`jvault:share-core-entry: unexpected output format ${String(format)}`);
        }
        const path = format === 'cjs' ? '../index.cjs' : CORE_ENTRY;

        build.onResolve({ filter: /^\.\.\/index\.js$/ }, (args) => {
          if (!args.importer.replaceAll('\\', '/').includes(REACT_DIR)) {
            // The core reaching its own barrel would be a cycle, and
            // externalizing it here would emit an import of the very file
            // doing the importing. Fail the build rather than ship that.
            throw new Error(
              `jvault:share-core-entry: only src/react/** may import ${CORE_ENTRY}; ` +
                `${args.importer} did`,
            );
          }
          return { path, external: true };
        });
      },
    },
  ],
});
