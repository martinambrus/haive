import { dataRoleDraftIssues } from '@haive/shared/step-ports';
import { dataRoleBindingsSchema } from '@haive/shared/modularity';
import { projectPortCandidates } from '../lib/step-port-projection.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, asc, eq, sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  canUseMuseCode,
  CONFIG_KEYS,
  configService,
  logger,
  resolveDefaultCliProvider,
} from '@haive/shared';
import { listIntegrationCategories } from '@haive/shared/integrations';
import {
  COMPOSABLE_STEP_GROUPS,
  checkPromptSteps,
  customTaskTypeCreateSchema,
  derivedTaskTypeCreateSchema,
  derivePromptStepComposable,
  mergePromptStepCatalog,
  parsePromptSteps,
  publicTaskTypeSchema,
  promptStepEntrySchema,
  promptStepId,
  resolveTaskTypeAvailability,
  taskTypeUpdateSchema,
  validateComposition,
  validateTaskTypeDefaults,
  type TaskTypeModuleState,
} from '@haive/shared/modularity';
import {
  inspectDerivedDefinition,
  readDerivedDefinition,
  readStepCatalog,
  type StepCatalogRead,
} from '@haive/shared/modularity-server';
import { derivedBaseEligibility } from '@haive/shared/run-list';
import { executionPredicates } from '../modules/execution-predicates.js';
import { getDb } from '../db.js';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../lib/audit.js';
import { buildUpcomingCliSteps } from './tasks/_helpers.js';
import { loadStepFlags, withTaskCustomSteps } from '../lib/step-flags.js';
import {
  acceptsSavedDatabase,
  definitionForCreate,
  readModuleStates,
  restoresDatabase,
} from '../lib/task-type-definition.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { HttpError, type AppEnv } from '../context.js';

const log = logger.child({ module: 'task-types' });

const BUILTIN_SLUGS: ReadonlySet<string> = new Set(schema.workflowTypeEnum.enumValues);

const registeredCategoryIds = (): ReadonlySet<string> =>
  new Set(listIntegrationCategories().map((category) => category.id));

type Db = ReturnType<typeof getDb>;
type DefinitionRow = typeof schema.taskTypeDefinitions.$inferSelect;

type Catalog = StepCatalogRead;

async function loadCatalog(db: Db): Promise<Catalog> {
  const catalog = await readStepCatalog(db, { ordered: true });
  for (const { stepId, source } of catalog.invalid) {
    log.warn({ stepId, source }, 'composable catalog entry is invalid');
  }
  return catalog;
}

async function readSwitches() {
  return {
    customEnabled: await configService.getBoolean(CONFIG_KEYS.CUSTOM_TASK_TYPES_ENABLED, false),
    moduleEnabled: await configService.getBoolean(CONFIG_KEYS.MODULE_TASK_TYPES_ENABLED, false),
  };
}

function availabilityOf(
  row: DefinitionRow,
  switches: Awaited<ReturnType<typeof readSwitches>>,
  catalog: Catalog,
  modules: ReadonlyMap<string, TaskTypeModuleState>,
  base?: DefinitionRow,
) {
  const own = mergePromptStepCatalog(catalog, row);
  const derived =
    row.runListStrategy === 'derived'
      ? inspectDerivedDefinition(row, base, catalog, undefined, executionPredicates())
      : null;
  return resolveTaskTypeAvailability({
    definition: row,
    switches,
    modules,
    catalog: own.synced ? { stepIds: own.stepIds, composable: own.composable } : null,
    generic: true,
    predicates: executionPredicates(),
    ...(derived
      ? {
          derived: {
            stepIds: derived.stepIds,
            dependencyStepIds: derived.dependencyStepIds,
            valid: derived.plan !== null,
            executionIssues: derived.issues.flatMap((issue) =>
              issue.kind === 'invalid-execution-contract' && typeof issue.reason === 'string'
                ? [{ kind: 'invalid-execution-contract' as const, reason: issue.reason }]
                : [],
            ),
          },
        }
      : {}),
  });
}

function requireSynced(catalog: Catalog): void {
  if (!catalog.synced) throw new HttpError(409, 'The step catalog has not been synced yet');
}

async function findDefinition(db: Db, slug: string): Promise<DefinitionRow | undefined> {
  const [row] = await db
    .select()
    .from(schema.taskTypeDefinitions)
    .where(eq(schema.taskTypeDefinitions.slug, slug))
    .limit(1);
  return row;
}

const BUILTIN_FIELDS = ['displayName', 'description', 'sortOrder'];
const MODULE_FIELDS = ['enabled', 'sortOrder', 'displayName'];
/** The New Task page infers these from the repository's onboarding state, so neither may be switched off. */
const ENABLE_LOCKED_BUILTINS: ReadonlySet<string> = new Set(['onboarding', 'workflow']);

