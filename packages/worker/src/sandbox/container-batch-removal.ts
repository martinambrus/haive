import { spawn } from 'node:child_process';
import { onChildText } from '../child-output.js';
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
  const { stdout, cause } = await runDockerBatch(
    'rm',
    ['-f', ...(volumes ? ['-v'] : []), ...ids],
    timeoutMs,
    signal,
  );
  const confirmed = cause === null ? new Set(ids) : confirmedBatchRemovalIds(ids, stdout);
  return { removed: confirmed.size, unconfirmedIds: ids.filter((id) => !confirmed.has(id)), cause };
}

// A listing cut short may end inside an ownership label. Never give its
// partial stdout to a caller deciding which containers to remove.
export async function listContainerBatch(args: string[], signal?: AbortSignal) {
  const { stdout, cause } = await runDockerBatch('ps', args, 10_000, signal);
  return cause === null ? { stdout, cause } : { stdout: null, cause };
}

async function runDockerBatch(
  verb: 'ps' | 'rm',
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
) {
  let stdout = '';
  const cause = await new Promise<string | null>((resolve, reject) => {
    const child = spawn('docker', [verb, ...args]);
    onChildText(child, 'stdout', (text) => {
      stdout += text;
    });
    const stop = () => {
      cleanup();
      resolve(signal?.aborted ? `docker ${verb} aborted` : `docker ${verb} timed out`);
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
            ? `docker ${verb} killed by ${signal}`
            : `docker ${verb} exited with code ${code}`,
      );
    });
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
  }).catch((err: unknown) => safeErrorMessage(err));
  return { stdout, cause };
}
