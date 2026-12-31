import { EventEmitter } from 'node:events';
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const { join } = require('node:path') as typeof import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'runner-mounts-'));
  process.env.REPO_STORAGE_ROOT = join(root, 'repos');
  process.env.SANDBOX_WRAPPER_WORKER_PATH = join(root, 'wrappers');
  process.env.SANDBOX_WRAPPER_HOST_VOLUME = 'fixture_wrappers';
  delete process.env.SANDBOX_NETWORK;
  return {
    root,
    containers: new Map<string, Record<string, string>>(),
    calls: [] as string[],
    runs: [] as string[][],
    unreadable: null as string | null,
    snapshotExit: 0,
    listFails: false,
    afterMaskStat: null as null | (() => Promise<void>),
    afterGitLookup: null as null | (() => void),
    maskDirs: [] as string[],
  };
});

const reply = (stdout = '') => ({ stdout, stderr: '' });

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const docker = async (_bin: string, args: string[]) => {
    const [verb, ...rest] = args;
    if (verb === 'ps') {
      if (!rest.includes('--filter')) {
        if (h.listFails) throw new Error('docker ps timed out');
        return reply([...h.containers.keys()].join('\n'));
      }
      const name = rest[rest.indexOf('--filter') + 1]!.slice('name=^/'.length, -1);
      return reply(h.containers.has(name) ? `running|${name}|${TASK}` : '');
    }
    if (verb === 'inspect') {
      const name = rest.at(-1)!;
      const labels = h.containers.get(name);
      if (!labels) throw new Error('No such object');
      const format = rest[1]!;
      if (format === '{{.Id}}') return reply(name);
      if (format === '{{json .HostConfig.PortBindings}}') return reply('{}\n');
      const single = /^\{\{index \.Config\.Labels "([^"]+)"\}\}$/.exec(format)?.[1];
      if (single && single === h.unreadable) throw new Error('docker inspect timed out');
      return reply(single ? `${labels[single] ?? ''}\n` : '<no value>,<no value>');
    }
    if (verb === 'rm') {
      for (const name of rest.filter((arg) => !arg.startsWith('-'))) {
        if (h.containers.delete(name)) h.calls.push('rm');
      }
      return reply();
    }
    if (verb === 'run') {
      h.calls.push('run');
      h.runs.push(args);
      throw new Error('cold boot reached');
    }
    if (verb === 'exec') {
      const command = args.at(-1) ?? '';
      if (command.includes('ddev describe -j'))
        return reply(JSON.stringify({ raw: { status: 'running', primary_url: 'https://x.test' } }));
      if (command.includes('utility configyaml'))
        return reply('# Complete processed project configuration:\nname: fixture\n');
      if (command.endsWith('ddev restart')) h.calls.push('restart in place');
      return reply();
    }
    return reply();
  };
  const spawn = (_bin: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: { end: () => {}, write: () => {}, on: () => {} },
      kill: () => true,
    });
    const command = args.at(-1) ?? '';
    setImmediate(() => {
      if (command.includes('node -e')) {
        h.calls.push('snapshot');
        child.stdout.emit(
          'data',
          Buffer.from(`HAIVE_ACCESS_SNAPSHOT={"next":"haive-access-${TASK}-0","previous":null}\n`),
        );
      }
      if (command.endsWith('ddev restart')) h.calls.push('restart in place');
      child.emit('close', command.includes('node -e') ? h.snapshotExit : 0);
    });
    return child;
  };
  return {
    ...actual,
    spawn,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: docker }),
  };
});
vi.mock('@haive/shared/fs-safe', async (original) => {
  const actual = await original<typeof import('@haive/shared/fs-safe')>();
  const lstatNoFollow = async (anchor: string, rel: string, opts?: { strict?: boolean }) => {
    const entry = await actual.lstatNoFollow(anchor, rel, opts);
    if (rel.endsWith('/.git')) h.afterGitLookup?.();
    const hook = rel === 'runner-masks/haive-reused' ? h.afterMaskStat : null;
    if (hook) {
      h.afterMaskStat = null;
      await hook();
    }
    return entry;
  };
  const ensureDirNoFollow: typeof actual.ensureDirNoFollow = (anchor, rel, opts) => {
    h.maskDirs.push(rel);
    return actual.ensureDirNoFollow(anchor, rel, opts);
  };
  return {
    ...actual,
    lstatNoFollow,
    ensureDirNoFollow: vi.fn(ensureDirNoFollow),
    writeFileNoFollow: vi.fn(actual.writeFileNoFollow),
  };
});
vi.mock('../src/db.js', () => ({
  getDb: () => ({
    query: {
      tasks: {
        findFirst: async () => ({ repositoryId: 'repo-row', dbUploadId: null, debugMode: false }),
      },
      repositories: { findFirst: async () => ({ status: 'ready', storagePath: '/x' }) },
      taskDatabaseStates: { findFirst: async () => null },
      taskEvents: { findFirst: async () => undefined },
    },
    insert: () => ({ values: async () => {} }),
  }),
}));
vi.mock('../src/redis.js', () => ({ getBullRedis: () => ({}), getRedis: () => ({}) }));
vi.mock('../src/sandbox/checkout-identity.js', () => ({
  CHECKOUT_IDENTITY_LABEL: 'haive.checkout.identity',
  checkoutIdentity: async () => '1:2',
  runnerCheckoutMatches: async () => true,
}));
vi.mock('../src/repo/interactive-checkout.js', () => ({
  withSubpathInteractiveCheckout: (_subpath: string, fn: () => unknown) => fn(),
  withInteractiveCheckout: (_db: unknown, _id: string, fn: (check: () => unknown) => unknown) =>
    fn(async () => {}),
}));
vi.mock('../src/step-engine/steps/workflow/_task-meta.js', () => ({
  resolveDdevWorkspace: async () => ({ repoSubpath: ROOT_SUBPATH }),
}));
vi.mock('../src/repo/worktree-permissions.js', () => ({
  ensureSandboxWritableTree: async () => {},
}));
vi.mock('../src/sandbox/runtime-caps.js', () => ({
  RUNTIME_WEIGHT_LABEL: 'haive.runtime.weight',
  buildResourceLimitArgs: () => [],
  resolveRunnerCaps: async () => null,
  resolveRuntimeWeightMb: async () => 2048,
}));
vi.mock('../src/sandbox/runtime-admission.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/runtime-admission.js')>()),
  acquireRuntimeSlot: async () => () => {},
}));
vi.mock('../src/sandbox/_browser-access.js', () => ({
  resolveTaskDirectAccess: async () => false,
}));

