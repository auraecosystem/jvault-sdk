/**
 * React stays OPTIONAL.
 *
 * `react` is an optional peer dependency, which means a Node, Workers or
 * React Native consumer of `@jvault/sdk` must be able to install the
 * package with no React anywhere and have the main entry point work. One
 * stray `import { useMemo } from 'react'` in a shared module would break
 * that for everybody, and it would break it at IMPORT time — not in a
 * test, not in a type check, but in production, in whichever runtime the
 * integrator chose.
 *
 * Two assertions, in the two places the mistake can be made:
 *
 *  1. The SOURCE graph reachable from `src/index.ts` never mentions
 *     React. This one always runs, including on a fresh clone with no
 *     `dist/`, and it is the one that catches the mistake the moment it
 *     is written.
 *  2. The BUILT `dist/index.js` and `dist/index.cjs` contain no React
 *     import — the artefact that actually ships. It also checks the
 *     opposite for the react entry: `dist/react/index.js` MUST import
 *     `react` rather than bundle a copy of it, which is what keeps a
 *     host app and this package on one React instance (hooks break
 *     silently otherwise).
 *
 * `pnpm check` builds BEFORE it tests, so the `dist` half is asserting on
 * a fresh build there; it is skipped rather than failed when `pnpm test`
 * is run on its own in a tree that has never been built.
 *
 * The other half of "one package, two bundles" — that the react entry
 * IMPORTS the core instead of inlining a second copy of it, so error
 * identity survives the boundary — is `test/dist-identity.test.ts`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '..');
const DIST = resolve(SRC, '../dist');

const REACT_SPECIFIERS = ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'];

/** Comments hold example code; only real syntax counts as an import. */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function importsOf(code: string): string[] {
  const source = stripComments(code);
  const specifiers: string[] = [];
  const patterns = [
    // `import … from 'x'`, `export … from 'x'`
    /\bfrom\s*['"]([^'"]+)['"]/g,
    // `import 'x'` (side effect) and `import('x')` (dynamic)
    /\bimport\s*\(?\s*['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

/** `./foo.js` -> the `.ts` file it is written against. */
function resolveRelative(from: string, specifier: string): string | null {
  const target = resolve(dirname(from), specifier);
  for (const candidate of [target.replace(/\.js$/, '.ts'), `${target}.ts`, target]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every bare specifier reachable from an entry point, transitively. */
function reachablePackages(entry: string): { packages: Set<string>; files: string[] } {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const queue = [entry];

  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);

    for (const specifier of importsOf(readFileSync(file, 'utf8'))) {
      if (specifier.startsWith('.')) {
        const next = resolveRelative(file, specifier);
        if (next) queue.push(next);
        continue;
      }
      packages.add(specifier);
    }
  }
  return { packages, files: [...seen] };
}

describe('the source graph', () => {
  it('never reaches React from the main entry point', () => {
    const { packages, files } = reachablePackages(resolve(SRC, 'index.ts'));

    // The walk really walked: the core is dozens of modules, not one.
    expect(files.length).toBeGreaterThan(20);
    for (const specifier of REACT_SPECIFIERS) {
      expect(packages).not.toContain(specifier);
    }
    // …and it is not vacuous: the one dependency the core DOES have is here.
    expect(packages).toContain('@ton/core');
  });

  it('reaches React only from the react entry point', () => {
    const { packages } = reachablePackages(resolve(SRC, 'react/index.ts'));
    expect(packages).toContain('react');
    // `react-dom` is a host concern. Importing it here would drag a
    // renderer into a library that only ever produces hooks.
    expect(packages).not.toContain('react-dom');
    expect(packages).not.toContain('react-dom/client');
  });

  it('keeps every src/react module out of the core', () => {
    const { files } = reachablePackages(resolve(SRC, 'index.ts'));
    expect(files.filter((file) => file.includes('/react/'))).toEqual([]);

    // Guard against the inverse mistake: a hook file that nothing in
    // `react/index.ts` exports would be dead weight in `dist/`.
    const { files: reactFiles } = reachablePackages(resolve(SRC, 'react/index.ts'));
    const shipped = new Set(reactFiles);
    const orphans = readdirSync(resolve(SRC, 'react'))
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => resolve(SRC, 'react', name))
      .filter((file) => !shipped.has(file));
    expect(orphans).toEqual([]);
  });
});

const built = existsSync(resolve(DIST, 'index.js'));

describe('the built bundle', () => {
  it.runIf(built)('ships no React import in the core, ESM or CJS', () => {
    for (const artefact of ['index.js', 'index.cjs']) {
      const code = readFileSync(resolve(DIST, artefact), 'utf8');
      for (const specifier of importsOf(code)) {
        expect(REACT_SPECIFIERS).not.toContain(specifier);
      }
    }
  });

  it.runIf(built)('externalizes React in the react entry instead of bundling it', () => {
    const code = readFileSync(resolve(DIST, 'react/index.js'), 'utf8');
    expect(importsOf(code)).toContain('react');
    // A bundled copy would mean two React instances and hooks that throw
    // "invalid hook call" in the host app.
    expect(code).not.toContain('__SECRET_INTERNALS');
  });
});
