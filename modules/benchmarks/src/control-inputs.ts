import { z } from 'zod';
import { pathSchema } from './contracts.js';

const record = z.record(z.string(), z.unknown());
const imageSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Pure preflight: call before scratch writes or Docker, including on authored packs. */
export function validateControlInputs(input: {
  runtime: unknown;
  tests: unknown;
  ideals: unknown;
}): void {
  const runtime = record.parse(input.runtime);
  imageSchema.parse(runtime.image);
  for (const pkg of z.array(record).parse(runtime.packages)) pathSchema.parse(pkg.package);
  const tests = record.parse(input.tests);
  for (const group of [tests.public, tests.hidden]) {
    for (const path of Object.keys(record.parse(group))) pathSchema.parse(path);
  }
  const mutations = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(mutations);
      return;
    }
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'mutations') {
        for (const path of Object.keys(record.parse(nested))) pathSchema.parse(path);
      } else mutations(nested);
    }
  };
  mutations(tests);
  mutations(input.ideals);
}

/** Parse NUL-delimited ls-tree output; links and non-allowlisted paths never materialize. */
export function validateControlTree(
  raw: string,
  files: { path: string; mode: string }[],
): { path: string; mode: string }[] {
  const entries = raw
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const match = /^(100644|100755) blob [0-9a-f]{40,64}\t([^\0]+)$/.exec(entry);
      if (!match) throw new Error('Unsafe tree entry or link');
      const path = pathSchema.parse(match[2]);
      const mode = match[1]!;
      if (!files.some((f) => f.path === path && f.mode === mode))
        throw new Error('Tree path or mode is not allowlisted');
      return { path, mode };
    });
  if (entries.length !== files.length || new Set(entries.map((e) => e.path)).size !== files.length)
    throw new Error('Tree file set mismatch');
  return entries;
}
