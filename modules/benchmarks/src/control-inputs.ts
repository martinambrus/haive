import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { pathSchema } from './contracts.js';

const record = z.record(z.string(), z.unknown());
const imageSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** A pack-supplied control name becomes one directory under the scratch root, so it is a single plain
 * segment: no separator, no dot segment, no leading punctuation. */
const CONTROL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MUTATION_REF = /^(?:ideals|tests)(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)+$/;
export function assertControlName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !CONTROL_NAME.test(name)) throw new Error('Unsafe control name');
}
/** The one way the control helper turns a pack-supplied name into a directory: validated, then
 * confirmed to stay beneath the scratch root. */
export function scratchDir(scratch: string, name: unknown): string {
  assertControlName(name);
  const root = resolve(scratch);
  const dir = resolve(join(root, name));
  if (!dir.startsWith(root + sep)) throw new Error('Unsafe control name');
  return dir;
}
/** Case, suite and partial references are checked against each other before any write. */
function validateControlPlan(tests: Record<string, unknown>): void {
  const controls = record.parse(tests.controls ?? {});
  const cases = controls.cases === undefined ? undefined : record.parse(controls.cases);
  const suites = controls.suites === undefined ? undefined : record.parse(controls.suites);
  for (const name of Object.keys(cases ?? {})) assertControlName(name);
  for (const name of Object.keys(suites ?? {})) assertControlName(name);
  for (const def of Object.values(cases ?? {})) {
    const { mutation } = z
      .object({ base: z.enum(['initial', 'review']), mutation: z.string().optional() })
      .parse(def);
    if (mutation !== undefined && !MUTATION_REF.test(mutation))
      throw new Error('Unsafe mutation reference');
  }
  for (const partial of z.array(record).parse(controls.partials ?? [])) {
    assertControlName(partial.id);
    assertControlName(partial.case);
    assertControlName(partial.suite);
    if (cases && !Object.hasOwn(cases, partial.case)) throw new Error('Unknown partial case');
    if (suites && !Object.hasOwn(suites, partial.suite)) throw new Error('Unknown partial suite');
  }
  for (const [caseId, bySuite] of Object.entries(record.parse(controls.behavior ?? {}))) {
    assertControlName(caseId);
    if (cases && !Object.hasOwn(cases, caseId)) throw new Error('Unknown behavior case');
    for (const suite of Object.keys(record.parse(bySuite))) {
      assertControlName(suite);
      if (suites && !Object.hasOwn(suites, suite)) throw new Error('Unknown behavior suite');
    }
  }
}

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
  validateControlPlan(tests);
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
