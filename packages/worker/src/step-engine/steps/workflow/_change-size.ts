import { INVOCATION_PURPOSE_EVENT } from '@haive/shared/constants';
import { snapshotWriters } from '../../delivery-writers.js';
import {
  unknownDelivery,
  type DeliveredSize,
  type DeliveryOutcome,
} from '@haive/shared/delivered-size';
import { safeErrorDetails } from '@haive/shared/logger';
import { createHash } from 'node:crypto';
import { and, eq, isNotNull, isNull, lte, count, sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  readFileNoFollow,
  openDirNoFollow,
  relUnder,
  toSafeRel,
  errno,
  decodeUtf8Strict,
  isPathContainmentError,
} from '@haive/shared/fs-safe';
import type { ChangeSizeSet, FileTexts, ChangeSizeCounter } from '@haive/shared/change-size';
import { TaskCancelledError, type StepContext } from '../../step-definition.js';
import { gitExec } from '../../../repo/git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import { forkBaseOf } from '../../../repo/task-worktree.js';
import { resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { collectImplementationFiles } from './_impl-changes.js';

export const CHANGE_SIZE_HOST_LIMITS = {
  totalBytes: 16 * 1024 * 1024,
  maxFiles: 100,
  gitTimeoutMs: 10_000,
} as const;
export const DELIVERED_SIZE_DEADLINE_MS = 30_000;
export type MeasurementOptions = Partial<{ [K in keyof typeof CHANGE_SIZE_HOST_LIMITS]: number }>;

export interface SizeMeasurement {
  state: 'measured' | 'unknown';
  reason?: string;
  result?: ChangeSizeSet;
  baseCommit?: string;
  /** Hash of the ordered path/base/head byte hashes; includes untracked working bytes. */
  diffHash?: string;
  eventId?: string;
  baseTree?: string;
  headTree?: string;
  /** An environment fault is not evidence about the tree; do not freeze it in an attempt row. */
  retryable?: true;
}
export interface SimplifySizes {
  before: SizeMeasurement;
  afterSimplify: SizeMeasurement;
  afterFixup: SizeMeasurement;
}
export const unknownSize = (
  reason = 'Measurement unavailable.',
  retryable = false,
): SizeMeasurement => ({
  state: 'unknown',
  reason,
  ...(retryable ? { retryable: true } : {}),
});
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
let counter:
  | Promise<{
      module: typeof import('@haive/shared/change-size');
      count: ChangeSizeCounter;
    }>
  | undefined;
async function initialized() {
  counter ??= import('@haive/shared/change-size')
    .then(async (module) => ({
      module,
      count: await module.initializeChangeSize(),
    }))
    .catch((error) => {
      counter = undefined;
      throw error;
    });
  return counter;
}
async function availableCounter(ctx: StepContext) {
  try {
    ctx.throwIfCancelled();
    return await initialized();
  } catch (err) {
    if (err instanceof TaskCancelledError) throw err;
    ctx.throwIfCancelled();
    ctx.logger.warn({ err }, 'Change-size counter initialization failed');
    return undefined;
  }
}
const validOid = (value: string) => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);

/** Host-only reader: hold the integration directory, resolve every working file from the
 * repository root, and read base blobs by object id through hardened Git, never checkout. */
