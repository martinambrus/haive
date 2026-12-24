import { z } from 'zod';
import { CALIBRATION_OBSERVATION_LIMIT } from './judge/control-kinds.js';

/** Largest value of a PostgreSQL `integer` column (run_index). */
export const PG_INT4_MAX = 2147483647;
export const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const idSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]*$/);
export const artifactRefSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^artifact:[a-zA-Z0-9_.:-]+$/);
export const objectRefSchema = z.strictObject({
  sha256: hashSchema,
  bytes: z.number().int().nonnegative().safe(),
});
export const pathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((path) => {
    if (/[\\:\x00-\x1f\x7f]/.test(path) || path.startsWith('/')) return false;
    return path
      .split('/')
      .every(
        (part) =>
          part !== '' &&
          part !== '.' &&
          part !== '..' &&
          !['.git', '.env', '.npmrc'].includes(part.toLowerCase()) &&
          !part.toLowerCase().startsWith('.env.'),
      );
  }, 'Unsafe relative POSIX path');
const fileSchema = objectRefSchema
  .extend({ path: pathSchema, mode: z.enum(['100644', '100755']) })
  .strict();
const fixtureSchema = z
  .strictObject({
    unitId: idSchema,
    stepId: idSchema,
    shape: z.enum(['llm', 'mining']),
    agentId: idSchema.nullable(),
    seat: idSchema.nullable(),
    detect: objectRefSchema,
    form: objectRefSchema,
    upstream: objectRefSchema,
    preparation: objectRefSchema,
    sourcePrompt: objectRefSchema,
    finalPrompt: objectRefSchema,
    stepSourceHash: hashSchema,
    environment: objectRefSchema,
    applyMode: z.enum(['none', 'isolated-once']),
    // The unit's lexical snapshot pack object. Optional so an uncaptured slot stays valid;
    // capture admission requires it, and identical snapshots share one object by content address.
    retrievalSnapshot: objectRefSchema.optional(),
  })
  .refine(
    (f) => f.shape !== 'mining' || (f.agentId !== null && f.seat !== null),
    'Mining fixtures require agent and seat',
  );
export const manifestBodySchema = z.strictObject({
  schemaVersion: z.literal(1),
  packId: idSchema,
  topicTags: z.array(idSchema).max(32),
  stack: z.array(idSchema).max(32),
  provenance: z.enum(['public-authored', 'private-authored', 'private-captured']),
  generator: z
    .strictObject({
      kind: z.enum(['human', 'model']),
      family: idSchema.nullable(),
      model: idSchema.nullable(),
    })
    .refine(
      (g) =>
        g.kind === 'human'
          ? g.family === null && g.model === null
          : g.family !== null && g.model !== null,
      'Generator lineage required',
    ),
  repository: z.strictObject({
    commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    tree: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    bundleObject: objectRefSchema,
  }),
  inputs: z.strictObject({
    tasks: z.array(objectRefSchema).min(1).max(256),
    fixtures: z.array(fixtureSchema).min(1).max(256),
    files: z.array(fileSchema).max(256),
    state: objectRefSchema,
    retrieval: objectRefSchema,
    runtime: objectRefSchema,
  }),
  key: z.strictObject({
    facts: objectRefSchema,
    tests: objectRefSchema,
    ideals: objectRefSchema,
    rubric: objectRefSchema,
    correctionLog: objectRefSchema,
  }),
});
export const packManifestSchema = manifestBodySchema.extend({
  inputHash: hashSchema,
  keyHash: hashSchema,
});
export type PackManifest = z.infer<typeof packManifestSchema>;
export type ObjectRef = z.infer<typeof objectRefSchema>;
export type Pack = { manifest: PackManifest; objects: Map<string, Buffer> };

// JSON snapshots are deliberately data-only. Their byte/depth/field bounds and secret policy
// are enforced at every store entry by canonicalJson/assertSafeData.
const dataSchema = z.record(z.string().max(128), z.json());
export const effortSchema = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const modelIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/@+\[\]-]*$/);
export const effortDecisionSchema = z
  .strictObject({
    level: effortSchema.exclude(['none']).nullable(),
    source: z.enum(['step', 'provider', 'scale_max', 'dropped', 'none']),
  })
  .refine(
    (d) => (d.source === 'none' || d.source === 'dropped' ? d.level === null : d.level !== null),
    'Effort decision mismatch',
  );
