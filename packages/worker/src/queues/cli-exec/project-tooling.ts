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

type GrokReplay = { files: GrokHookFile[]; payload: ToolingPolicyPayload };

type ReplayOptions = {
  finalEnv?: Record<string, string>;
  invocationId?: string | null;
  snapshot?: boolean;
  imageEnv?: () => Promise<Record<string, string>>;
};

/** The final, uncached DB read admits this process. No connection or lock crosses Docker. */
export function replayProjectTooling(
  database: () => Database,
  taskId: string,
  probe: Probe,
  family: 'grok',
  managed: undefined,
  options: Pick<ReplayOptions, 'invocationId' | 'snapshot'>,
): Promise<GrokReplay | undefined>;
export function replayProjectTooling(
  database: () => Database,
  taskId: string | null,
  probe: Probe,
  family: DecisionFamily,
  managed?: ClaudeProjection,
  options?: ReplayOptions,
): Promise<ClaudeProjection>;
export async function replayProjectTooling(
  database: () => Database,
  taskId: string | null,
  probe: Probe,
  family: ToolingFamily,
  managed: ClaudeProjection = {},
  options: ReplayOptions = {},
): Promise<ClaudeProjection | GrokReplay | undefined> {
  let settings: ClaudeProjection | GrokReplay | undefined = family === 'grok' ? undefined : managed;
  if (
    !probe.task?.repositoryId ||
    (family !== 'grok' && !decisionFamilySchema.safeParse(family).success)
  )
    return settings;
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
    let inspectedEnv: Record<string, string> | undefined;
    let grokFiles: GrokHookFile[] | undefined;
    if (family === 'grok') {
      grokFiles = parseGrokHooks(inputs);
      present = grokFiles.length > 0;
      if (!present) return settings;
    } else if (family === 'gemini') {
      present = hasRestorableGeminiTooling(inputs, options.finalEnv ?? {});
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
      if (!present) return settings;
    } else {
      present ||= inputs.some((i) => i.bytes !== null);
      if (!present) return settings;
      const restorable = projectClaudeSettings(inputs, options.finalEnv ?? {}, {});
      if (
        !restorable.hooks &&
        !restorable.env &&
        !Object.values(restorable.permissions ?? {}).some((entries) => entries.length > 0)
      ) {
        present = false;
        return settings;
      }
    }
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
        if (grokFiles) {
          settings = { files: grokFiles, payload };
        } else {
          const imageEnv = inspectedEnv ?? (await options.imageEnv?.()) ?? {};
          const finalEnv = { ...imageEnv, ...(options.finalEnv ?? {}) };
          settings =
            family === 'gemini'
              ? projectGeminiSettings(inputs, finalEnv)
              : projectClaudeSettings(inputs, finalEnv, managed);
          if (family === 'gemini' && !settings.hooks && !settings.env) {
            present = false;
            return settings;
          }
        }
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
    // Grok still has to build the private view and verify its mount destination.
    if (present && taskId && !(family === 'grok' && settings))
      await emitToolingPolicy(database, taskId, payload);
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
