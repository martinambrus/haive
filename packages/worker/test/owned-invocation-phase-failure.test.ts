import { expect, it, vi } from 'vitest';
import { runOwnedContainer } from '../src/sandbox/owned-container.js';
import type { DockerRunResult, spawnAndCollect } from '../src/sandbox/docker-runner.js';

const ID = 'a'.repeat(64);
const ok = (stdout = ''): DockerRunResult => ({
  stdout,
  stderr: '',
  exitCode: 0,
  durationMs: 1,
  timedOut: false,
  clientClosed: true,
});
it.each([
  { phase: 'create', fault: 'invalid ID', value: { ...ok('not-an-id') } },
  { phase: 'create', fault: 'timeout with exit zero', value: { ...ok(ID), timedOut: true } },
  {
    phase: 'create',
    fault: 'error with exit zero',
    value: { ...ok(ID), error: 'create transport failed' },
  },
  { phase: 'connect', fault: 'timeout with exit zero', value: { ...ok(), timedOut: true } },
  {
    phase: 'connect',
    fault: 'error with exit zero',
    value: { ...ok(), error: 'connect transport failed' },
  },
  { phase: 'connect', fault: 'unverified client death', value: { ...ok(), clientClosed: false } },
])('never sends a prompt after $phase: $fault', async ({ phase, value }) => {
  const collect = vi.fn<typeof spawnAndCollect>(async (_command, args) => {
    if (args[0] === 'create') return phase === 'create' ? value : ok(ID);
    if (args[0] === 'network') return value;
    if (args[0] === 'start') throw new Error('model must never start');
    return ok(); // successful empty exact-ID/name lists
  });
  const out = await runOwnedContainer(
    {
      image: 'pinned',
      cmd: ['cli'],
      stdinPrompt: 'PROMPT',
      connectNetworks: ['owned_private'],
      supervision: { installId: 'bench_phase', cleanupTimeoutMs: 10, killGraceMs: 5 },
    },
    ['--label', 'haive.install=bench_phase'],
    collect,
  );
  expect(collect.mock.calls.some(([, args]) => args[0] === 'start')).toBe(false);
  expect(out.stdout).toBe('');
  expect(out.error).toBeTypeOf('string');
  expect(collect.mock.calls.filter(([, args]) => args[0] === 'create')).toHaveLength(1);
});