export const snapshotSchema = z.strictObject({
  stepId: idSchema,
  fixtureId: idSchema,
  unitId: idSchema,
  agentId: idSchema.nullable(),
  seat: idSchema.nullable(),
  build: z.string().min(1).max(256),
  sourceHash: hashSchema,
  sourcePromptHash: hashSchema,
  finalPromptHash: hashSchema,
  fixtureHash: hashSchema,
  providerSnapshot: dataSchema,
  requestedModel: modelIdSchema,
  effort: effortSchema,
  effortSource: z.enum(['step', 'provider', 'scale_max', 'none']),
  cliVersion: z.string().max(128).nullable(),
  imageIdentity: z.string().max(256).nullable(),
});
export const EXPERIMENT_SLOT_LIMIT = 4096;
/** Execution facts outside the qualification key. Retain on fresh source policies;
 * historical policies without this evidence cannot supply an exact reuse hit. */
const positive = z.number().int().positive().safe();
const imageIdentity = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const judgeExecutionProjectionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  transport: z.enum([
    'claude-code',
    'ollama-claude',
    'codex-exec',
    'codex-app-server',
    'antigravity',
    'gemini',
  ]),
  images: z.strictObject({
    gateway: imageIdentity,
    sandbox: imageIdentity,
    retrieval: imageIdentity,
    helper: imageIdentity,
    postgres: imageIdentity,
    redis: imageIdentity,
  }),
  limits: z.strictObject({ timeoutMs: positive, maxOutputBytes: positive }),
  caps: z.strictObject({
    memoryMb: positive,
    cpus: z.number().finite().positive(),
    pidsLimit: positive,
  }),
  tmpfsBytes: positive,
});
export type JudgeExecutionProjection = z.infer<typeof judgeExecutionProjectionSchema>;
export const calibrationSourceScopeSchema = z.strictObject({
  packId: idSchema,
  inputHash: hashSchema,
  keyHash: hashSchema,
  unitId: idSchema,
  qualificationKey: hashSchema,
  judgePolicyHash: hashSchema,
  bindingHash: hashSchema,
  familyMapVersion: z.string().min(1).max(256),
  familyMapHash: hashSchema,
  judgeConfigHash: hashSchema,
});
const canonicalUuidSchema = z
  .uuid()
  .refine((id) => id === id.toLowerCase(), 'Lowercase UUID required');
export const calibrationSourceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  experimentId: canonicalUuidSchema,
  // Order is the calibration planner's control-id/order sequence, never arrival order.
  observationIds: z
    .array(canonicalUuidSchema)
    .min(1)
    .max(CALIBRATION_OBSERVATION_LIMIT)
    .refine(
      (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
      'Duplicate calibration observations',
    ),
  evidenceDigest: hashSchema,
  scope: calibrationSourceScopeSchema,
  provenance: z.strictObject({ keyHash: hashSchema }),
  execution: judgeExecutionProjectionSchema,
});
export type CalibrationSource = z.infer<typeof calibrationSourceSchema>;
/** Null usage/envelopes are unknown. A finite cap requires a known reservation envelope. */
export const admissionUsageSchema = z.strictObject({
  tokens: z.number().int().nonnegative().safe().nullable(),
  usd: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
});
/** Null token/USD caps impose no ceiling; C6 must require intentional unboundedness. */
export const admissionCapsSchema = admissionUsageSchema.extend({
  calls: z.number().int().nonnegative().safe(),
});
export const judgeSlotSchema = z
  .strictObject({
    id: idSchema,
    kind: z.enum(['calibration', 'candidate']),
    unitId: idSchema,
    targetSlotId: idSchema.nullable(),
    controlId: idSchema.nullable(),
    repeatIndex: z.union([z.literal(0), z.literal(1)]),
    order: z.enum(['seeded', 'reversed']),
    judgePolicyHash: hashSchema,
    calibrationIdentity: hashSchema,
    envelope: admissionUsageSchema,
  })
  .refine(
    (s) =>
      s.kind === 'candidate'
        ? s.targetSlotId !== null && s.controlId === null
        : s.targetSlotId === null && s.controlId !== null,
    'Judge slot kind/binding mismatch',
  );