export async function measureImplementationSize(
  ctx: StepContext,
  worktreePath: string,
  baseCommit?: string,
  options: MeasurementOptions & { headCommit?: string } = {},
): Promise<SizeMeasurement> {
  const limits = { ...CHANGE_SIZE_HOST_LIMITS, ...options };
  try {
    const ready = await availableCounter(ctx);
    if (!ready) return unknownSize('Change-size counter unavailable.', true);
    const { CHANGE_SIZE_LIMITS, excludedChangeSizePath, changeSizeLanguage } = ready.module;
    const prefix = relUnder(ctx.repoPath, worktreePath);
    if (!prefix) return unknownSize('Integration worktree is unavailable.');
    const dir = await openDirNoFollow(ctx.repoPath, prefix);
    try {
      const cwd = `/proc/self/fd/${dir.fd}`;
      const git = async (args: string[], maxBuffer = CHANGE_SIZE_LIMITS.maxBytes + 1) =>
        (
          await gitExec(args, {
            cwd,
            env: STORED_OBJECTS_GIT_ENV,
            signal: ctx.signal,
            timeout: limits.gitTimeoutMs,
            maxBuffer,
          })
        ).stdout;
      const { headCommit } = options;
      // A commit pair names its own files; the collector describes the working tree.
      const set = headCommit
        ? undefined
        : await collectImplementationFiles(ctx, worktreePath, {
            signal: ctx.signal,
            gitCwd: cwd,
          });
      ctx.throwIfCancelled();
      if (set && (set.scanError || set.truncated))
        return unknownSize(
          'Implementation scope could not be measured completely.',
          !!set.scanError,
        );
      if (!baseCommit) {
        const setup = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
        const base = forkBaseOf(setup?.output);
        if (!base) return unknownSize('Task base is unavailable.');
        const forked = await resolveForkPoint(cwd, base, {
          head: headCommit ?? 'HEAD',
          signal: ctx.signal,
          timeout: limits.gitTimeoutMs,
        });
        if (!forked) throw new Error('Git could not read the task base.');
        baseCommit = forked;
      }
      if (!validOid(baseCommit)) return unknownSize('Task base is unavailable.');
      // The review collector omits uncommitted deletions hidden by rename detection.
      // Measure every tracked old/new path directly against the frozen base, with
      // renames represented as full deletion + addition (zero net for an unchanged move).
      const changed = await git([
        '--no-optional-locks',
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        ...(headCommit ? ['--ignore-submodules=none', baseCommit, headCommit] : [baseCommit]),
        '--',
      ]);
      const files: FileTexts[] = [];
      const identities: [string, ...unknown[]][] = [];
      let bytes = 0;
      const paths = new Map<string, boolean>();
      for (const path of [...(set?.files ?? []), ...changed.split('\0').filter(Boolean)]) {
        try {
          // A name that is not UTF-8 arrives with replacement characters and finds no file.
          paths.set(toSafeRel(path), !path.includes('\uFFFD'));
        } catch (err) {
          if (err instanceof TaskCancelledError) throw err;
          if (!isPathContainmentError(err)) throw err;
          paths.set(path, false);
        }
      }
      if (paths.size > limits.maxFiles)
        return unknownSize('Implementation scope could not be measured completely.');
      const nestedPaths = new Set(Object.keys(set?.nestedRepositories ?? {}).map(toSafeRel));
      /** Empty when the commit has no such path; null when it is not a readable file. */
      const readBlob = async (commit: string, path: string): Promise<Buffer | null> => {
        const entry = await git(
          ['ls-tree', '-l', '-z', commit, '--', `:(literal)${path}`],
          64 * 1024,
        );
        if (!entry) return Buffer.alloc(0);
        const match = /^(100644|100755) blob ([a-f0-9]+)\s+(\d+)\t/.exec(entry);
        if (!match || Number(match[3]) > CHANGE_SIZE_LIMITS.maxBytes) return null;
        // gitExec returns strings; latin1 preserves each byte for strict UTF-8 validation.
        const data = await gitExec(['cat-file', 'blob', match[2]!], {
          cwd,
          env: STORED_OBJECTS_GIT_ENV,
          signal: ctx.signal,
          timeout: limits.gitTimeoutMs,
          maxBuffer: CHANGE_SIZE_LIMITS.maxBytes + 1,
          encoding: 'latin1',
        });
        return Buffer.from(data.stdout, 'latin1');
      };
      for (const [path, safe] of paths) {
        ctx.throwIfCancelled();
        if (!safe) {
          files.push({ path, base: null, head: null });
          identities.push([path, 'coverage-gap']);
          continue;
        }
        if (excludedChangeSizePath(path)) {
          files.push({ path, base: '', head: '' });
          identities.push([path, 'excluded']);
          continue;
        }
        if (nestedPaths.has(path) || !changeSizeLanguage(path)) {
          files.push({ path, base: null, head: null });
          identities.push([path, 'coverage-gap']);
          continue;
        }
        let base: string | null = null,
          head: Uint8Array | null = null;
        try {
          const before = await readBlob(baseCommit, path);
          base = before && decodeUtf8Strict(before);
          if (headCommit) head = await readBlob(headCommit, path);
          else {
            const read = await readFileNoFollow(ctx.repoPath, `${prefix}/${path}`, {
              strict: true,
              maxBytes: CHANGE_SIZE_LIMITS.maxBytes,
            });
            head = read && !read.truncated ? read.data : null;
            // Strict reads return null only for confirmed missing entries, including deletions.
            if (read === null) head = new Uint8Array();
          }
        } catch (error) {
          if (error instanceof TaskCancelledError) throw error;
          ctx.throwIfCancelled();
          // Only confirmed absence or a containment refusal is a file-level gap.
          if (errno(error) === 'ENOENT') head = new Uint8Array();
          else if (!isPathContainmentError(error)) throw error;
          else ctx.logger.warn({ err: error }, 'Change-size file read refused');
        }
        bytes += (base ? Buffer.byteLength(base) : 0) + (head?.length ?? 0);
        if (bytes > limits.totalBytes)
          return unknownSize('Change exceeds the measurement byte budget.');
        files.push({ path, base, head });
        identities.push([
          path,
          base === null ? null : hash(base),
          head === null ? null : hash(head),
        ]);
      }
      ctx.throwIfCancelled();
      // Invalid reported names are coverage holes, even if their raw spelling looks excluded.
      const result = ready.count(files.filter(({ path }) => paths.get(path)));
      result.touched = files.map(({ path }) => path);
      for (const { path } of files) {
        if (paths.get(path)) continue;
        result.files.push({ path, size: null });
        result.total.nullFiles++;
      }
      const trees = headCommit
        ? {
            baseTree: (await git(['rev-parse', '--verify', `${baseCommit}^{tree}`])).trim(),
            headTree: (await git(['rev-parse', '--verify', `${headCommit}^{tree}`])).trim(),
          }
        : {};
      return {
        state: 'measured',
        baseCommit,
        ...trees,
        diffHash: hash(
          JSON.stringify([
            trees,
            identities.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            result.files
              .map((f) => [f.path, f.size === null ? 'gap' : 'measured'])
              .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
          ]),
        ),
        result,
      };
    } finally {
      await dir.close();
    }
  } catch (err) {
    if (err instanceof TaskCancelledError) throw err;
    ctx.throwIfCancelled();
    ctx.logger.warn({ err }, 'Change-size measurement failed');
    return unknownSize(
      'Measurement unavailable.',
      errno(err) !== 'ENOENT' && !isPathContainmentError(err),
    );
  }
}

