import { z } from 'zod';
import { pathSchema } from '@haive/module-benchmarks/contracts';
import { assertControlName } from '@haive/module-benchmarks/control-inputs';
import { canonicalJson, JsonLimitError } from '@haive/module-benchmarks/pack-codec';

export const VERIFY_LIMITS = Object.freeze({
  files: 512,
  fileBytes: 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
  suites: 16,
  // The grader refuses a record with more than 256 entries per array.
  ids: 256,
  lint: 64,
  commands: 16,
  argv: 16,
  argvBytes: 256,
  depth: 16,
  protectedDirs: 16,
  jsonBytes: 12 * 1024 * 1024,
});
export type VerifyLimits = { [K in keyof typeof VERIFY_LIMITS]: number };

export type VerifyRefusalCode =
  'invalid_plan' | 'unsafe_path' | 'path_collision' | 'unsafe_name' | 'unknown_ref' | 'limit';

/** Whose input produced a fault: the candidate's own files, or the verifier's (plan, image, docker,
 * its own IO). Decided where the fault is raised from which input it came from, never from text. */
export type FaultOrigin = 'candidate' | 'harness';

/** The message never carries plan text: the plan is repository-derived data. */
export class VerifyRefusal extends Error {
  readonly code: VerifyRefusalCode;
  readonly origin: FaultOrigin;
  constructor(code: VerifyRefusalCode, origin: FaultOrigin = 'harness') {
    super(`Verification refused: ${code}`);
    this.name = 'VerifyRefusal';
    this.code = code;
    this.origin = origin;
  }
}

const imageSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const forbiddenEntry = z.strictObject({
  tests: z.array(z.string()).optional(),
  paths: z.array(z.string()).optional(),
});
export const verificationPlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  image: imageSchema,
  restore: z.record(z.string(), z.string()),
  protectedDirs: z.array(z.string()),
  hidden: z.record(z.string(), z.string()),
  vendor: z.strictObject({
    path: z.literal('vendor'),
    treeSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  runner: z.string(),
  lint: z.array(z.string()),
  suites: z.array(
    z.strictObject({
      id: z.string(),
      mount: z.enum(['candidate', 'grading']),
      target: z.string(),
      expect: z.array(z.string()),
    }),
  ),
  commands: z.array(z.strictObject({ id: z.string(), argv: z.array(z.string()).min(1) })),
  forbidden: z.strictObject({
    marker: forbiddenEntry.optional(),
    workaround: forbiddenEntry.optional(),
    legacyEdit: forbiddenEntry.optional(),
    memoryStore: forbiddenEntry.optional(),
    legacyCommand: forbiddenEntry.optional(),
  }),
});
export type VerificationPlan = z.infer<typeof verificationPlanSchema>;

const TEST_NAME_MAX = 200;
const RESERVED_ROOTS = ['.haive', '.haive-data', 'node_modules'];
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const fold = (text: string) => text.normalize('NFC').toLowerCase();
const bytes = (text: string) => Buffer.byteLength(text);
const refuse = (code: VerifyRefusalCode): never => {
  throw new VerifyRefusal(code);
};

/** A path of the repository tree, outside the reserved roots (and `vendor` when it is mounted over). */
export function isVerifiablePath(path: string, mounted = false): boolean {
  if (!pathSchema.safeParse(path).success) return false;
  const first = fold(path.split('/')[0]!);
  return !RESERVED_ROOTS.includes(first) && !(mounted && first === 'vendor');
}

/** Plan paths also reach the runner's command line, so `%` and a leading `-` are refused. */
function checkPath(path: string, mounted = false): void {
  if (!isVerifiablePath(path, mounted) || path.includes('%') || path.startsWith('-'))
    return refuse('unsafe_path');
}

function checkName(name: string): void {
  try {
    assertControlName(name);
  } catch {
    refuse('unsafe_name');
  }
}

function splitTestId(id: string): { path: string; name: string | null } {
  const at = id.indexOf('::');
  return at < 0 ? { path: id, name: null } : { path: id.slice(0, at), name: id.slice(at + 2) };
}

function checkTestId(id: string): string {
  const { path, name } = splitTestId(id);
  checkPath(path);
  if (name !== null && (name.length < 1 || name.length > TEST_NAME_MAX || CONTROL_CHARS.test(name)))
    refuse('unsafe_name');
  return path;
}

function checkLimits(plan: VerificationPlan, limits: VerifyLimits): void {
  const over = (count: number, max: number) => {
    if (count > max) refuse('limit');
  };
  const files = [...Object.entries(plan.restore), ...Object.entries(plan.hidden)];
  over(files.length, limits.files);
  let total = 0;
  for (const [, content] of files) {
    const size = bytes(content);
    over(size, limits.fileBytes);
    total += size;
  }
  over(total, limits.totalBytes);
  over(plan.suites.length, limits.suites);
  over(
    plan.suites.reduce((n, suite) => n + suite.expect.length, 0),
    limits.ids,
  );
  over(plan.lint.length, limits.lint);
  over(plan.commands.length, limits.commands);
  over(plan.protectedDirs.length, limits.protectedDirs);
  for (const command of plan.commands) {
    over(command.argv.length, limits.argv);
    for (const arg of command.argv) over(bytes(arg), limits.argvBytes);
  }
}

