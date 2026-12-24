import { z } from 'zod';
import { GRADER_VERSION, type JudgeItem } from '@haive/module-benchmarks/graders';
import {
  canonicalFamilySchema,
  familyOf,
  type BuiltJudgePrompt,
  type CanonicalFamily,
  type FamilyMap,
  type JudgeOptions,
  type JudgePromptRefusalReason,
} from '@haive/module-benchmarks/judge';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import type { BenchmarkStore } from '@haive/module-benchmarks/store';
import { buildBlindJudgePrompt, byCriterion, type JudgeRefusalTally } from './judge-admission.js';
import { snapshotCli } from './snapshot-cli.js';

/**
 * S5c T865: a candidate judge request is derived from the STORED run and its pack, never taken
 * from the caller. The items are the pending grade's retained S5a items, the pack-author family
 * is the pack manifest's generator, and the contestant is the run's served model.
 */

export type BindingRefusalCode =
  | 'run_missing'
  | 'run_not_succeeded'
  | 'pack_missing'
  | 'author_family_unavailable'
  | 'contestant_unknown'
  | 'grade_missing'
  | 'grade_ambiguous'
  | 'grade_malformed'
  | 'run_mismatch';

export type CandidateBinding = {
  targetRunId: string;
  unitId: string;
  contestant: { servedModel: string; family: CanonicalFamily };
  cli: string;
  packAuthorFamily: CanonicalFamily;
  items: JudgeItem[];
  grade: { graderVersion: string; keyHash: string; replayIdentity: string };
};
export type BindingResult =
  { ok: true; binding: CandidateBinding } | { ok: false; code: BindingRefusalCode };

export type CandidateBindingProvider = {
  bind(input: { experimentId: string; targetRunId: string }): Promise<BindingResult>;
};
export type BindingStore = Pick<BenchmarkStore, 'getRun' | 'getPack' | 'listGrades' | 'getGrade'>;

const GRADE_PAGE = 100;
export const MAX_GRADE_PAGES = 10;

const text = z.string();
const field = z.strictObject({
  field: text,
  sourceSha256: text,
  originalChars: z.number(),
  originalBytes: z.number(),
  sourceStartByte: z.number(),
  sourceEndByte: z.number(),
  excerptStartByte: z.number(),
  excerptEndByte: z.number(),
});
const span = z.strictObject({
  path: text,
  startLine: z.number(),
  endLine: z.number(),
  snippet: text,
  tree: z.enum(['initial', 'review']),
});
const judgeItemSchema = z.strictObject({
  criterionId: text,
  fact: text,
  penalty: z.boolean(),
  grounding: z
    .strictObject({
      paths: z.array(text),
      identifiers: z.array(text),
      spans: z.array(span).optional(),
    })
    .nullable(),
  excerpt: text,
  truncated: z.boolean(),
  originalChars: z.number(),
  sourceSha256: text,
  fields: z.array(field),
  unavailableReason: text.optional(),
});
const pendingCoverageSchema = z.object({
  gradingStatus: z.literal('needs_judge'),
  judgeItems: z.array(judgeItemSchema),
  unitId: text,
  keyHash: text,
});

