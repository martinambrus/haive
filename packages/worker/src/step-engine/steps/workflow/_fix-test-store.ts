import { isLegacyTestEvidencePath } from './_test-paths.js';
import { logger } from '@haive/shared';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';
import { forkBaseOf } from '../../../repo/task-worktree.js';
import { TAMPER_OBSERVE_ENABLED } from './_check-tamper.js';
import { scanCheckTamper } from './_check-tamper-scan.js';
import { retainTamperPass } from './_check-tamper-store.js';
import { CREDENTIAL_WITHHELD, redactCredentialText } from '@haive/shared/credential-scan';
import { isUtf8 } from 'node:buffer';
import { gzipSync, gunzipSync } from 'node:zlib';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { resolveInvocationWorkerTree } from '../../../repo/worktree-git-boundary.js';
import { taskSecretMaskPolicy } from '../../../queues/cli-exec/secret-mask.js';
import {
  compileSecretMaskPolicy,
  secretMaskPolicy,
} from '../../../queues/cli-exec/secret-mask-policy.js';
import { StepSupersededError, lockOwnedStep } from '../../step-ownership.js';
import {
  captureTestImage,
  compareTestImages,
  testFileChanged,
  sha256,
  TEST_GATE_BYTES,
  TEST_GATE_LINES,
  TEST_PATCH_BYTES,
  TEST_PATCH_LINES,
  type FixTestRecord,
  type TestImage,
  type TestFile,
} from './_fix-test-edits.js';

import { FIX_TEST_BEFORE, FIX_TEST_AFTER } from './_fix-test-events.js';
export { FIX_TEST_BEFORE, FIX_TEST_AFTER } from './_fix-test-events.js';
export const FIX_TEST_RETENTION_DAYS = 30;
export const FIX_TEST_TASK_BYTES = 16 * 1024 * 1024;
export const FIX_TEST_STORE_BYTES = 64 * 1024 * 1024;
export const FIX_TEST_RECORD_LIMIT = 30;
export const FIX_TEST_PENDING_COUNT = 128;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
interface CaptureMeta {
  invocationId: string;
  taskId: string;
  taskStepId: string;
  stepId: string;
  round: number;
  pass: number;
  workspace: string | null;
  worktreeRel?: string;
  epoch?: number | null;
}
interface BeginCaptureMeta extends CaptureMeta {
  /** Existing P6 repair sites remain capturable without P1's fork point. */
  repairPass: boolean;
}
interface Reference {
  invocationId: string;
  stepId: string;
  round: number;
  pass: number;
  epoch?: number | null;
  beforeEventId?: string;
  tamperForkPoint?: string | null;
  repairPass?: boolean;
  worktreeRel?: string;
  manifestHash?: string;
  fileCount: number;
  state: TestImage['state'];
  reason?: string;
}
export interface CaptureOptions {
  capture?: typeof captureTestImage;
  taskBytes?: number;
  storeBytes?: number;
  pendingBytes?: number;
  pendingCount?: number;
}

// Before bytes are provisional, bounded process memory, never durable copies of unchanged
// files. A restart/eviction preserves the manifest and loses old content unless a previous
// changed-content blob already has that hash. No current-tree replay substitutes old bytes.
const pending = new Map<string, TestImage>();
let pendingBytes = 0;
const imageBytes = (image: TestImage) =>
  (image.files ?? []).reduce(
    (n, f) => n + (f.base64 ? Buffer.byteLength(f.base64, 'base64') : 0),
    0,
  );
