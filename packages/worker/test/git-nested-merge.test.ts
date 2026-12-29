import { expect, it, vi } from 'vitest';
import { NestedQueryFailed, needsNestedPlan, planNestedGit } from '../src/repo/git-nested.js';

it.each(['merge', 'pull'])(
  'refuses to plan %s when the receiving branch read fails',
  async (verb) => {
    const failure = { code: 128, stdout: '', stderr: 'branch read failed' };
    const plan = planNestedGit({
      cwd: '/unused',
      args: [verb, '--ff-only', '--no-autostash'],
      env: undefined,
      input: undefined,
      encoding: undefined,
      allowFileTransport: false,
      run: vi.fn(),
      query: async (args) =>
        args[0] === 'symbolic-ref' ? failure : { code: 1, stdout: '', stderr: '' },
    });
    await expect(plan).rejects.toBeInstanceOf(NestedQueryFailed);
    await expect(plan).rejects.toMatchObject({ result: failure });
  },
);

it('limits merge-tree lookups like merge', async () => {
  const args = ['merge-tree', '--write-tree', 'HEAD', 'answer'];
  expect(needsNestedPlan(args)).toBe(true);
  const plan = await planNestedGit({
    cwd: '/unused',
    args,
    env: undefined,
    input: undefined,
    encoding: undefined,
    allowFileTransport: false,
    run: vi.fn(),
    query: async () => ({ code: 1, stdout: '', stderr: '' }),
  });
  expect(plan.env).toMatchObject({ GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'http:https:ssh' });
});
