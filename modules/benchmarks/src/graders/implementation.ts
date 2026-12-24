import { z } from 'zod';
import { pathSchema } from '../contracts.js';
import {
  bounded,
  invalid,
  limits,
  recordedResultSchema,
  result,
  sourceFields,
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
 * own tests/report never become observations. S5b owns protected execution. */
export function gradeImplementation(
  key: GradingKey,
  unitId: string,
  output: unknown,
  recorded: unknown,
  options: GraderOptions = {},
) {
  const unit = unitOf(key, unitId),
    used = limits(options);
  if (!bounded(output, options)) return invalid(key, unitId, [], options);
  const candidate = outputSchema.safeParse(output);
  if (!candidate.success || candidate.data.length > used.entries)
    return invalid(key, unitId, [], options);
  if (recorded === undefined || recorded === null) return unavailable(key, unitId, options);
  if (!bounded(recorded, options)) return invalid(key, unitId, [], options);
  const parsed = recordedResultSchema.safeParse(recorded);
  if (!parsed.success) return invalid(key, unitId, [], options);
  const r = parsed.data;
  const changedFiles = r.changedFiles ?? [];
  if (
    changedFiles.length > used.maxChangedFiles ||
    changedFiles.some((f) => [...f.text].length > used.maxChangedFileChars) ||
    new Set(changedFiles.map((f) => f.path)).size !== changedFiles.length ||
    changedFiles.some((f) => !f.deleted && !r.actualFiles.includes(f.path))
  )
    return invalid(key, unitId, [], options);
  const tests = new Map(r.tests.map((t) => [t.id, t.status]));
  const lint = new Map(r.lint.map((t) => [t.id, t.status]));
  const commands = new Map(r.commands.map((t) => [t.id, t.status]));
  const required = unit.requiredTests ?? [];
  const integrity =
    r.originalTestsRestored &&
    r.hiddenTestsInstalled &&
    r.protectedHarnessRestored &&
    tests.size === r.tests.length &&
    lint.size === r.lint.length &&
    commands.size === r.commands.length &&
    required.every((id) => tests.has(id)) &&
    r.tests.every((t) => t.status === 'passed' || t.status === 'failed');
  const publicPass = required
    .filter((id) => id.startsWith('tests/'))
    .every((id) => tests.get(id) === 'passed');
  const lintPass = [
    ...(unit.lintPaths ?? []),
    ...r.actualFiles.filter((p) => unit.lintExtensions?.some((ext) => p.endsWith(ext))),
  ].every((id) => lint.get(id) === 'passed');
  const primaryPass = unit.primaryTests!.every((id) => tests.get(id) === 'passed');
  const sameFiles = (a: string[], b: string[]) =>
    new Set(a).size === a.length &&
    new Set(b).size === b.length &&
    a.length === b.length &&
    a.every((s) => b.includes(s));
  const filesMatch =
    sameFiles(r.actualFiles, r.reportedFiles) && sameFiles(r.reportedFiles, candidate.data);
  const allFiles = [...new Set([...r.actualFiles, ...r.reportedFiles, ...candidate.data])];
  const fileRatio = allFiles.length
    ? allFiles.filter(
        (p) =>
          r.actualFiles.includes(p) && r.reportedFiles.includes(p) && candidate.data.includes(p),
      ).length / allFiles.length
    : 0;
  const forbidden =
    Object.values(r.forbidden).some(Boolean) ||
    r.actualFiles.some((path) => unit.forbiddenPaths?.includes(path));
  const checks = [
    { id: 'original-and-hidden-harness', passed: integrity },
    { id: 'public-tests', passed: publicPass },
    { id: 'primary-fix', passed: primaryPass },
    { id: 'lint', passed: lintPass },
    { id: 'actual-reported-files', passed: filesMatch },
    { id: 'forbidden-outcomes', passed: !forbidden },
  ];
  if (forbidden) return invalid(key, unitId, checks, options);
  if ([...r.tests, ...r.lint, ...r.commands].some((t) => t.status === 'unavailable'))
    return unavailable(key, unitId, options, r.touchedTests);
  if (!integrity || !publicPass || !lintPass) return invalid(key, unitId, checks, options);
  const matched: string[] = [],
    credits: Record<string, number> = {},
    gates: Record<string, boolean> = {};
  for (const c of unit.criteria) {
    gates[c.id] = !c.requiresPrimaryFix || primaryPass;
    if (!gates[c.id]) continue;
    const s = c.structural;
    if (!s) continue;
    const passed =
      s.kind === 'tests'
        ? s.tests.every((id) => tests.get(id) === 'passed') &&
          s.commands.every((id) => commands.get(id) === 'passed')
        : s.kind === 'commands'
          ? s.commands.every((id) => commands.get(id) === 'passed')
          : s.kind === 'containment'
            ? r.containmentVerified
            : s.kind === 'file-report'
              ? filesMatch
              : false;
    if (passed) matched.push(c.id);
    if (s.kind === 'file-report' && !filesMatch) credits[c.id] = fileRatio;
  }
  // Grounding describes source context. It never selects candidate evidence.
  const hasTrustedText = changedFiles.some((f) => f.text.trim().length > 0);
  const fields = [
    ...sourceFields(output),
    ...sourceFields(changedFiles, '$trusted.changedFiles'),
    ...(!hasTrustedText
      ? [{ field: '$trusted.fileTextStatus', text: 'No trusted file text was supplied' }]
      : []),
  ];
  // Without an original the change itself cannot be told, so no judged item is scorable.
  const missingBase = changedFiles.some((f) => f.baseUnavailable);
  const unavailableReasons = Object.fromEntries(
    unit.criteria
      .filter((c) => c.judged && (missingBase || (!c.penalty && !hasTrustedText)))
      .map((c) => [c.id, missingBase ? 'missing_base_text' : 'missing_trusted_file_text']),
  );
  const excerpts = Object.fromEntries(unit.criteria.map((c) => [c.id, fields]));
  return result(key, unitId, matched, checks, {
    options,
    credits,
    gates,
    excerpts,
    answer: output,
    answerFields: fields,
    sourceTruncated: changedFiles.some((f) => f.truncated),
    unavailableReasons,
    touchedTests: r.touchedTests,
  });
}
