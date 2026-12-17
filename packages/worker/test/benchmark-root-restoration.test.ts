import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as metadata from '../src/benchmark/git-metadata.js';
import { restoreSelectedUnit } from '../src/benchmark/restore-unit.js';
import { EXTRACT_UID } from '../src/repo/tool-spawn.js';

// The deployment mode: the worker runs as uid 0. CI runners are not root, so this is skipped
// there; run it as root in the dev worker container (see docs/architecture/benchmarks.md).
const isRoot = process.getuid?.() === 0;
describe('restoration as root', () => {
  let scratch: string;
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'bench-root-restore-'));
  });
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  it.runIf(isRoot)(
    'keeps the checkout root-owned and private while Git metadata is built in an unprivileged store',
    async () => {
      const source = path.join(scratch, 'source');
      await mkdir(source);
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'user.name=Synthetic',
            '-c',
            'user.email=synthetic@invalid.test',
            ...args,
          ],
          {
            cwd: source,
            env: {
              PATH: process.env.PATH,
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_NOSYSTEM: '1',
            },
            encoding: 'utf8',
          },
        ).trim();
      git('init', '-q');
      await writeFile(path.join(source, 'sample.php'), '<?php // synthetic\n');
      git('add', '.');
      git('commit', '-qm', 'Initial');
      git('tag', 'initial');
      const commit = git('rev-parse', 'HEAD');
      const tree = git('rev-parse', 'HEAD^{tree}');
      git('bundle', 'create', path.join(scratch, 'initial.bundle'), 'refs/tags/initial');
      await writeFile(path.join(source, 'sample.php'), '<?php // synthetic review\n');
      git('add', '.');
      git('commit', '-qm', 'Review');
      const reviewCommit = git('rev-parse', 'HEAD');
      const parent = path.join(scratch, 'parent');
      await mkdir(parent, { mode: 0o700 });
      const createStore = metadata.createRestorationGitMetadata;
      let store: { uid: number; mode: number } | undefined;
      const created = vi
        .spyOn(metadata, 'createRestorationGitMetadata')
        .mockImplementation(async () => {
          const made = await createStore();
          const st = await made.handle.stat();
          store = { uid: st.uid, mode: st.mode & 0o777 };
          return made;
        });
      const restored = await restoreSelectedUnit(
        {
          bytes: await readFile(path.join(scratch, 'initial.bundle')),
          commit,
          ref: 'refs/tags/initial',
        },
        {
          parentAnchor: parent,
          directory: 'restored',
          gitTree: tree,
          forbiddenCommit: reviewCommit,
          overlay: [],
        },
      );
      try {
        expect(created).toHaveBeenCalledTimes(1);
        expect(store).toEqual({ uid: EXTRACT_UID, mode: 0o700 });
        expect(restored.reviewCommitAbsent).toBe(true);
        expect((await stat(parent)).mode & 0o777).toBe(0o700);
        expect((await stat(parent)).uid).toBe(0);
        for (const rel of [
          'restored',
          'restored/.git',
          'restored/.git/config',
          'restored/sample.php',
        ])
          expect((await stat(path.join(parent, rel))).uid).toBe(0);
        expect((await readdir(path.join(parent, 'restored', '.git'))).length).toBeGreaterThan(0);
        expect(
          (await readdir(tmpdir())).filter((n) => n.startsWith('.haive-benchmark-git-')),
        ).toEqual([]);
      } finally {
        created.mockRestore();
        await restored.close();
      }
    },
  );
});
