import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ list: vi.fn(), warn: vi.fn() }));
vi.mock('./container-batch-removal.js', () => ({
  listContainerBatch: h.list,
  removeContainerBatch: vi.fn(),
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { warn: h.warn },
}));

const { listSandboxesForInvocation, listCliSandboxesForTask } = await import('./sandbox-kill.js');

beforeEach(() => vi.clearAllMocks());

it('logs why a sandbox listing failed and still answers null', async () => {
  h.list.mockResolvedValue({ stdout: null, cause: 'docker ps timed out' });
  expect(await listSandboxesForInvocation('inv')).toBeNull();
  expect(h.warn).toHaveBeenCalledWith(
    { invocationId: 'inv', cause: 'docker ps timed out' },
    'CLI sandbox listing failed',
  );
});

it('returns the listed ids without a warning', async () => {
  h.list.mockResolvedValue({ stdout: 'a\nb\n', cause: null });
  expect(await listCliSandboxesForTask('task')).toEqual(['a', 'b']);
  expect(h.warn).not.toHaveBeenCalled();
});
