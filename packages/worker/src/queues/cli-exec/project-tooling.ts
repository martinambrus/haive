import { posix } from 'node:path';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { configService } from '@haive/shared';
import {
  captureProjectTooling,
  toolingFingerprint,
  sameFingerprint,
  projectToolingConsentSchema,
  projectClaudeSettings,
  CLAUDE_LOADER_CONTRACT,
  GEMINI_LOADER_CONTRACT,
  ToolingCaptureError,
  type ClaudeProjection,
} from '@haive/shared/project-tooling';
import type { probeProjectSettings } from './project-settings.js';
import { log } from './_shared.js';

type Probe = Awaited<ReturnType<typeof probeProjectSettings>>;
export type ToolingPolicyPayload = {
  state: 'applied' | 'missing' | 'changed' | 'unavailable' | 'unsupported';
  reason:
    | 'matched'
    | 'no_grant'
    | 'fingerprint'
    | 'owner'
    | 'capture'
    | 'key'
    | 'snapshot'
    | 'family'
    | 'internal';
  family: 'claude' | 'gemini';
  cwdRel: string;
  contract: string;
  fingerprint: string | null;
  invocationId: string | null;
  source: { treeRel: string };
};
/** The final, uncached DB read admits this process. No connection or lock crosses Docker. */
export async function replayProjectTooling(
  database: () => Database,
  taskId: string | null,
  probe: Probe,
  family: 'claude' | 'gemini',
  managed: ClaudeProjection = {},
  options: {
    finalEnv?: Record<string, string>;
    invocationId?: string | null;
    snapshot?: boolean;
    imageEnv?: () => Promise<Record<string, string>>;
  } = {},
): Promise<ClaudeProjection> {
  if (!probe.task.repositoryId) return managed;
  const payload: ToolingPolicyPayload = {
    state: 'missing',
    reason: 'no_grant',
    family,
    cwdRel: probe.cwdRel,
    contract: family === 'claude' ? CLAUDE_LOADER_CONTRACT : GEMINI_LOADER_CONTRACT,
    fingerprint: null,
    invocationId: options.invocationId ?? null,
    source: { treeRel: probe.root.rel },
  };
  let present = probe.files.length > 0;
  let settings = managed;
  try {
    if (family === 'gemini')
      present ||= Boolean(
        await lstatNoFollow(probe.root.anchor, posix.join(probe.root.rel, '.env'), {
          strict: true,
        }),
      );
    const binding = {
      ownerId: probe.task.userId,
      repositoryId: probe.task.repositoryId,
      family,
      cwdRel: probe.cwdRel,
      loaderContract: payload.contract,
    };
    const inputs = await captureProjectTooling(probe.root.anchor, probe.root.rel, binding);
    present ||= inputs.some((i) => i.bytes !== null);
    if (family === 'gemini') {
      payload.state = 'unsupported';
      payload.reason = 'family';
      try {
        payload.fingerprint = toolingFingerprint(
          binding,
          inputs,
          await configService.getEncryptionKey(),
        );
      } catch {
        /* Unsupported remains protected even without a key. */
      }
      return settings;
    }
    if (!present) return settings;
    // Reject malformed settings before consulting configuration or granting authority.
    const restorable = projectClaudeSettings(inputs, options.finalEnv ?? {}, {});
    if (
      !restorable.hooks &&
      !restorable.env &&
      !Object.values(restorable.permissions ?? {}).some((entries) => entries.length > 0)
    ) {
      present = false;
      return settings;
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
        const imageEnv = (await options.imageEnv?.()) ?? {};
        settings = projectClaudeSettings(
          inputs,
          { ...imageEnv, ...(options.finalEnv ?? {}) },
          managed,
        );
        payload.state = 'applied';
        payload.reason = 'matched';
      } else {
        payload.state = 'changed';
        payload.reason = 'fingerprint';
      }
    }
  } catch (error) {
    payload.state = family === 'gemini' ? 'unsupported' : 'unavailable';
    payload.reason =
      family === 'gemini'
        ? 'family'
        : error instanceof ToolingCaptureError
          ? 'capture'
          : 'internal';
    if (!(error instanceof ToolingCaptureError))
      log.warn(
        { errorClass: error instanceof Error ? error.constructor.name : typeof error },
        'Repository tooling replay unavailable',
      );
  } finally {
    if (present && taskId) {
      try {
        await database().transaction(async (tx) => {
          // Serialize the check and insert for sibling spawns of the same task.
          await tx
            .select({ id: schema.tasks.id })
            .from(schema.tasks)
            .where(eq(schema.tasks.id, taskId))
            .for('no key update');
          const previous = await tx.query.taskEvents.findMany({
            where: and(
              eq(schema.taskEvents.taskId, taskId),
              eq(schema.taskEvents.eventType, 'repository.tooling_policy'),
            ),
            columns: { payload: true },
          });
          if (
            previous.some((event) => {
              const old = event.payload as Partial<ToolingPolicyPayload> | null;
              return (
                old?.family === payload.family &&
                old.cwdRel === payload.cwdRel &&
                old.state === payload.state &&
                old.fingerprint === payload.fingerprint
              );
            })
          )
            return;
          await tx
            .insert(schema.taskEvents)
            .values({ taskId, eventType: 'repository.tooling_policy', payload });
        });
      } catch {
        log.warn(
          { taskId, family, state: payload.state },
          'Repository tooling policy event unavailable',
        );
      }
    }
  }
  return settings;
}
