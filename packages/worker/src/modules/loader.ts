import { assertMatchingOutputDeclaration } from '../step-engine/step-output-contract.js';
import { fixConsumerCapability } from '../step-engine/fix-consumer-capability.js';
import type { Redis } from 'ioredis';
import type { Database } from '@haive/database';
import { CLI_ROLE_ID_MAX_LENGTH, logger } from '@haive/shared';
import { safeErrorMessage, scrubErrorPaths } from '@haive/shared/logger';
import {
  isModuleStepId,
  MODULE_RUNTIME_REASON_MAX,
  MODULES_LOADED_WORKER_KEY,
  moduleManifestSchema,
  modulePackageId,
  modulePredicateIdSchema,
  moduleStepId,
  moduleExecutionPredicates,
  STEP_ID_MAX_LENGTH,
  type ModuleExecutionPredicates,
  type ComposableStepEntry,
  type ExecutionCompositionIssue,
  type ModuleManifest,
  type ModuleRuntime,
  type ModuleSource,
  type TaskTypeDefaultsIssue,
} from '@haive/shared/modularity';
import {
  openModuleDatabase,
  type ModuleSchemaContext,
  type ModuleTeardownContext,
} from '@haive/shared/module-db';
import { getDb } from '../db.js';
import { getBullRedis } from '../redis.js';
import type { StepRegistry } from '../step-engine/registry.js';
import type { StepDefinition } from '@haive/shared/step';
import { emitsLoop } from '../step-engine/steps/index.js';
import { FIX_LOOP_TARGET_STEP_ID } from '../step-engine/steps/workflow/_fix-loop.js';
import {
  markModuleSchemaFailed,
  markModuleSchemaReady,
  markModuleSchemaUnready,
  markModuleTeardownRunning,
  moduleSchemaFailed,
  moduleSchemaUnready,
  moduleTeardownRunning,
} from './schema-ready.js';

export type { ModuleSchemaContext, ModuleTeardownContext };

export type ModuleJobContext = {
  moduleId: string;
  connection: Redis;
  logger: ReturnType<typeof logger.child>;
};

export type WorkerModuleEntry = {
  packageName: string;
  source?: ModuleSource;
  manifest: unknown;
  steps?: readonly StepDefinition[];
  executionPredicates?: ModuleExecutionPredicates;
  ensureSchema?: (ctx: ModuleSchemaContext) => Promise<void>;
  jobs?: (ctx: ModuleJobContext) => Promise<() => Promise<void>>;
  teardown?: (ctx: ModuleTeardownContext) => Promise<void>;
};

export type LoadedWorkerModule = {
  packageName: string;
  source?: ModuleSource;
  manifest: ModuleManifest;
  stepIds: string[];
  composable: ComposableStepEntry[];
  predicates?: ReadonlyMap<string, NonNullable<StepDefinition['guardPredicates']>[string]>;
};

export type ModuleTaskTypeOutcome = {
  seeded: string[];
  conflicts: { slug: string; heldBy: string }[];
  invalid?: {
    slug: string;
    issues: (
      | TaskTypeDefaultsIssue
      | ExecutionCompositionIssue
      | { kind: 'invalid-data-role-binding'; stepId: string; input: string; message: string }
    )[];
  }[];
};

const namespaced = (moduleId: string, localId: string) => `module.${moduleId}.${localId}`;