export function createExperimentPolicySchema(maxSlots = EXPERIMENT_SLOT_LIMIT) {
  if (!Number.isSafeInteger(maxSlots) || maxSlots < 1 || maxSlots > EXPERIMENT_SLOT_LIMIT)
    throw new Error('Invalid experiment slot limit');
  return z
    .strictObject({
      cells: z
        .array(z.strictObject({ id: idSchema, snapshot: snapshotSchema }))
        .min(1)
        .max(256),
      slots: z
        .array(
          z.strictObject({
            id: idSchema,
            cellId: idSchema,
            phase: idSchema,
            runIndex: z.number().int().nonnegative().max(PG_INT4_MAX),
          }),
        )
        .min(1)
        .max(maxSlots),
      limits: z.strictObject({
        maxCalls: z.number().int().positive().max(maxSlots),
        wallMs: z.number().int().positive().safe(),
      }),
      graderVersion: idSchema,
      // No defaults: absence preserves every legacy policy's parsed bytes.
      judgeExecution: judgeExecutionProjectionSchema.optional(),
      calibrationSource: calibrationSourceSchema.optional(),
      admission: z
        .strictObject({
          schemaVersion: z.literal(1),
          planHash: hashSchema,
          aggregate: admissionCapsSchema,
          judge: admissionCapsSchema,
          contestantEnvelope: admissionUsageSchema,
          judgeSlots: z.array(judgeSlotSchema).max(maxSlots),
        })
        .optional(),
    })
    .superRefine((p, ctx) => {
      const cells = new Set(p.cells.map((c) => c.id));
      if (
        cells.size !== p.cells.length ||
        new Set(p.slots.map((s) => s.id)).size !== p.slots.length ||
        p.slots.some((s) => !cells.has(s.cellId)) ||
        p.slots.length > p.limits.maxCalls
      )
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid or duplicate experiment cells/slots/budget',
        });
      const judgeSlots = p.admission?.judgeSlots ?? [];
      if (p.calibrationSource) {
        // Both strict projections have already been parsed in schema key order.
        if (
          p.judgeExecution &&
          JSON.stringify(p.judgeExecution) !== JSON.stringify(p.calibrationSource.execution)
        )
          ctx.addIssue({ code: 'custom', message: 'Calibration source execution mismatch' });
        const scope = p.calibrationSource.scope;
        if (
          !p.admission ||
          judgeSlots.some(
            (s) =>
              s.kind === 'calibration' ||
              s.unitId !== scope.unitId ||
              s.calibrationIdentity !== scope.qualificationKey ||
              s.judgePolicyHash !== scope.judgePolicyHash,
          )
        )
          ctx.addIssue({ code: 'custom', message: 'Calibration source slot binding mismatch' });
      }
      if (
        new Set(judgeSlots.map((s) => s.id)).size !== judgeSlots.length ||
        judgeSlots.some((s) => {
          if (s.kind !== 'candidate') return false;
          const target = p.slots.find((t) => t.id === s.targetSlotId);
          return (
            !target || p.cells.find((c) => c.id === target.cellId)?.snapshot.unitId !== s.unitId
          );
        })
      )
        ctx.addIssue({ code: 'custom', message: 'Invalid or duplicate judge slot binding' });
    });
}
export const experimentPolicySchema = createExperimentPolicySchema();
export const experimentInputSchema = z.strictObject({
  packId: idSchema,
  inputHash: hashSchema,
  keyHash: hashSchema,
  cohort: dataSchema,
  policy: experimentPolicySchema,
});
export type ExperimentInput = z.input<typeof experimentInputSchema>;
export const outcomeSchema = z.enum(['succeeded', 'failed', 'timed_out', 'cancelled', 'unknown']);
/** Which scanner rule refused and where; never the matched text or its surroundings. */
export const secretRefusalSchema = z.strictObject({
  rule: z.enum(['credential assignment', 'provider key', 'private key', 'credential URL']),
  member: z.string().max(128).optional(),
  path: z.string().max(1024).optional(),
  pointer: z.string().max(1024).optional(),
  line: z.number().int().positive().optional(),
});
export type SecretLocation = z.infer<typeof secretRefusalSchema>;
const observation = dataSchema.nullable();
export const runResultSchema = z
  .strictObject({
    outcome: outcomeSchema,
    exclusions: z.array(idSchema).max(256),
    startedAt: z.iso.datetime().nullable(),
    endedAt: z.iso.datetime(),
    durationMs: z.number().finite().nonnegative().nullable(),
    effortDecision: effortDecisionSchema.nullable(),
    servedModel: z.string().max(256).nullable(),
    usage: observation,
    cost: observation,
    tools: observation,
    touchedTests: z.array(pathSchema).max(256),
    artifactRef: artifactRefSchema.nullable(),
    preApplyHash: hashSchema.nullable(),
    postApplyHash: hashSchema.nullable(),
    admissionUsage: admissionUsageSchema.optional(),
    secretRefusal: secretRefusalSchema.optional(),
  })
  .refine(
    (r) => r.startedAt === null || Date.parse(r.startedAt) <= Date.parse(r.endedAt),
    'End precedes start',
  );