function forget(id: string) {
  const image = pending.get(id);
  if (image) pendingBytes -= imageBytes(image);
  pending.delete(id);
}
function remember(id: string, image: TestImage, options: CaptureOptions) {
  forget(id);
  const n = imageBytes(image);
  const maxBytes = options.pendingBytes ?? FIX_TEST_STORE_BYTES;
  const maxCount = options.pendingCount ?? FIX_TEST_PENDING_COUNT;
  while ((pendingBytes + n > maxBytes || pending.size >= maxCount) && pending.size)
    forget(pending.keys().next().value!);
  if (n <= maxBytes && maxCount > 0) {
    pending.set(id, image);
    pendingBytes += n;
  }
}
const manifest = (image: TestImage): TestImage => ({
  ...image,
  files: image.files?.map(({ base64: _bytes, ...f }) => f),
});

/** Full manifests stay compressed in the blob table, never event/history payloads.
 * The separate column survives content eviction/expiry, preserving measured hashes. */
export function fixTestManifestReference(
  meta: Pick<CaptureMeta, 'invocationId' | 'stepId' | 'pass' | 'round' | 'epoch'>,
  image: TestImage,
): Reference {
  const data = JSON.stringify(manifest(image));
  return {
    invocationId: meta.invocationId,
    stepId: meta.stepId,
    pass: meta.pass,
    round: meta.round,
    epoch: meta.epoch,
    manifestHash: sha256(data),
    fileCount: image.files?.length ?? 0,
    state: image.state,
    reason: image.reason,
  };
}
async function retainManifest(tx: Tx, taskId: string, image: TestImage, hash: string) {
  await tx
    .insert(schema.fixTestBlobs)
    .values({
      taskId,
      contentHash: `manifest:${hash}`,
      sizeBytes: 0,
      manifestGzip: gzipSync(JSON.stringify(manifest(image))),
    })
    .onConflictDoNothing();
}
async function readManifests(
  db: Database,
  taskId: string,
  refs: Reference[],
): Promise<Map<string, TestImage>> {
  const hashes = [
    ...new Set(refs.flatMap((r) => (r.manifestHash ? [`manifest:${r.manifestHash}`] : []))),
  ];
  const rows = hashes.length
    ? await db
        .select({ hash: schema.fixTestBlobs.contentHash, data: schema.fixTestBlobs.manifestGzip })
        .from(schema.fixTestBlobs)
        .where(
          and(
            eq(schema.fixTestBlobs.taskId, taskId),
            inArray(schema.fixTestBlobs.contentHash, hashes),
          ),
        )
    : [];
  const images = new Map<string, TestImage>();
  for (const row of rows) {
    if (!row.data) continue;
    try {
      images.set(
        row.hash.slice('manifest:'.length),
        JSON.parse(gunzipSync(row.data).toString()) as TestImage,
      );
    } catch {
      // A corrupt or undecodable manifest has the same unavailable evidence as a missing row.
      // Keep other passes readable; callers disclose this endpoint as not captured.
    }
  }
  return images;
}