export function registerModuleSteps(
  registry: StepRegistry,
  entries: readonly WorkerModuleEntry[],
): LoadedWorkerModule[] {
  const manifests: ModuleManifest[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const parsed = moduleManifestSchema.safeParse(entry.manifest);
    if (!parsed.success) {
      throw new Error(
        `Invalid manifest in module ${entry.packageName}: ${parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
      );
    }
    if (modulePackageId(entry.packageName) !== parsed.data.id) {
      throw new Error(
        `Module ${entry.packageName} declares id "${parsed.data.id}"; its package must be named @haive/module-${parsed.data.id} or @haive-module/${parsed.data.id}`,
      );
    }
    if (seen.has(parsed.data.id)) {
      throw new Error(`Duplicate module id "${parsed.data.id}" (${entry.packageName})`);
    }
    seen.add(parsed.data.id);
    manifests.push(parsed.data);
  }

  return entries.map((entry, index) => {
    const manifest = manifests[index]!;
    const moduleId = manifest.id;
    const declarations = moduleExecutionPredicates(moduleId, entry.executionPredicates);
    const localDefs = new Map<string, StepDefinition>();
    const stepIds: string[] = [];
    const predicates = new Map<string, NonNullable<StepDefinition['guardPredicates']>[string]>();
    for (const def of entry.steps ?? []) {
      const localId = def.metadata.id;
      const id = moduleStepId(moduleId, localId);
      if (id === null) {
        throw new Error(
          `Module ${moduleId} step "${localId}" is not a valid local step id: it must start with a lowercase letter or digit, use only a-z, 0-9, _ and -, and the namespaced id must be at most ${STEP_ID_MAX_LENGTH} characters`,
        );
      }
      for (const role of def.metadata.cliRoles ?? []) {
        if (role.id.length > CLI_ROLE_ID_MAX_LENGTH) {
          throw new Error(
            `Module ${moduleId} step "${localId}" cliRoles id "${role.id}" must be at most ${CLI_ROLE_ID_MAX_LENGTH} characters`,
          );
        }
      }
      try {
        registry.register({
          ...def,
          metadata: { ...def.metadata, id, workflowType: `module.${moduleId}` },
        } as StepDefinition);
      } catch (err) {
        throw new Error(
          `Module ${moduleId} cannot register step "${localId}": ${
            err instanceof Error ? err.message : String(err)
          }`,
          { cause: err },
        );
      }
      if (def.fixConsumer !== undefined && def.agentMining !== undefined)
        logger.warn(
          { stepId: id },
          'fix consumer capability withheld: fan-out cannot capture repair evidence',
        );
      for (const [predicateId, predicate] of Object.entries(def.guardPredicates ?? {})) {
        const id = namespaced(moduleId, predicateId);
        if (
          !modulePredicateIdSchema.safeParse(id).success ||
          predicates.has(id) ||
          typeof predicate.evaluate !== 'function' ||
          typeof predicate.argsSchema?.safeParse !== 'function'
        )
          throw new Error(
            `Module ${moduleId} invalid or duplicate executable predicate ${predicateId}`,
          );
        const declaration = declarations.get(id);
        if (!declaration)
          throw new Error(
            `Module ${moduleId} executable predicate ${predicateId} has no declaration`,
          );
        // Identity includes refinements/transforms that a serialized schema cannot compare.
        // Both exports must import the same schema constant from a schema-only file.
        if (declaration.argsSchema !== predicate.argsSchema)
          throw new Error(`Module ${moduleId} predicate ${predicateId} schema mismatch`);
        predicates.set(id, predicate);
      }
      localDefs.set(localId, def);
      stepIds.push(id);
    }

    for (const id of declarations.keys()) {
      if (!predicates.has(id))
        throw new Error(`Module ${moduleId} predicate ${id} has no evaluator`);
    }

    for (const localId of Object.keys(manifest.miningSeats ?? {})) {
      const def = localDefs.get(localId);
      if (!def) {
        throw new Error(
          `Module ${moduleId} mining seats step "${localId}" is not one of its steps`,
        );
      }
      if (!def.agentMining) {
        throw new Error(
          `Module ${moduleId} mining seats step "${localId}" must export agentMining`,
        );
      }
      const roleIds = new Set((def.metadata.cliRoles ?? []).map((role) => role.id));
      const shared = manifest.miningSeats![localId]!.find((seat) => roleIds.has(seat.id));
      if (shared) {
        throw new Error(
          `Module ${moduleId} mining seats step "${localId}" reuses cliRoles id "${shared.id}"`,
        );
      }
    }

    for (const [localId, def] of localDefs) {
      if (
        (def.providesRoles?.length || def.consumesRoles?.length) &&
        !manifest.composableSteps?.some((e) => e.stepId === localId)
      )
        throw new Error(
          `Module ${moduleId} role step ${localId} needs a matching composable declaration`,
        );
    }
    const composable = (manifest.composableSteps ?? []).map((composableEntry) => {
      const def = localDefs.get(composableEntry.stepId);
      if (!def) {
        throw new Error(
          `Module ${moduleId} composable step "${composableEntry.stepId}" is not one of its steps`,
        );
      }
      const named = `Module ${moduleId} composable step "${composableEntry.stepId}"`;
      try {
        assertMatchingOutputDeclaration(def, composableEntry);
      } catch (err) {
        throw new Error(
          `${named} output declaration does not match its manifest (${err instanceof Error ? err.message : 'invalid declaration'})`,
          { cause: err },
        );
      }
      // The runner still routes loop_back to the core implement step whatever a catalog entry says.
      if (def.reviseLoop) {
        throw new Error(`${named} uses reviseLoop, which cannot be composed yet`);
      }
      if (
        (emitsLoop(def) ||
          (def.replaces?.length && composableEntry.loopTargetStepId !== undefined)) &&
        composableEntry.loopTargetStepId !== FIX_LOOP_TARGET_STEP_ID
      ) {
        throw new Error(
          `${named} loops back to ${FIX_LOOP_TARGET_STEP_ID}; declare that as loopTargetStepId`,
        );
      }
      if (
        !emitsLoop(def) &&
        !def.replaces?.length &&
        composableEntry.loopTargetStepId !== undefined
      ) {
        throw new Error(`${named} declares a loop target but does not loop`);
      }
      return {
        ...composableEntry,
        fixConsumer: fixConsumerCapability(def),
        stepId: namespaced(moduleId, composableEntry.stepId),
      };
    });

    for (const seed of manifest.taskTypes ?? []) {
      const unregistered = (seed.stepIds ?? []).find(
        (id) => isModuleStepId(id) && !stepIds.includes(id),
      );
      if (unregistered !== undefined) {
        throw new Error(
          `Module ${moduleId} task type "${seed.slug}" step "${unregistered}" is not one of its steps`,
        );
      }
    }

    return {
      packageName: entry.packageName,
      source: entry.source,
      manifest,
      stepIds,
      composable,
      predicates,
    };
  });
}

async function bootstrapModuleSchema(
  db: Database,
  moduleId: string,
  ensureSchema: NonNullable<WorkerModuleEntry['ensureSchema']>,
): Promise<void> {
  let expired = false;
  let opened: Awaited<ReturnType<typeof openModuleDatabase>> | undefined;
  let closing: Promise<void> | undefined;
  const closeOnce = (): Promise<void> => {
    if (!opened) return Promise.resolve();
    closing ??= opened.close();
    return closing;
  };
  const expiredError = () =>
    new Error(
      `the schema setup did not finish within ${Math.round(MODULE_SCHEMA_ENSURE_TIMEOUT_MS / 1000)} s`,
    );
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      void closeOnce()
        .catch(() => undefined)
        .then(() => reject(expiredError()));
    }, MODULE_SCHEMA_ENSURE_TIMEOUT_MS);
  });
  const body = (async () => {
    opened = await openModuleDatabase(db, moduleId);
    if (expired) {
      await closeOnce();
      throw expiredError();
    }
    try {
      await ensureSchema({
        moduleId,
        sql: opened.sql,
        withSchemaLock: opened.withSchemaLock,
      });
    } finally {
      await closeOnce();
    }
  })();
  try {
    await Promise.race([body, deadline]);
    if (expired) throw expiredError();
  } catch (err) {
    throw new Error(
      `Module ${moduleId} schema bootstrap failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
  }
}

export type ModuleSchemaOutcome = 'ok' | 'none' | 'deactivated' | 'pending';

export async function ensureModuleSchemas(
  db: Database,
  loaded: readonly LoadedWorkerModule[],
  entries: readonly WorkerModuleEntry[],
  deactivated: ReadonlySet<string>,
): Promise<Record<string, ModuleSchemaOutcome>> {
  const result: Record<string, ModuleSchemaOutcome> = {};
  for (const [index, module] of loaded.entries()) {
    const moduleId = module.manifest.id;
    const ensureSchema = entries[index]?.ensureSchema;
    if (!ensureSchema) {
      result[moduleId] = 'none';
      continue;
    }
    // A restart after Tear down must not re-create the schema the teardown dropped.
    if (deactivated.has(moduleId)) {
      result[moduleId] = 'deactivated';
      markModuleSchemaUnready(moduleId);
      continue;
    }
    const ensuring = bootstrapModuleSchema(db, moduleId, ensureSchema);
    if (await settledWithinStartWait(moduleId, ensuring)) {
      result[moduleId] = 'ok';
    } else {
      result[moduleId] = 'pending';
      bootEnsuresRunning.add(moduleId);
      markModuleSchemaUnready(moduleId);
      void ensuring
        .then(
          () => markModuleSchemaReady(moduleId),
          (err: unknown) => {
            logger.warn(
              { err, module: moduleId },
              'module schema bootstrap failed after boot went on without it',
            );
          },
        )
        .finally(() => bootEnsuresRunning.delete(moduleId));
    }
  }
  return result;
}

export const MODULE_JOBS_RECONCILE_MS = 15_000;
export const MODULE_SCHEMA_ENSURE_TIMEOUT_MS = 10 * 60_000;
export const MODULE_JOB_START_WAIT_MS = 10_000;
export const MODULE_JOB_STOP_WAIT_MS = 10_000;
export const MODULE_SHUTDOWN_WAIT_MS = 5_000;
export const MODULE_REACTIVATION_ATTEMPTS = 3;

function warnStartOutlivedWait(moduleId: string): void {
  logger.warn(
    { module: moduleId, waitMs: MODULE_JOB_START_WAIT_MS },
    `module schema or jobs still starting after ${MODULE_JOB_START_WAIT_MS / 1000} s; going on without them`,
  );
}

// True when `work` settles within the start wait (a failure rejects); false when the wait ends first, `work` goes on.
function settledWithinStartWait(moduleId: string, work: Promise<unknown>): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => {
      warnStartOutlivedWait(moduleId);
      resolve(false);
    }, MODULE_JOB_START_WAIT_MS);
    void work.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// Stops of jobs that started after their deadline and have not succeeded yet, per module; a teardown waits for them too.
const lateStops = new Map<string, Set<() => Promise<void>>>();
const lateStopsRunning = new Map<() => Promise<void>, Promise<void>>();

function runLateStop(moduleId: string, stop: () => Promise<void>): Promise<void> {
  const running = lateStopsRunning.get(stop);
  if (running) return running;
  const run = (async () => stop())()
    .then(() => {
      const stops = lateStops.get(moduleId);
      stops?.delete(stop);
      if (stops?.size === 0) lateStops.delete(moduleId);
    })
    .catch((err: unknown) => {
      logger.warn(
        { err, module: moduleId },
        'module jobs that started after their deadline failed to stop',
      );
    })
    .finally(() => {
      lateStopsRunning.delete(stop);
    });
  lateStopsRunning.set(stop, run);
  return run;
}

function retryLateStops(): Promise<void> {
  const runs: Promise<void>[] = [];
  for (const [moduleId, stops] of lateStops) {
    for (const stop of [...stops]) runs.push(runLateStop(moduleId, stop));
  }
  return Promise.all(runs).then(() => undefined);
}

// `jobs` that has not returned within a schema ensure's deadline counts as failed; what it starts later is stopped at once.
function startJobsWithinDeadline(
  moduleId: string,
  jobs: NonNullable<WorkerModuleEntry['jobs']>,
): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(
        new Error(
          `the jobs did not start within ${Math.round(MODULE_SCHEMA_ENSURE_TIMEOUT_MS / 1000)} s`,
        ),
      );
    }, MODULE_SCHEMA_ENSURE_TIMEOUT_MS);
    void (async () =>
      jobs({
        moduleId,
        connection: getBullRedis(),
        logger: logger.child({ module: moduleId }),
      }))().then(
      (stop) => {
        clearTimeout(timer);
        if (!expired) {
          resolve(stop);
          return;
        }
        logger.warn(
          { module: moduleId },
          'module jobs started after their deadline; stopping them',
        );
        const stops = lateStops.get(moduleId) ?? new Set();
        stops.add(stop);
        lateStops.set(moduleId, stops);
        void runLateStop(moduleId, stop);
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (!expired) {
          reject(err);
          return;
        }
        logger.warn({ err, module: moduleId }, 'module jobs failed to start after their deadline');
      },
    );
  });
}

