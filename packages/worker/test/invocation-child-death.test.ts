import { expect, it } from 'vitest';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

// This behavior IS a real process interaction. No model, Docker or external service.
it('awaits real local child death, escalating an ignored SIGTERM without waiting for the run deadline', async () => {
  const cancel = new AbortController();
  let pid: number | undefined;
  const out = await spawnAndCollect(
    process.execPath,
    [
      '-e',
      `
    process.on('SIGTERM', () => {});
    process.stdout.write(String(process.pid) + '\\n');
    setInterval(() => {}, 1000);
  `,
    ],
    {
      timeoutMs: 2000,
      signal: cancel.signal,
      supervision: { installId: 'bench_child', killGraceMs: 25 },
      onStdoutChunk: (text) => {
        pid = Number(text.trim());
        cancel.abort();
      },
    },
  );
  expect(pid).toBeGreaterThan(0);
  expect(out.timedOut).toBe(false);
  expect(out.clientClosed).toBe(true);
  expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
});