/** Deterministic primary keys make first-write-wins atomic without a schema change.
 * A replay reads the original record before touching the repository again. */
export async function recordChangeSize(
  ctx: StepContext,
  worktreePath: string,
  phase: 'before' | 'afterSimplify' | 'afterFixup',
  invocationId: string | null,
  pass: number,
  before?: SizeMeasurement,
): Promise<SizeMeasurement> {
  try {
    const ready = await availableCounter(ctx);
    // An environment fault says nothing about this tree and must remain retryable.
    if (!ready) return unknownSize('Change-size counter unavailable.', true);
    const { CHANGE_SIZE_VERSION, CHANGE_SIZE_DEPENDENCIES } = ready.module;
    const digest = hash(
      JSON.stringify([
        'change-size',
        CHANGE_SIZE_VERSION,
        ctx.taskId,
        ctx.taskStepId,
        ctx.round,
        ctx.rerunGeneration ?? 0,
        invocationId,
        pass,
        phase,
      ]),
    );
    const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    const stored = await ctx.db.query.taskEvents.findFirst({ where: eq(schema.taskEvents.id, id) });
    if (stored) return (stored.payload as unknown as { measurement: SizeMeasurement }).measurement;
    const captured = await measureImplementationSize(ctx, worktreePath, before?.baseCommit);
    ctx.throwIfCancelled();
    if (captured.retryable) return captured;
    const measurement = { ...captured, eventId: id };
    const rows = await ctx.db
      .insert(schema.taskEvents)
      .values({
        id,
        taskId: ctx.taskId,
        taskStepId: ctx.taskStepId,
        eventType: 'change_size.measured',
        payload: {
          version: CHANGE_SIZE_VERSION,
          counterVersion: CHANGE_SIZE_VERSION,
          ...CHANGE_SIZE_DEPENDENCIES,
          stepId: '07a-code-simplify',
          invocationId,
          round: ctx.round,
          pass,
          phase,
          rerunGeneration: ctx.rerunGeneration ?? 0,
          beforeEventId: before?.eventId ?? null,
          before: before ?? null,
          measurement,
        },
      })
      .onConflictDoNothing()
      .returning();
    if (rows.length) return measurement;
    const winner = await ctx.db.query.taskEvents.findFirst({ where: eq(schema.taskEvents.id, id) });
    return (
      (winner?.payload as unknown as { measurement?: SizeMeasurement } | undefined)?.measurement ??
      unknownSize()
    );
  } catch (err) {
    if (err instanceof TaskCancelledError) throw err;
    ctx.throwIfCancelled();
    ctx.logger.warn(
      { err },
      'Change-size measurement could not be retained; continuing with unknown size',
    );
    return unknownSize('Measurement could not be retained.');
  }
}

