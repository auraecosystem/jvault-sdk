/**
 * ONE SDK, whichever entry point you import it from.
 *
 * `@jvault/sdk` and `@jvault/sdk/react` are two published bundles. If the
 * react bundle inlines its own copy of the core instead of importing it,
 * everything still builds, every unit test still passes — and every
 * documented error-handling recipe silently stops working in production:
 *
 *   import { WalletError } from '@jvault/sdk';
 *   const { error } = useSend(ui);
 *   if (error instanceof WalletError) …   // false, forever
 *
 * because the class the hook threw came from the react bundle's private
 * copy of the taxonomy. `isJVaultError()` is `value instanceof
 * JVaultError` (src/core/errors.ts), so the escape hatch fails with it,
 * and the react entry then treats the core's own errors as foreign and
 * re-wraps them, destroying the class and every typed field on it.
 *
 * Nothing in the source can catch this: in source, both entries import
 * `../core/errors.js` and share it. Only the BUILT artefacts can, so this
 * file loads `dist/` and asserts identity across the entry-point
 * boundary, in both module formats.
 *
 * Each format runs in its OWN Node process, deliberately: the assertion
 * is about what Node's resolver does with the shipped files, and running
 * it inside vitest would measure Vite's module graph instead.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');

const ARTEFACTS = {
  esm: { core: resolve(DIST, 'index.js'), react: resolve(DIST, 'react/index.js') },
  cjs: { core: resolve(DIST, 'index.cjs'), react: resolve(DIST, 'react/index.cjs') },
} as const;

const built = Object.values(ARTEFACTS).every(
  ({ core, react }) => existsSync(core) && existsSync(react),
);

/**
 * The assertions, as source that runs in a child process.
 *
 * `JVaultProvider(props)` is the probe because it is the one place the
 * react entry throws WITHOUT a renderer: the `client` guard runs before
 * `createElement`, so a plain call reaches it. Whichever `ValidationError`
 * it constructs is the one that entry point has access to.
 */
function assertions(load: (which: 'core' | 'react') => string): string {
  return `
    const assert = require('node:assert').strict;
    const run = async () => {
      const core = ${load('core')};
      const react = ${load('react')};

      let thrown;
      try {
        react.JVaultProvider({ client: null });
      } catch (error) {
        thrown = error;
      }

      assert.ok(thrown, '<JVaultProvider client={null}> did not throw — probe is broken');
      assert.equal(thrown.code, 'VALIDATION', 'probe threw something unexpected: ' + thrown);

      assert.ok(
        thrown instanceof core.JVaultError,
        'an error from the react entry is not an instance of the core entry\\'s JVaultError: ' +
          'the two bundles carry separate copies of the taxonomy',
      );
      assert.ok(
        thrown instanceof core.ValidationError,
        'instanceof ValidationError is false across the entry-point boundary',
      );
      assert.ok(
        core.isJVaultError(thrown),
        'isJVaultError() rejects an error raised through the react entry',
      );
    };
    run().then(() => { console.log('ok'); }, (error) => {
      console.error(error && error.message ? error.message : error);
      process.exit(1);
    });
  `;
}

/** A path, as a string literal the generated source can carry. */
function json(value: string): string {
  return JSON.stringify(value);
}

/** Runs `source` in a fresh Node process; returns its stdout, or throws with its stderr. */
function node(source: string, esm: boolean): string {
  try {
    return execFileSync(
      process.execPath,
      esm ? ['--input-type=module', '-e', source] : ['-e', source],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    const failure = error as { stderr?: string; stdout?: string; message?: string };
    throw new Error(failure.stderr?.trim() ?? failure.stdout?.trim() ?? String(failure.message));
  }
}

describe.runIf(built)('the published bundles share one SDK', () => {
  it('keeps one error taxonomy across both entry points, in ESM', () => {
    // `createRequire` because the assertions are written once, for both
    // formats, and `require` is the only loader available in a `-e`
    // module script. The ARTEFACTS themselves are loaded as real ESM.
    const source =
      `const { createRequire } = await import('node:module');\n` +
      `const require = createRequire(${json(pathToFileURL(DIST).href)});\n` +
      assertions((which) => `await import(${json(pathToFileURL(ARTEFACTS.esm[which]).href)})`);
    expect(node(source, true).trim()).toBe('ok');
  });

  it('keeps one error taxonomy across both entry points, in CJS', () => {
    const source = assertions((which) => `require(${json(ARTEFACTS.cjs[which])})`);
    expect(node(source, false).trim()).toBe('ok');
  });

  it('imports the core entry from the react bundle rather than inlining it', () => {
    // The mechanism behind the two assertions above, checked directly so
    // a regression names its own cause. `setPrototypeOf(this,
    // new.target.prototype)` appears exactly once per copy of the error
    // base class, which makes it the fingerprint of an inlined duplicate.
    const esm = readFileSync(ARTEFACTS.esm.react, 'utf8');
    const cjs = readFileSync(ARTEFACTS.cjs.react, 'utf8');

    expect(esm).toMatch(/from\s*["']\.\.\/index\.js["']/);
    expect(cjs).toMatch(/require\(["']\.\.\/index\.cjs["']\)/);

    for (const code of [esm, cjs]) {
      expect(code).not.toContain('new.target.prototype');
    }
  });

  it('inlines no core module into the react bundle beyond the allowed one', () => {
    // The assertion above catches a duplicated error taxonomy. This one
    // catches the NEXT instance of the same mistake — a hook reaching for
    // `../client/jvault.js` or `../tonconnect/sender.js` and quietly
    // getting a second copy of a class nobody thought to test for.
    //
    // esbuild labels each inlined module with its source path, so the
    // bundle lists what it swallowed.
    const allowed = (module: string): boolean =>
      module.startsWith('src/react/') ||
      // A two-line predicate with no identity of any kind, and the public
      // barrel does not export it. See src/react/use-async.ts.
      module === 'src/providers/clock.ts';

    for (const artefact of [ARTEFACTS.esm.react, ARTEFACTS.cjs.react]) {
      const inlined = [...readFileSync(artefact, 'utf8').matchAll(/^\/\/ (src\/.+\.tsx?)$/gm)].map(
        (match) => match[1] as string,
      );
      // Sanity: if esbuild ever stops labelling modules, this fails first
      // and says why, rather than the allowlist silently passing empty.
      expect(inlined).toContain('src/react/context.ts');
      expect([...new Set(inlined)].filter((module) => !allowed(module))).toEqual([]);
    }
  });
});
