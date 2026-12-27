import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installId, INSTALL_LABEL, logger } from '@haive/shared';
import { confirmedBatchRemovalIds } from './runtime-runner-removal.js';
import { replayExecLive } from './runner-activity.js';
import { REPLAY_LABEL, EXPIRES_LABEL, replayName } from './replay-identity.js';

const exec = promisify(execFile);
// One worker per install. Register before create, including the window when
// the daemon has created the runner but the caller has not received its ID.
interface ActiveReplay {
  taskId: string;
  controller: AbortController;
  removed: Promise<string | undefined>;
}
export const activeReplays = new Map<string, ActiveReplay>();

export async function removeReplay(id: string) {
  try {
    await exec('docker', ['rm', '-f', '-v', id], { timeout: 10000 });
  } catch (error) {
    if (!confirmedBatchRemovalIds([id], (error as { stdout?: unknown } | null)?.stdout).has(id))
      throw error;
  }
}

const docker = {
  async list(taskId?: string) {
    // A malformed label can contain a delimiter or newline. Encode each
    // field so it cannot change the ownership columns or introduce another ID.
    const fields = [
      '.ID',
      '.State',
      ...[INSTALL_LABEL, 'haive.task.id', REPLAY_LABEL, EXPIRES_LABEL].map(
        (key) => `(.Label "${key}")`,
      ),
      '.Names',
    ];
    return (
      await exec(
        'docker',
        [
          'ps',
          '-a',
          '--no-trunc',
          '--filter',
          'label=' + REPLAY_LABEL,
          ...(taskId ? ['--filter', 'label=haive.task.id=' + taskId] : []),
          '--format',
          '[' + fields.map((field) => `{{json ${field}}}`).join(',') + ']',
        ],
        { timeout: 10000 },
      )
    ).stdout;
  },
  busy: async (id: string) => !!(await replayExecLive(id)),
  remove: removeReplay,
};

/** Only matching immutable labels authorize removal. An unknown listing or
 * exec state leaves the container charged for the next sweep. */
export async function sweepReplays(io = docker, now = Date.now()) {
  return sweepOwnedReplays(io, now, new Set());
}

/** Abort before listing: the worker can still be waiting for admission or
 * the create reply. Let the owner finish its bounded teardown before looking
 * for abandoned containers, including creates whose reply was lost. */
export async function cancelTaskReplays(taskId: string) {
  const active = [...activeReplays.values()].filter((attempt) => attempt.taskId === taskId);
  for (const attempt of active) attempt.controller.abort();
  const removed = new Set<string>();
  for (const attempt of active) {
    const id = await attempt.removed;
    if (id) removed.add(id);
  }
  try {
    return await sweepOwnedReplays(docker, Date.now(), removed, taskId);
  } catch {
    logger.warn({ taskId }, 'Cancelled replay listing failed, sweep will retry');
    return removed.size;
  }
}

async function sweepOwnedReplays(
  io: typeof docker,
  now: number,
  removed: Set<string>,
  cancelledTask?: string,
) {
  const listing = await io.list(cancelledTask);
  for (const line of listing.split('\n')) {
    if (!line) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(row) || row.length !== 7 || !row.every((field) => typeof field === 'string'))
      continue;
    const [id, state, owner, task, attempt, expires, name] = row as string[];
    if (
      !id ||
      removed.has(id) ||
      !state ||
      !task ||
      (cancelledTask !== undefined && task !== cancelledTask) ||
      !attempt ||
      !name ||
      owner !== installId() ||
      !/^[a-f0-9]{64}$/.test(id) ||
      !expires ||
      !/^[1-9]\d*$/.test(expires) ||
      !Number.isSafeInteger(Number(expires))
    )
      continue;
    try {
      if (name !== replayName(task, attempt)) continue;
      const active = activeReplays.get(name);
      if (active) {
        if (cancelledTask !== undefined || Number(expires) <= now) active.controller.abort();
        continue; // An active attempt always tears down in finally.
      }
      // An expired replay with no owner in this process is abandoned (a worker restart drops the
      // map), so a command still attached to it no longer protects it.
      if (cancelledTask === undefined && Number(expires) > now && (await io.busy(id))) continue;
      // Recheck ownership after the asynchronous Docker inspection.
      if (activeReplays.has(name)) continue;
      await io.remove(id);
      removed.add(id);
    } catch {
      logger.warn({ id }, 'Replay cleanup deferred to the next sweep');
    }
  }
  return removed.size;
}