/** Freeze only ids and identity, never prompts/configuration. Purpose survives provider deletion. */
async function deliveredWriters(ctx: StepContext, through: Date) {
  const rows = await ctx.db
    .select({
      invocationId: schema.cliInvocations.id,
      taskStepId: schema.taskSteps.id,
      stepId: schema.taskSteps.stepId,
      generation: schema.taskSteps.rerunGeneration,
      round: schema.taskSteps.round,
      identity: schema.cliInvocations.modelIdentity,
      purpose: schema.taskEvents.payload,
    })
    .from(schema.cliInvocations)
    .innerJoin(schema.taskSteps, eq(schema.cliInvocations.taskStepId, schema.taskSteps.id))
    .leftJoin(
      schema.taskEvents,
      and(
        sql`${schema.taskEvents.payload}->>'invocationId' = ${schema.cliInvocations.id}::text`,
        eq(schema.taskEvents.taskId, schema.cliInvocations.taskId),
        eq(schema.taskEvents.eventType, INVOCATION_PURPOSE_EVENT),
      ),
    )
    .where(
      and(
        eq(schema.cliInvocations.taskId, ctx.taskId),
        isNotNull(schema.cliInvocations.startedAt),
        lte(schema.cliInvocations.startedAt, through),
        isNull(schema.cliInvocations.summaryForStepId),
      ),
    )
    .orderBy(schema.cliInvocations.id);
  const result = snapshotWriters(rows);
  const [rounds] = await ctx.db
    .select({ count: count() })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, ctx.taskId),
        eq(schema.taskEvents.eventType, 'fix_loop.started'),
        lte(schema.taskEvents.createdAt, through),
      ),
    );
  // Missing purpose marks a legacy or incompletely captured lifecycle; zero is legitimate
  // for a classified lifecycle, never inferred from currentRound.
  return {
    ...result,
    outerFixRounds: result.attribution === 'unclassified' ? null : Number(rounds?.count ?? 0),
  };
}

/** Stops waiting at the deadline; the work itself runs on and its late failure is dropped. */
function inTime<T>(work: PromiseLike<T>, deadline: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const expire = () => reject(new Error('Delivered change size exceeded its time limit.'));
    // Subscribing first also starts a lazy query after the deadline, so its row can still land.
    work.then(resolve, reject);
    if (deadline.aborted) expire();
    else deadline.addEventListener('abort', expire, { once: true });
  });
}

const preparedDeliveries = new WeakMap<StepContext, DeliveredSize>();
export const preparedDelivery = (ctx: StepContext) => preparedDeliveries.get(ctx);

