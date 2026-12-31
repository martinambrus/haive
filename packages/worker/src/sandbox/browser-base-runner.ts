import { withToolOutput } from '../tool-output-error.js';
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { installLabel, logger, RUNNER_SUBPATH_LABEL, APP_RUNNER_LABEL } from '@haive/shared';
import { safeErrorDetails } from '@haive/shared/logger';
import { exportReplayTree, type SnapshotOptions } from '../repo/committed-snapshot.js';
import { scrubBootOutput } from './boot-failure.js';
import { whileRunnerBusy } from './runner-activity.js';
import { taskRunnerId } from './runner-probe.js';
import {
  createReplayApp,
  startReplayApp,
  closeReplayDesktop,
  replayName,
  type AppRunnerHandle,
} from './app-runner.js';
import { activeReplays, removeReplay, replayShutdown } from './replay-sweep.js';
import { ReplayCapacityReadError, tryReserveReplay } from './runtime-admission.js';

const exec = promisify(execFile);
export class ReplayUnavailable extends Error {}
export class ReplayTransferError extends ReplayUnavailable {
  readonly receiverStderr: string;
  constructor(
    stderr: string,
    readonly exitCode: number | null = null,
  ) {
    super('base tree transfer failed');
    withToolOutput(this);
    this.receiverStderr = scrubBootOutput(stderr).trim().slice(0, 512);
  }
}
type ReplayInput<T> = Omit<Parameters<typeof createReplayApp>[0], 'caps' | 'weightMb'> & {
  signal: AbortSignal;
  /** A competing delivery may have finished while admission was pending.
   * Returning a decision releases the reservation without creating a runner. */
  beforeCreate?: (signal: AbortSignal) => Promise<T | undefined>;
};
type Pinned = AppRunnerHandle & { pinnedId: string; signal: AbortSignal };

export async function pinPrimary(handle: AppRunnerHandle, signal: AbortSignal) {
  const pinnedId = await taskRunnerId(handle);
  const format = `{{.Image}}|haive.install={{index .Config.Labels "haive.install"}}|{{index .Config.Labels "${APP_RUNNER_LABEL}"}}|{{index .Config.Labels "${RUNNER_SUBPATH_LABEL}"}}`;
  const { stdout } = await exec('docker', ['inspect', '--format', format, pinnedId], {
    signal,
    timeout: 10000,
  });
  const [image, install, app, subpath] = stdout.trim().split('|');
  if (
    !image ||
    install !== installLabel() ||
    app !== '1' ||
    '/repos/' + subpath !== handle.projectDir
  )
    throw new ReplayUnavailable('app runner ownership is unknown');
  return { primary: { ...handle, pinnedId, signal }, image };
}

