import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const src = path.dirname(fileURLToPath(import.meta.url));

// tsc with Bundler resolution emits import specifiers as written. A module's
// check-package imports every export of the built package under plain Node ESM, which
// neither adds an extension nor reads a directory, so each package specifier a shipped
// file imports must name a file Node can load: `next/link.js`, not `next/link`.
it('every package a shipped source imports resolves to a file under plain Node ESM', () => {
  const shipped = (readdirSync(src, { recursive: true }) as string[]).filter(
    (f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f),
  );
  // Static, side-effect and dynamic imports and re-exports; tsc erases `import type` and
  // `export type`, so those are skipped.
  const specifier =
    /(?:^|[^\w.])(?:import(?!\s+type\b)[^'"`;]*?\bfrom|export(?!\s+type\b)[^'"`;]*?\bfrom|import\s*\(?)\s*['"]([^.'"][^'"]*)['"]/gm;
  const specifiers = [
    ...new Set(
      shipped.flatMap((file) =>
        [...readFileSync(path.join(src, file), 'utf8').matchAll(specifier)].map(
          (match) => match[1]!,
        ),
      ),
    ),
  ].sort();
  const script = [
    "import { statSync } from 'node:fs';",
    "import { fileURLToPath } from 'node:url';",
    'const unresolved = JSON.parse(process.argv[1]).filter((specifier) => {',
    '  const url = import.meta.resolve(specifier);',
    "  if (!url.startsWith('file:')) return false;",
    '  return !statSync(fileURLToPath(url), { throwIfNoEntry: false })?.isFile();',
    '});',
    'console.log(JSON.stringify(unresolved));',
  ].join('\n');
  const run = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, JSON.stringify(specifiers)],
    { cwd: path.dirname(src), encoding: 'utf8' },
  );
  expect(run.stderr).toBe('');
  expect(JSON.parse(run.stdout)).toEqual([]);
  // The scan found the imports this guards, so an empty list above is not vacuous.
  expect(specifiers).toEqual(expect.arrayContaining(['clsx', 'next/link.js', 'react']));
});
