import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { RUNNER_SUBPATH_LABEL } from '@haive/shared';

const root = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const { join } = require('node:path') as typeof import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'runner-repo-mounts-'));
  process.env.REPO_STORAGE_ROOT = join(dir, 'repos');
  process.env.SANDBOX_WRAPPER_WORKER_PATH = join(dir, 'wrappers');
  process.env.SANDBOX_WRAPPER_HOST_VOLUME = 'fixture_wrappers';
  return dir;
});

import { buildMountArgs } from '../src/sandbox/docker-runner.js';
import { buildRunnerRepoMounts, removeRunnerMaskFiles } from '../src/sandbox/runner-mounts.js';

const USER = '11111111-1111-1111-1111-111111111111';
const DUMP_DIR = '_uploads/33333333-3333-3333-3333-333333333333';
const RUNNER = 'haive-app-fixture';

/** A repository on disk whose `.git` has the given shape, and its subpath. */
function repository(id: string, git: 'directory' | 'file' | 'link' | 'absent'): string {
  const subpath = `${USER}/${id}`;
  const dir = path.join(root, 'repos', subpath);
  mkdirSync(dir, { recursive: true });
  if (git === 'directory') mkdirSync(path.join(dir, '.git'));
  if (git === 'file') writeFileSync(path.join(dir, '.git'), 'gitdir: /elsewhere\n');
  if (git === 'link') symlinkSync('/elsewhere', path.join(dir, '.git'));
  return subpath;
}
mkdirSync(path.join(root, 'wrappers'), { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const argsFor = async (subpath: string): Promise<string> =>
  buildMountArgs(await buildRunnerRepoMounts(RUNNER, subpath)).join(' ');
const flagFor = (args: string, destination: string): string =>
  args
    .split('--mount ')
    .find((flag) => `${flag.trim()},`.includes(`destination=${destination},`)) ?? '';
const maskFile = path.join(root, 'wrappers', 'runner-masks', RUNNER, '0');

describe('a runtime runner mounts', () => {
  it('its own repository subpath at the path it always had, and never the volume root', async () => {
    const subpath = repository('plain', 'directory');
    const args = await argsFor(subpath);
    const repoFlag = flagFor(args, `/repos/${subpath}`);
    expect(repoFlag).toContain(`volume-subpath=${subpath},`);
    expect(repoFlag).not.toContain('readonly');
    expect(args).not.toContain('haive_repos:/repos');
    expect(args).not.toContain('destination=/repos,');
  });

  it('a `.git` directory read-only, with the worktrees of the repository root', async () => {
    const subpath = repository('root', 'directory');
    const args = await argsFor(subpath);
    expect(flagFor(args, `/repos/${subpath}/.git`)).toContain(`volume-subpath=${subpath}/.git,`);
    expect(flagFor(args, `/repos/${subpath}/.git`)).toContain('readonly');
    expect(flagFor(args, `/repos/${subpath}/.haive`)).not.toContain('readonly');
    expect(flagFor(args, `/repos/${subpath}/.haive/worktrees`)).toContain('readonly');
  });

  it.each(['file', 'link'] as const)('an empty read-only file over a `.git` %s', async (shape) => {
    const subpath = repository(`shape-${shape}`, shape);
    const args = await argsFor(subpath);
    const flag = flagFor(args, `/repos/${subpath}/.git`);
    expect(flag).toContain('source=fixture_wrappers,');
    expect(flag).toContain(`volume-subpath=runner-masks/${RUNNER}/0,`);
    expect(flag).toContain('readonly');
    expect(await readFile(maskFile, 'utf8')).toBe('');
    expect((await stat(maskFile)).mode & 0o777).toBe(0o444);
    await removeRunnerMaskFiles(RUNNER);
    await expect(stat(maskFile)).rejects.toThrow('ENOENT');
  });

  it('no git data where there is no `.git`', async () => {
    const subpath = repository('bare', 'absent');
    expect(flagFor(await argsFor(subpath), `/repos/${subpath}/.git`)).toBe('');
  });

  it('no worktrees mounts for a worktree subpath', async () => {
    const subpath = `${repository('tree', 'directory')}/.haive/worktrees/wt1`;
    mkdirSync(path.join(root, 'repos', subpath), { recursive: true });
    writeFileSync(path.join(root, 'repos', subpath, '.git'), 'gitdir: /elsewhere\n');
    const args = await argsFor(subpath);
    expect(flagFor(args, `/repos/${subpath}/.git`)).toContain('readonly');
    expect(args.match(/--mount /g)).toHaveLength(2);
  });

  it('the database dump read-only, and only its own', () => {
    const args = buildMountArgs([
      {
        source: 'haive_repos',
        target: `/repos/${DUMP_DIR}`,
        subpath: DUMP_DIR,
        readOnly: true,
      },
    ]).join(' ');
    // `ddev import-db` reads the dump by the `/repos/_uploads/...` path 01c translates it to, and
    // that directory is outside the repository subpath.
    expect(args).toContain(`destination=/repos/${DUMP_DIR}`);
    expect(args).toContain(`volume-subpath=${DUMP_DIR}`);
    expect(args).toContain('readonly');
  });
});

describe('the boot-subpath label', () => {
  it('is the one a reuse compares against', () => {
    // Stamped at create by all three runners; `runnerSubpathVerdict` reads exactly this key, and
    // an EMPTY value (a container from before this existed, mounting the whole volume) is `other`.
    expect(RUNNER_SUBPATH_LABEL).toBe('haive.repo.subpath');
  });
});

describe('no container mounts the repos volume whole', () => {
  it('has no whole-volume argument left in the sandbox sources', async () => {
    // The argv assertions above are the shared builder's, so on their own they stay green if a
    // runner goes back to `-v <volume>:/repos`. This is what bites: the mount must name
    // a subpath, so a destination of exactly `/repos` (or `/repos` with nothing after it) is the
    // shape that may not come back.
    const dir = fileURLToPath(new URL('../src/sandbox/', import.meta.url));
    const offenders: string[] = [];
    for (const rel of await readdir(dir, { recursive: true })) {
      if (!rel.endsWith('.ts') || rel.endsWith('.test.ts')) continue;
      const text = await readFile(path.join(dir, rel), 'utf8');
      for (const m of text.matchAll(
        /(?:`\$\{REPO_VOLUME\}:\/repos`|destination=\/repos[,`'"\s])/g,
      )) {
        offenders.push(`sandbox/${rel}:${text.slice(0, m.index).split('\n').length}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
