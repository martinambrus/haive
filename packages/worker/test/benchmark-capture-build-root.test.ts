import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

const git = vi.hoisted(() =>
  vi.fn(async (args: string[]) => ({
    stdout: args.includes('--git-path')
      ? '/synthetic/objects'
      : args.includes('HEAD') || args.includes('HEAD^{tree}') || args.includes('write-tree')
        ? 'c'.repeat(40)
        : '',
    stderr: '',
  })),
);
vi.mock('../src/repo/git-exec.js', () => ({ gitExec: git }));
import { attestProducer } from '../src/benchmark/runtime-evidence.js';

it('capture attests through the production default computeBuildStamp and installation boundary', async () => {
  await expect(attestProducer(`commit:${'c'.repeat(40)}`)).resolves.toMatchObject({
    build: `commit:${'c'.repeat(40)}`,
  });
  expect(git).toHaveBeenCalled();
  const root = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');
  for (const call of git.mock.calls) expect((call as unknown[])[1]).toMatchObject({ cwd: root });
});
