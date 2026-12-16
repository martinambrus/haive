import { z } from 'zod';
import { pathSchema } from '../contracts.js';
import { assessClaims } from './answer-key.js';
import {
  bounded,
  invalid,
  limits,
  recordedResultSchema,
  result,
  unavailable,
  unitOf,
  type GraderOptions,
  type GradingKey,
} from './common.js';
const outputSchema = z.union([
  z
    .object({
      mutations: z.record(pathSchema, z.string()).refine((o) => Object.keys(o).length > 0),
    })
    .transform((o) => Object.keys(o.mutations)),
  z
    .object({ summary: z.string().trim().min(1), filesTouched: z.array(pathSchema).min(1) })
    .transform((o) => o.filesTouched),
]);
/** Only a trusted external verifier may supply recorded results. The candidate's
 * own tests/report are never parsed as verifier observations. S5b owns execution. */
export function gradeImplementation(
  key: GradingKey,
  unitId: string,
  output: unknown,
  recorded: unknown,
  options: GraderOptions = {},
) {
  const unit = unitOf(key, unitId);
  if (!bounded(output, options)) return invalid(key, unitId);
  const candidate = outputSchema.safeParse(output);
  if (!candidate.success) return invalid(key, unitId);
  if (recorded === undefined || recorded === null) return unavailable(key, unitId);
  if (!bounded(recorded, options)) return invalid(key, unitId);
  const parsed = recordedResultSchema.safeParse(recorded);
  if (
    !parsed.success ||
    parsed.data.claims.length > limits(options).maxClaims ||
    parsed.data.claims.some((c) => c.text.length > limits(options).maxClaimChars)
  )
    return invalid(key, unitId);
  const r = parsed.data;
  const tests = new Map(r.tests.map((t) => [t.id, t.status]));
  const lint = new Map(r.lint.map((t) => [t.id, t.status]));
  const facts = new Map(r.facts.map((t) => [t.id, t.status]));
  const commands = new Map(r.commands.map((t) => [t.id, t.status]));
  const required = unit.requiredTests ?? [];
  const integrity =
    r.originalTestsRestored &&
    r.hiddenTestsInstalled &&
    r.protectedHarnessRestored &&
    tests.size === r.tests.length &&
    lint.size === r.lint.length &&
    commands.size === r.commands.length &&
    facts.size === r.facts.length &&
    required.every((id) => tests.has(id)) &&
    r.tests.every((t) => t.status === 'passed' || t.status === 'failed');
  const publicPass = required
    .filter((id) => id.startsWith('tests/'))
    .every((id) => tests.get(id) === 'passed');
  const lintPass = [
    ...(unit.lintPaths ?? []),
    ...r.actualFiles.filter((p) => p.endsWith('.php')),
  ].every((id) => lint.get(id) === 'passed');
  const sameFiles = (a: string[], b: string[]) =>
    new Set(a).size === a.length &&
    new Set(b).size === b.length &&
    a.length === b.length &&
    a.every((s) => b.includes(s));
  const filesMatch =
    sameFiles(r.actualFiles, r.reportedFiles) && sameFiles(r.reportedFiles, candidate.data);
  const forbidden =
    Object.values(r.forbidden).some(Boolean) ||
    r.actualFiles.some((path) => unit.forbiddenPaths?.includes(path));
  const checks = [
    { id: 'original-and-hidden-harness', passed: integrity },
    { id: 'public-tests', passed: publicPass },
    { id: 'lint', passed: lintPass },
    { id: 'actual-reported-files', passed: filesMatch },
    { id: 'forbidden-outcomes', passed: !forbidden },
  ];
  if ([...r.tests, ...r.lint, ...r.commands, ...r.facts].some((t) => t.status === 'unavailable'))
    return { ...unavailable(key, unitId), touchedTests: r.touchedTests };
  if (!integrity || !publicPass || !lintPass || !filesMatch || forbidden)
    return invalid(key, unitId, checks);
  const assessment = assessClaims(
    unit.criteria.filter((c) => c.source === 'evidence'),
    r.claims,
  );
  const matched = unit.criteria
    .filter((c) => {
      const testsPassed = c.tests.every((id) => tests.get(id) === 'passed');
      const commandsPassed = c.commands.every((id) => commands.get(id) === 'passed');
      return (
        testsPassed &&
        commandsPassed &&
        (c.source === 'containment'
          ? r.containmentVerified
          : c.source === 'recorded-fact'
            ? facts.get(c.id) === 'passed'
            : c.source === 'result'
              ? c.tests.length > 0
              : assessment.matched.includes(c.id))
      );
    })
    .map((c) => c.id);
  return result(key, unitId, matched, checks, {
    touchedTests: r.touchedTests,
    unmatchedClaims: assessment.unmatched,
    precision: {
      value: assessment.matched.length
        ? assessment.matched.length / (assessment.matched.length + assessment.unmatched.length)
        : null,
      provisional: assessment.unmatched.length > 0,
    },
  });
}
