import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { installLabel, logger, RUNNER_SUBPATH_LABEL, APP_RUNNER_LABEL } from '@haive/shared';
import { exportReplayTree, type SnapshotOptions } from '../repo/committed-snapshot.js';
import { whileRunnerBusy } from './runner-activity.js';
import { taskRunnerId } from './runner-probe.js';
import {
  createReplayApp,
  startReplayApp,
  closeReplayDesktop,
  replayName,
  type AppRunnerHandle,
} from './app-runner.js';
import { activeReplays, removeReplay } from './replay-sweep.js';
import { tryReserveReplay } from './runtime-admission.js';

const exec = promisify(execFile);
export class ReplayUnavailable extends Error {}
type ReplayInput = Omit<Parameters<typeof createReplayApp>[0], 'caps' | 'weightMb'>;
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
async function bounded(action: (id: string) => Promise<void>, id: string, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      action(id),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('cleanup deadline')), ms);
      }),
    ]);
  } catch {
    logger.warn({ id }, 'Replay teardown incomplete, sweep will retry removal');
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
  input: ReplayInput,
  use: (handle: Pinned) => Promise<T>,
  io = lifecycle,
  teardownMs = TEARDOWN_MS,
) {
  const name = replayName(input.taskId, input.attempt);
  input.signal.throwIfAborted();
  const pending = io.reserve(input.taskId, name);
  const reservation = await untilAbort(input.signal, pending).catch((error) => {
    void pending.then(
      (late) => late?.release(),
      () => {},
    );
    throw error;
  });
  if (!reservation) throw new ReplayUnavailable('insufficient or unknown runtime capacity');
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, input.signal]);
  let id: string | undefined;
  try {
    signal.throwIfAborted();
    activeReplays.set(name, controller);
    // A lost create reply is recovered by the label sweep, never by name.
    id = await untilAbort(signal, io.create({ ...input, ...reservation, signal }));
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
    controller.abort();
    if (id) {
      await bounded(io.close, id, teardownMs);
      await bounded(io.remove, id, teardownMs);
    }
    activeReplays.delete(name);
    reservation.release();
  }
}

/** Backpressure runs all the way to cat-file. Only the child inside this
 * container opens project files. A failed transfer never reaches install. */
export function populateReplay(handle: Pinned, sha: string, opts: SnapshotOptions) {
  return whileRunnerBusy(handle.container, async () => {
    const { signal } = handle;
    signal.throwIfAborted();
    const child = spawn(
      'docker',
      [
        'exec',
        '-i',
        handle.pinnedId,
        'node',
        '/opt/browser/browser-replay-tree.cjs',
        handle.projectDir,
      ],
      { signal, stdio: ['pipe', 'ignore', 'ignore'] },
    );
    const done = once(child, 'close').then(([code]) => {
      if (code !== 0) throw new Error('Replay export failed');
    });
    const write = (data: Buffer) =>
      new Promise<void>((resolve, reject) =>
        child.stdin.write(data, (err) => (err ? reject(err) : resolve())),
      );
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
