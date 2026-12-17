import { expect, it, vi } from 'vitest';
const boundary = vi.hoisted(() => ({
  spawn: vi.fn(() => {
    throw new Error('unexpected Docker process');
  }),
}));
vi.mock('node:child_process', () => ({ spawn: boundary.spawn }));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';

it('refuses a Docker deadline without owned supervision before entering the legacy lifecycle', async () => {
  await expect(
    defaultDockerRunner.run({
      image: 'pinned',
      cmd: ['cli'],
      deadline: { atMs: 100, now: () => 0 },
    }),
  ).rejects.toThrow('Docker deadlines require explicit owned supervision');
  expect(boundary.spawn).not.toHaveBeenCalled();
});
