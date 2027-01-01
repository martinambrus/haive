import {
  boundedAdd,
  QueueAddTimeoutError,
  QueueOutcomeUnknownError,
} from '../lib/queue-bounded.js';
import { randomUUID } from 'node:crypto';
import {
  beginModuleDrain,
  cancelModuleDrain,
  finalizeModuleDrain,
} from '@haive/shared/modularity-server';
import { safeErrorMessage } from '@haive/shared/logger';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isLockNotAvailable, schema } from '@haive/database';
import {
  configService,
  logger,
  MODULE_CONTROL_JOB_NAMES,
  retryWhileConfigUnavailable,
  validateFormValues,
  type ModuleTeardownPayload,
  type ModuleTeardownResult,
} from '@haive/shared';
import { registerModuleIntegrations } from '@haive/shared/integrations';
import {
  collectFieldIds,
  diffModuleIntent,
  MODULE_ACTIVATED_CHANNEL,
  MODULE_DEPENDENTS_CAP,
  MODULES_LOADED_WORKER_KEY,
  moduleManifestSchema,
  modulePackageId,
  moduleTaskTypeSlug,
  type ModuleManifest,
  type ModuleExecutionPredicates,
  type ModuleSource,
} from '@haive/shared/modularity';
import {
  moduleSettingKey,
  type ModuleIntegrationExecutors,
  type ModuleRouteContext,
  type ModuleSettingsKind,
} from '@haive/shared/module-host';
import { HttpError, type AppEnv } from '../context.js';
import { getDb } from '../db.js';
import {
  insertAuditEvent,
  logAuditEvent,
  recordAuditEvent,
  type AuditEvent,
} from '../lib/audit.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { getModuleControlQueue, getModuleControlQueueEvents } from '../queues.js';
import { getRedis } from '../redis.js';
import {
  deactivatedModuleIds,
  deactivateUrgently,
  isModuleDeactivated,
  liveDependents,
  requestModuleRetry,
  setModuleActive,
} from './activation.js';
import { registerModuleExecutionPredicates } from './execution-predicates.js';
import { moduleSourceRoutes } from './sources.js';
import { registerModuleMiningSeats } from './mining-seats.js';
import { setModuleExecutors } from './integration-executors.js';
import { PurgeIncompleteError, purgeModule } from './purge.js';
import { moduleIntegrationDependents, previewModuleIntegrations } from './purge-integrations.js';

export type ApiModuleEntry = {
  packageName: string;
  source?: ModuleSource;
  manifest: unknown;
  executionPredicates?: ModuleExecutionPredicates;
  routes?: (ctx: ModuleRouteContext) => Hono<AppEnv>;
  integrations?: ModuleIntegrationExecutors;
};

export type LoadedApiModule = {
  packageName: string;
  manifest: ModuleManifest;
  hasRoutes: boolean;
};

const putBodySchema = z.object({ values: z.record(z.string(), z.unknown()) });
const patchBodySchema = z
  .object({ active: z.boolean(), mode: z.enum(['urgent', 'graceful']).optional() })
  .strict()
  .refine((body) => body.mode === undefined || !body.active);
const purgeBodySchema = z.object({ confirm: z.string() });
const TEARDOWN_WAIT_MS = 120_000;
// A wait this long is a stuck holder, and every waiter holds a pooled connection meanwhile.
const SETTINGS_LOCK_TIMEOUT_MS = 30_000;

function publishModuleActivated(moduleId: string): void {
  try {
    void getRedis()
      .publish(MODULE_ACTIVATED_CHANNEL, moduleId)
      .catch((err: unknown) => {
        logger.warn({ err, moduleId }, 'module activation publish failed');
      });
  } catch (err) {
    logger.warn({ err, moduleId }, 'module activation publish failed');
  }
}

function lockBusyError(err: unknown): never {
  if (isLockNotAvailable(err)) {
    throw new HttpError(503, 'Another save of this setting is in progress; try again');
  }
  throw err;
}

function moduleBusyError(err: unknown): never {
  if (isLockNotAvailable(err))
    throw new HttpError(
      503,
      'Another lifecycle action is changing this module; try again.',
      'module-busy',
    );
  throw err;
}

