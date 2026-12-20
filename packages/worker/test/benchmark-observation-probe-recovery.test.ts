import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  recoverExperimentResources,
  type RecoveryInput,
} from '../src/benchmark/observation-recovery.js';
import {
  RUNTIME_PROBE_LIFETIME_MS,
  RUNTIME_PROBE_MAX_ENTRIES,
  RUNTIME_PROBE_MAX_BYTES,
  runtimeProbeFile,
} from '../src/benchmark/runtime-probe-journal.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';

const faults = vi.hoisted(() => ({
  reads: new Map<string, string>(),
  forget: new Set<string>(),
  stats: new Set<string>(),
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...actual,
    readdirNoFollow: async (...args: Parameters<typeof actual.readdirNoFollow>) =>
      (await actual.readdirNoFollow(...args))?.sort((a, b) => a.name.localeCompare(b.name)) ?? null,
    lstatNoFollow: async (...args: Parameters<typeof actual.lstatNoFollow>) => {
      if (faults.stats.has(args[1]))
        throw Object.assign(new Error('private-error-text'), { code: 'EIO' });
      return actual.lstatNoFollow(...args);
    },
    readFileNoFollow: async (...args: Parameters<typeof actual.readFileNoFollow>) => {
      const fault = faults.reads.get(args[1]);
      if (fault && ['EACCES', 'EIO', 'EMFILE'].includes(fault))
        throw Object.assign(new Error('private-error-text'), { code: fault });
      if (fault === 'vanished') {
        unlinkSync(path.join(args[0], args[1]));
        return null;
      }
      return actual.readFileNoFollow(...args);
    },
    removeNoFollow: async (...args: Parameters<typeof actual.removeNoFollow>) => {
      if (faults.forget.has(args[1])) throw new Error('private-error-text');
      return actual.removeNoFollow(...args);
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
  faults.reads.clear();
  faults.forget.clear();
  faults.stats.clear();
  removeTempDirs();
});

function world() {
  const root = tempDir('bench-probe-recover-');
  let nextId = 0;
  const docker = vi.fn(async () => {
    throw new Error('no Docker expected');
  });
  const run = (limits?: RecoveryInput['limits']) =>
    recoverExperimentResources({
      experimentId: randomUUID(),
      runIds: [],
      scopesParent: path.join(root, 'scopes'),
      probeRoot: root,
      docker,
      liveInstallId: 'live_test',
      limits,
    });
  const add = (data?: string, old = true, ageMs = RUNTIME_PROBE_LIFETIME_MS + 1) => {
    const probe = {
      experimentId: randomUUID(),
      observationId: `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
      startedAt: new Date(Date.now() - ageMs).toISOString(),
    };
    const file = runtimeProbeFile(probe.observationId);
    writeFileSync(path.join(root, file), data ?? JSON.stringify(probe));
    if (old) {
      const date = new Date(Date.now() - ageMs);
      utimesSync(path.join(root, file), date, date);
    }
    return { probe, file, exists: () => existsSync(path.join(root, file)) };
  };
  return { root, docker, run, add };
}

it.each(['non_json', 'schema', 'name_mismatch'])(
  'T871-D2 removes an old %s index by exact name and still recovers valid indexes',
  async (kind) => {
    const w = world();
    const bad = w.add(
      kind === 'non_json'
        ? '{'
        : kind === 'schema'
          ? '{}'
          : kind === 'name_mismatch'
            ? JSON.stringify({
                experimentId: randomUUID(),
                observationId: randomUUID(),
                startedAt: new Date(0).toISOString(),
              })
            : undefined,
    );
    const good = w.add();
    const decoy = path.join(w.root, 'keep.json');
    writeFileSync(decoy, '{}');
    expect(await w.run()).toEqual({
      complete: true,
      checked: 2,
      recovered: 1,
      absent: 1,
      problems: [],
      credential: null,
    });
    expect(bad.exists()).toBe(false);
    expect(good.exists()).toBe(false);
    expect(existsSync(decoy)).toBe(true);
    expect(w.docker).not.toHaveBeenCalled();
  },
);

it('T871-D2 skips a file vanished between listing and reading', async () => {
  const w = world();
  const vanished = w.add();
  faults.reads.set(vanished.file, 'vanished');
  const good = w.add();
  expect(await w.run()).toMatchObject({ complete: true, checked: 1, absent: 1, problems: [] });
  expect(good.exists()).toBe(false);
});

it('T871-D2 keeps a young invalid index live while recovering other indexes', async () => {
  const w = world();
  const young = w.add('{', false);
  const good = w.add();
  expect(await w.run()).toEqual({
    complete: false,
    checked: 2,
    absent: 1,
    recovered: 0,
    problems: [{ run: 'runtime_probe', status: 'unverified', code: 'recover_live' }],
    credential: null,
  });
  expect(young.exists()).toBe(true);
  expect(good.exists()).toBe(false);
});

it.each(['valid', 'invalid'])(
  'T871-D2 a failed %s forget does not skip other indexes',
  async (kind) => {
    const w = world();
    const bad = w.add(kind === 'invalid' ? '{' : undefined);
    faults.forget.add(bad.file);
    const good = w.add(kind === 'invalid' ? '{' : undefined);
    const report = await w.run();
    expect(report).toEqual({
      complete: false,
      checked: 2,
      absent: kind === 'valid' ? 1 : 0,
      recovered: kind === 'invalid' ? 1 : 0,
      problems: [
        {
          run: kind === 'valid' ? bad.probe.observationId : 'runtime_probe',
          status: 'failed',
          code: 'probe_forget_failed',
        },
      ],
      credential: null,
    });
    expect(bad.exists()).toBe(true);
    expect(good.exists()).toBe(false);
    expect(JSON.stringify(report)).not.toContain('private-error-text');
    expect(JSON.stringify(report)).not.toContain(bad.file);
  },
);

it.each(['EACCES', 'EIO', 'EMFILE', 'directory', 'mtime'])(
  'T871-F2-1 preserves an old index on %s and continues recovering other indexes',
  async (kind) => {
    const w = world();
    const bad = w.add();
    if (kind === 'directory') {
      unlinkSync(path.join(w.root, bad.file));
      mkdirSync(path.join(w.root, bad.file));
      const old = new Date(Date.now() - RUNTIME_PROBE_LIFETIME_MS - 1);
      utimesSync(path.join(w.root, bad.file), old, old);
    } else if (kind === 'mtime') faults.stats.add(bad.file);
    else faults.reads.set(bad.file, kind);
    const good = w.add();
    const report = await w.run();
    expect(report).toEqual({
      complete: false,
      checked: 2,
      recovered: 0,
      absent: 1,
      problems: [{ run: 'runtime_probe', status: 'failed', code: 'probe_journal_invalid' }],
      credential: null,
    });
    expect(bad.exists()).toBe(true);
    expect(good.exists()).toBe(false);
    expect(w.docker).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain('private-error-text');
    expect(JSON.stringify(report)).not.toContain(bad.file);
    if (!['directory', 'mtime'].includes(kind)) {
      faults.reads.delete(bad.file);
      expect(await w.run()).toMatchObject({ complete: true, checked: 1, absent: 1 });
      expect(bad.exists()).toBe(false);
    }
  },
);

it('T871-F2-2 ignores every name outside the exact lowercase UUID index form', async () => {
  const w = world();
  const good = w.add();
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const names = [
    '.runtime-probe-foo.bak',
    '.runtime-probe-foo.json',
    '.runtime-probe-' + id.toUpperCase() + '.json',
    '.runtime-probe-' + id + '.json.bak',
    '.runtime-probe-' + id,
    '.runtime-probe-00000000-0000-0000-0000-00000000000g.json',
    '.runtime-probe-123.json',
    '.runtime-probe-directory',
  ];
  for (const name of names) {
    const file = path.join(w.root, name);
    if (name.endsWith('directory')) mkdirSync(file);
    else writeFileSync(file, '{');
    const old = new Date(Date.now() - RUNTIME_PROBE_LIFETIME_MS - 1);
    utimesSync(file, old, old);
  }
  expect(await w.run()).toMatchObject({ complete: true, checked: 1, absent: 1, problems: [] });
  expect(good.exists()).toBe(false);
  for (const name of names) expect(existsSync(path.join(w.root, name))).toBe(true);
  expect(w.docker).not.toHaveBeenCalled();
});

it('T871-F3-a retains every index when the root exceeds the injected entry limit', async () => {
  const w = world();
  const first = w.add();
  const second = w.add();
  expect(await w.run({ probeJournal: { maxEntries: 1 } })).toEqual({
    complete: false,
    checked: 0,
    recovered: 0,
    absent: 0,
    problems: [{ run: 'runtime_probe', status: 'failed', code: 'probe_journal_invalid' }],
    credential: null,
  });
  expect(first.exists()).toBe(true);
  expect(second.exists()).toBe(true);
  expect(w.docker).not.toHaveBeenCalled();
});

it.each([true, false])(
  'T871-F3-b retains an oversized index as a failed read (old: %s)',
  async (old) => {
    const w = world();
    const index = w.add(undefined, old);
    expect(await w.run({ probeJournal: { maxBytes: 4 } })).toEqual({
      complete: false,
      checked: 1,
      recovered: 0,
      absent: 0,
      problems: [{ run: 'runtime_probe', status: 'failed', code: 'probe_journal_invalid' }],
      credential: null,
    });
    expect(index.exists()).toBe(true);
    expect(w.docker).not.toHaveBeenCalled();
  },
);

it('T871-F3 pins production limits and accepts an index exactly at both injected bounds', async () => {
  expect(RUNTIME_PROBE_MAX_ENTRIES).toBe(1024);
  expect(RUNTIME_PROBE_MAX_BYTES).toBe(1024);
  const w = world();
  const index = w.add();
  expect(
    await w.run({
      probeJournal: { maxEntries: 1, maxBytes: Buffer.byteLength(JSON.stringify(index.probe)) },
    }),
  ).toMatchObject({ complete: true, checked: 1, absent: 1, recovered: 0, problems: [] });
  expect(index.exists()).toBe(false);
  expect(w.docker).not.toHaveBeenCalled();
});

it.each(['valid', 'invalid'] as const)(
  'T871-F4 applies the injected lifetime to %s indexes',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const w = world();
    const lifetimeMs = 100;
    const data = kind === 'invalid' ? '{' : undefined;
    const old = w.add(data, true, lifetimeMs + 1);
    const young = w.add(data, true, lifetimeMs - 1);
    const boundary = w.add(data, true, lifetimeMs);

    expect(await w.run({ probeJournal: { lifetimeMs } })).toEqual({
      complete: false,
      checked: 3,
      absent: kind === 'valid' ? 1 : 0,
      recovered: kind === 'invalid' ? 1 : 0,
      problems: [young, boundary].map((index) => ({
        run: kind === 'valid' ? index.probe.observationId : 'runtime_probe',
        status: 'unverified',
        code: 'recover_live',
      })),
      credential: null,
    });
    expect(old.exists()).toBe(false);
    expect(young.exists()).toBe(true);
    expect(boundary.exists()).toBe(true);
    expect(w.docker).not.toHaveBeenCalled();
  },
);
