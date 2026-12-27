import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { logger } from '@haive/shared';
import { markBrowserDesktopDown } from './runtime-admission.js';
import { removeRunnerMaskFiles } from './runner-mounts.js';
import { probeRunner } from './runner-probe.js';

const exec = promisify(execFile);
// Resolved per call: a module-level child would run at import, under every test's logger mock.
const log = () => logger.child({ module: 'runtime-runner-removal' });

// A failed batch may still print IDs it removed. Ignore a truncated final line,
// duplicates and anything Docker did not receive as a target.
export function confirmedBatchRemovalIds(ids: string[], stdout: unknown): Set<string> {
  if (typeof stdout !== 'string') return new Set();
  const completed = new Set(stdout.split(/\r?\n/).slice(0, -1));
  return new Set(ids.filter((id) => completed.has(id)));
}

export function confirmedBatchRemovals(ids: string[], stdout: unknown): number {
  return confirmedBatchRemovalIds(ids, stdout).size;
}

/** A batch can miss a runner already removed by another sweep, or leave one behind.
 * Return true and release name-based state only when Docker confirms absence. */
export async function cleanupAbsentRunner(
  name: string,
  options?: { removeMasks: boolean },
): Promise<boolean> {
  const presence = await probeRunner(name).catch((err) => {
    log().warn({ err, name }, 'could not check removed runner name');
  });
  // Docker could not answer: keep the charge, but say why it stays.
  if (presence?.state === 'unknown')
    log().warn({ err: presence.error, name }, 'could not check removed runner name');
  if (presence?.state !== 'absent') return false;
  await Promise.all([
    markBrowserDesktopDown(name),
    options?.removeMasks && removeRunnerMaskFiles(name),
  ]);
  return true;
}

/** Remove by immutable ID inside the caller's ownership and database guards.
 * A failed Docker command can still leave the runner gone. Keep its original error. */
export async function removeRuntimeRunner(
  name: string,
  id: string,
  timeout: number,
  mode: 'force' | 'stop' | 'stopped' | 'retain-volume' = 'force',
): Promise<void> {
  try {
    if (mode === 'stop') await exec('docker', ['stop', '--time', '10', id], { timeout: 30_000 });
    if (mode === 'force' || mode === 'retain-volume') {
      const volumes = mode === 'retain-volume' ? [] : ['-v'];
      await exec('docker', ['rm', '-f', ...volumes, id], { timeout });
    }
  } catch (error) {
    await cleanupAbsentRunner(name);
    throw error;
  }
  // A stopped runner has no desktop even if the subsequent volume removal fails.
  await markBrowserDesktopDown(name);
  if (mode === 'stop' || mode === 'stopped') await exec('docker', ['rm', '-v', id], { timeout });
}