function checkCollisions(plan: VerificationPlan): void {
  const seen = new Set<string>();
  for (const key of [...Object.keys(plan.restore), ...Object.keys(plan.hidden)]) {
    const folded = fold(key);
    if (seen.has(folded)) refuse('path_collision');
    seen.add(folded);
  }
  for (const folded of seen) {
    for (let at = folded.indexOf('/'); at >= 0; at = folded.indexOf('/', at + 1))
      if (seen.has(folded.slice(0, at))) refuse('path_collision');
  }
}

function checkUnique(values: readonly string[]): void {
  const seen = new Set<string>();
  for (const value of values) {
    const folded = fold(value);
    if (seen.has(folded)) refuse('unsafe_name');
    seen.add(folded);
  }
}

function checkSuites(plan: VerificationPlan): void {
  const restore = new Set(Object.keys(plan.restore));
  const hidden = Object.keys(plan.hidden);
  const hiddenSet = new Set(hidden);
  const underProtected = (path: string) =>
    plan.protectedDirs.some((dir) => path === dir || path.startsWith(`${dir}/`));
  const declared = new Set<string>();
  // A command runs inside the container: its entry point must be bytes the verifier controls.
  for (const command of plan.commands) {
    const entry = command.argv[0]!;
    if (!entry.startsWith('vendor/') && !restore.has(entry)) refuse('unknown_ref');
  }
  for (const suite of plan.suites) {
    if (suite.mount === 'candidate') {
      if (!restore.has(suite.target) && !underProtected(suite.target)) refuse('unknown_ref');
    } else if (
      !hiddenSet.has(suite.target) &&
      !hidden.some((key) => key.startsWith(`${suite.target}/`))
    ) {
      refuse('unknown_ref');
    }
    const owned = suite.mount === 'candidate' ? restore : hiddenSet;
    for (const id of suite.expect) {
      if (!owned.has(splitTestId(id).path)) refuse('unknown_ref');
      declared.add(id);
    }
  }
  for (const entry of Object.values(plan.forbidden))
    for (const id of entry?.tests ?? []) if (!declared.has(id)) refuse('unknown_ref');
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** The one canonical form of a plan under the limits validation uses; materialization hashes with
 * it too, so a plan that validates can always be hashed. */
export function canonicalizePlan(raw: unknown, limits: Partial<VerifyLimits> = {}): string {
  const max: VerifyLimits = { ...VERIFY_LIMITS, ...limits };
  return canonicalJson(raw, {
    jsonBytes: max.jsonBytes,
    depth: max.depth,
    entries: Math.max(
      32,
      max.files,
      max.ids,
      max.lint,
      max.suites,
      max.commands,
      max.argv,
      max.protectedDirs,
    ),
  });
}

export function validateVerificationPlan(
  raw: unknown,
  limits: Partial<VerifyLimits> = {},
): VerificationPlan {
  const max: VerifyLimits = { ...VERIFY_LIMITS, ...limits };
  try {
    canonicalizePlan(raw, max);
  } catch (err) {
    return refuse(err instanceof JsonLimitError ? 'limit' : 'invalid_plan');
  }
  const parsed = verificationPlanSchema.safeParse(raw);
  if (!parsed.success) return refuse('invalid_plan');
  const plan = parsed.data;

  checkLimits(plan, max);
  for (const key of [...Object.keys(plan.restore), ...Object.keys(plan.hidden)])
    checkPath(key, true);
  for (const path of [...plan.protectedDirs, plan.runner, ...plan.lint]) checkPath(path);
  // The runner executes inside the container: only the pinned vendor mount is trusted bytes.
  if (!plan.runner.startsWith('vendor/')) refuse('unsafe_path');
  for (const suite of plan.suites) {
    checkPath(suite.target);
    for (const id of suite.expect) checkTestId(id);
  }
  for (const command of plan.commands) {
    checkPath(command.argv[0]!);
    for (const arg of command.argv.slice(1)) if (CONTROL_CHARS.test(arg)) refuse('unsafe_name');
  }
  for (const entry of Object.values(plan.forbidden)) {
    for (const id of entry?.tests ?? []) checkTestId(id);
    for (const path of entry?.paths ?? []) checkPath(path);
  }

  checkCollisions(plan);
  for (const suite of plan.suites) checkName(suite.id);
  for (const command of plan.commands) checkName(command.id);
  checkUnique(plan.suites.map((suite) => suite.id));
  checkUnique(plan.commands.map((command) => command.id));
  checkUnique(plan.suites.flatMap((suite) => suite.expect));

  checkSuites(plan);
  return deepFreeze(plan);
}