import { appRunnerName, configService, ddevRunnerName, RUNNER_SUBPATH_LABEL } from '@haive/shared';
import { ensureAppRunnerStarted, startAppRunner } from '../src/sandbox/app-runner.js';
import { ensureDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { serializeError } from '@haive/shared/logger';
import {
  DdevRunnerStartError,
  ensureDdevStarted,
  startDdevRunner,
} from '../src/sandbox/ddev-runner.js';
import { runDdevControl } from '../src/queues/ddev-control-queue.js';
import { buildRunnerRepoMounts } from '../src/sandbox/runner-mounts.js';
import { RunnerProbeError } from '../src/sandbox/runner-probe.js';
import { RuntimeRunnerReaper } from '../src/sandbox/runtime-runner-reaper.js';

const TASK = '00000000-0000-4000-8000-0000000000d1';
const ROOT_SUBPATH = 'user-1/repo-1';
const TREE_SUBPATH = 'user-1/repo-1/.haive/worktrees/wt1';

const repo = `${h.root}/repos/${ROOT_SUBPATH}`;
mkdirSync(`${repo}/.git`, { recursive: true });
mkdirSync(`${repo}/.haive/worktrees/wt1`, { recursive: true });
writeFileSync(`${repo}/.haive/worktrees/wt1/.git`, 'gitdir: /elsewhere\n');
mkdirSync(`${h.root}/wrappers`, { recursive: true });
afterAll(() => rmSync(h.root, { recursive: true, force: true }));

beforeEach(() => {
  h.containers.clear();
  h.calls.length = 0;
  h.runs.length = 0;
  h.unreadable = null;
  h.snapshotExit = 0;
  h.listFails = false;
  h.afterMaskStat = null;
  h.afterGitLookup = null;
  h.maskDirs.length = 0;
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
});

const mountSpecs = (args: string[]) => args.filter((_, i) => args[i - 1] === '--mount');
const specFor = (args: string[], destination: string) =>
  mountSpecs(args).find((spec) => spec.split(',').includes(`destination=${destination}`)) ?? '';

const starters = [
  ['app', (repoSubpath: string) => startAppRunner({ taskId: TASK, repoSubpath, imageTag: 'img' })],
  ['DDEV', (repoSubpath: string) => startDdevRunner({ taskId: TASK, repoSubpath })],
] as const;

describe.each(starters)('the %s runner mounts', (_kind, start) => {
  it('the git data of a repository root read-only', async () => {
    await expect(start(ROOT_SUBPATH)).rejects.toThrow('cold boot reached');
    const args = h.runs[0]!;
    const base = `/repos/${ROOT_SUBPATH}`;
    expect(specFor(args, `${base}/.git`)).toContain('readonly');
    expect(specFor(args, `${base}/.git`)).toContain(`volume-subpath=${ROOT_SUBPATH}/.git`);
    expect(specFor(args, `${base}/.haive`)).not.toBe('');
    expect(specFor(args, `${base}/.haive`)).not.toContain('readonly');
    expect(specFor(args, `${base}/.haive/worktrees`)).toContain('readonly');
    expect(args.some((a) => a.startsWith('haive.runner.mounts='))).toBe(true);
  });

  it.each([
    ['directory creation', ensureDirNoFollow],
    ['file write', writeFileNoFollow],
  ] as const)(
    'classifies a failed mask %s as runner startup failure',
    async (_stage, operation) => {
      const cause = Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
      vi.mocked(operation).mockRejectedValueOnce(cause);
      const error = await start(TREE_SUBPATH).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(DdevRunnerStartError);
      expect(error).toMatchObject({ message: cause.message, cause });
      expect(serializeError(error)).toEqual({
        type: 'DdevRunnerStartError',
        code: 'ENOSPC',
      });
      expect(h.runs).toEqual([]);
    },
  );

  it('an empty read-only file over the gitfile of a worktree', async () => {
    await expect(start(TREE_SUBPATH)).rejects.toThrow('cold boot reached');
    const args = h.runs[0]!;
    const base = `/repos/${TREE_SUBPATH}`;
    expect(specFor(args, `${base}/.git`)).toContain('readonly');
    expect(specFor(args, `${base}/.git`)).toContain('source=fixture_wrappers');
    expect(specFor(args, `${base}/.git`)).toContain('volume-subpath=runner-masks/');
    expect(specFor(args, `${base}/.haive`)).toBe('');
    expect(args.some((a) => a.startsWith('haive.runner.mounts='))).toBe(true);
  });
});

describe('a running runner created with the previous mounts', () => {
  it('app: is replaced on the next ensure', async () => {
    h.containers.set(appRunnerName(TASK), { [RUNNER_SUBPATH_LABEL]: ROOT_SUBPATH });
    await expect(ensureAppRunnerStarted(TASK, ROOT_SUBPATH, 'img')).rejects.toThrow(
      'cold boot reached',
    );
    expect(h.calls).toEqual(['rm', 'run']);
  });

  it('DDEV: saves the database before it is removed', async () => {
    h.containers.set(ddevRunnerName(TASK), { [RUNNER_SUBPATH_LABEL]: ROOT_SUBPATH });
    await expect(ensureDdevStarted(TASK, ROOT_SUBPATH)).rejects.toThrow('cold boot reached');
    expect(h.calls).toEqual(['snapshot', 'rm', 'run']);
  });

  it('DDEV: a restart request goes through ensure instead of restarting in place', async () => {
    h.containers.set(ddevRunnerName(TASK), { [RUNNER_SUBPATH_LABEL]: ROOT_SUBPATH });
    await runDdevControl({ taskId: TASK, action: 'restart' } as never);
    expect(h.calls).toEqual(['snapshot', 'rm', 'run']);
  });

  it('app: is kept when its mounts label cannot be read', async () => {
    h.containers.set(appRunnerName(TASK), { [RUNNER_SUBPATH_LABEL]: ROOT_SUBPATH });
    h.unreadable = 'haive.runner.mounts';
    await ensureAppRunnerStarted(TASK, ROOT_SUBPATH, 'img');
    expect(h.calls).toEqual([]);
  });

  it('DDEV: is kept when its mounts label cannot be read, and the ensure can be retried', async () => {
    h.containers.set(ddevRunnerName(TASK), { [RUNNER_SUBPATH_LABEL]: ROOT_SUBPATH });
    h.unreadable = 'haive.runner.mounts';
    await expect(ensureDdevStarted(TASK, ROOT_SUBPATH)).rejects.toBeInstanceOf(RunnerProbeError);
    expect(h.calls).toEqual([]);
  });

  it('DDEV: is kept when the database cannot be saved', async () => {
    h.containers.set(ddevRunnerName(TASK), { [RUNNER_SUBPATH_LABEL]: ROOT_SUBPATH });
    h.snapshotExit = 1;
    await expect(ensureDdevStarted(TASK, ROOT_SUBPATH)).rejects.toThrow(
      /Cannot recreate the DDEV runner.*Rebuild DDEV in the task action menu/,
    );
    expect(h.calls).toEqual(['snapshot']);
  });

  it('DDEV: says why the database is saved and the runner recreated', async () => {
    h.containers.set(ddevRunnerName(TASK), { [RUNNER_SUBPATH_LABEL]: ROOT_SUBPATH });
    const lines: string[] = [];
    await expect(
      ensureDdevStarted(TASK, ROOT_SUBPATH, { onProgress: (line) => lines.push(line) }),
    ).rejects.toThrow('cold boot reached');
    expect(lines).toContain(
      'Saving the database before recreating the runner with updated mounts…',
    );
    expect(lines).toContain('Recreating DDEV with updated runner mounts…');
  });
});

describe('the reaper sweep and the mask files of runners', () => {
  const maskRoot = `${h.root}/wrappers/runner-masks`;
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
  /** A runner's mask directory, last written two hours ago unless `fresh`. */
  const seed = (name: string, fresh = false) => {
    mkdirSync(`${maskRoot}/${name}`, { recursive: true });
    writeFileSync(`${maskRoot}/${name}/0`, '');
    if (!fresh) utimesSync(`${maskRoot}/${name}`, twoHoursAgo, twoHoursAgo);
  };
  const sweep = async () => {
    const reaper = new RuntimeRunnerReaper({ db: {} as never });
    const inner = reaper as unknown as { listRunnerContainers: () => Promise<[]> };
    vi.spyOn(inner, 'listRunnerContainers').mockResolvedValue([]);
    vi.spyOn(configService, 'getNumber').mockResolvedValue(180);
    await reaper.sweep();
  };

  beforeEach(() => {
    rmSync(maskRoot, { recursive: true, force: true });
    mkdirSync(maskRoot, { recursive: true });
  });

  it('removes those of a runner docker no longer has, once an hour old', async () => {
    seed('haive-gone');
    seed('haive-kept');
    seed('haive-booting', true);
    h.containers.set('haive-kept', {});
    await sweep();
    expect(readdirSync(maskRoot).sort()).toEqual(['haive-booting', 'haive-kept']);
  });

  it('removes a link among them without following it', async () => {
    const outside = `${h.root}/outside`;
    mkdirSync(outside, { recursive: true });
    writeFileSync(`${outside}/0`, 'kept');
    symlinkSync(outside, `${maskRoot}/haive-link`);
    lutimesSync(`${maskRoot}/haive-link`, twoHoursAgo, twoHoursAgo);
    await sweep();
    expect(readdirSync(maskRoot)).toEqual([]);
    expect(readFileSync(`${outside}/0`, 'utf8')).toBe('kept');
  });

  it('keeps those a boot has rewritten for a runner that is not up yet', async () => {
    seed('haive-reused');
    await buildRunnerRepoMounts('haive-reused', TREE_SUBPATH);
    await sweep();
    expect(existsSync(`${maskRoot}/haive-reused/0`)).toBe(true);
  });

  it('keeps those a boot writes while their age is being judged', async () => {
    seed('haive-reused');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const ageJudged = new Promise<void>((judged) => {
      h.afterMaskStat = () => {
        judged();
        return held;
      };
    });
    const sweeping = sweep();
    await ageJudged;

    const gitRead = new Promise<void>((resolve) => (h.afterGitLookup = resolve));
    const boot = buildRunnerRepoMounts('haive-reused', TREE_SUBPATH);
    try {
      await gitRead;
      // Its last read is done: one turn of the loop runs all that needs no further I/O.
      await new Promise(setImmediate);
      expect(h.maskDirs).toEqual([]);
    } finally {
      release();
      await Promise.all([sweeping, boot]);
    }
    expect(existsSync(`${maskRoot}/haive-reused/0`)).toBe(true);
  });

  it('removes nothing when docker cannot list its containers', async () => {
    seed('haive-gone');
    h.listFails = true;
    await sweep();
    expect(readdirSync(maskRoot)).toEqual(['haive-gone']);
  });
});