function allowedFields(row: DefinitionRow): string[] | null {
  if (row.source === 'admin')
    return row.runListStrategy === 'derived'
      ? UPDATABLE_FIELDS.filter((f) => f !== 'stepIds' && f !== 'requiresRepository')
      : UPDATABLE_FIELDS.filter((f) => f !== 'changes');
  if (row.source === 'builtin')
    return row.selectable && !ENABLE_LOCKED_BUILTINS.has(row.slug)
      ? [...BUILTIN_FIELDS, 'enabled']
      : BUILTIN_FIELDS;
  return MODULE_FIELDS;
}

const UPDATABLE_FIELDS = Object.keys(taskTypeUpdateSchema.shape);

const taskTypePatchSchema = taskTypeUpdateSchema.extend({
  expectedUpdatedAt: z.iso.datetime().optional(),
});

/** The map without the steps that left the list, or undefined when none of its keys did. */
function withoutRemovedSteps<T>(
  map: Record<string, T>,
  stepIds: readonly string[],
): Record<string, T> | undefined {
  const listed = new Set(stepIds);
  const kept = Object.entries(map).filter(([id]) => listed.has(id));
  return kept.length < Object.keys(map).length ? Object.fromEntries(kept) : undefined;
}

function editableFieldsOf(row: DefinitionRow): string[] {
  return allowedFields(row) ?? UPDATABLE_FIELDS;
}

function dispatchesCliOf(row: DefinitionRow, catalog: Catalog): boolean {
  // These module steps choose their own providers rather than the task's default CLI.
  if (
    row.source.startsWith('module:') &&
    row.runListStrategy === 'static' &&
    row.selectsOwnProviders === true
  )
    return false;
  // Unsynced, the catalog cannot rule an agent out, so the form keeps its CLI pickers.
  if (!catalog.synced || row.runListStrategy !== 'static' || row.stepIds === null) return true;
  const { dispatchesCli } = mergePromptStepCatalog(catalog, row);
  return row.stepIds.some((id) => dispatchesCli.has(id));
}

export const adminTaskTypeRoutes = new Hono<AppEnv>();
adminTaskTypeRoutes.use('*', requireAuth);
adminTaskTypeRoutes.use('*', requireAdmin);

adminTaskTypeRoutes.get('/', async (c) => {
  const db = getDb();
  const [rows, counts, catalog, switches, modules] = await Promise.all([
    db
      .select()
      .from(schema.taskTypeDefinitions)
      .orderBy(asc(schema.taskTypeDefinitions.sortOrder), asc(schema.taskTypeDefinitions.slug)),
    db
      .select({ type: schema.tasks.type, count: sql<number>`count(*)::int` })
      .from(schema.tasks)
      .groupBy(schema.tasks.type),
    loadCatalog(db),
    readSwitches(),
    readModuleStates(db),
  ]);
  const taskCounts = new Map(counts.map((r) => [r.type, r.count]));
  return c.json({
    taskTypes: rows.map((row) => ({
      ...row,
      builtin: row.source === 'builtin',
      editableFields: editableFieldsOf(row),
      availability: availabilityOf(
        row,
        switches,
        catalog,
        modules,
        rows.find((base) => base.slug === row.baseSlug),
      ),
      taskCount: taskCounts.get(row.slug) ?? 0,
      ...(row.runListStrategy === 'derived'
        ? {
            diagnostics: inspectDerivedDefinition(
              row,
              rows.find((base) => base.slug === row.baseSlug),
              catalog,
              undefined,
              executionPredicates(),
            ),
          }
        : {}),
    })),
  });
});

function catalogModuleState(row: TaskTypeModuleState): 'missing' | 'deactivated' | 'loaded' {
  if (row.missing) return 'missing';
  return row.deactivated ? 'deactivated' : 'loaded';
}

