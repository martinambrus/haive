import { spawn } from 'node:child_process';
import { safeErrorMessage } from '@haive/shared/logger';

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

// A successful batch confirms every target. On failure only stdout can confirm
// individual IDs. Never include Docker stderr in diagnostics.
export async function removeContainerBatch(
  ids: string[],
  {
    volumes,
    timeoutMs = 30_000,
    signal,
  }: { volumes: boolean; timeoutMs?: number; signal?: AbortSignal },
) {
  let stdout = '';
  const cause = await new Promise<string | null>((resolve, reject) => {
    const child = spawn('docker', ['rm', '-f', ...(volumes ? ['-v'] : []), ...ids]);
    child.stdout.on('data', (b: Buffer) => {
      stdout += b.toString('utf8');
    });
    const stop = () => {
      clearTimeout(timer);
      resolve(signal?.aborted ? 'docker rm aborted' : 'docker rm timed out');
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    child.on('close', (code, signal) => {
      cleanup();
      resolve(
        code === 0
          ? null
          : signal
            ? `docker rm killed by ${signal}`
            : `docker rm exited with code ${code}`,
      );
    });
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
  }).catch((err: unknown) => safeErrorMessage(err));
  const confirmed = cause === null ? new Set(ids) : confirmedBatchRemovalIds(ids, stdout);
  return { removed: confirmed.size, unconfirmedIds: ids.filter((id) => !confirmed.has(id)), cause };
}
