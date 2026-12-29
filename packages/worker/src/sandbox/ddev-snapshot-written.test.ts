import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DDEV_REGISTRY_READ_SCRIPT, ddevSnapshotWrittenScript } from './ddev-runner.js';

// The script runs in the runner's shell. Run it in a real one over the file shapes DDEV leaves.
describe('ddevSnapshotWrittenScript', () => {
  let project = '';
  const name = 'haive-pre-migrate-task-1-1798300560000';
  const snapshots = () => path.join(project, '.ddev/db_snapshots');
  const run = () =>
    execFileSync('sh', ['-c', ddevSnapshotWrittenScript(project, name)], { encoding: 'utf8' });

  beforeEach(async () => {
    project = await mkdtemp(path.join(tmpdir(), 'haive snapshot '));
    await mkdir(snapshots(), { recursive: true });
  });
  afterEach(async () => {
    await rm(project, { recursive: true, force: true });
  });

  it('finds the file DDEV 1.25.3 writes', async () => {
    await writeFile(path.join(snapshots(), `${name}-mariadb_11.4.zst`), 'x');
    expect(run()).toContain('HAIVE_SNAPSHOT_WRITTEN');
  });

  it.each([undefined, { type: 'mariadb', version: '10.11.18' }])(
    'reports a write-only backup without changing its mode (live %j)',
    async (live) => {
      const file = path.join(snapshots(), name + '-mariadb_10.11.zst');
      await writeFile(file, 'backup', { mode: 0o200 });
      const output = execFileSync('sh', ['-c', ddevSnapshotWrittenScript(project, name, live)], {
        encoding: 'utf8',
      });
      expect(output.trim()).toBe('HAIVE_SNAPSHOT_UNREADABLE');
      expect((await stat(file)).mode & 0o777).toBe(0o200);
    },
  );

  it('refuses a backup with both readable and unreadable matches', async () => {
    const prefix = path.join(snapshots(), name + '-mariadb_10.11.');
    await writeFile(prefix + 'gz', 'first');
    await writeFile(prefix + 'zst', 'second', { mode: 0o200 });
    expect(run().trim()).toBe('HAIVE_SNAPSHOT_UNREADABLE');
  });

  it('refuses a live-series backup beside an unreadable file of another series', async () => {
    const live = { type: 'mariadb', version: '10.11.18' };
    await writeFile(path.join(snapshots(), name + '-mariadb_10.4.zst'), 'older', { mode: 0o200 });
    await writeFile(path.join(snapshots(), name + '-mariadb_10.11.zst'), 'live');
    const output = execFileSync('sh', ['-c', ddevSnapshotWrittenScript(project, name, live)], {
      encoding: 'utf8',
    });
    expect(output.trim()).toBe('HAIVE_SNAPSHOT_UNREADABLE');
  });

  it.each([
    ['.ddev', 'HAIVE_SNAPSHOT_DDEV_LINK'],
    ['.ddev/db_snapshots', 'HAIVE_SNAPSHOT_DIRECTORY_LINK'],
  ])('identifies a symbolic link at %s', async (relative, marker) => {
    const directory = path.join(project, relative);
    await rm(directory, { recursive: true });
    await symlink(project, directory);
    expect(run().trim()).toBe(marker);
  });

  it('reports an incomplete listing even after finding a backup', async () => {
    expect(ddevSnapshotWrittenScript(project, name)).toContain('"limit":1024');
    const command = ddevSnapshotWrittenScript(project, name, undefined, undefined, 1);
    await writeFile(path.join(snapshots(), name + '-mariadb_10.11.zst'), 'data');
    await writeFile(path.join(snapshots(), name + '-mariadb_10.11.gz'), 'data');
    expect(execFileSync('sh', ['-c', command], { encoding: 'utf8' }).trim()).toBe(
      'HAIVE_SNAPSHOT_LIMIT',
    );
  });

  it('distinguishes an unreadable directory from an unreadable old file', async () => {
    await chmod(snapshots(), 0o300);
    try {
      expect(run().trim()).toBe('HAIVE_SNAPSHOT_DIRECTORY_UNREADABLE');
    } finally {
      await chmod(snapshots(), 0o700);
    }
  });

  it('requires search permission on a legacy backup directory', async () => {
    await mkdir(path.join(snapshots(), name), { mode: 0o400 });
    expect(run().trim()).toBe('HAIVE_SNAPSHOT_UNREADABLE');
  });

  it('does not follow a link to a readable backup', async () => {
    await writeFile(path.join(project, 'other'), 'data');
    await symlink(path.join(project, 'other'), path.join(snapshots(), name + '-postgres_17.zst'));
    expect(run()).not.toContain('HAIVE_SNAPSHOT_WRITTEN');
  });

  it('requires the exact live label and a nonempty file for reuse', async () => {
    const live = { type: 'mariadb', version: '10.11.18' };
    const check = () =>
      execFileSync('sh', ['-c', ddevSnapshotWrittenScript(project, name, live)], {
        encoding: 'utf8',
      });
    const file = path.join(snapshots(), name);
    await mkdir(file);
    await mkdir(file + '-mariadb_10.11.dir');
    for (const suffix of ['mariadb_11.4', 'mysql_10.11', 'mariadb_10.110'])
      await writeFile(file + '-' + suffix + '.zst', 'x');
    await writeFile(file + '-mariadb_10.11.zst', '');
    expect(check()).toBe('');
    await writeFile(file + '-mariadb_10.11.zst', 'x');
    expect(check()).toContain('HAIVE_SNAPSHOT_WRITTEN');
  });

  it('publishes only a fresh file for the verified series without losing an earlier backup', async () => {
    const target = 'haive-migrated-task';
    const live = { type: 'mariadb', version: '11.4.12' };
    const publish = () =>
      execFileSync('sh', ['-c', ddevSnapshotWrittenScript(project, name, live, target)], {
        encoding: 'utf8',
      });
    const file = target + '-mariadb_11.4.zst';
    await writeFile(path.join(snapshots(), file), 'previous');
    expect(publish()).toBe('');
    await writeFile(path.join(snapshots(), name + '-mariadb_10.11.zst'), 'wrong series');
    expect(publish()).toBe('');
    const next = path.join(snapshots(), name + '-mariadb_11.4.zst');
    await writeFile(next, '');
    expect(publish()).toBe('');
    expect(await readFile(path.join(snapshots(), file), 'utf8')).toBe('previous');
    await writeFile(next, 'new');
    expect(publish().trim()).toBe('HAIVE_SNAPSHOT_WRITTEN=' + file);
    expect(await readFile(path.join(snapshots(), file), 'utf8')).toBe('new');
  });

  it('does not replace a recovery file with a write-only snapshot', async () => {
    const target = 'haive-import-task';
    const suffix = '-postgres_17.zst';
    const previous = path.join(snapshots(), target + suffix);
    await writeFile(previous, 'previous');
    await writeFile(path.join(snapshots(), name + suffix), 'new', { mode: 0o200 });
    const output = execFileSync('sh', [
      '-c',
      ddevSnapshotWrittenScript(project, name, undefined, target),
    ]);
    expect(output.toString()).toBe('');
    expect(await readFile(previous, 'utf8')).toBe('previous');
  });

  it.each(['zst', 'gz'])(
    'keeps the superseded compression extension .%s until this series returns',
    async (ext) => {
      const target = 'haive-import-task';
      const old = `${target}-mariadb_10.11.${ext}`;
      const backup = path.join(snapshots(), 'superseded-' + old);
      const publish = () =>
        execFileSync('sh', ['-c', ddevSnapshotWrittenScript(project, name, undefined, target)]);
      const legacy = path.join(snapshots(), 'superseded-' + target + '-mariadb_10.11.bak');
      await writeFile(legacy, 'legacy');
      await writeFile(path.join(snapshots(), old), 'old');
      await writeFile(path.join(snapshots(), name + '-mariadb_11.4.zst'), 'current');
      publish();
      expect(await readFile(backup, 'utf8')).toBe('old');
      await expect(readFile(legacy)).rejects.toMatchObject({ code: 'ENOENT' });
      await writeFile(path.join(snapshots(), name + '-mariadb_10.11.zst'), 'returned');
      publish();
      await expect(readFile(backup)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        await readFile(
          path.join(snapshots(), 'superseded-' + target + '-mariadb_11.4.zst'),
          'utf8',
        ),
      ).toBe('current');
    },
  );

  it('finds the directory older DDEV wrote', async () => {
    await mkdir(path.join(snapshots(), name));
    expect(run()).toContain('HAIVE_SNAPSHOT_WRITTEN');
  });

  it.each([
    ['no snapshot', null, ''],
    ['an empty file', `${name}-mariadb_11.4.zst`, ''],
    ['another snapshot only', 'haive-pre-migrate-task-1-1798300569999-mariadb_11.4.zst', 'x'],
    ['a longer name sharing the prefix', `${name}0-mariadb_11.4.zst`, 'x'],
  ])('reports nothing for %s', async (_label, file, content) => {
    if (file) await writeFile(path.join(snapshots(), file), content);
    expect(run()).toBe('');
  });

  it('refuses a name the shell would read as syntax', () => {
    expect(() => ddevSnapshotWrittenScript(project, 'x; id')).toThrow(/Invalid/);
    expect(() => ddevSnapshotWrittenScript(project, '*')).toThrow(/Invalid/);
  });
});

// The registry read runs in the runner's shell too. Only a missing file may read as empty.
describe('DDEV_REGISTRY_READ_SCRIPT', () => {
  let home = '';
  const registry = () => path.join(home, '.ddev/project_list.yaml');
  const run = () =>
    spawnSync('sh', ['-c', DDEV_REGISTRY_READ_SCRIPT], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home },
    });

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'haive registry '));
    await mkdir(path.join(home, '.ddev'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('prints the registry', async () => {
    await writeFile(registry(), 'probe:\n  approot: /var/www/html\n');
    expect(run()).toMatchObject({ status: 0, stdout: 'probe:\n  approot: /var/www/html\n' });
  });

  it('reads a missing registry as empty', () => {
    expect(run()).toMatchObject({ status: 0, stdout: '' });
  });

  it('fails when the registry exists but cannot be read', async () => {
    // A directory fails cat for root as well, where a mode bit would not.
    await mkdir(registry());
    expect(run().status).not.toBe(0);
  });

  it('fails on a dangling registry link', async () => {
    await symlink(path.join(home, 'gone.yaml'), registry());
    expect(run().status).not.toBe(0);
  });
});