/** The partial index finds live metadata; never inspect/detoast content to expire it. */
export async function expireFixTestImages(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('haive.fix-test-image-budget'))`);
    await tx.execute(sql`
    with expired as (
      select task_id, content_hash from fix_test_blobs
      where expired_at is null and content is not null and created_at < now() - (${FIX_TEST_RETENTION_DAYS} * interval '1 day')
      order by created_at, task_id, content_hash limit 100
    )
    update fix_test_blobs b set content = null, expired_at = now()
    from expired e where b.task_id = e.task_id and b.content_hash = e.content_hash
    `);
  });
}

async function stored(db: Database | Tx, taskId: string, invocationId: string, eventType: string) {
  return (
    await db
      .select()
      .from(schema.taskEvents)
      .where(
        and(
          eq(schema.taskEvents.taskId, taskId),
          eq(schema.taskEvents.eventType, eventType),
          sql`${schema.taskEvents.payload}->>'invocationId' = ${invocationId}`,
        ),
      )
      .limit(1)
  )[0];
}

/** Run -> step -> task is the Retry/Stop order. No repository I/O under these locks. */
async function owned(tx: Tx, meta: CaptureMeta, ended: boolean): Promise<boolean> {
  const [run] = await tx
    .select({
      endedAt: schema.cliInvocations.endedAt,
      supersededAt: schema.cliInvocations.supersededAt,
    })
    .from(schema.cliInvocations)
    .where(eq(schema.cliInvocations.id, meta.invocationId))
    .for('no key update');
  if (!run || run.supersededAt || (ended ? !run.endedAt : run.endedAt)) return false;
  return ownsCaptureStep(tx, meta);
}

/** Called with the invocation lock held, preserving Retry/Stop lock order. */
async function ownsCaptureStep(
  tx: Tx,
  meta: Pick<CaptureMeta, 'taskId' | 'taskStepId' | 'epoch'>,
): Promise<boolean> {
  if (!(await lockOwnedStep(tx, meta.taskStepId))) return false;
  const [task] = await tx
    .select({ status: schema.tasks.status, epoch: schema.tasks.orchestrationEpoch })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, meta.taskId))
    .for('share');
  return (
    !!task &&
    !['failed', 'cancelled', 'completed'].includes(task.status) &&
    (meta.epoch == null || task.epoch === meta.epoch)
  );
}

async function capture(
  db: Database,
  meta: CaptureMeta,
  options: CaptureOptions,
): Promise<TestImage> {
  const tree = meta.workspace ? workspaceAnchor(meta.workspace) : null;
  if (!tree) return { state: 'not captured', reason: 'Invocation workspace unavailable.' };
  const policy = await taskSecretMaskPolicy(db, meta.taskId);
  return (options.capture ?? captureTestImage)(tree.anchor, tree.prefix, {
    policy: policy ?? undefined,
  });
}

/** Binary bytes have no useful text preview and cannot be safely text-scanned. */
function redactBlobContent(original: Buffer): Buffer {
  if (!isUtf8(original)) return Buffer.from(CREDENTIAL_WITHHELD);
  const text = original.toString('utf8');
  const redacted = redactCredentialText(text);
  return redacted === text ? original : Buffer.from(redacted);
}

/** Only changed contents enter the durable store. Caps account raw size metadata and
 * evict oldest live blobs so earlier tasks cannot starve later ones. */
async function retain(tx: Tx, taskId: string, files: TestFile[], options: CaptureOptions) {
  const candidates = new Map(
    files
      .filter((f) => f.hash && f.base64 !== undefined && f.status === 'available')
      .map((f) => [f.hash!, f]),
  );
  if (!candidates.size) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('haive.fix-test-image-budget'))`);
  const usage = await tx
    .select({
      taskId: schema.fixTestBlobs.taskId,
      hash: schema.fixTestBlobs.contentHash,
      size: schema.fixTestBlobs.sizeBytes,
    })
    .from(schema.fixTestBlobs)
    .where(
      sql`${schema.fixTestBlobs.expiredAt} is null and ${schema.fixTestBlobs.content} is not null and ${schema.fixTestBlobs.sizeBytes} > 0`,
    )
    .orderBy(
      asc(schema.fixTestBlobs.createdAt),
      asc(schema.fixTestBlobs.taskId),
      asc(schema.fixTestBlobs.contentHash),
    );
  let total = usage.reduce((n, b) => n + b.size, 0);
  let task = usage.filter((b) => b.taskId === taskId).reduce((n, b) => n + b.size, 0);
  const evicted = new Set<object>();
  for (const [hash, file] of candidates) {
    const original = Buffer.from(file.base64!, 'base64');
    // The key remains the measured original identity: different edits must not alias
    // merely because their credential lines redact to the same display text.
    const content = redactBlobContent(original);
    if (
      content.length > (options.taskBytes ?? FIX_TEST_TASK_BYTES) ||
      content.length > (options.storeBytes ?? FIX_TEST_STORE_BYTES)
    )
      continue;
    const existing = await tx
      .select({ expiredAt: schema.fixTestBlobs.expiredAt })
      .from(schema.fixTestBlobs)
      .where(and(eq(schema.fixTestBlobs.taskId, taskId), eq(schema.fixTestBlobs.contentHash, hash)))
      .limit(1);
    if (existing.length && existing[0]!.expiredAt === null) continue;
    for (const b of usage) {
      if (evicted.has(b)) continue;
      if (
        total + content.length <= (options.storeBytes ?? FIX_TEST_STORE_BYTES) &&
        task + content.length <= (options.taskBytes ?? FIX_TEST_TASK_BYTES)
      )
        break;
      if (task + content.length > (options.taskBytes ?? FIX_TEST_TASK_BYTES) && b.taskId !== taskId)
        continue;
      await tx
        .update(schema.fixTestBlobs)
        .set({ content: null, expiredAt: new Date() })
        .where(
          and(
            eq(schema.fixTestBlobs.taskId, b.taskId),
            eq(schema.fixTestBlobs.contentHash, b.hash),
          ),
        );
      total -= b.size;
      if (b.taskId === taskId) task -= b.size;
      evicted.add(b);
    }
    if (
      total + content.length > (options.storeBytes ?? FIX_TEST_STORE_BYTES) ||
      task + content.length > (options.taskBytes ?? FIX_TEST_TASK_BYTES)
    )
      continue;
    await tx
      .insert(schema.fixTestBlobs)
      .values({ taskId, contentHash: hash, sizeBytes: content.length, content })
      .onConflictDoUpdate({
        target: [schema.fixTestBlobs.taskId, schema.fixTestBlobs.contentHash],
        set: { content, sizeBytes: content.length, expiredAt: null, createdAt: new Date() },
      });
    total += content.length;
    task += content.length;
  }
}

