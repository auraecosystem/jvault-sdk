// Marks dist/cjs-types as CommonJS.
//
// Node and TypeScript decide a .d.ts file's module format from the
// nearest package.json `type`. Ours says "module", so the declarations
// the `require` condition points at must live under a folder that says
// otherwise — see tsconfig.build.cjs.json for the full reasoning.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const target = join(import.meta.dirname, '..', 'dist', 'cjs-types', 'package.json');
await writeFile(target, `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`);
