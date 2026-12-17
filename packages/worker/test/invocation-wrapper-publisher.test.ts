import { expect, it, vi } from 'vitest';
import type { PreparedInvocation } from '../src/queues/cli-exec/invocation-contracts.js';

const boundary = vi.hoisted(() => ({ kernel: vi.fn() }));
vi.mock('../src/queues/cli-exec/invocation-kernel.js', () => ({
  executePreparedInvocation: boundary.kernel,
}));
import { executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';

it('exposes the production spawner publication flag to the kernel double-publication guard', async () => {
  boundary.kernel.mockImplementation(async (input: PreparedInvocation) => {
    expect(input.sinks.raw).toBeTypeOf('function');
    expect(input.runtime.spawner.publishesRawOutput).toBe(false);
    expect(input.runtime.spawner.capturesRawBytes).toBe(true);
    return { exitCode: 0, rawOutput: '', parsedOutput: null, errorMessage: null };
  });
  await executeCliSpec(
    { command: 'cli', args: [], env: {} },
    defaultDeps,
    100,
    {},
    null,
    null,
    null,
    '/haive/workdir',
    null,
    [],
    [],
    [],
    undefined,
    null,
    'inv-fixture',
  );
  expect(boundary.kernel).toHaveBeenCalledOnce();
});