/** A Stop/Retry can make the runner stop selecting a pass entirely. Its durable
 * before reference must still close, without requiring current step ownership or
 * reading a workspace that now belongs to another pass. Only an unavailable,
 * task-tainting record may be appended this way; no task/step state is changed. */
async function closeTerminalCapture(db: Database, taskId: string, invocationId: string) {
  await closeUnavailableCapture(db, taskId, invocationId, true);
}

/** A swallowed settlement is also unavailable, even while it still owns the step. */
async function closeUnavailableCapture(
  db: Database,
  taskId: string,
  invocationId: string,
  requireOwnershipLoss: boolean,
) {
  let closed = false;
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({
        endedAt: schema.cliInvocations.endedAt,
        supersededAt: schema.cliInvocations.supersededAt,
      })
      .from(schema.cliInvocations)
      .where(
        and(eq(schema.cliInvocations.id, invocationId), eq(schema.cliInvocations.taskId, taskId)),
      )
      .for('no key update');
    if (!run || (!run.endedAt && !run.supersededAt)) return;
    const before = await stored(tx, taskId, invocationId, FIX_TEST_BEFORE);
    if (!before || (await stored(tx, taskId, invocationId, FIX_TEST_AFTER))) return;
    // An ended DAG sibling may still be due for ingestion in this tick. Ordinarily
    // closure requires ownership loss; a swallowed settlement cannot finish normally.
    const refBefore = before.payload as unknown as Reference;
    if (
      requireOwnershipLoss &&
      !run.supersededAt &&
      before.taskStepId &&
      (await ownsCaptureStep(tx, {
        taskId,
        taskStepId: before.taskStepId,
        epoch: refBefore.epoch,
      }))
    )
      return;
    const image: TestImage = {
      state: 'not captured',
      reason: requireOwnershipLoss
        ? 'Invocation lost ownership without a settled repair capture.'
        : 'Invocation capture settlement unavailable.',
    };
    const ref = fixTestManifestReference(before.payload as unknown as Reference, image);
    await retainManifest(tx, taskId, image, ref.manifestHash!);
    await tx.insert(schema.taskEvents).values({
      taskId,
      taskStepId: before.taskStepId,
      eventType: FIX_TEST_AFTER,
      payload: { ...ref, beforeEventId: before.id, protectedChanged: true },
    });
    // Unavailable evidence closes P6's endpoint without publishing a P1 pass.
    closed = true;
  });
  if (closed) forget(invocationId);
}

