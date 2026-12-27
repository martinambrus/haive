import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installId, INSTALL_LABEL, logger } from '@haive/shared';
import { replayExecLive } from './runner-activity.js';
import { REPLAY_LABEL, EXPIRES_LABEL, replayName } from './replay-identity.js';

const exec = promisify(execFile);
// One worker per install. Register before create, including the window when
// the daemon has created the runner but the caller has not received its ID.
export const activeReplays = new Map<string, AbortController>();

export async function removeReplay(id: string) {
  await exec('docker', ['rm', '-f', '-v', id], { timeout: 10000 });
}

const docker = {
  async list() {
    const fields = [
      '{{.ID}}',
      '{{.State}}',
      ...[INSTALL_LABEL, 'haive.task.id', REPLAY_LABEL, EXPIRES_LABEL].map(
        (key) => '{{.Label "' + key + '"}}',
      ),
      '{{.Names}}',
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
          '--format',
          fields.join('|'),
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
  const listing = await io.list();
  for (const line of listing.trim().split('\n')) {
    const [id, state, owner, task, attempt, expires, name, ...extra] = line.split('|');
    if (
      !id ||
      !state ||
      !task ||
      !attempt ||
      !name ||
      extra.length ||
      owner !== installId() ||
      !/^[a-f0-9]{64}$/.test(id) ||
      !expires ||
      !/^\d+$/.test(expires)
    )
      continue;
    try {
      if (name !== replayName(task, attempt)) continue;
      const active = activeReplays.get(name);
      if (active) {
        if (Number(expires) <= now) active.abort();
        continue; // An active attempt always tears down in finally.
      }
      // An expired replay with no owner in this process is abandoned (a worker restart drops the
      // map), so a command still attached to it no longer protects it.
      if (Number(expires) > now && (await io.busy(id))) continue;
      // Recheck ownership after the asynchronous Docker inspection.
      if (activeReplays.has(name)) continue;
      await io.remove(id);
    } catch {
      logger.warn({ id }, 'Replay cleanup deferred to the next sweep');
    }
  }
}
