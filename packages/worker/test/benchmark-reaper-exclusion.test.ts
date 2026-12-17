import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_RUNNER_LABEL,
  CONTAINER_FAMILY,
  IDE_RUNNER_LABEL,
  containerPrefix,
} from '@haive/shared';

const h = vi.hoisted(() => {
  const log = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => log,
  };
  const fake = {
    calls: [] as string[][],
    route: (_verb: string, _filter: string): string => '',
  };
  return { log, fake };
});

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  logger: h.log,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawn: (_cmd: string, args: string[]) => {
      const stdout = new Emitter();
      const child = Object.assign(new Emitter(), {
        stdout,
        stderr: new Emitter(),
        kill: vi.fn(),
      });
      h.fake.calls.push(args);
      const filter = args[args.indexOf('--filter') + 1] ?? '';
      const out = h.fake.route(args[0] ?? '', filter);
      Promise.resolve().then(() => {
        if (out) stdout.emit('data', Buffer.from(out));
        child.emit('close', 0);
      });
      return child;
    },
  };
});

const { reapAllCliSandboxes } = await import('../src/sandbox/cli-container-reaper.js');
const { selectOrphanAuthVolumes } = await import('../src/sandbox/auth-volume-reaper.js');

/** `<owner>_cli_auth_<rest>`, the auth volume family the reaper selects from. */
const authVolume = (owner: string, rest: string): string => [owner, 'cli', 'auth', rest].join('_');

/** Mirrors the specified benchmarkInstallId so this control also runs before that module exists. */
const benchmarkInstallId = (u: string): string => `bench_${u.replace(/-/g, '').slice(0, 20)}`;

/** Built per call: the shell prefix follows HAIVE_INSTALL_ID at the time the reaper runs. */
const filters = () => [
  'label=haive.task.id',
  `name=${containerPrefix(CONTAINER_FAMILY.shell)}`,
  'label=haive.ddev',
  `label=${APP_RUNNER_LABEL}`,
  `label=${IDE_RUNNER_LABEL}`,
  'label=haive.toolchain-probe',
];
/** The listings whose containers the reaper actually removes (the other three are durable runners). */
const REMOVABLE = [0, 1, 5];

const saved = process.env.HAIVE_INSTALL_ID;
beforeEach(() => {
  h.fake.calls.length = 0;
});
afterEach(() => {
  if (saved === undefined) delete process.env.HAIVE_INSTALL_ID;
  else process.env.HAIVE_INSTALL_ID = saved;
  vi.unstubAllEnvs();
});

/** Run the real reaper; every listing holds a benchmark, a live, an unlabelled and a foreign decoy. */
async function reap(live: string, benchLabel: string) {
  const bench = filters().map((_f, i) => `bench-${i}`);
  h.fake.route = (verb, filter) => {
    if (verb !== 'ps') return '';
    const i = filters().indexOf(filter);
    return [
      `bench-${i}\t${benchLabel}`,
      `live-${i}\t${live}`,
      `legacy-${i}\t`,
      `other-${i}\tother_install`,
    ].join('\n');
  };
  await reapAllCliSandboxes('test');
  const rm = h.fake.calls.find((c) => c[0] === 'rm');
  return { bench, rm: rm ?? [] };
}

describe('the live reaper never selects a benchmark observation', () => {
  it('R1 default install: removes live and legacy unlabelled, never benchmark or foreign', async () => {
    delete process.env.HAIVE_INSTALL_ID;
    const label = benchmarkInstallId(randomUUID());
    const { bench, rm } = await reap('haive', label);
    expect(rm.slice(0, 3)).toEqual(['rm', '-f', '-v']);
    for (const id of bench) expect(rm).not.toContain(id);
    for (const i of REMOVABLE) {
      expect(rm).toContain(`live-${i}`);
      expect(rm).toContain(`legacy-${i}`);
      expect(rm).not.toContain(`other-${i}`);
    }
  });

  it('R1 live_a install: removes only live_a, never benchmark, legacy or foreign', async () => {
    vi.stubEnv('HAIVE_INSTALL_ID', 'live_a');
    const label = benchmarkInstallId(randomUUID());
    const { bench, rm } = await reap('live_a', label);
    for (const id of bench) expect(rm).not.toContain(id);
    for (const i of REMOVABLE) {
      expect(rm).toContain(`live-${i}`);
      expect(rm).not.toContain(`legacy-${i}`);
      expect(rm).not.toContain(`other-${i}`);
    }
  });

  it('R2 negative control: a benchmark container labelled with the live install IS selected', async () => {
    vi.stubEnv('HAIVE_INSTALL_ID', 'live_a');
    const { rm } = await reap('live_a', 'live_a');
    for (const i of REMOVABLE) expect(rm).toContain(`bench-${i}`);
  });

  it('R3 benchmark-named volumes are never orphan auth volumes', () => {
    const live = {
      tasks: new Set<string>(),
      providers: new Set<string>(),
      users: new Set<string>(),
    };
    const bench = benchmarkInstallId(randomUUID());
    const benchVolumes = [
      authVolume(bench, 'task_t1'),
      authVolume(bench, 'provider_p1'),
      authVolume(bench, 'u1'),
      authVolume(bench, randomUUID().replace(/-/g, '')),
    ];
    delete process.env.HAIVE_INSTALL_ID;
    expect(
      selectOrphanAuthVolumes([authVolume('haive', 'task_t1'), ...benchVolumes], live),
    ).toEqual([authVolume('haive', 'task_t1')]);
    vi.stubEnv('HAIVE_INSTALL_ID', 'live_a');
    expect(
      selectOrphanAuthVolumes(
        [authVolume('live_a', 'task_t1'), authVolume('live_a', 'u9'), ...benchVolumes],
        live,
      ),
    ).toEqual([authVolume('live_a', 'task_t1'), authVolume('live_a', 'u9')]);
  });
});