function assertExecutors(entry: ApiModuleEntry, manifest: ModuleManifest): void {
  const where = `Module ${manifest.id} (${entry.packageName})`;
  const executors = entry.integrations ?? {};
  const providers = new Map(
    (manifest.integrations ?? []).map((provider) => [provider.id, provider]),
  );
  for (const providerId of Object.keys(executors)) {
    if (!providers.has(providerId)) {
      throw new Error(
        `${where} exports executors for the provider ${providerId}, which its manifest does not declare`,
      );
    }
  }
  for (const [providerId, provider] of providers) {
    const byOperation = executors[providerId] ?? {};
    const declared = new Set((provider.operations ?? []).map((op) => op.opId));
    for (const opId of Object.keys(byOperation)) {
      if (!declared.has(opId)) {
        throw new Error(
          `${where} exports an executor for the operation ${opId} of ${providerId}, which its manifest does not declare`,
        );
      }
    }
    for (const opId of declared) {
      const executor = byOperation[opId];
      if (typeof executor?.run !== 'function' || typeof executor.args?.safeParse !== 'function') {
        throw new Error(
          `${where} declares the operation ${opId} of ${providerId} but exports no executor for it`,
        );
      }
    }
  }
}

function settingsOf(manifest: ModuleManifest, kind: ModuleSettingsKind) {
  return kind === 'global' ? manifest.globalSettings : manifest.adminSettings;
}

function parseKind(raw: string): ModuleSettingsKind {
  if (raw === 'global' || raw === 'admin') return raw;
  throw new HttpError(404, 'Unknown settings kind');
}

export async function mountModules(
  app: Hono<AppEnv>,
  entries: readonly ApiModuleEntry[],
  ctx: ModuleRouteContext,
): Promise<LoadedApiModule[]> {
  const loaded: LoadedApiModule[] = [];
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
    const manifest = parsed.data;
    if (modulePackageId(entry.packageName) !== manifest.id) {
      throw new Error(
        `Module ${entry.packageName} declares id "${manifest.id}"; its package must be named @haive/module-${manifest.id} or @haive-module/${manifest.id}`,
      );
    }
    if (seen.has(manifest.id)) {
      throw new Error(`Duplicate module id "${manifest.id}" (${entry.packageName})`);
    }
    seen.add(manifest.id);
    assertExecutors(entry, manifest);
    loaded.push({
      packageName: entry.packageName,
      manifest,
      hasRoutes: entry.routes !== undefined,
    });
  }
  registerModuleExecutionPredicates(entries, loaded);
  registerModuleIntegrations(loaded);
  registerModuleMiningSeats(loaded);
  setModuleExecutors(entries.map((entry) => entry.integrations));

  // Answers under /m default to private, no-store (a module's own Cache-Control wins),
  // including the auth, admin and deactivation refusals that run before any module
  // middleware. The app's global gates (origin, maintenance, preflight) answer before
  // this and set their own headers. It is set on the whole prefix so an unknown module's
  // 404 matches a deactivated module's exactly. Hono has finalized early returns and
  // handled errors by the time next() resolves. Registered only when a module mounts
  // routes: a call with none adds nothing to the app, so it may follow served requests.
  if (entries.some((entry) => entry.routes)) {
    app.use('/m/*', async (c, next) => {
      await next();
      if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'private, no-store');
    });
  }

  for (const [index, entry] of entries.entries()) {
    const { manifest } = loaded[index]!;
    if (entry.routes) {
      const sub = new Hono<AppEnv>();
      sub.use('*', requireAuth);
      if (manifest.apiRequiresAdmin === true) sub.use('*', requireAdmin);
      sub.use('*', async (c, next) => {
        if (await isModuleDeactivated(ctx.db, manifest.id)) return c.notFound();
        await next();
      });
      sub.route('/', entry.routes(ctx));
      app.route(`/m/${manifest.id}`, sub);
    }
    for (const kind of ['global', 'admin'] as const) {
      const defaults = settingsOf(manifest, kind)?.defaults ?? {};
      for (const [field, value] of Object.entries(defaults)) {
        await retryWhileConfigUnavailable('module settings defaults', () =>
          configService.setIfAbsent(
            moduleSettingKey(manifest.id, kind, field),
            JSON.stringify(value),
          ),
        );
      }
    }
  }
  return loaded;
}