adminTaskTypeRoutes.get('/catalog', async (c) => {
  const db = getDb();
  const [catalog, modules, definitions] = await Promise.all([
    loadCatalog(db),
    readModuleStates(db),
    db.select().from(schema.taskTypeDefinitions),
  ]);
  const offSources = new Set(
    [...modules].filter(([, row]) => row.deactivated).map(([id]) => `module:${id}`),
  );
  const steps = catalog.steps.filter((s) => !offSources.has(s.source));
  const known = new Set<string>(COMPOSABLE_STEP_GROUPS.map((g) => g.id));
  const unknown = [...new Set(steps.map((s) => s.entry.group))]
    .filter((id) => !known.has(id))
    .sort()
    .map((id) => ({ id, label: id }));
  return c.json({
    steps,
    // Read-only declarations for selected rows; never feed these back into the palette.
    unavailableSteps: catalog.steps.filter((s) => offSources.has(s.source)),
    groups: [...COMPOSABLE_STEP_GROUPS.map(({ id, label }) => ({ id, label })), ...unknown],
    synced: catalog.synced,
    modules: [...modules]
      .map(([id, row]) => ({ id, name: row.name, state: catalogModuleState(row) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    registeredStepIds: [...catalog.stepIds],
    bases: definitions
      .filter((row) => row.source === 'builtin')
      .map((row) => ({
        slug: row.slug,
        eligibility: derivedBaseEligibility(row),
        ...(row.slug === 'workflow'
          ? {
              orderedSteps: catalog.orderedRows,
              orderedBaseLists: inspectDerivedDefinition(
                {
                  ...row,
                  source: 'admin',
                  runListStrategy: 'derived',
                  baseSlug: row.slug,
                  changes: [],
                },
                row,
                catalog,
                undefined,
                executionPredicates(),
              ).candidates.map(({ executionPath, stepIds }) => ({ executionPath, stepIds })),
            }
          : {}),
      })),
  });
});

adminTaskTypeRoutes.post('/preview', async (c) => {
  const body = derivedTaskTypeCreateSchema.parse(await c.req.json());
  const db = getDb();
  const diagnostics = await db.transaction(async (tx) => {
    const [base] = await tx
      .select()
      .from(schema.taskTypeDefinitions)
      .where(eq(schema.taskTypeDefinitions.slug, body.baseSlug))
      .for('share');
    return readDerivedDefinition(
      tx,
      {
        ...body,
        source: 'admin',
        requiresRepository: body.requiresRepository ?? base?.requiresRepository ?? true,
        promptSteps: body.promptSteps ?? {},
        preAnswerDefaults: body.preAnswerDefaults ?? {},
        stepLoopLimitDefaults: body.stepLoopLimitDefaults ?? {},
      },
      registeredCategoryIds(),
      { predicates: executionPredicates() },
    );
  });
  const { catalog: _catalog, base: _base, ...preview } = diagnostics;
  return c.json(preview, diagnostics.issues.length || diagnostics.defaultIssues.length ? 400 : 200);
});

// Largest stock path is 58 steps (full workflow plus environment prelude).
// 256 leaves over four times that size for custom drafts. Only projection is capped.
export const MAX_PORT_DRAFT_STEPS = 256;
// A prompt step brings its label and role declarations; templates, tools, defaults and other
// execution/save constraints are deliberately outside this read-only boundary. A declaration
// still being typed is left out instead of refusing the whole preview.
const portDraftFields = z.object({
  dataRoleBindings: dataRoleBindingsSchema.optional(),
  slug: z.string(),
  promptSteps: z
    .record(
      z.string(),
      promptStepEntrySchema.pick({ slug: true }).extend({
        title: z.string().optional(),
        consumesRoles: promptStepEntrySchema.shape.consumesRoles.catch(undefined),
        providesRoles: promptStepEntrySchema.shape.providesRoles.catch(undefined),
        outputMode: promptStepEntrySchema.shape.outputMode.catch(undefined),
      }),
    )
    .optional(),
  requiresRepository: z.boolean().optional(),
});
export function portDraftSchema(maxSteps = MAX_PORT_DRAFT_STEPS) {
  return portDraftFields.extend({
    stepIds: z.array(z.string().min(1)).max(maxSteps),
  });
}
const derivedPortDraftSchema = portDraftFields.extend({
  runListStrategy: z.literal('derived'),
  baseSlug: derivedTaskTypeCreateSchema.shape.baseSlug,
  changes: derivedTaskTypeCreateSchema.shape.changes,
});

/** Draft-only prompt declarations: no executable prompt is parsed or synthesized. */
function portDraftCatalog(catalog: Catalog, body: z.infer<typeof portDraftFields>): Catalog {
  const own = {
    ...catalog,
    stepIds: new Set(catalog.stepIds),
    composable: new Map(catalog.composable),
  };
  for (const entry of Object.values(body.promptSteps ?? {})) {
    // The same derivation Save and admission use. Capabilities only shape composition
    // requirements, which a port projection does not read.
    const composable = derivePromptStepComposable(
      { ...entry, capabilities: [], title: entry.title || promptStepId(body.slug, entry.slug) },
      body.slug,
      body.requiresRepository ?? true,
    );
    own.stepIds.add(composable.stepId);
    own.composable.set(composable.stepId, composable);
  }
  return own;
}

/** Port diagnostics are informational; unfinished drafts need not satisfy save/admission rules. */
adminTaskTypeRoutes.post('/ports', async (c) => {
  const raw: unknown = await c.req.json();
  const body =
    (raw as { runListStrategy?: unknown } | null)?.runListStrategy === 'derived'
      ? derivedPortDraftSchema.parse(raw)
      : portDraftSchema().parse(raw);
  const db = getDb();
  const catalog = portDraftCatalog(await loadCatalog(db), body);
  if ('runListStrategy' in body) {
    const base = await findDefinition(db, body.baseSlug);
    const diagnostics = inspectDerivedDefinition(
      {
        ...body,
        source: 'admin',
        requiresRepository: body.requiresRepository ?? base?.requiresRepository ?? true,
        promptSteps: {},
        preAnswerDefaults: {},
        stepLoopLimitDefaults: {},
      },
      base,
      catalog,
      undefined,
      executionPredicates(),
    );
    return c.json(projectPortCandidates(diagnostics.candidates, catalog, body.dataRoleBindings));
  }
  return c.json(
    projectPortCandidates(
      [{ executionPath: null, stepIds: body.stepIds }],
      catalog,
      body.dataRoleBindings,
    ),
  );
});

adminTaskTypeRoutes.get('/:slug/ports', async (c) => {
  const db = getDb();
  const row = await findDefinition(db, c.req.param('slug'));
  if (!row) throw new HttpError(404, 'Task type not found');
  const catalog = await loadCatalog(db);
  if (row.runListStrategy === 'derived' || row.runListStrategy === 'workflow_paths') {
    const base = row.runListStrategy === 'derived' ? await findDefinition(db, row.baseSlug!) : row;
    const diagnostics = inspectDerivedDefinition(
      row.runListStrategy === 'derived'
        ? row
        : {
            ...row,
            source: 'admin',
            runListStrategy: 'derived',
            baseSlug: row.slug,
            changes: [],
          },
      base,
      catalog,
      registeredCategoryIds(),
      executionPredicates(),
    );
    return c.json(
      projectPortCandidates(
        diagnostics.candidates,
        mergePromptStepCatalog(catalog, row),
        dataRoleBindingsSchema.parse(row.dataRoleBindings ?? []),
      ),
    );
  }
  return c.json(
    projectPortCandidates(
      [{ executionPath: null, stepIds: row.stepIds ?? [] }],
      mergePromptStepCatalog(catalog, row),
      dataRoleBindingsSchema.parse(row.dataRoleBindings ?? []),
    ),
  );
});

adminTaskTypeRoutes.get('/:slug', async (c) => {
  const db = getDb();
  const row = await findDefinition(db, c.req.param('slug'));
  if (!row) throw new HttpError(404, 'Task type not found');
  const [catalog, switches, modules] = await Promise.all([
    loadCatalog(db),
    readSwitches(),
    readModuleStates(db),
  ]);
  const derived =
    row.runListStrategy === 'derived'
      ? await db.transaction((tx) =>
          readDerivedDefinition(tx, row, registeredCategoryIds(), {
            predicates: executionPredicates(),
          }),
        )
      : null;
  const compositionIssues =
    row.source === 'admin' && row.runListStrategy !== 'derived' && catalog.synced
      ? validateComposition(row.stepIds ?? [], mergePromptStepCatalog(catalog, row).composable, {
          requiresRepository: row.requiresRepository,
          executionContract: row.executionContract,
          predicates: executionPredicates(),
        })
      : [];
  const promptStepIssues =
    row.source === 'admin' && row.runListStrategy !== 'derived' && catalog.synced
      ? checkPromptSteps(
          {
            slug: row.slug,
            stepIds: row.stepIds ?? [],
            requiresRepository: row.requiresRepository,
          },
          parsePromptSteps(row.promptSteps),
          catalog,
          registeredCategoryIds(),
        )
      : [];
  return c.json({
    taskType: { ...row, editableFields: editableFieldsOf(row) },
    availability: availabilityOf(row, switches, catalog, modules, derived?.base),
    ...(derived
      ? {
          diagnostics: {
            eligibility: derived.eligibility,
            revision: derived.revision,
            candidates: derived.candidates,
            issues: derived.issues,
            defaultIssues: derived.defaultIssues,
            warnings: derived.warnings,
            catalogFingerprint: derived.catalogFingerprint,
          },
        }
      : {}),
    compositionIssues,
    promptStepIssues,
  });
});

adminTaskTypeRoutes.post('/', async (c) => {
  const raw: unknown = await c.req.json();
  const rawSlug = (raw as { slug?: unknown } | null)?.slug;
  if (typeof rawSlug === 'string' && BUILTIN_SLUGS.has(rawSlug)) {
    throw new HttpError(409, 'That slug belongs to a built-in type');
  }
  const body =
    (raw as { runListStrategy?: unknown } | null)?.runListStrategy === 'derived'
      ? derivedTaskTypeCreateSchema.parse(raw)
      : customTaskTypeCreateSchema.parse(raw);
  const db = getDb();
  if (await findDefinition(db, body.slug)) throw new HttpError(409, 'That slug is already taken');
  if ('runListStrategy' in body) {
    const outcome = await db.transaction(async (tx) => {
      const [base] = await tx
        .select()
        .from(schema.taskTypeDefinitions)
        .where(eq(schema.taskTypeDefinitions.slug, body.baseSlug))
        .for('share');
      const values = {
        ...body,
        source: 'admin',
        requiresRepository: body.requiresRepository ?? base?.requiresRepository ?? true,
        preAnswerDefaults: body.preAnswerDefaults ?? {},
        stepLoopLimitDefaults: body.stepLoopLimitDefaults ?? {},
        promptSteps: body.promptSteps ?? {},
      };
      const diagnostics = await readDerivedDefinition(tx, values, registeredCategoryIds(), {
        predicates: executionPredicates(),
      });
      const portIssues = dataRoleDraftIssues(
        diagnostics.candidates,
        diagnostics.catalog.composable,
        body.dataRoleBindings,
        { catalog: diagnostics.catalog.composable, predicates: executionPredicates() },
      );
      if (portIssues.length)
        return { invalid: { error: 'Invalid data role bindings', issues: portIssues } } as const;
      if (!diagnostics.plan || diagnostics.defaultIssues.length)
        return {
          invalid: {
            error: 'Invalid derived task type',
            issues: [...diagnostics.issues, ...diagnostics.defaultIssues],
            warnings: diagnostics.warnings,
          },
        } as const;
      const [created] = await tx
        .insert(schema.taskTypeDefinitions)
        .values({
          ...values,
          stepIds: null,
          description: body.description ?? null,
          fixLoop: null,
          enabled: body.enabled ?? true,
          selectable: body.selectable ?? true,
          sortOrder: body.sortOrder ?? 0,
          contentHash: null,
        })
        .onConflictDoNothing()
        .returning();
      if (!created) throw new HttpError(409, 'That slug is already taken');
      const event: AuditEvent = {
        actorUserId: c.get('userId'),
        action: 'task_type.create',
        targetType: 'task_type',
        metadata: { slug: body.slug, stepCount: diagnostics.stepIds.length },
      };
      await insertAuditEvent(tx, event);
      return { created, event, warnings: diagnostics.warnings } as const;
    });
    if ('invalid' in outcome) return c.json(outcome.invalid, 400);
    logAuditEvent(outcome.event);
    return c.json(
      {
        taskType: { ...outcome.created, editableFields: editableFieldsOf(outcome.created) },
        warnings: outcome.warnings,
      },
      201,
    );
  }
  const catalog = await loadCatalog(db);
  requireSynced(catalog);
  const promptSteps = body.promptSteps ?? {};
  const promptIssues = checkPromptSteps(body, promptSteps, catalog, registeredCategoryIds());
  if (promptIssues.length > 0) {
    return c.json({ error: 'Invalid prompt steps', issues: promptIssues }, 400);
  }
  const { composable } = mergePromptStepCatalog(catalog, {
    slug: body.slug,
    source: 'admin',
    requiresRepository: body.requiresRepository,
    promptSteps,
  });
  const issues = validateComposition(body.stepIds, composable, {
    requiresRepository: body.requiresRepository,
    executionContract: undefined,
    predicates: executionPredicates(),
  });
  if (issues.length > 0) return c.json({ error: 'Invalid step composition', issues }, 400);
  const portIssues = dataRoleDraftIssues(
    [{ executionPath: null, stepIds: body.stepIds }],
    composable,
    body.dataRoleBindings,
    { catalog: composable, predicates: executionPredicates() },
  );
  if (portIssues.length)
    return c.json({ error: 'Invalid data role bindings', issues: portIssues }, 400);
  const defaultIssues = validateTaskTypeDefaults(body, composable);
  if (defaultIssues.length > 0) {
    return c.json({ error: 'Invalid defaults', issues: defaultIssues }, 400);
  }
  const event: AuditEvent = {
    actorUserId: c.get('userId'),
    action: 'task_type.create',
    targetType: 'task_type',
    metadata: { slug: body.slug, stepCount: body.stepIds.length },
  };
  const created = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(schema.taskTypeDefinitions)
      .values({
        slug: body.slug,
        displayName: body.displayName,
        description: body.description ?? null,
        runListStrategy: 'static',
        stepIds: body.stepIds,
        dataRoleBindings: body.dataRoleBindings ?? null,
        preAnswerDefaults: body.preAnswerDefaults ?? {},
        stepLoopLimitDefaults: body.stepLoopLimitDefaults ?? {},
        promptSteps,
        fixLoop: null,
        enabled: body.enabled ?? true,
        selectable: body.selectable ?? true,
        source: 'admin',
        requiresRepository: body.requiresRepository,
        sortOrder: body.sortOrder ?? 0,
        contentHash: null,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) throw new HttpError(409, 'That slug is already taken');
    await insertAuditEvent(tx, event);
    return created;
  });
  logAuditEvent(event);
  return c.json({ taskType: { ...created, editableFields: editableFieldsOf(created) } }, 201);
});

adminTaskTypeRoutes.patch('/:slug', async (c) => {
  const slug = c.req.param('slug');
  const raw: unknown = await c.req.json();
  const db = getDb();
  // Locked and reread, so two concurrent edits cannot each validate against the same stale row.
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.taskTypeDefinitions)
      .where(eq(schema.taskTypeDefinitions.slug, slug))
      .for('update');
    if (!row) throw new HttpError(404, 'Task type not found');
    const patchSchema =
      row.runListStrategy === 'derived'
        ? taskTypePatchSchema
        : taskTypePatchSchema.omit({ changes: true });
    const parsed: z.infer<typeof taskTypePatchSchema> = patchSchema.parse(raw);
    const { expectedUpdatedAt, ...body } = parsed;
    const fields = Object.keys(body);
    // A JS Date holds milliseconds and the column microseconds, so the two are compared as Dates.
    if (
      expectedUpdatedAt !== undefined &&
      row.updatedAt.getTime() !== Date.parse(expectedUpdatedAt)
    ) {
      return { changed: row } as const;
    }
    const allowed = allowedFields(row);
    const refused = allowed ? fields.filter((f) => !allowed.includes(f)) : [];
    if (refused.length > 0) {
      throw new HttpError(400, `Cannot change ${refused.join(', ')} on this task type`);
    }
    if (row.runListStrategy === 'derived') {
      const merged = { ...row, ...body };
      const diagnostics = await readDerivedDefinition(tx, merged, registeredCategoryIds(), {
        predicates: executionPredicates(),
      });
      const structural =
        body.changes !== undefined ||
        body.promptSteps !== undefined ||
        body.dataRoleBindings !== undefined;
      // A malformed/unavailable guard is a save diagnostic, never an uncaught
      // data-edge exception. Flat metadata edits retain their repair semantics.
      if (
        structural &&
        diagnostics.issues.some((issue) => issue.kind === 'invalid-execution-contract')
      )
        return {
          invalid: { error: 'Invalid derived task type', issues: diagnostics.issues },
        } as const;
      const portIssues = structural
        ? dataRoleDraftIssues(
            diagnostics.candidates,
            diagnostics.catalog.composable,
            dataRoleBindingsSchema.parse(merged.dataRoleBindings ?? []),
            {
              executionContract: merged.executionContract,
              catalog: diagnostics.catalog.composable,
              predicates: executionPredicates(),
            },
          )
        : [];
      if (
        (body.changes !== undefined ||
          body.dataRoleBindings !== undefined ||
          body.promptSteps !== undefined) &&
        portIssues.length
      )
        return { invalid: { error: 'Invalid data role bindings', issues: portIssues } } as const;
      const explicitDefaultIssues = diagnostics.defaultIssues.filter((issue) =>
        issue.kind === 'loop-limit-not-editable'
          ? body.stepLoopLimitDefaults !== undefined
          : body[issue.field] !== undefined,
      );
      if ((structural && !diagnostics.plan) || explicitDefaultIssues.length)
        return {
          invalid: {
            error: 'Invalid derived task type',
            issues: [...diagnostics.issues, ...explicitDefaultIssues],
            warnings: diagnostics.warnings,
          },
        } as const;
      const [updated] = await tx
        .update(schema.taskTypeDefinitions)
        .set({ ...body, updatedAt: new Date() })
        .where(eq(schema.taskTypeDefinitions.slug, slug))
        .returning();
      if (!updated) throw new HttpError(404, 'Task type not found');
      const event: AuditEvent = {
        actorUserId: c.get('userId'),
        action: 'task_type.update',
        targetType: 'task_type',
        metadata: { slug, fields },
      };
      await insertAuditEvent(tx, event);
      return {
        updated,
        event,
        warnings: [...diagnostics.warnings, ...diagnostics.defaultIssues],
      } as const;
    }
    // A removed step takes its preset and loop limit with it, unless the request sends that map itself.
    const dropped: Partial<Pick<DefinitionRow, 'preAnswerDefaults' | 'stepLoopLimitDefaults'>> = {};
    if (body.stepIds !== undefined && body.preAnswerDefaults === undefined) {
      const kept = withoutRemovedSteps(row.preAnswerDefaults, body.stepIds);
      if (kept) dropped.preAnswerDefaults = kept;
    }
    if (body.stepIds !== undefined && body.stepLoopLimitDefaults === undefined) {
      const kept = withoutRemovedSteps(row.stepLoopLimitDefaults, body.stepIds);
      if (kept) dropped.stepLoopLimitDefaults = kept;
    }
    if (
      body.dataRoleBindings !== undefined ||
      body.stepIds !== undefined ||
      body.requiresRepository !== undefined ||
      body.promptSteps !== undefined ||
      body.preAnswerDefaults !== undefined ||
      body.stepLoopLimitDefaults !== undefined
    ) {
      const catalog = await loadCatalog(db);
      requireSynced(catalog);
      const stepIds = body.stepIds ?? row.stepIds ?? [];
      const requiresRepository = body.requiresRepository ?? row.requiresRepository;
      const promptSteps = body.promptSteps ?? parsePromptSteps(row.promptSteps);
      if (
        body.stepIds !== undefined ||
        body.requiresRepository !== undefined ||
        body.promptSteps !== undefined
      ) {
        const promptIssues = checkPromptSteps(
          { slug, stepIds, requiresRepository },
          promptSteps,
          catalog,
          registeredCategoryIds(),
        );
        if (promptIssues.length > 0) {
          return { invalid: { error: 'Invalid prompt steps', issues: promptIssues } } as const;
        }
      }
      const { composable } = mergePromptStepCatalog(catalog, {
        slug,
        source: row.source,
        requiresRepository,
        promptSteps,
      });
      if (
        body.stepIds !== undefined ||
        body.requiresRepository !== undefined ||
        body.promptSteps !== undefined
      ) {
        const issues = validateComposition(stepIds, composable, {
          requiresRepository,
          executionContract: row.executionContract,
          predicates: executionPredicates(),
        });
        if (issues.length > 0) {
          return { invalid: { error: 'Invalid step composition', issues } } as const;
        }
      }
      const portIssues = dataRoleDraftIssues(
        [{ executionPath: null, stepIds }],
        composable,
        dataRoleBindingsSchema.parse(body.dataRoleBindings ?? row.dataRoleBindings ?? []),
        {
          executionContract: row.executionContract,
          catalog: composable,
          predicates: executionPredicates(),
        },
      );
      if (
        portIssues.length &&
        (body.dataRoleBindings !== undefined ||
          body.stepIds !== undefined ||
          body.promptSteps !== undefined)
      )
        return { invalid: { error: 'Invalid data role bindings', issues: portIssues } } as const;
      const defaultIssues = validateTaskTypeDefaults(
        {
          stepIds,
          preAnswerDefaults:
            body.preAnswerDefaults ?? dropped.preAnswerDefaults ?? row.preAnswerDefaults,
          stepLoopLimitDefaults:
            body.stepLoopLimitDefaults ??
            dropped.stepLoopLimitDefaults ??
            row.stepLoopLimitDefaults,
        },
        composable,
      );
      if (defaultIssues.length > 0) {
        return { invalid: { error: 'Invalid defaults', issues: defaultIssues } } as const;
      }
    }
    const [updated] = await tx
      .update(schema.taskTypeDefinitions)
      .set({ ...body, ...dropped, updatedAt: new Date() })
      .where(eq(schema.taskTypeDefinitions.slug, slug))
      .returning();
    if (!updated) throw new HttpError(404, 'Task type not found');
    const event: AuditEvent = {
      actorUserId: c.get('userId'),
      action: 'task_type.update',
      targetType: 'task_type',
      metadata: { slug, fields: [...fields, ...Object.keys(dropped)] },
    };
    await insertAuditEvent(tx, event);
    return { updated, event } as const;
  });
  const changed = outcome.changed;
  if (changed) {
    return c.json(
      {
        error: 'This task type was changed since it was loaded',
        code: 'task_type_changed',
        taskType: { ...changed, editableFields: editableFieldsOf(changed) },
      },
      409,
    );
  }
  if ('invalid' in outcome) return c.json(outcome.invalid, 400);
  const updated = outcome.updated;
  if (!updated) throw new HttpError(404, 'Task type not found');
  logAuditEvent(outcome.event);
  return c.json({
    taskType: { ...updated, editableFields: editableFieldsOf(updated) },
    ...('warnings' in outcome ? { warnings: outcome.warnings } : {}),
  });
});

