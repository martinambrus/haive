import { and, desc, eq, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { configService } from '@haive/shared';
import {
  captureProjectTooling,
  toolingFingerprint,
  sameFingerprint,
  projectToolingConsentSchema,
  projectClaudeSettings,
  parseGrokHooks,
  type GrokHookFile,
  type ToolingInput,
  projectGeminiSettings,
  hasRestorableGeminiTooling,
  TOOLING_CONTRACTS,
  type ToolingFamily,
  type DecisionFamily,
  decisionFamilySchema,
  ToolingCaptureError,
  type ClaudeProjection,
} from '@haive/shared/project-tooling';
import type { probeProjectSettings } from './project-settings.js';
import { log } from './_shared.js';

type Probe = Awaited<ReturnType<typeof probeProjectSettings>>;
export type ToolingPolicyPayload = {
  state: 'applied' | 'missing' | 'changed' | 'unavailable' | 'unsupported';
  reason:
    'matched' | 'no_grant' | 'fingerprint' | 'owner' | 'capture' | 'key' | 'snapshot' | 'internal';
  family: ToolingFamily;
  cwdRel: string;
  contract: string;
  fingerprint: string | null;
  invocationId: string | null;
  source: { treeRel: string };
};
export async function replayProjectTooling(
  database: () => Database,
  taskId: string | null,
  probe: Probe,
  family: DecisionFamily,
  managed: ClaudeProjection = {},
  options: {
    finalEnv?: Record<string, string>;
    invocationId?: string | null;
    snapshot?: boolean;
    imageEnv?: () => Promise<Record<string, string>>;
  } = {},
): Promise<ClaudeProjection> {
  if (!probe.task?.repositoryId || !decisionFamilySchema.safeParse(family).success) return managed;
  return admitTooling(database, taskId, probe, family, managed, options, async (inputs) => {
    let inspectedEnv: Record<string, string> | undefined;
    if (family === 'gemini') {
      let present = hasRestorableGeminiTooling(inputs, options.finalEnv ?? {});
      if (
        present &&
        !hasRestorableGeminiTooling(inputs, {
          ...(options.finalEnv ?? {}),
          GOOGLE_GEMINI_BASE_URL: '',
        })
      ) {
        inspectedEnv = (await options.imageEnv?.()) ?? {};
        present = hasRestorableGeminiTooling(inputs, {
          ...inspectedEnv,
          ...(options.finalEnv ?? {}),
        });
      }
      if (!present) return null;
    } else {
      if (!inputs.some((i) => i.bytes !== null)) return null;
      const restorable = projectClaudeSettings(inputs, options.finalEnv ?? {}, {});
      if (
        !restorable.hooks &&
        !restorable.env &&
        !Object.values(restorable.permissions ?? {}).some((entries) => entries.length > 0)
      ) {
        return null;
      }
    }
    return async () => {
      const imageEnv = inspectedEnv ?? (await options.imageEnv?.()) ?? {};
      const finalEnv = { ...imageEnv, ...(options.finalEnv ?? {}) };
      const settings =
        family === 'gemini'
          ? projectGeminiSettings(inputs, finalEnv)
          : projectClaudeSettings(inputs, finalEnv, managed);
      if (family === 'gemini' && !settings.hooks && !settings.env) {
        return null;
      }
      return settings;
    };
  });
}

export function replayGrokHooks(
  database: () => Database,
  taskId: string,
  probe: Probe,
  invocationId: string | null,
): Promise<GrokHookFile[]> {
  return admitTooling<GrokHookFile[]>(
    database,
    taskId,
    probe,
    'grok',
    [],
    { invocationId },
    async (inputs) => {
      const files = parseGrokHooks(inputs);
      return files.length ? async () => files : null;
    },
  );
}

/** Only a nonempty projection needs a grant. Defer composing the approved settings
 * until the final uncached owner and grant read admits this process. */
async function admitTooling<T>(
  database: () => Database,
  taskId: string | null,
  probe: Probe,
  family: ToolingFamily,
  managed: T,
  options: { invocationId?: string | null; snapshot?: boolean },
  prepare: (inputs: ToolingInput[]) => Promise<(() => Promise<T | null>) | null>,
): Promise<T> {
  if (!probe.task?.repositoryId) return managed;
  const payload: ToolingPolicyPayload = {
    state: 'missing',
    reason: 'no_grant',
    family,
    cwdRel: probe.cwdRel,
    contract: TOOLING_CONTRACTS[family],
    fingerprint: null,
    invocationId: options.invocationId ?? null,
    source: { treeRel: probe.root.rel },
  };
  let present = probe.files.length > 0;
  let settings = managed;
  try {
    const binding = {
      ownerId: probe.task.userId,
      repositoryId: probe.task.repositoryId,
      family,
      cwdRel: probe.cwdRel,
      loaderContract: payload.contract,
    };
    const inputs = await captureProjectTooling(probe.root.anchor, probe.root.rel, binding).catch(
      (error: unknown) => {
        // Containment and filesystem refusals belong to capture, not worker failures.
        throw error instanceof ToolingCaptureError ? error : new ToolingCaptureError('unavailable');
      },
    );
    const project = await prepare(inputs);
    present = project !== null;
    if (!project) return managed;
    let key: string;
    try {
      key = await configService.getEncryptionKey();
    } catch {
      payload.state = 'unavailable';
      payload.reason = 'key';
      return settings;
    }
    payload.fingerprint = toolingFingerprint(binding, inputs, key);
    if (
      options.snapshot ||
      (probe.root.rel !== '' && !/^\.haive\/worktrees\/[^/]+$/.test(probe.root.rel))
    ) {
      payload.state = 'unsupported';
      payload.reason = 'snapshot';
      return settings;
    }
    const repo = await database().query.repositories.findFirst({
      where: eq(schema.repositories.id, probe.task.repositoryId),
      columns: { userId: true, projectToolingConsent: true },
    });
    if (!repo || repo.userId !== probe.task.userId) {
      payload.reason = 'owner';
      return settings;
    }
    const record = projectToolingConsentSchema.safeParse(repo.projectToolingConsent);
    const grant = record.success
      ? record.data.grants.find(
          (g) =>
            g.family === family &&
            g.cwdRel === probe.cwdRel &&
            g.loaderContract === payload.contract &&
            g.acceptedBy === repo.userId,
        )
      : undefined;
    if (grant) {
      if (sameFingerprint(grant.fingerprint, payload.fingerprint)) {
        const projected = await project();
        if (projected === null) {
          present = false;
          return managed;
        }
        settings = projected;
        payload.state = 'applied';
        payload.reason = 'matched';
      } else {
        payload.state = 'changed';
        payload.reason = 'fingerprint';
      }
    }
  } catch (error) {
    payload.state = 'unavailable';
    payload.reason = error instanceof ToolingCaptureError ? 'capture' : 'internal';
    if (!(error instanceof ToolingCaptureError))
      log.warn(
        { errorClass: error instanceof Error ? error.constructor.name : typeof error },
        'Repository tooling replay unavailable',
      );
  } finally {
    if (present && taskId) await emitToolingPolicy(database, taskId, payload);
  }
  return settings;
}

/** Record admission only after the family has selected the complete policy for this process. */
export async function emitToolingPolicy(
  database: () => Database,
  taskId: string,
  payload: ToolingPolicyPayload,
): Promise<void> {
  const { family } = payload;
  try {
    const db = database();
    // Best effort only: never serialize observational events on a task-row lock.
    const previous = await db.query.taskEvents.findMany({
      where: and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, 'repository.tooling_policy'),
        sql`${schema.taskEvents.payload} ->> 'family' = ${payload.family}`,
        sql`${schema.taskEvents.payload} ->> 'cwdRel' = ${payload.cwdRel}`,
      ),
      columns: { payload: true },
      orderBy: [desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id)],
      limit: 1,
    });
    const latest = previous[0]?.payload as Partial<ToolingPolicyPayload> | null | undefined;
    if (
      latest?.state !== payload.state ||
      latest.reason !== payload.reason ||
      latest.fingerprint !== payload.fingerprint
    )
      await db
        .insert(schema.taskEvents)
        .values({ taskId, eventType: 'repository.tooling_policy', payload });
  } catch {
    log.warn(
      { taskId, family, state: payload.state },
      'Repository tooling policy event unavailable',
    );
  }
}
