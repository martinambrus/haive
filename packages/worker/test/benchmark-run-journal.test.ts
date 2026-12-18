import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { ArtifactStore, artifactRef } from '../src/benchmark/artifacts.js';
import { JournalRefusal, RunJournal, journalEntrySchema } from '../src/benchmark/run-journal.js';

// The handle's reported link count, when set; reads keep returning the real bytes.
const handleNlink = vi.hoisted(() => ({ value: null as number | null }));
vi.mock('@haive/shared/fs-safe', async (orig) => {
  const real = await orig<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    openFileNoFollow: async (...args: Parameters<typeof real.openFileNoFollow>) => {
      const fh = await real.openFileNoFollow(...args);
      if (!fh || handleNlink.value === null) return fh;
      return new Proxy(fh, {
        get(target, prop) {
          if (prop === 'stat')
            return async () => {
              const st = await target.stat();
              return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                nlink: handleNlink.value,
              });
            };
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    },
  };
});

let dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'haive-jrn-'));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  handleNlink.value = null;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const result = (extra: Record<string, unknown> = {}) => ({
  outcome: 'succeeded' as const,
  exclusions: [],
  startedAt: null,
  endedAt: '2026-01-01T00:00:00.000Z',
  durationMs: null,
  effortDecision: null,
  servedModel: null,
  usage: null,
  cost: null,
  tools: null,
  touchedTests: [],
  artifactRef: null,
  preApplyHash: null,
  postApplyHash: null,
  ...extra,
});
const entry = (runId: string, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1 as const,
  runId,
  experimentId: randomUUID(),
  slotId: 'slot-1',
  phase: 'reserved' as const,
  bundleRef: null,
  intended: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});
const bundleA = artifactRef('bundle', sha256('a'));
const bundleB = artifactRef('bundle', sha256('b'));
const file = (root: string, runId: string) => path.join(root, 'journal', `${runId}.json`);