export function createCandidateBindingPort(
  store: BindingStore,
  map?: FamilyMap,
  limits: { maxGradePages?: number } = {},
): CandidateBindingProvider {
  const maxGradePages = limits.maxGradePages ?? MAX_GRADE_PAGES;
  if (!Number.isInteger(maxGradePages) || maxGradePages < 1)
    throw new RangeError('maxGradePages must be a positive integer');
  const refuse = (code: BindingRefusalCode): BindingResult => ({ ok: false, code });
  return {
    async bind({ experimentId, targetRunId }) {
      const run = await store.getRun(targetRunId);
      if (!run || run.experimentId !== experimentId) return refuse('run_missing');
      if (run.outcome !== 'succeeded') return refuse('run_not_succeeded');

      const pack = await store.getPack(run.packId, run.inputHash, run.keyHash);
      if (!pack) return refuse('pack_missing');
      const generator = pack.manifest.generator;
      const author =
        generator.kind === 'model' ? canonicalFamilySchema.safeParse(generator.family) : null;
      if (!author?.success) return refuse('author_family_unavailable');

      const servedModel = run.result?.servedModel;
      let family: CanonicalFamily;
      try {
        if (typeof servedModel !== 'string') throw new Error('no served model');
        family = familyOf(servedModel, map);
      } catch {
        return refuse('contestant_unknown');
      }
      const cli = snapshotCli(run.snapshot.providerSnapshot);

      const pending: { replayIdentity: string; items: JudgeItem[]; unitId: string }[] = [];
      let cursor: string | undefined;
      for (let pageNo = 0; ; pageNo++) {
        if (pageNo === maxGradePages) return refuse('grade_ambiguous');
        const page = await store.listGrades(run.id, { limit: GRADE_PAGE, cursor });
        for (const g of page.items) {
          if (g.graderVersion !== GRADER_VERSION || g.keyHash !== run.keyHash) continue;
          if (g.status !== 'not_run') continue;
          const row = await store.getGrade(run.id, g.graderVersion, g.keyHash, g.replayIdentity);
          if (!row) continue;
          const coverage = row.breakdown.coverage as Record<string, unknown> | null;
          if (coverage?.gradingStatus !== 'needs_judge') continue;
          if (row.runId !== run.id) return refuse('run_mismatch');
          const parsed = pendingCoverageSchema.safeParse(coverage);
          if (!parsed.success) return refuse('grade_malformed');
          if (parsed.data.unitId !== run.snapshot.unitId || parsed.data.keyHash !== run.keyHash)
            return refuse('run_mismatch');
          pending.push({
            replayIdentity: g.replayIdentity,
            items: parsed.data.judgeItems as JudgeItem[],
            unitId: parsed.data.unitId,
          });
        }
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      if (pending.length === 0) return refuse('grade_missing');
      const chosen = pending[0]!;
      const shape = canonicalJson(byCriterion(chosen.items));
      if (pending.some((p) => canonicalJson(byCriterion(p.items)) !== shape))
        return refuse('grade_ambiguous');

      return {
        ok: true,
        binding: {
          targetRunId: run.id,
          unitId: chosen.unitId,
          contestant: { servedModel: servedModel as string, family },
          cli,
          packAuthorFamily: author.data,
          items: chosen.items,
          grade: {
            graderVersion: GRADER_VERSION,
            keyHash: run.keyHash,
            replayIdentity: chosen.replayIdentity,
          },
        },
      };
    },
  };
}

export type CandidateRequestInput = {
  experimentId: string;
  targetRunId: string;
  context: string;
  seed: string;
  runLabels: readonly string[];
  hiddenLabels?: readonly string[];
  cellId: string;
  tally: JudgeRefusalTally;
  map?: FamilyMap;
  options?: JudgeOptions;
  maxLabels?: number;
};
export type CandidateRequestResult =
  | {
      ok: true;
      built: BuiltJudgePrompt;
      items: JudgeItem[];
      eligibility: {
        contestant: { servedModel: string; cli: string; observedModels: string[] };
        packAuthorFamily: CanonicalFamily;
      };
      targetRunId: string;
    }
  | { ok: false; code: BindingRefusalCode | 'labels_unbounded' }
  | { ok: false; code: 'prompt_refused'; reason: JudgePromptRefusalReason };

export async function buildCandidateJudgeRequest(
  port: CandidateBindingProvider,
  input: CandidateRequestInput,
): Promise<CandidateRequestResult> {
  const bound = await port.bind({
    experimentId: input.experimentId,
    targetRunId: input.targetRunId,
  });
  if (!bound.ok) return { ok: false, code: bound.code };
  const { binding } = bound;
  const prompt = buildBlindJudgePrompt(
    {
      context: input.context,
      seed: input.seed,
      items: binding.items,
      identityEvidence: {
        contestant: binding.contestant,
        packAuthorFamily: binding.packAuthorFamily,
        runLabels: input.runLabels,
      },
      ...(input.hiddenLabels ? { hiddenLabels: input.hiddenLabels } : {}),
    },
    {
      cellId: input.cellId,
      tally: input.tally,
      map: input.map,
      options: input.options,
      maxLabels: input.maxLabels,
    },
  );
  if (!prompt.ok)
    return prompt.code === 'prompt_refused'
      ? { ok: false, code: prompt.code, reason: prompt.reason }
      : { ok: false, code: prompt.code };
  return {
    ok: true,
    built: prompt.built,
    items: binding.items,
    eligibility: {
      contestant: {
        servedModel: binding.contestant.servedModel,
        cli: binding.cli,
        observedModels: [binding.contestant.servedModel],
      },
      packAuthorFamily: binding.packAuthorFamily,
    },
    targetRunId: binding.targetRunId,
  };
}