export function moduleRoutes(loaded: readonly LoadedApiModule[]): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.use('*', requireAuth);
  routes.route('/sources', moduleSourceRoutes());

  const settingsFor = async (id: string, kind: ModuleSettingsKind) => {
    const module = loaded.find((m) => m.manifest.id === id);
    const settings = module ? settingsOf(module.manifest, kind) : undefined;
    if (!module || !settings || (await isModuleDeactivated(getDb(), id))) {
      throw new HttpError(404, 'Module settings not found');
    }
    return settings;
  };

  routes.get('/', async (c) => {
    const isAdmin = c.get('userRole') === 'admin';
    const off = await deactivatedModuleIds(getDb());
    const active = loaded.filter(({ manifest }) => !off.has(manifest.id));
    return c.json({
      modules: active.map(({ manifest }) => ({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        nav: (manifest.nav ?? []).filter((item) => isAdmin || item.adminOnly !== true),
        pages:
          isAdmin || manifest.apiRequiresAdmin !== true
            ? (manifest.pages ?? {})
            : Object.fromEntries(
                Object.entries(manifest.pages ?? {}).filter(([, page]) =>
                  page.widgets.every((w) => !('endpoint' in w) || w.endpoint === undefined),
                ),
              ),
        hasGlobalSettings: manifest.globalSettings !== undefined,
        hasAdminSettings: isAdmin && manifest.adminSettings !== undefined,
        ...(isAdmin || manifest.apiRequiresAdmin !== true
          ? manifest.taskTabs === undefined
            ? {}
            : {
                taskTabs: manifest.taskTabs.map((tab) => ({
                  ...tab,
                  taskTypes: tab.taskTypes.map((slug) => moduleTaskTypeSlug(manifest.id, slug)),
                })),
              }
          : {}),
        // Compiled pages and widgets call the module's api, and an admin-only one refuses a user.
        compiledWeb: isAdmin || manifest.apiRequiresAdmin !== true,
      })),
    });
  });

  const loadedReport = async () => {
    let worker: unknown = null;
    const raw = await getRedis().get(MODULES_LOADED_WORKER_KEY);
    if (raw !== null) {
      try {
        worker = JSON.parse(raw);
      } catch {
        worker = null;
      }
    }
    const apiModules = loaded.map(({ packageName, manifest, hasRoutes }) => ({
      id: manifest.id,
      packageName,
      version: manifest.version,
      hasRoutes,
    }));
    const intent = await getDb().select().from(schema.modules);
    return {
      api: { modules: apiModules },
      worker,
      intent,
      modules: diffModuleIntent(intent, apiModules, worker),
    };
  };

  routes.get('/loaded', requireAdmin, async (c) => {
    return c.json(await loadedReport());
  });

  routes.get('/:id/dependents', requireAdmin, async (c) => {
    const id = c.req.param('id');
    if (
      !loaded.some((m) => m.manifest.id === id) &&
      !(await loadedReport()).modules.rows.some((r) => r.id === id)
    )
      throw new HttpError(404, 'Module not found');
    return c.json({ moduleId: id, ...(await liveDependents(getDb(), id)) });
  });

  routes.delete('/:id/drain', requireAdmin, async (c) => {
    if (
      !(await cancelModuleDrain(getDb(), c.req.param('id'), c.get('userId')).catch(moduleBusyError))
    )
      throw new HttpError(404, 'Module not found');
    return c.json({ moduleId: c.req.param('id'), drainingAt: null });
  });

  routes.patch('/:id', requireAdmin, async (c) => {
    const id = c.req.param('id');
    const { active, mode } = patchBodySchema.parse(await c.req.json());
    const db = getDb();
    if (mode === 'graceful') {
      const started = await beginModuleDrain(db, id, c.get('userId')).catch(moduleBusyError);
      if (!started) throw new HttpError(404, 'Module not found');
      let warning: string | undefined;
      try {
        await finalizeModuleDrain(db, id);
      } catch (err) {
        logger.warn({ err, moduleId: id }, 'module drain recorded; finalization will be retried');
        warning =
          'Drain recorded. Finalization could not finish; the worker will retry. Reload the module state to check progress.';
      }
      return c.json({
        moduleId: id,
        mode,
        ...(warning ? { warning } : {}),
        ...(await loadedReport()).modules.rows.find((r) => r.id === id),
      });
    }
    if (mode === 'urgent') {
      const urgent = await deactivateUrgently(db, id, c.get('userId')).catch(moduleBusyError);
      if (urgent.kind === 'missing') throw new HttpError(404, 'Module not found');
      return c.json({
        moduleId: id,
        active: false,
        deactivatedAt: urgent.deactivatedAt.toISOString(),
        stopped: urgent.stopped,
        left: urgent.left,
        failed: urgent.failed,
        capped: urgent.capped,
      });
    }
    const event: AuditEvent = {
      actorUserId: c.get('userId'),
      action: active ? 'module.activate' : 'module.deactivate',
      targetType: 'module',
      targetId: null,
      metadata: { moduleId: id },
    };
    const result = await db
      .transaction(async (tx) => {
        const result = await setModuleActive(tx, id, active, c.get('userId'));
        if (result.kind === 'ok') await insertAuditEvent(tx, event);
        return result;
      })
      .catch(moduleBusyError);
    if (result.kind === 'missing') throw new HttpError(404, 'Module not found');
    if (result.kind === 'open') {
      return c.json(
        {
          error: 'Live tasks still use this module. Finish or cancel them first.',
          code: 'module_tasks_open',
          tasks: result.tasks,
          capped: result.capped,
        },
        409,
      );
    }
    if (active) publishModuleActivated(id);
    for (const written of result.auditEvents ?? []) logAuditEvent(written);
    logAuditEvent(event);
    return c.json({
      moduleId: id,
      active,
      deactivatedAt: result.deactivatedAt?.toISOString() ?? null,
    });
  });

  routes.post('/:id/retry', requireAdmin, async (c) => {
    const id = c.req.param('id');
    const result = await requestModuleRetry(getDb(), id, c.get('userId')).catch(moduleBusyError);
    if (result.kind === 'missing') throw new HttpError(404, 'Module not found');
    if (result.kind === 'inactive')
      throw new HttpError(409, 'Activate the module before retrying it', 'module_inactive');
    publishModuleActivated(id);
    return c.json({ moduleId: id });
  });

  routes.post('/:id/teardown', requireAdmin, async (c) => {
    const id = c.req.param('id');
    const row = (await loadedReport()).modules.rows.find((r) => r.id === id);
    if (row === undefined || row.rowVersion === null) throw new HttpError(404, 'Module not found');
    if (row.deactivatedAt === null) {
      throw new HttpError(409, 'Deactivate the module before tearing it down', 'module_active');
    }
    if (row.state !== 'loaded') {
      throw new HttpError(
        409,
        'The api and the worker must both have loaded the module to tear it down',
        'module_missing',
      );
    }
    const event: AuditEvent = {
      actorUserId: c.get('userId'),
      action: 'module.teardown',
      targetType: 'module',
      targetId: null,
      metadata: { moduleId: id },
    };
    const db = getDb();
    const auditId = randomUUID();
    await db.transaction((tx) => insertAuditEvent(tx, event, { id: auditId }));
    // Commit the launch audit before the bounded Redis wait, without holding a connection.
    let job: Awaited<ReturnType<ReturnType<typeof getModuleControlQueue>['add']>>;
    try {
      job = await boundedAdd(() =>
        getModuleControlQueue().add(
          MODULE_CONTROL_JOB_NAMES.TEARDOWN,
          { moduleId: id } satisfies ModuleTeardownPayload,
          {
            deduplication: { id: `module-teardown-${id}` },
            removeOnComplete: 100,
            removeOnFail: 100,
          },
        ),
      );
      if (!job.id) throw new HttpError(500, 'Module teardown was not queued');
    } catch (err) {
      if (err instanceof QueueAddTimeoutError) {
        // The launch may still land. Its committed audit must remain available.
        logAuditEvent(event);
        throw new QueueOutcomeUnknownError();
      }
      try {
        await db.delete(schema.auditEvents).where(eq(schema.auditEvents.id, auditId));
      } catch (cleanupError) {
        logger.error(
          { err: cleanupError, auditId },
          'failed to remove the failed teardown launch audit',
        );
      }
      throw err;
    }
    logAuditEvent(event);
    let result: ModuleTeardownResult;
    try {
      result = (await job.waitUntilFinished(
        getModuleControlQueueEvents(),
        TEARDOWN_WAIT_MS,
      )) as ModuleTeardownResult;
    } catch (err) {
      const state = await job.getState().catch(() => 'unknown');
      if (state !== 'failed') return c.json({ status: 'running' }, 202);
      return c.json(
        {
          error: safeErrorMessage(err),
          code: 'module_teardown_failed',
        },
        502,
      );
    }
    if (result.tornDownAt === null) {
      return c.json(
        {
          error: `Module ${id} was activated again while its teardown ran; nothing was recorded`,
          code: 'module_active',
        },
        409,
      );
    }
    return c.json({ moduleId: id, tornDownAt: result.tornDownAt });
  });

  routes.get('/:id/purge-preview', requireAdmin, async (c) => {
    const id = c.req.param('id');
    const { modules } = await loadedReport();
    const row = modules.rows.find((r) => r.id === id);
    if (row === undefined || row.rowVersion === null) throw new HttpError(404, 'Module not found');
    if (row.missingAt === null)
      throw new HttpError(409, 'Only a module that is missing can be purged', 'module_not_missing');
    return c.json({ moduleId: id, integrations: await previewModuleIntegrations(getDb(), id) });
  });

  routes.post('/:id/purge', requireAdmin, async (c) => {
    const id = c.req.param('id');
    const body = purgeBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success || body.data.confirm !== id) {
      throw new HttpError(400, 'Type the module id to confirm the purge', 'confirm_mismatch');
    }
    const { modules } = await loadedReport();
    const row = modules.rows.find((r) => r.id === id);
    if (row === undefined || row.rowVersion === null) throw new HttpError(404, 'Module not found');
    if (row.missingAt === null) {
      throw new HttpError(409, 'Only a module that is missing can be purged', 'module_not_missing');
    }
    if (modules.workerAt === null) {
      throw new HttpError(
        409,
        'The worker has not reported what it loaded, so the module is not known to be gone',
        'worker_unreported',
      );
    }
    if (row.apiVersion !== null || row.workerVersion !== null) {
      throw new HttpError(409, 'The api or the worker still loads this module', 'module_loaded');
    }
    const db = getDb();
    const stepDependents = await liveDependents(db, id, true);
    const integrationDependents = await moduleIntegrationDependents(db, id);
    // Keep the existing cap and deduplicate tasks bound through both paths.
    const byId = new Map(
      [...stepDependents.tasks, ...integrationDependents.tasks].map((task) => [task.id, task]),
    );
    const tasks = [...byId.values()].slice(0, MODULE_DEPENDENTS_CAP);
    const capped =
      stepDependents.capped || integrationDependents.capped || byId.size > MODULE_DEPENDENTS_CAP;
    if (tasks.length > 0) {
      return c.json(
        {
          error: 'Live tasks still use this module, dead ones included. Cancel them first.',
          code: 'module_tasks_open',
          tasks,
          capped,
        },
        409,
      );
    }
    const result = await purgeModule(db, getRedis(), id, c.get('userId')).catch((err: unknown) => {
      if (!(err instanceof PurgeIncompleteError)) throw err;
      throw new HttpError(
        502,
        'The module database was dropped, but removing its settings, integration configuration, task types and row failed. Run the purge again to finish it.',
        'module_purge_incomplete',
      );
    });
    if (result.kind === 'in-use') {
      throw new HttpError(
        409,
        'Another connection still holds the module database. Nothing was removed.',
        'module_database_in_use',
      );
    }
    if (result.kind === 'gone') throw new HttpError(404, 'Module not found');
    if (result.kind === 'came-back')
      await recordAuditEvent(db, {
        actorUserId: c.get('userId'),
        action: 'module.purge',
        targetType: 'module',
        targetId: null,
        metadata: {
          moduleId: id,
          database: result.database,
          configKeysDeleted: result.configKeysDeleted,
          taskTypesDeleted: result.taskTypesDeleted,
          taskTypesKept: result.taskTypesKept,
          integrationsDeleted: result.integrationsDeleted,
        },
      });
    if (result.kind === 'came-back') {
      throw new HttpError(
        409,
        'The module loaded again while it was purged. Its database and settings are gone and its row and task types were kept: restart the worker to create the database again.',
        'module_came_back',
      );
    }
    return c.json({
      moduleId: id,
      database: result.database,
      configKeysDeleted: result.configKeysDeleted,
      taskTypesDeleted: result.taskTypesDeleted,
      taskTypesKept: result.taskTypesKept,
      integrationsDeleted: result.integrationsDeleted,
    });
  });

  routes.get(
    '/:id/settings/:kind',
    async (c, next) => {
      if (c.req.param('kind') === 'admin') return requireAdmin(c, next);
      await next();
    },
    async (c) => {
      const id = c.req.param('id');
      const kind = parseKind(c.req.param('kind'));
      const settings = await settingsFor(id, kind);
      const values: Record<string, unknown> = { ...settings.defaults };
      for (const field of new Set([
        ...Object.keys(settings.defaults),
        ...collectFieldIds(settings.form),
      ])) {
        const stored = await configService.getFresh(moduleSettingKey(id, kind, field));
        if (stored !== null) {
          try {
            values[field] = JSON.parse(stored);
          } catch {
            // A non-JSON value is treated as absent: the default stays.
          }
        }
      }
      return c.json({ form: settings.form, values });
    },
  );

  routes.put('/:id/settings/:kind', requireAdmin, async (c) => {
    const id = c.req.param('id');
    const kind = parseKind(c.req.param('kind'));
    const settings = await settingsFor(id, kind);
    const body = putBodySchema.parse(await c.req.json());
    const result = validateFormValues(settings.form, body.values, { strictRequired: true });
    if (!result.success) throw new HttpError(400, result.issues.join('; '));
    const entries = Object.entries(result.data).map(([field, value]) => ({
      field,
      key: moduleSettingKey(id, kind, field),
      next: JSON.stringify(value),
    }));
    // One save of a module's settings at a time, so each `changed` is against the save before.
    const outcome = await getDb()
      .transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${SETTINGS_LOCK_TIMEOUT_MS}ms'`));
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`module-settings:${id}:${kind}`}, 0))`,
        );
        const changed: string[] = [];
        for (const { field, key, next } of entries) {
          if ((await configService.getFresh(key)) !== next) changed.push(field);
        }
        // Field names only: a module's settings can hold an API key.
        const event = (fields: string[], extra?: { partial: true }): AuditEvent => ({
          actorUserId: c.get('userId'),
          action: 'module.settings',
          targetType: 'module',
          targetId: null,
          metadata: { moduleId: id, kind, changed: fields, ...extra },
        });
        const full = event(changed);
        const written: string[] = [];
        try {
          // The row goes first: the change lives in Redis, which no rollback reaches.
          await tx.transaction(async (savepoint) => {
            // A write that fails after the first takes the full row back with the savepoint.
            await insertAuditEvent(savepoint, full);
            for (const { field, key, next } of entries) {
              await configService.set(key, next);
              written.push(field);
            }
          });
        } catch (error) {
          if (written.length === 0) throw error;
          const partial = event(
            changed.filter((field) => written.includes(field)),
            { partial: true },
          );
          await insertAuditEvent(tx, partial);
          // Returned, not rethrown: a throw would roll the partial row back with the transaction.
          return { event: partial, error };
        }
        return { event: full };
      })
      .catch(lockBusyError);
    logAuditEvent(outcome.event);
    if ('error' in outcome) throw outcome.error;
    return c.json({ values: result.data });
  });

  return routes;
}

export async function installModules(app: Hono<AppEnv>): Promise<void> {
  // Loaded at boot only: the generated file exists after codegen, not on every path that imports this.
  const { moduleRegistry } = await import('../modules.generated.js');
  const loaded = await mountModules(app, moduleRegistry, { db: getDb() });
  app.route('/modules', moduleRoutes(loaded));
}