export type RunResult = z.infer<typeof runResultSchema>;
const ratioSchema = z.number().finite().min(0).max(1).nullable();
export const gradeSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    graderVersion: idSchema,
    status: z.enum(['graded', 'invalid_output', 'not_run', 'unavailable']),
    score: z.number().finite().min(0).max(100).nullable(),
    checks: z.array(dataSchema).max(256),
    trapRecall: ratioSchema,
    precision: z.strictObject({ value: ratioSchema, provisional: z.boolean() }),
    unmatchedClaims: z.array(z.string().max(4096)).max(256),
    coverage: observation,
    touchedTests: z.array(pathSchema).max(256),
  })
  .refine(
    (g) =>
      g.status === 'graded'
        ? g.score !== null
        : g.status === 'invalid_output'
          ? g.score === 0
          : g.score === null,
    'Grade status/score disagree',
  );
export type Grade = z.infer<typeof gradeSchema>;
export const gradeIdentitySchema = z.strictObject({
  runId: z.uuid(),
  graderVersion: idSchema,
  keyHash: hashSchema,
  replayIdentity: hashSchema,
});
export const gradeInputSchema = gradeIdentitySchema
  .extend({
    grade: gradeSchema,
    applyBuild: z.string().max(256).nullable(),
    graderBuild: z.string().min(1).max(256),
    supersedes: gradeIdentitySchema.nullable(),
    artifactRef: artifactRefSchema.nullable(),
  })
  .strict()
  .refine(
    (g) =>
      g.graderVersion === g.grade.graderVersion &&
      (g.supersedes === null ||
        (g.supersedes.runId === g.runId &&
          (g.supersedes.graderVersion !== g.graderVersion ||
            g.supersedes.keyHash !== g.keyHash ||
            g.supersedes.replayIdentity !== g.replayIdentity))),
    'Grade lineage mismatch',
  );
export type GradeInput = z.input<typeof gradeInputSchema>;
export type PageQuery = { limit: number; cursor?: string };
export type Page<T> = { items: T[]; nextCursor: string | null };

/** JSONL observation contract for the later CLI; null is unknown, never an inferred zero. */
export const resultEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  experimentId: z.uuid(),
  runId: z.uuid(),
  slotId: idSchema,
  packId: idSchema,
  inputHash: hashSchema,
  keyHash: hashSchema,
  fixtureId: idSchema,
  cohortHash: hashSchema,
  outcome: outcomeSchema,
  exclusions: z.array(idSchema).max(256),
  usage: observation,
  cost: observation,
  wallMs: z.number().finite().nonnegative().nullable(),
  gradeState: z.enum(['graded', 'invalid_output', 'not_run', 'unavailable']),
  gradeRef: gradeIdentitySchema.nullable(),
  artifactRef: artifactRefSchema.nullable(),
  secretRefusal: secretRefusalSchema.optional(),
});
export type ResultEvent = z.infer<typeof resultEventSchema>;
const packOption = z.string().min(1).max(512);
export const cliOptionsSchema = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('capture'),
    stepId: idSchema,
    fixtureId: idSchema,
    pack: packOption,
  }),
  z.strictObject({ command: z.literal('validate'), pack: packOption }),
  z.strictObject({
    command: z.literal('run'),
    stepId: idSchema,
    fixtureId: idSchema,
    pack: packOption,
    providerRef: idSchema,
    model: modelIdSchema,
    effort: snapshotSchema.shape.effort,
    k: z.union([z.literal(2), z.literal(4)]).default(2),
    experimentId: z.uuid(),
  }),
  z.strictObject({
    command: z.literal('replay'),
    runId: z.uuid(),
    graderVersion: idSchema,
    keyHash: hashSchema.optional(),
  }),
]);
export type CliOptions = z.infer<typeof cliOptionsSchema>;