export function readUnfinishedCaptureRefs(db: Database, taskId: string) {
  return db
    .select({ invocationId: sql<string>`${schema.taskEvents.payload}->>'invocationId'` })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, FIX_TEST_BEFORE),
        sql`not exists (select 1 from task_events settled
        where settled.task_id = ${schema.taskEvents.taskId} and settled.event_type = ${FIX_TEST_AFTER}
        and settled.payload->>'invocationId' = ${schema.taskEvents.payload}->>'invocationId')`,
      ),
    );
}

async function closeTerminalCaptures(db: Database, taskId: string, except?: string) {
  const unfinished = await readUnfinishedCaptureRefs(db, taskId);
  for (const ref of unfinished) {
    if (ref.invocationId && ref.invocationId !== except)
      await closeTerminalCapture(db, taskId, ref.invocationId);
  }
}

export async function beginFixTestCapture(
  db: Database,
  meta: BeginCaptureMeta,
  options: CaptureOptions = {},
): Promise<void> {
  if (await stored(db, meta.taskId, meta.invocationId, FIX_TEST_BEFORE)) return;
  let tamperForkPoint: string | null = null;
  if (TAMPER_OBSERVE_ENABLED)
    try {
      const setup = await loadPreviousStepOutput(db, meta.taskId, '01-worktree-setup');
      const base = forkBaseOf(setup?.output);
      if (base && meta.workspace) tamperForkPoint = await resolveForkPoint(meta.workspace, base);
    } catch (err) {
      logger.warn({ err }, 'check tamper fork point unavailable (non-fatal)');
    }
  if (TAMPER_OBSERVE_ENABLED && !tamperForkPoint && !meta.repairPass) return;
  await closeTerminalCaptures(db, meta.taskId, meta.invocationId);
  if (await stored(db, meta.taskId, meta.invocationId, FIX_TEST_BEFORE)) return;
  const image = await capture(db, meta, options);
  let ownershipRefused = false;
  await db.transaction(async (tx) => {
    const owns = await owned(tx, meta, false);
    if (await stored(tx, meta.taskId, meta.invocationId, FIX_TEST_BEFORE)) return;
    ownershipRefused = !owns;
    const measured = owns
      ? image
      : { state: 'not captured' as const, reason: 'Begin did not own the invocation.' };
    const ref = fixTestManifestReference(meta, measured);
    await retainManifest(tx, meta.taskId, measured, ref.manifestHash!);
    await tx.insert(schema.taskEvents).values({
      taskId: meta.taskId,
      taskStepId: meta.taskStepId,
      eventType: FIX_TEST_BEFORE,
      payload: {
        ...ref,
        ...(TAMPER_OBSERVE_ENABLED ? { tamperForkPoint, repairPass: meta.repairPass } : {}),
        ...(meta.worktreeRel !== undefined ? { worktreeRel: meta.worktreeRel } : {}),
      },
    });
    if (owns) remember(meta.invocationId, image, options);
  });
  if (ownershipRefused) throw new StepSupersededError(meta.taskStepId);
}