/** Prepare only. The owned terminal transition persists acceptance, never apply itself. */
export async function recordDeliveredSize(
  ctx: StepContext,
  worktreePath: string,
  delivery: { outcome: DeliveryOutcome; headCommit?: string | null },
  deadline: AbortSignal = AbortSignal.timeout(DELIVERED_SIZE_DEADLINE_MS),
): Promise<DeliveredSize> {
  const value = unknownDelivery(
    {
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      generation: ctx.rerunGeneration ?? 0,
      epoch: ctx.epoch ?? 0,
      round: ctx.round,
    },
    delivery.outcome,
    delivery.headCommit ?? null,
  );
  let boundedCtx = ctx;
  const captureVersions = async () => {
    const ready = await inTime(availableCounter(boundedCtx), deadline);
    if (ready) {
      value.counterVersion = ready.module.CHANGE_SIZE_VERSION;
      Object.assign(value, ready.module.CHANGE_SIZE_DEPENDENCIES);
    }
  };
  let skipMeasurement = false;
  try {
    ctx.throwIfCancelled();
    const signal = AbortSignal.any([ctx.signal, deadline]);
    boundedCtx = { ...ctx, signal };
    const prefix = relUnder(ctx.repoPath, worktreePath);
    if (!prefix) throw new Error('Integration worktree is unavailable.');
    const opening = openDirNoFollow(ctx.repoPath, prefix);
    const dir = await inTime(opening, deadline).catch((err: unknown) => {
      // A descriptor that arrives after the deadline is closed, never left to the collector.
      opening.then(
        (late) => late.close().catch(() => {}),
        () => {},
      );
      throw err;
    });
    try {
      const git = async (args: string[]) =>
        (
          await inTime(
            gitExec(args, {
              cwd: `/proc/self/fd/${dir.fd}`,
              env: STORED_OBJECTS_GIT_ENV,
              signal,
              timeout: CHANGE_SIZE_HOST_LIMITS.gitTimeoutMs,
            }),
            deadline,
          )
        ).stdout.trim();
      if (delivery.outcome === 'committed') {
        // Missing receipt SHA must remain unknown; HEAD is not a substitute.
        if (!value.headCommit || !validOid(value.headCommit))
          throw new Error('Delivered commit is unavailable.');
      } else {
        value.headCommit = await git(['rev-parse', '--verify', 'HEAD']);
        if (await git(['--no-optional-locks', 'status', '--porcelain', '-uall'])) {
          value.measurement = unknownSize('commit skipped');
          skipMeasurement = true;
        } else if (delivery.outcome === 'declined' || delivery.outcome === 'nothing_to_commit') {
          const setup = await inTime(
            loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup'),
            deadline,
          );
          const base = forkBaseOf(setup?.output);
          const fork = base
            ? await inTime(
                resolveForkPoint(`/proc/self/fd/${dir.fd}`, base, {
                  head: value.headCommit!,
                  signal,
                  timeout: CHANGE_SIZE_HOST_LIMITS.gitTimeoutMs,
                }),
                deadline,
              )
            : null;
          if (fork && fork !== value.headCommit) value.outcome = 'accepted_clean_tree';
          else if (fork === value.headCommit) {
            value.measurement = unknownSize('no committed change');
            skipMeasurement = true;
          }
        }
      }
    } finally {
      await inTime(dir.close(), deadline);
    }
    // Include lazy parser initialization in the same deadline as all other measurement work.
    await captureVersions();
    if (!skipMeasurement) {
      const measurement = await inTime(
        measureImplementationSize(boundedCtx, worktreePath, undefined, {
          headCommit: value.headCommit!,
        }),
        deadline,
      );
      value.measurement = measurement;
      if (
        value.measurement.state === 'measured' &&
        value.measurement.result?.files.length &&
        value.measurement.result.files.every((file) => file.size === null)
      )
        value.measurement = {
          ...measurement,
          state: 'unknown',
          reason: 'No changed file could be measured.',
          files: measurement.result!.files,
          result: undefined,
        };
      if (deadline.aborted) value.measurement = unknownSize('Measurement exceeded its time limit.');
    }
  } catch (err) {
    if (err instanceof TaskCancelledError) throw err;
    ctx.throwIfCancelled();
    ctx.logger.warn(safeErrorDetails(err), 'Delivered change size unavailable');
    // A skip already recorded why nothing was measured; a late fault after it changes nothing.
    if (!skipMeasurement)
      value.measurement = unknownSize(
        deadline.aborted ? 'Measurement exceeded its time limit.' : 'Measurement unavailable.',
      );
  }
  ctx.throwIfCancelled();
  if (!deadline.aborted && value.counterVersion === null) {
    try {
      await captureVersions();
    } catch (err) {
      ctx.throwIfCancelled();
      ctx.logger.warn(safeErrorDetails(err), 'Delivered size counter versions unavailable');
    }
  }
  if (!deadline.aborted) {
    try {
      Object.assign(value, await inTime(deliveredWriters(ctx, new Date()), deadline));
    } catch (err) {
      ctx.throwIfCancelled();
      ctx.logger.warn(safeErrorDetails(err), 'Delivered size writers unavailable');
    }
  }
  ctx.throwIfCancelled();
  value.partial =
    value.measurement.state === 'unknown' || (value.measurement.result?.total.nullFiles ?? 0) > 0;
  value.approximate = value.measurement.result?.total.approximate ?? false;
  value.unknownReason = value.measurement.state === 'unknown' ? value.measurement.reason! : null;
  preparedDeliveries.set(ctx, value);
  return value;
}
