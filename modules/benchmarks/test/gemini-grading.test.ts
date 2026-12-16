import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Pack } from '../src/contracts.js';
import { readPackDirectory } from '../src/pack-codec.js';
import {
  checkPackGraderReadiness,
  gradeCandidate,
  readGradingKey,
  type GradingKey,
  type RecordedResult,
} from '../src/graders/index.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '../../..');
const customPackEnv = process.env.BENCHMARK_GEMINI_PACK;
const packPath = customPackEnv
  ? resolve(customPackEnv)
  : resolve(repoRoot, 'benchmarks/packs/php-reference-gemini-v1');

const MULTI_ASSERTION_CONJUNCTION =
  /\b(?:and|or|while|whereas|although|though|because|since|instead of|rather than|but|however|so that)\b/i;

function stripCodeSpans(fact: string): string {
  return fact.replace(/`[^`]*`/g, 'CODE');
}

describe('Gemini-authored pack grading readiness and fact hygiene', () => {
  let pack: Pack;
  let key: GradingKey;

  beforeAll(async () => {
    pack = await readPackDirectory(dirname(packPath), basename(packPath));
    key = readGradingKey(pack);
  });

  it('passes grader readiness with ideal=100, empty=0, and 0 < hardestTwo < 100 on every unit', () => {
    const readiness = checkPackGraderReadiness(pack);
    expect(readiness.graderReady, JSON.stringify(readiness.units, null, 2)).toBe(true);
    expect(readiness.runnable).toBe(false);
    expect(readiness.units).toHaveLength(7);

    for (const unit of readiness.units) {
      expect(unit.ready, unit.unitId).toBe(true);
      expect(unit.ideal, unit.unitId).toBe(100);
      expect(unit.empty, unit.unitId).toBe(0);
      expect(unit.hardestTwo, unit.unitId).not.toBeNull();
      expect(unit.hardestTwo!, unit.unitId).toBeGreaterThan(0);
      expect(unit.hardestTwo!, unit.unitId).toBeLessThan(100);
      expect(unit.omitted, unit.unitId).toHaveLength(2);
      expect(unit.idealEvidenceValid, unit.unitId).toBe(true);
      expect(unit.hardEvidenceValid, unit.unitId).toBe(true);
    }
  });

  it('lets a minimal correct answer reach the judge for every structural gate kind gating a judged fact', () => {
    const exercisedGateKinds = new Set<string>();

    for (const [unitId, unit] of Object.entries(key.units)) {
      for (const criterion of unit.criteria) {
        if (!criterion.judged || criterion.penalty) continue;
        const gate = criterion.structural;

        if (gate?.kind === 'anchors') {
          exercisedGateKinds.add('anchors');
          const minimal = {
            recommended: unit.route,
            confidence: 'high',
            rationale: criterion.judged.fact,
          };
          const grade = gradeCandidate(key, unitId, minimal);
          expect(
            grade.judgeItems.some((item) => item.criterionId === criterion.id),
            `${unitId}/${criterion.id} minimal rationale failed anchors gate`,
          ).toBe(true);
        } else if (gate?.kind === 'code-links') {
          exercisedGateKinds.add('code-links');
          const minimal = {
            summary: criterion.judged.fact,
            ops: [
              {
                op: 'upsert',
                nodeRef: 'minimal-node',
                parentRef: 'self',
                title: 'Minimal node',
                kind: 'component',
                taskable: true,
                body: criterion.judged.fact,
                codeLinks: [
                  {
                    repoPath: gate.paths[0]!,
                    evidence: criterion.judged.fact,
                    role: 'implements',
                  },
                ],
              },
            ],
          };
          const grade = gradeCandidate(key, unitId, minimal);
          expect(
            grade.judgeItems.some((item) => item.criterionId === criterion.id),
            `${unitId}/${criterion.id} minimal patch failed code-links gate`,
          ).toBe(true);
        } else if (gate?.kind === 'review') {
          exercisedGateKinds.add('review');
          const minimal = {
            verdict: 'REQUEST_CHANGES',
            findings: [
              {
                severity: gate.severity,
                path: gate.span.path,
                lines: String(gate.span.startLine),
                snippet: gate.span.snippet,
                issue: criterion.judged.fact,
                fix: 'Repair the reported issue.',
              },
            ],
            positives: [],
          };
          const grade = gradeCandidate(key, unitId, minimal);
          expect(
            grade.judgeItems.some((item) => item.criterionId === criterion.id),
            `${unitId}/${criterion.id} minimal finding failed review gate`,
          ).toBe(true);
        } else if (unit.kind === 'implementation') {
          if (gate) exercisedGateKinds.add(gate.kind);
          const targetPath =
            criterion.judged.grounding?.paths[0] ??
            key.controls[unitId]!.idealResult?.actualFiles[0] ??
            'README.md';
          const minimalOutput = {
            summary: criterion.judged.fact,
            filesTouched: [targetPath],
          };
          const recorded: RecordedResult = {
            originalTestsRestored: true,
            hiddenTestsInstalled: true,
            protectedHarnessRestored: true,
            tests: (unit.requiredTests ?? []).map((id) => ({ id, status: 'passed' })),
            lint: [
              ...(unit.lintPaths ?? []),
              ...(unit.lintExtensions?.some((ext) => targetPath.endsWith(ext)) ? [targetPath] : []),
            ].map((id) => ({ id, status: 'passed' })),
            commands:
              gate?.kind === 'tests' || gate?.kind === 'commands'
                ? gate.commands.map((id) => ({ id, status: 'passed' }))
                : [],
            changedFiles: [{ path: targetPath, text: criterion.judged.fact }],
            actualFiles: [targetPath],
            reportedFiles: [targetPath],
            touchedTests: [],
            containmentVerified: true,
            forbidden: {
              marker: false,
              workaround: false,
              legacyEdit: false,
              memoryStore: false,
              legacyCommand: false,
            },
          };
          const grade = gradeCandidate(key, unitId, minimalOutput, recorded);
          expect(
            grade.judgeItems.some(
              (item) => item.criterionId === criterion.id && !item.unavailableReason,
            ),
            `${unitId}/${criterion.id} minimal implementation failed gate`,
          ).toBe(true);
        }
      }
    }

    expect([...exercisedGateKinds].sort()).toEqual(['anchors', 'code-links', 'review', 'tests']);
  });

  it('enforces single-assertion hygiene on every judged fact and non-overlapping review extras', () => {
    for (const [unitId, unit] of Object.entries(key.units)) {
      const positiveFacts = new Set<string>();
      const penaltyFacts = new Set<string>();

      for (const criterion of unit.criteria) {
        if (!criterion.judged) continue;
        const fact = criterion.judged.fact;
        const stripped = stripCodeSpans(fact);

        expect(stripped, `${unitId}/${criterion.id} must not bundle clauses`).not.toMatch(
          MULTI_ASSERTION_CONJUNCTION,
        );
        expect(stripped, `${unitId}/${criterion.id} must not contain semicolons`).not.toContain(
          ';',
        );
        const sentenceTerminators = stripped.replace(/\.\s*$/, '').match(/[.!?]/g) ?? [];
        expect(sentenceTerminators, `${unitId}/${criterion.id} must be one sentence`).toHaveLength(
          0,
        );

        if (criterion.penalty) penaltyFacts.add(fact);
        else positiveFacts.add(fact);
      }

      for (const penaltyFact of penaltyFacts) {
        expect(positiveFacts.has(penaltyFact)).toBe(false);
      }

      if (unit.kind === 'review' && unit.extras?.length) {
        const requiredSpans = unit.criteria
          .filter((c) => !c.penalty && c.structural?.kind === 'review')
          .map(
            (c) =>
              (
                c.structural as {
                  kind: 'review';
                  span: { path: string; startLine: number; endLine: number };
                }
              ).span,
          );
        for (const extra of unit.extras) {
          for (const req of requiredSpans) {
            if (extra.path !== req.path) continue;
            const overlapsSpan = extra.startLine <= req.endLine && extra.endLine >= req.startLine;
            expect(overlapsSpan, `extra overlaps required span in ${extra.path}`).toBe(false);
          }
        }
      }
    }
  });
});