adminTaskTypeRoutes.delete('/:slug', async (c) => {
  const slug = c.req.param('slug');
  const db = getDb();
  const event: AuditEvent = {
    actorUserId: c.get('userId'),
    action: 'task_type.delete',
    targetType: 'task_type',
    metadata: { slug },
  };
  // The row lock pairs with the create path's FOR SHARE read, so a task cannot be inserted between the check and the delete.
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.taskTypeDefinitions)
      .where(eq(schema.taskTypeDefinitions.slug, slug))
      .for('update');
    if (!row) throw new HttpError(404, 'Task type not found');
    if (row.source !== 'admin') {
      throw new HttpError(400, 'Only custom task types can be deleted; disable this one instead');
    }
    const [used] = await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(eq(schema.tasks.type, slug))
      .limit(1);
    if (used) throw new HttpError(409, 'Tasks of this type exist; disable it instead');
    await tx.delete(schema.taskTypeDefinitions).where(eq(schema.taskTypeDefinitions.slug, slug));
    await insertAuditEvent(tx, event);
  });
  logAuditEvent(event);
  return c.body(null, 204);
});

export const taskTypeRoutes = new Hono<AppEnv>();
taskTypeRoutes.use('*', requireAuth);

taskTypeRoutes.get('/', async (c) => {
  const db = getDb();
  const [rows, catalog, switches, modules] = await Promise.all([
    db
      .select()
      .from(schema.taskTypeDefinitions)
      .where(
        and(
          eq(schema.taskTypeDefinitions.enabled, true),
          eq(schema.taskTypeDefinitions.selectable, true),
        ),
      )
      .orderBy(asc(schema.taskTypeDefinitions.sortOrder), asc(schema.taskTypeDefinitions.slug)),
    loadCatalog(db),
    readSwitches(),
    readModuleStates(db),
  ]);
  // Rows behind a switch that is off stay listed, unavailable with that reason, so the form can say why.
  const base = rows.some((row) => row.runListStrategy === 'derived')
    ? await findDefinition(db, 'workflow')
    : undefined;
  const taskTypes = rows.map((row) => {
    const derived =
      row.runListStrategy === 'derived'
        ? inspectDerivedDefinition(row, base, catalog, undefined, executionPredicates())
        : null;
    const availability = availabilityOf(row, switches, catalog, modules, base);
    return publicTaskTypeSchema.parse({
      slug: row.slug,
      displayName: row.displayName,
      description: row.description,
      requiresRepository: row.requiresRepository,
      sortOrder: row.sortOrder,
      restoresDatabase: acceptsSavedDatabase(
        row.slug,
        restoresDatabase({ ...row, stepIds: derived?.stepIds ?? row.stepIds }),
      ),
      dispatchesCli: dispatchesCliOf(row, catalog),
      available: availability.available,
      ...(derived ? { warnings: derived.warnings } : {}),
      ...(availability.available
        ? {}
        : {
            reason: availability.reason,
            missingStepIds: availability.missingStepIds,
            modules: availability.modules,
          }),
    });
  });
  return c.json({ taskTypes });
});