const lifecycle = {
  reserve: tryReserveReplay,
  create: createReplayApp,
  start: startReplayApp,
  close: closeReplayDesktop,
  remove: removeReplay,
};
const TEARDOWN_MS = 10000;
async function bounded<T>(
  action: 'waitForCreate' | 'closeDesktop' | 'remove',
  id: string,
  ms: number,
  run: () => Promise<T>,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error('cleanup deadline'), { code: 'ETIMEDOUT' })),
          ms,
        );
      }),
    ]);
  } catch (error) {
    logger.warn(
      { id, action, cause: safeErrorDetails(error) },
      action === 'remove'
        ? 'Replay removal failed, sweep will retry removal'
        : 'Replay teardown action failed',
    );
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function untilAbort<T>(signal: AbortSignal, work: Promise<T>) {
  const stop = Promise.withResolvers<never>();
  const cancel = () => stop.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([work, stop.promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** No task runner lookup or ensure on the disposable side. The project is
 * private to the writable layer, removed (including anonymous volumes) by ID. */
export async function withBaseRunner<T>(
  { signal: parent, beforeCreate, ...input }: ReplayInput<T>,
  use: (handle: Pinned) => Promise<T>,
  io = lifecycle,
  teardownMs = TEARDOWN_MS,
) {
  const name = replayName(input.taskId, input.attempt);
  parent.throwIfAborted();
  replayShutdown.throwIfAborted();
  if (activeReplays.has(name)) throw new ReplayUnavailable('replay already active');
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, parent]);
  const removed = Promise.withResolvers<string | undefined>();
  activeReplays.set(name, { taskId: input.taskId, controller, removed: removed.promise });
  let reservation: Awaited<ReturnType<typeof io.reserve>> = null;
  let creating: Promise<string> | undefined;
  let id: string | undefined;
  try {
    const pending = io.reserve(input.taskId, name, 'app');
    reservation = await untilAbort(signal, pending).catch((error) => {
      void pending.then(
        (late) => late?.release(),
        () => {},
      );
      if (error instanceof ReplayCapacityReadError) throw new ReplayUnavailable(error.message);
      throw error;
    });
    if (!reservation) throw new ReplayUnavailable('insufficient runtime capacity');
    signal.throwIfAborted();
    if (beforeCreate) {
      // Stop must release the reservation even if the step lock is still busy.
      const decision = await untilAbort(signal, beforeCreate(signal));
      signal.throwIfAborted();
      if (decision !== undefined) return decision;
    }
    creating = io.create({ ...input, ...reservation });
    id = await untilAbort(signal, creating);
    const handle = {
      container: id,
      pinnedId: id,
      taskId: input.taskId,
      projectDir: '/tmp/' + name,
      signal,
    };
    signal.throwIfAborted();
    await untilAbort(signal, io.start(handle));
    signal.throwIfAborted();
    return await untilAbort(signal, use(handle));
  } finally {
    const pending = signal.aborted ? creating : undefined;
    controller.abort();
    // A cancelled create can still return a full ID. It never started a desktop.
    const target =
      id ?? (pending && (await bounded('waitForCreate', name, teardownMs, () => pending)));
    const remove = (containerId: string) =>
      bounded('remove', containerId, teardownMs, async () => {
        await io.remove(containerId);
        return containerId;
      });
    // A reply later than the wait is removed when it arrives, not a sweep later.
    if (pending && !target) void pending.then(remove).catch(() => {});
    let confirmed: string | undefined;
    if (target) {
      // The desktop stop alone can exceed the shutdown budget. Go straight
      // to forced removal, even if shutdown arrives during a normal close.
      if (id && !replayShutdown.aborted) {
        await bounded('closeDesktop', target, teardownMs, () =>
          untilAbort(replayShutdown, io.close(target)),
        );
      }
      confirmed = await remove(target);
    }
    activeReplays.delete(name);
    reservation?.release();
    removed.resolve(confirmed);
  }
}

/** Backpressure runs all the way to cat-file. Only the child inside this
 * container opens project files. A failed transfer never reaches install. */
export function populateReplay(
  handle: Pinned,
  sha: string,
  opts: SnapshotOptions,
  receiver?: () => ChildProcessByStdio<Writable, null, Readable>,
) {
  return whileRunnerBusy(handle.container, async () => {
    const { signal } = handle;
    signal.throwIfAborted();
    const child = receiver
      ? receiver()
      : spawn(
          'docker',
          [
            'exec',
            '-i',
            handle.pinnedId,
            'node',
            '/opt/browser/browser-replay-tree.cjs',
            handle.projectDir,
          ],
          { signal, stdio: ['pipe', 'ignore', 'pipe'] },
        );
    // Drain even after the cap. Scrub before the smaller display cut.
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);
    });
    const done = once(child, 'close').then(([code]) => {
      if (code !== 0) throw new ReplayTransferError(stderr, code);
    });
    const write = (data: Buffer) =>
      new Promise<void>((resolve, reject) =>
        child.stdin.write(data, (err) =>
          err ? void done.then(() => reject(err), reject) : resolve(),
        ),
      );
    // The receiver may exit before a write completes. Prefer its diagnostic
    // over a broken pipe from the sender.
    child.stdin.on('error', () => child.kill());
    try {
      await Promise.all([
        done,
        exportReplayTree(sha, { ...opts, signal }, async (entry, data) => {
          await write(Buffer.from(JSON.stringify(entry) + '\n'));
          await write(data);
        }).then(() => child.stdin.end()),
      ]);
    } finally {
      child.stdin.destroy();
      child.kill();
    }
  });
}
