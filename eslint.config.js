import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Globals that only exist in a browser. Referencing any of them outside
 * `src/react/**` silently makes the SDK non-isomorphic: it would still
 * build, still typecheck, and then throw at import time under Node,
 * Cloudflare Workers or React Native. This ban is the only thing that
 * keeps the core runnable everywhere — it is a correctness rule, not a
 * style rule.
 */
const browserOnlyGlobals = [
  'window',
  'document',
  'localStorage',
  'sessionStorage',
].map((name) => ({
  name,
  message: `\`${name}\` is browser-only — the SDK core must run under Node, Workers and React Native too. Move browser access into src/react/ or take it as an injected dependency.`,
}));

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      'no-restricted-globals': ['error', ...browserOnlyGlobals],
    },
  },
  {
    // The React entry is browser-scoped by definition.
    files: ['src/react/**/*.{ts,tsx}'],
    rules: { 'no-restricted-globals': 'off' },
  },
  {
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