export async function finishFixTestCapture(
  db: Database,
  invocationId: string,
  options: CaptureOptions = {},
): Promise<void> {
  // Primary-key lookup first; non-repair completions never scan other tasks' events.
  const run = await db.query.cliInvocations.findFirst({
    columns: { taskId: true, mode: true, exitCode: true, endedAt: true },
    where: eq(schema.cliInvocations.id, invocationId),
  });
  if (!run) return;
  const before = await stored(db, run.taskId, invocationId, FIX_TEST_BEFORE);
  if (!before) return;
  const ref = before.payload as unknown as Reference;
  try {
    if (await stored(db, run.taskId, invocationId, FIX_TEST_AFTER)) return;
    const task = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, run.taskId) });
    const agentRun =
      run.mode === 'dag_parallel'
        ? await db.query.dagAgentRuns.findFirst({
            where: eq(schema.dagAgentRuns.cliInvocationId, invocationId),
          })
        : undefined;
    const issue = agentRun
      ? await db.query.taskDagIssues.findFirst({
          where: eq(schema.taskDagIssues.id, agentRun.dagIssueId),
        })
      : TAMPER_OBSERVE_ENABLED
        ? await db.query.taskDagIssues.findFirst({
            where: eq(schema.taskDagIssues.cliInvocationId, invocationId),
          })
        : undefined;
    const meta: CaptureMeta = {
      ...ref,
      taskId: run.taskId,
      taskStepId: before.taskStepId!,
      workspace:
        ref.worktreeRel !== undefined
          ? await resolveInvocationWorkerTree(db, run.taskId, ref.worktreeRel)
          : (issue?.worktreePath ??
            task?.worktreePath ??
            (await resolveInvocationWorkerTree(db, run.taskId))),
    };
    const beforeManifest = (await readManifests(db, run.taskId, [ref])).get(
      ref.manifestHash ?? '',
    ) ?? { state: 'not captured' as const, reason: 'Missing manifest.' };
    const after = await capture(db, meta, options);
    // Deleted/refused after paths cannot carry a withheld status. Recheck their before
    // contents against the effective policy as well, before any bytes enter the store.
    const finishDeniesPath = compileSecretMaskPolicy(
      (await taskSecretMaskPolicy(db, meta.taskId)) ?? secretMaskPolicy({}),
    );
    let tamper: Awaited<ReturnType<typeof scanCheckTamper>> = {
      state: 'unknown',
      flags: [],
      omitted: 0,
      ...(!ref.tamperForkPoint ? { reason: 'no fork point' } : {}),
    };
    const interruptedPass = run.exitCode == null || [-1, 137, 124].includes(run.exitCode);
    if (!interruptedPass && TAMPER_OBSERVE_ENABLED && ref.tamperForkPoint) {
      try {
        tamper = await scanCheckTamper(
          meta.workspace,
          ref.tamperForkPoint,
          after,
          (await taskSecretMaskPolicy(db, meta.taskId)) ?? undefined,
        );
      } catch (err) {
        logger.warn({ err }, 'check tamper scan unavailable (non-fatal)');
      }
    }
    await db.transaction(async (tx) => {
      if (!(await owned(tx, meta, true))) return;
      if (await stored(tx, run.taskId, invocationId, FIX_TEST_AFTER)) return;
      const interrupted = run.exitCode == null || [-1, 137, 124].includes(run.exitCode);
      const left = pending.get(invocationId) ?? beforeManifest;
      const next = new Map(after.files?.map((f) => [f.path, f]));
      const old = new Map(left.files?.map((f) => [f.path, f]));
      const changed = [...new Set([...old.keys(), ...next.keys()])].filter((p) =>
        testFileChanged(old.get(p), next.get(p)),
      );
      const withheld = (p: string) =>
        old.get(p)?.status === 'content withheld' || next.get(p)?.status === 'content withheld';
      // A protected path in the change under any status may have moved its bytes to an allowed
      // name (a rename shows as delete + add), so the whole op keeps no content, as gate 3 does.
      // An incomplete endpoint can hide a moved source or destination, so it taints the task.
      const protectedChanged =
        left.state !== 'captured' ||
        after.state !== 'captured' ||
        changed.some((p) => withheld(p) || finishDeniesPath(p));
      // The moved bytes are an ordinary file's before-image in every later pass, so the task
      // stays without content once any pass has changed a protected path.
      const [tainted] = await tx
        .select({ id: schema.taskEvents.id })
        .from(schema.taskEvents)
        .where(
          and(
            eq(schema.taskEvents.taskId, run.taskId),
            eq(schema.taskEvents.eventType, FIX_TEST_AFTER),
            sql`${schema.taskEvents.payload}->>'protectedChanged' = 'true'`,
          ),
        )
        .limit(1);
      if (
        !interrupted &&
        !protectedChanged &&
        !tainted &&
        beforeManifest.state === 'captured' &&
        after.state === 'captured'
      )
        await retain(
          tx,
          run.taskId,
          changed.flatMap((p) => [old.get(p), next.get(p)].filter((f): f is TestFile => !!f)),
          options,
        );
      await observeTamperPass(tx, run.taskId, {
        invocationId,
        stepId: ref.stepId,
        round: ref.round,
        pass: ref.pass,
        ...tamper,
      });
      const measured = interrupted
        ? { state: 'not captured' as const, reason: 'Invocation interrupted.' }
        : after;
      const reference = fixTestManifestReference(ref, measured);
      await retainManifest(tx, run.taskId, measured, reference.manifestHash!);
      await tx.insert(schema.taskEvents).values({
        taskId: run.taskId,
        taskStepId: meta.taskStepId,
        eventType: FIX_TEST_AFTER,
        payload: {
          ...reference,
          beforeEventId: before.id,
          ...(protectedChanged ? { protectedChanged: true } : {}),
        },
      });
    });
    // If Stop/Retry won the ownership lock, publish only the unavailable taint.
    await closeTerminalCapture(db, run.taskId, invocationId);
    forget(invocationId);
  } catch (err) {
    // Only an explicitly recorded observation pass is optional. Old BEFORE rows and
    // off-mode P6 repairs retain required settlement; stale work must still stop.
    if (err instanceof StepSupersededError || !TAMPER_OBSERVE_ENABLED || ref.repairPass !== false)
      throw err;
    logger.warn({ err, invocationId }, 'test capture settlement unavailable; pass continues');
    try {
      await closeUnavailableCapture(db, run.taskId, invocationId, false);
    } catch (err) {
      logger.warn({ err, invocationId }, 'test capture fallback unavailable; pass continues');
    } finally {
      forget(invocationId);
    }
  }
}