taskTypeRoutes.get('/:slug/saved-step-clis', async (c) => {
  const db = getDb();
  const slug = c.req.param('slug');
  const definition = await definitionForCreate(db, slug, { locked: false, generic: true });
  const flags = withTaskCustomSteps(await loadStepFlags(db), {
    type: slug,
    requiresRepository: definition.requiresRepository,
    runListSnapshot: definition.candidateStepIds ?? definition.runListSnapshot,
    customSteps: definition.customSteps,
  });
  const upcoming = await buildUpcomingCliSteps(
    db,
    flags,
    c.get('userId'),
    null,
    slug,
    [],
    false,
    definition.candidateStepIds ?? definition.runListSnapshot,
  );
  const holdsSaved = (values: Record<string, string | null> | undefined) =>
    Object.values(values ?? {}).some((value) => value !== null);
  const steps = upcoming.filter(
    (step) =>
      step.preferredCliProviderId !== null ||
      holdsSaved(step.cliRoleProviders) ||
      holdsSaved(step.miningSeatProviders),
  );
  const providers = await db.query.cliProviders.findMany({
    where: eq(schema.cliProviders.userId, c.get('userId')),
    columns: { id: true, name: true, enabled: true, createdAt: true },
  });
  const museAllowed = await canUseMuseCode(c.get('userId'), (key) => configService.getFresh(key));
  return c.json({
    steps,
    defaultProviderId:
      resolveDefaultCliProvider(providers.filter((p) => p.name !== 'muse-code' || museAllowed))
        ?.id ?? null,
  });
});