describe('RunJournal', () => {
  it('marks an experiment privately, idempotently and across a restart, apart from the entries', async () => {
    const root = tempDir();
    const exp = randomUUID();
    const journal = new RunJournal(root);
    expect(await journal.hasExperiment(exp)).toBe(false);
    await journal.markExperiment(exp);
    await journal.markExperiment(exp);
    expect(await journal.hasExperiment(exp)).toBe(true);
    expect(await journal.hasExperiment(randomUUID())).toBe(false);
    expect(await new RunJournal(root).hasExperiment(exp)).toBe(true);
    expect(statSync(path.join(root, 'experiments', exp)).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.join(root, 'experiments'))).toEqual([exp]);
    expect(await journal.list()).toEqual([]);
    expect(await (await ArtifactStore.open(root)).recover()).toBe(0);
    expect(await journal.hasExperiment(exp)).toBe(true);
    await expect(journal.markExperiment(exp.toUpperCase())).rejects.toMatchObject({
      code: 'invalid_entry',
    });
  });
  it('a retry after a failed marker flush redoes the flushes instead of acknowledging', async () => {
    const exp = randomUUID();
    let failing = true;
    const calls: string[] = [];
    const journal = new RunJournal(tempDir(), {
      syncDirectory: async (_anchor, rel) => {
        calls.push(rel);
        if (failing && rel === 'experiments') throw new Error('flush failed');
      },
    });
    await expect(journal.markExperiment(exp)).rejects.toThrow('flush failed');
    failing = false;
    calls.length = 0;
    await journal.markExperiment(exp);
    expect(calls).toEqual(['experiments', '']);
    expect(await journal.hasExperiment(exp)).toBe(true);
  });
  it('round trips and reports an absent run as null', async () => {
    const root = tempDir();
    const journal = new RunJournal(root);
    const id = randomUUID();
    expect(await journal.read(id)).toBeNull();
    const e = entry(id, { intended: result() });
    await journal.write(e);
    expect(await journal.read(id)).toEqual(e);
  });
  it('replaces atomically and leaves no staging file', async () => {
    const root = tempDir();
    const journal = new RunJournal(root);
    const id = randomUUID();
    const first = entry(id);
    await journal.write(first);
    await journal.write({ ...first, phase: 'dispatched' });
    expect((await journal.read(id))!.phase).toBe('dispatched');
    expect(readdirSync(path.join(root, 'journal'))).toEqual([`${id}.json`]);
  });
  it('never moves the phase backwards but allows same and forward skips', async () => {
    const journal = new RunJournal(tempDir());
    const id = randomUUID();
    const base = entry(id);
    await journal.write({ ...base, phase: 'dispatched' });
    await expect(journal.write({ ...base, phase: 'reserved' })).rejects.toMatchObject({
      code: 'phase_regression',
    });
    await journal.write({ ...base, phase: 'dispatched' });
    await journal.write({ ...base, phase: 'finalized' });
    await expect(journal.write({ ...base, phase: 'published' })).rejects.toBeInstanceOf(
      JournalRefusal,
    );
    expect((await journal.read(id))!.phase).toBe('finalized');
  });
  it('keeps intended immutable once set', async () => {
    const journal = new RunJournal(tempDir());
    const id = randomUUID();
    const base = entry(id, { intended: result() });
    await journal.write(base);
    const next = { ...base, phase: 'dispatched' as const };
    await journal.write(next);
    await expect(
      journal.write({ ...next, intended: result({ outcome: 'failed' }) }),
    ).rejects.toMatchObject({ code: 'intended_changed' });
    await expect(journal.write({ ...next, intended: null })).rejects.toMatchObject({
      code: 'intended_changed',
    });
    expect((await journal.read(id))!.intended).toEqual(result());
  });
  it('keeps bundleRef immutable once set', async () => {
    const journal = new RunJournal(tempDir());
    const id = randomUUID();
    const base = entry(id, { bundleRef: bundleA, phase: 'published' });
    await journal.write(base);
    await journal.write(base);
    await expect(journal.write({ ...base, bundleRef: bundleB })).rejects.toMatchObject({
      code: 'bundle_changed',
    });
    await expect(journal.write({ ...base, bundleRef: null })).rejects.toMatchObject({
      code: 'bundle_changed',
    });
  });
  it('refuses invalid entries and ids', async () => {
    const journal = new RunJournal(tempDir());
    await expect(journal.write({ ...entry('not-a-uuid') })).rejects.toMatchObject({
      code: 'invalid_entry',
    });
    await expect(
      journal.write({ ...entry(randomUUID()), extra: 1 } as never),
    ).rejects.toMatchObject({ code: 'invalid_entry' });
    await expect(journal.read('../escape')).rejects.toMatchObject({ code: 'invalid_entry' });
    expect(journalEntrySchema.safeParse(entry(randomUUID())).success).toBe(true);
  });
  it('treats an unreadable or invalid file as corrupt, never null', async () => {
    const root = tempDir();
    const journal = new RunJournal(root);
    const a = randomUUID();
    await journal.write(entry(a));
    writeFileSync(file(root, a), '{not json');
    await expect(journal.read(a)).rejects.toMatchObject({ code: 'corrupt' });
    await expect(journal.write(entry(a))).rejects.toMatchObject({ code: 'corrupt' });
    writeFileSync(file(root, a), JSON.stringify({ ...entry(a), phase: 'bogus' }));
    await expect(journal.read(a)).rejects.toMatchObject({ code: 'corrupt' });
    writeFileSync(file(root, a), JSON.stringify(entry(randomUUID())));
    await expect(journal.read(a)).rejects.toMatchObject({ code: 'corrupt' });
    unlinkSync(file(root, a));
    symlinkSync(path.join(root, 'elsewhere'), file(root, a));
    await expect(journal.read(a)).rejects.toMatchObject({ code: 'corrupt' });
    await expect(journal.list()).rejects.toMatchObject({ code: 'corrupt' });
  });
  it('lists entries sorted by run id and ignores a crash leftover', async () => {
    const root = tempDir();
    const journal = new RunJournal(root);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const written = ids.map((id) => entry(id));
    for (const e of written) await journal.write(e);
    writeFileSync(path.join(root, 'journal', `.${ids[0]}.leftover`), 'half');
    const listed = await journal.list();
    expect(listed.map((e) => e.runId)).toEqual([...ids].sort());
    await journal.write({ ...written[0]!, phase: 'dispatched' });
    expect(JSON.parse(readFileSync(file(root, ids[0]!), 'utf8')).phase).toBe('dispatched');
  });
  it('refuses an upper case run id or experiment id and never makes a second file', async () => {
    const root = tempDir();
    const journal = new RunJournal(root);
    const id = randomUUID();
    await journal.write(entry(id));
    await expect(journal.read(id.toUpperCase())).rejects.toMatchObject({ code: 'invalid_entry' });
    await expect(journal.write(entry(id.toUpperCase()))).rejects.toMatchObject({
      code: 'invalid_entry',
    });
    await expect(
      journal.write(entry(randomUUID(), { experimentId: randomUUID().toUpperCase() })),
    ).rejects.toMatchObject({ code: 'invalid_entry' });
    expect(readdirSync(path.join(root, 'journal'))).toEqual([`${id}.json`]);
  });
  it('refuses a changed experiment or slot and leaves the file unchanged', async () => {
    const root = tempDir();
    const journal = new RunJournal(root);
    const id = randomUUID();
    await journal.write(entry(id));
    const before = readFileSync(file(root, id), 'utf8');
    const prior = (await journal.read(id))!;
    for (const change of [{ experimentId: randomUUID() }, { slotId: 'slot-2' }])
      await expect(
        journal.write({ ...prior, ...change, phase: 'dispatched' }),
      ).rejects.toMatchObject({ code: 'identity_changed' });
    expect(readFileSync(file(root, id), 'utf8')).toBe(before);
  });
  it('reads an entry whose name was replaced after the open (nlink 0) but refuses a hard link', async () => {
    const root = tempDir();
    const journal = new RunJournal(root);
    const id = randomUUID();
    const e = entry(id, { phase: 'dispatched' });
    await journal.write(e);
    handleNlink.value = 0;
    expect(await journal.read(id)).toEqual(e);
    handleNlink.value = 2;
    await expect(journal.read(id)).rejects.toMatchObject({ code: 'corrupt' });
  });
});