export function readFixTestStarts(db: Database, taskId: string, limit: number) {
  return db
    .select()
    .from(schema.taskEvents)
    .where(
      and(eq(schema.taskEvents.taskId, taskId), eq(schema.taskEvents.eventType, FIX_TEST_BEFORE)),
    )
    .orderBy(desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id))
    .limit(Math.min(FIX_TEST_RECORD_LIMIT, Math.max(1, limit)));
}

/** Bound records BEFORE gate detect persists them; events and history carry no content. */
export async function loadFixTestRecords(
  db: Database,
  taskId: string,
  limit = FIX_TEST_RECORD_LIMIT,
  options: { patches?: boolean } = {},
): Promise<FixTestRecord[]> {
  await closeTerminalCaptures(db, taskId);
  const starts = await readFixTestStarts(db, taskId, limit);
  if (!starts.length) return [];
  const ids = starts.map((e) => String(e.payload?.invocationId));
  const ends = await db
    .select()
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, FIX_TEST_AFTER),
        inArray(sql`${schema.taskEvents.payload}->>'invocationId'`, ids),
      ),
    );
  const settled = new Map(ends.map((e) => [e.payload?.invocationId, e]));
  const manifests = await readManifests(
    db,
    taskId,
    [...starts, ...ends].map((e) => e.payload as unknown as Reference),
  );
  // P6 counters and patch budgets must only see P6 paths, including on-mode rows
  // loaded after rollback. Storage and tamper observation keep the complete image.
  const imageFor = (ref?: Reference): TestImage | undefined => {
    const image = manifests.get(ref?.manifestHash ?? '');
    return (
      image && { ...image, files: image.files?.filter((f) => isLegacyTestEvidencePath(f.path)) }
    );
  };
  const deniesPath = compileSecretMaskPolicy(
    (await taskSecretMaskPolicy(db, taskId)) ?? secretMaskPolicy({}),
  );
  const changedPaths = new Map<string, Set<string>>();
  const hashes = new Set<string>();
  for (const start of starts) {
    const a = imageFor(start.payload as unknown as Reference);
    const b = imageFor(
      settled.get(start.payload?.invocationId)?.payload as unknown as Reference | undefined,
    );
    const next = new Map(b?.files?.map((f) => [f.path, f]));
    const old = new Map(a?.files?.map((f) => [f.path, f]));
    const changed = new Set<string>();
    changedPaths.set(start.id, changed);
    for (const p of new Set([...old.keys(), ...next.keys()])) {
      const x = old.get(p),
        y = next.get(p);
      if (!testFileChanged(x, y)) continue;
      changed.add(p);
      if (deniesPath(p)) continue;
      if (x?.hash) hashes.add(x.hash);
      if (y?.hash) hashes.add(y.hash);
    }
  }
  const blobs =
    options.patches !== false && hashes.size
      ? await db
          .select({
            contentHash: schema.fixTestBlobs.contentHash,
            content: schema.fixTestBlobs.content,
            expiredAt: schema.fixTestBlobs.expiredAt,
          })
          .from(schema.fixTestBlobs)
          .where(
            and(
              eq(schema.fixTestBlobs.taskId, taskId),
              inArray(schema.fixTestBlobs.contentHash, [...hashes]),
            ),
          )
      : [];
  const bytes = new Map(
    blobs
      .filter((b) => b.content && !b.expiredAt)
      .map((b) => [b.contentHash, redactBlobContent(b.content!).toString('base64')]),
  );
  const hydrate = (image: TestImage | undefined, changed: Set<string>): TestImage =>
    image
      ? {
          ...image,
          // Unchanged endpoints never contribute identities or bytes to the result.
          // Only changed paths need policy evaluation, including metadata-only loads.
          files: image.files?.map((f) =>
            !changed.has(f.path)
              ? f
              : deniesPath(f.path)
                ? { ...f, hash: 'withheld:present', status: 'content withheld', base64: undefined }
                : {
                    ...f,
                    base64: f.status === 'available' && f.hash ? bytes.get(f.hash) : undefined,
                  },
          ),
        }
      : { state: 'not captured', reason: 'Missing manifest.' };
  let remainingBytes = options.patches === false ? 0 : TEST_GATE_BYTES;
  let remainingLines = options.patches === false ? 0 : TEST_GATE_LINES;
  return starts
    .map((e) => {
      const p = e.payload as unknown as Reference;
      const end = settled.get(p.invocationId);
      const compared = compareTestImages(
        hydrate(imageFor(p), changedPaths.get(e.id)!),
        hydrate(
          imageFor(end?.payload as unknown as Reference | undefined),
          changedPaths.get(e.id)!,
        ),
        {
          bytes: Math.min(TEST_PATCH_BYTES, remainingBytes),
          lines: Math.min(TEST_PATCH_LINES, remainingLines),
        },
      );
      for (const c of compared.changes) {
        remainingBytes -= Buffer.byteLength(c.patch);
        remainingLines -= c.patch ? c.patch.split('\n').length : 0;
      }
      return {
        invocationId: p.invocationId,
        stepId: p.stepId,
        round: p.round,
        pass: p.pass,
        beforeEventId: e.id,
        ...compared,
      };
    })
    .reverse();
}

/** A savepoint contains optional observation failures without poisoning P6's required capture
 * transaction. Successful observation and settlement still commit atomically. */
async function observeTamperPass(
  tx: Tx,
  taskId: string,
  pass: Parameters<typeof retainTamperPass>[2],
) {
  try {
    await tx.transaction(async (savepoint) => retainTamperPass(savepoint, taskId, pass));
  } catch (err) {
    logger.warn({ err, taskId }, 'check tamper retention unavailable (non-fatal)');
  }
}
