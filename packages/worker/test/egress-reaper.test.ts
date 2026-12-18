import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installLabel } from '@haive/shared';

const h = vi.hoisted(() => {
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => log };
  return { log };
});

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  logger: h.log,
}));

const { reapOrphanedEgress } = await import('../src/sandbox/egress-reaper.js');

const own = installLabel().split('=')[1] ?? '';
type Entry = { id: string; name: string; role: string; install: string };
const entry = (id: string, role: string, install = own): Entry => ({
  id,
  name: `n-${id}`,
  role,
  install,
});

function makeDeps(containers: Entry[], networks: Entry[], attached: Record<string, boolean> = {}) {
  return {
    listLabelled: vi.fn(async (kind: 'container' | 'network') =>
      kind === 'container' ? containers : networks,
    ),
    hasAttachedContainers: vi.fn(async (name: string) => attached[name] ?? false),
    removeContainers: vi.fn(async (_ids: string[]) => {}),
    removeNetwork: vi.fn(async (_id: string) => {}),
  };
}

beforeEach(() => vi.clearAllMocks());

describe('reapOrphanedEgress (T868 item 2)', () => {
  it('removes owned gateway containers in one call and owned empty networks', async () => {
    const deps = makeDeps(
      [entry('c1', 'gateway'), entry('c2', 'gateway')],
      [entry('x1', 'net'), entry('x2', 'net')],
    );
    await expect(reapOrphanedEgress(deps)).resolves.toEqual({ containers: 2, networks: 2 });
    expect(deps.removeContainers).toHaveBeenCalledTimes(1);
    expect(deps.removeContainers).toHaveBeenCalledWith(['c1', 'c2']);
    expect(deps.removeNetwork.mock.calls).toEqual([['x1'], ['x2']]);
  });

  it('skips other installs, benchmark-owned and wrong-role entries', async () => {
    const deps = makeDeps(
      [
        entry('c-other', 'gateway', 'someone-else'),
        entry('c-bench', 'gateway', 'bench_0123456789abcdef0123'),
        entry('c-role', 'net'),
      ],
      [
        entry('x-other', 'net', 'someone-else'),
        entry('x-bench', 'net', 'bench_0123456789abcdef0123'),
        entry('x-upstream', 'upstream'),
        entry('x-gateway', 'gateway'),
      ],
    );
    await expect(reapOrphanedEgress(deps)).resolves.toEqual({ containers: 0, networks: 0 });
    expect(deps.removeContainers).not.toHaveBeenCalled();
    expect(deps.removeNetwork).not.toHaveBeenCalled();
    expect(deps.hasAttachedContainers).not.toHaveBeenCalled();
  });

  it('skips a network that still has containers, and one whose probe throws', async () => {
    const deps = makeDeps(
      [],
      [entry('busy', 'net'), entry('unknown', 'net'), entry('idle', 'net')],
      {
        'n-busy': true,
      },
    );
    deps.hasAttachedContainers.mockImplementation(async (name: string) => {
      if (name === 'n-unknown') throw new Error('docker down');
      return name === 'n-busy';
    });
    await expect(reapOrphanedEgress(deps)).resolves.toEqual({ containers: 0, networks: 1 });
    expect(deps.removeNetwork.mock.calls).toEqual([['idle']]);
  });

  it('removes nothing when a list fails', async () => {
    const deps = makeDeps([entry('c1', 'gateway')], [entry('x1', 'net')]);
    deps.listLabelled.mockRejectedValue(new Error('list failed'));
    await expect(reapOrphanedEgress(deps)).resolves.toEqual({ containers: 0, networks: 0 });
    expect(deps.removeContainers).not.toHaveBeenCalled();
    expect(deps.removeNetwork).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalled();
  });

  it('logs a failed removal and carries on with the rest', async () => {
    const deps = makeDeps([entry('c1', 'gateway')], [entry('x1', 'net'), entry('x2', 'net')]);
    deps.removeNetwork.mockImplementation(async (id: string) => {
      if (id === 'x1') throw new Error('in use');
    });
    await expect(reapOrphanedEgress(deps)).resolves.toEqual({ containers: 1, networks: 1 });
    expect(deps.removeNetwork.mock.calls).toEqual([['x1'], ['x2']]);
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), id: 'x1' }),
      expect.any(String),
    );
  });

  it('logs a failed container removal and still reaps the networks', async () => {
    const deps = makeDeps([entry('c1', 'gateway')], [entry('x1', 'net')]);
    deps.removeContainers.mockRejectedValue(new Error('rm failed'));
    await expect(reapOrphanedEgress(deps)).resolves.toEqual({ containers: 0, networks: 1 });
  });
});

describe('default deps check the docker exit code', () => {
  it('a failed list or probe rejects, so it can never read as empty', async () => {
    vi.resetModules();
    vi.doMock('../src/sandbox/docker-runner.js', () => ({
      spawnAndCollect: vi.fn(async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'daemon down',
        timedOut: false,
      })),
    }));
    const mod = await import('../src/sandbox/egress-reaper.js');
    await expect(mod.reapOrphanedEgress()).resolves.toEqual({ containers: 0, networks: 0 });
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.any(String),
    );
    vi.doUnmock('../src/sandbox/docker-runner.js');
  });
});