const jobsStarted = new Set<string>();
// A teardown can begin and end between two passes, so no pass need have seen the deactivation.
const tornDown = new Set<string>();
// Boot went on without these schema ensures; until each settles, no teardown may drop the schema under it.
const bootEnsuresRunning = new Set<string>();

export const moduleJobsStarted = (moduleId: string): boolean =>
  jobsStarted.has(moduleId) || bootEnsuresRunning.has(moduleId) || lateStops.has(moduleId);

export { moduleTeardownRunning };

export function beginModuleTeardown(moduleId: string): () => void {
  tornDown.add(moduleId);
  return markModuleTeardownRunning(moduleId);
}

export type ModuleJobsHandle = {
  reconcile: (
    deactivated: ReadonlySet<string>,
    stamps?: ReadonlyMap<string, number>,
  ) => Promise<void>;
  stopAll: () => Promise<void>;
  shutdown: (inFlightPass: Promise<void> | null) => Promise<void>;
};

export async function startModuleJobs(
  loaded: readonly LoadedWorkerModule[],
  entries: readonly WorkerModuleEntry[],
  deactivated: ReadonlySet<string> = new Set(),
): Promise<ModuleJobsHandle> {
  const stops = new Map<string, () => Promise<void>>();
  // A stop need not be idempotent: later callers wait on one still running, never call it again.
  const stopping = new Map<string, Promise<void>>();
  // A start the pass went on without still runs; no pass begins another for that module.
  const starting = new Set<string>();
  const pending = new Set(deactivated);
  // Display only: the last failed attempt of a module, for the worker report.
  const failures = new Map<
    string,
    { attempts: number; reason: string; phase: 'schema' | 'jobs' }
  >();
  // The deactivated set last given: boot, then each reconcile pass's.
  let current = deactivated;
  const runtimes = (): Record<string, ModuleRuntime> => {
    const out: Record<string, ModuleRuntime> = {};
    for (const [index, module] of loaded.entries()) {
      const entry = entries[index];
      const moduleId = module.manifest.id;
      if ((!entry?.jobs && !entry?.ensureSchema) || current.has(moduleId)) continue;
      const failure = failures.get(moduleId);
      const schema: ModuleRuntime['schema'] = !entry.ensureSchema
        ? 'none'
        : failure?.phase === 'schema'
          ? 'failed'
          : moduleSchemaUnready(moduleId)
            ? 'pending'
            : 'ready';
      const jobs: ModuleRuntime['jobs'] = !entry.jobs
        ? 'none'
        : stops.has(moduleId)
          ? 'running'
          : 'stopped';
      const attempts = failure?.attempts ?? 0;
      const state: ModuleRuntime['state'] =
        attempts >= MODULE_REACTIVATION_ATTEMPTS
          ? 'failed'
          : (schema === 'none' || schema === 'ready') &&
              (jobs === 'none' || jobs === 'running') &&
              !failure &&
              !starting.has(moduleId)
            ? 'ready'
            : 'pending';
      out[moduleId] = { state, schema, jobs, attempts, reason: failure?.reason ?? null };
    }
    return out;
  };
  // A pass saw these deactivated or activated again while their start still ran: that start's outcome is not an attempt.
  const endedWhileStarting = new Set<string>();
  let closing = false;
  // A start that ends once shutdown began is in no stop list, so it stops itself and answers false.
  const start = async (
    moduleId: string,
    jobs: NonNullable<WorkerModuleEntry['jobs']>,
  ): Promise<boolean> => {
    const stop = await startJobsWithinDeadline(moduleId, jobs);
    stops.set(moduleId, stop);
    jobsStarted.add(moduleId);
    if (!closing) return true;
    await stopJobs(moduleId);
    return false;
  };
  const stopJobs = (moduleId: string): Promise<void> => {
    const running = stopping.get(moduleId);
    if (running) return running;
    const bounded = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        logger.warn(
          { module: moduleId, waitMs: MODULE_JOB_STOP_WAIT_MS },
          `module jobs still stopping after ${MODULE_JOB_STOP_WAIT_MS / 1000} s; going on without them`,
        );
        resolve();
      }, MODULE_JOB_STOP_WAIT_MS);
      const ended = (): void => {
        clearTimeout(timer);
        stopping.delete(moduleId);
        resolve();
      };
      void (async () => stops.get(moduleId)!())().then(
        () => {
          stops.delete(moduleId);
          jobsStarted.delete(moduleId);
          // The pass that began this stop may have gone on without it.
          pending.add(moduleId);
          logger.info({ module: moduleId }, 'module jobs stopped');
          ended();
        },
        (err: unknown) => {
          logger.warn({ err, module: moduleId }, 'module jobs failed to stop');
          ended();
        },
      );
    });
    stopping.set(moduleId, bounded);
    return bounded;
  };
  const stopModules = async (moduleIds: readonly string[]): Promise<void> => {
    await Promise.all(moduleIds.map((moduleId) => stopJobs(moduleId)));
  };
  const stopAll = (): Promise<void> => {
    closing = true;
    return Promise.all([retryLateStops(), stopModules([...stops.keys()])]).then(() => undefined);
  };
  const shutdown = (inFlightPass: Promise<void> | null): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        logger.warn(
          {
            modules: [...new Set([...stopping.keys(), ...starting])],
            waitMs: MODULE_SHUTDOWN_WAIT_MS,
          },
          `module jobs still pending after ${MODULE_SHUTDOWN_WAIT_MS / 1000} s of shutdown; going on without them`,
        );
        resolve();
      }, MODULE_SHUTDOWN_WAIT_MS);
      void Promise.allSettled([inFlightPass, stopAll()]).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  const startAtBoot = async (
    moduleId: string,
    jobs: NonNullable<WorkerModuleEntry['jobs']>,
  ): Promise<void> => {
    jobsStarted.add(moduleId);
    starting.add(moduleId);
    const starts = start(moduleId, jobs).finally(() => {
      starting.delete(moduleId);
      endedWhileStarting.delete(moduleId);
      if (!stops.has(moduleId)) jobsStarted.delete(moduleId);
    });
    if (await settledWithinStartWait(moduleId, starts)) return;
    void starts.then(
      (started) => {
        if (started) {
          logger.info({ module: moduleId }, 'module jobs started after boot went on without them');
        }
        void republishReport(runtimes());
      },
      (err: unknown) => {
        pending.add(moduleId);
        logger.warn(
          { err, module: moduleId },
          'module jobs failed to start after boot went on without them; the first reconcile pass tries again',
        );
        void republishReport(runtimes());
      },
    );
  };
  for (const [index, module] of loaded.entries()) {
    const jobs = entries[index]?.jobs;
    if (!jobs) continue;
    const moduleId = module.manifest.id;
    if (deactivated.has(moduleId)) {
      logger.info(
        { module: moduleId },
        'module jobs not started: the module is deactivated or its schema setup is still running',
      );
      continue;
    }
    try {
      await startAtBoot(moduleId, jobs);
    } catch (err) {
      await stopAll();
      throw new Error(
        `Module ${moduleId} jobs failed to start: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  void republishReport(runtimes());

  const held = new Set<string>();
  // Attempts made so far by a reactivation the next pass is to try again; that try takes them.
  const attemptsMade = new Map<string, number>();
  // Every activate, deactivate and retry moves a module's updated_at, so one that fell between two passes shows as a changed stamp.
  const seenStamps = new Map<string, number>();
  const forgetAttempts = (moduleId: string): void => {
    attemptsMade.delete(moduleId);
    failures.delete(moduleId);
  };
  const stampChanged = (moduleId: string, stamp: number | undefined): boolean => {
    if (stamp === undefined) return false;
    const before = seenStamps.get(moduleId);
    seenStamps.set(moduleId, stamp);
    return before !== undefined && before !== stamp;
  };
  const reactivate = (
    moduleId: string,
    ensureSchema: WorkerModuleEntry['ensureSchema'],
    jobs: WorkerModuleEntry['jobs'],
  ): Promise<void> =>
    new Promise<void>((resolve) => {
      const attempt = (attemptsMade.get(moduleId) ?? 0) + 1;
      attemptsMade.delete(moduleId);
      starting.add(moduleId);
      void republishReport(runtimes());
      if (moduleSchemaFailed(moduleId)) markModuleSchemaUnready(moduleId);
      const timer = setTimeout(() => {
        warnStartOutlivedWait(moduleId);
        resolve();
      }, MODULE_JOB_START_WAIT_MS);
      void (async () => {
        let phase: 'schema' | 'jobs' = 'schema';
        try {
          if (ensureSchema) {
            await bootstrapModuleSchema(getDb(), moduleId, ensureSchema);
            markModuleSchemaReady(moduleId);
          }
          phase = 'jobs';
          if (jobs && (await start(moduleId, jobs))) {
            logger.info({ module: moduleId }, 'module jobs started: the module is active again');
          }
          failures.delete(moduleId);
        } catch (err) {
          if (endedWhileStarting.has(moduleId)) {
            logger.warn(
              { err, module: moduleId },
              'module schema or jobs failed to start after the module was deactivated or activated again; its attempts start afresh',
            );
          } else if (attempt < MODULE_REACTIVATION_ATTEMPTS) {
            failures.set(moduleId, { attempts: attempt, reason: failureReason(err), phase });
            attemptsMade.set(moduleId, attempt);
            pending.add(moduleId);
            logger.warn(
              { err, module: moduleId, attempt },
              `module schema or jobs failed to start (attempt ${attempt} of ${MODULE_REACTIVATION_ATTEMPTS}); trying again on the next pass`,
            );
          } else {
            failures.set(moduleId, { attempts: attempt, reason: failureReason(err), phase });
            markModuleSchemaFailed(moduleId);
            logger.error(
              { err, module: moduleId },
              'module schema or jobs failed to start; deactivate and reactivate the module to try again',
            );
          }
        } finally {
          if (!stops.has(moduleId)) jobsStarted.delete(moduleId);
          starting.delete(moduleId);
          endedWhileStarting.delete(moduleId);
          clearTimeout(timer);
          resolve();
          void republishReport(runtimes());
        }
      })();
    });
  const reconcile = async (
    nowDeactivated: ReadonlySet<string>,
    stamps?: ReadonlyMap<string, number>,
  ): Promise<void> => {
    current = nowDeactivated;
    void retryLateStops();
    await stopModules([...stops.keys()].filter((moduleId) => nowDeactivated.has(moduleId)));
    for (const [index, module] of loaded.entries()) {
      if (closing) return;
      const jobs = entries[index]?.jobs;
      const ensureSchema = entries[index]?.ensureSchema;
      const moduleId = module.manifest.id;
      if (!jobs && !ensureSchema) continue;
      if (stampChanged(moduleId, stamps?.get(moduleId)) && !nowDeactivated.has(moduleId)) {
        forgetAttempts(moduleId);
        if (starting.has(moduleId)) endedWhileStarting.add(moduleId);
        if (!stops.has(moduleId)) pending.add(moduleId);
      }
      if (starting.has(moduleId) && nowDeactivated.has(moduleId)) {
        endedWhileStarting.add(moduleId);
        pending.add(moduleId);
        forgetAttempts(moduleId);
        held.delete(moduleId);
        continue;
      }
      if (stops.has(moduleId) || starting.has(moduleId)) continue;
      if (nowDeactivated.has(moduleId)) {
        pending.add(moduleId);
        forgetAttempts(moduleId);
        held.delete(moduleId);
        continue;
      }
      // A module starts once per reactivation, and not while its teardown runs.
      if (!pending.has(moduleId) && !tornDown.has(moduleId)) continue;
      if (moduleTeardownRunning(moduleId)) {
        if (!held.has(moduleId)) {
          held.add(moduleId);
          logger.warn(
            { module: moduleId },
            'module start held back: its teardown hook is still running',
          );
        }
        continue;
      }
      held.delete(moduleId);
      pending.delete(moduleId);
      // A teardown no pass saw ended the earlier activation, so this one starts its own count.
      if (tornDown.delete(moduleId)) forgetAttempts(moduleId);
      // Claimed before the first await, so a teardown that checks now is refused.
      jobsStarted.add(moduleId);
      await reactivate(moduleId, ensureSchema, jobs);
    }
    void republishReport(runtimes());
  };

  return { reconcile, stopAll, shutdown };
}

const failureReason = (err: unknown): string =>
  scrubErrorPaths(safeErrorMessage(err)).slice(0, MODULE_RUNTIME_REASON_MAX);

let reportState: {
  redis: Redis;
  loaded: readonly LoadedWorkerModule[];
  schemas: Record<string, ModuleSchemaOutcome>;
  taskTypes: Record<string, ModuleTaskTypeOutcome>;
  published: string;
} | null = null;

function buildReport(runtimes: Record<string, ModuleRuntime>): string {
  const { loaded, schemas, taskTypes } = reportState!;
  return JSON.stringify({
    at: new Date().toISOString(),
    modules: loaded.map((m) => ({
      id: m.manifest.id,
      packageName: m.packageName,
      version: m.manifest.version,
      stepIds: m.stepIds,
      composableStepIds: m.composable.map((c) => c.stepId),
      ensureSchema: schemas[m.manifest.id] ?? 'none',
      taskTypes: taskTypes[m.manifest.id] ?? { seeded: [], conflicts: [] },
      ...(runtimes[m.manifest.id] ? { runtime: runtimes[m.manifest.id] } : {}),
    })),
  });
}

async function republishReport(runtimes: Record<string, ModuleRuntime>): Promise<void> {
  if (!reportState) return;
  const state = reportState;
  const next = JSON.stringify(runtimes);
  if (next === state.published) return;
  state.published = next;
  try {
    await state.redis.set(MODULES_LOADED_WORKER_KEY, buildReport(runtimes));
  } catch (err) {
    state.published = '';
    logger.warn({ err }, 'module report could not be republished; the next change tries again');
  }
}

export async function publishWorkerBootReport(
  redis: Redis,
  loaded: readonly LoadedWorkerModule[],
  schemas: Record<string, ModuleSchemaOutcome>,
  taskTypes: Record<string, ModuleTaskTypeOutcome>,
  reportRedis: Redis = redis,
): Promise<void> {
  reportState = { redis: reportRedis, loaded, schemas, taskTypes, published: JSON.stringify({}) };
  await redis.set(MODULES_LOADED_WORKER_KEY, buildReport({}));
}
