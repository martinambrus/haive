import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

const entrypoint = readFileSync(
  new URL('../docker/ddev-runner/entrypoint.sh', import.meta.url),
  'utf8',
);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ddev-pids-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docker/containerd'), { recursive: true });
  return {
    root,
    docker: join(root, 'docker.pid'),
    containerd: join(root, 'docker/containerd/containerd.pid'),
    cleanup() {
      // Only run what precedes daemon startup, with both spellings of /run under the fixture.
      const start = entrypoint.indexOf('\ndockerd ');
      expect(start).toBeGreaterThan(0);
      const setup = entrypoint.slice(0, start).replace(/\/(?:var\/)?run\//g, './');
      execFileSync('bash', ['-c', setup], { cwd: root, env: { PATH: process.env.PATH } });
    },
  };
}

it('removes stale Docker and containerd PIDs before starting dockerd', () => {
  const { docker, containerd, cleanup } = fixture();
  writeFileSync(docker, '2147483647');
  writeFileSync(containerd, '2147483647\n');
  cleanup();
  expect([existsSync(docker), existsSync(containerd)]).toEqual([false, false]);
});

it('keeps a pid the named daemon still holds', async () => {
  const { root, docker, containerd, cleanup } = fixture();
  // /proc/<pid>/comm is the executable's name, so a copy of sleep named dockerd stands in.
  copyFileSync('/bin/sleep', join(root, 'dockerd'));
  execFileSync('chmod', ['+x', join(root, 'dockerd')]);
  const daemon = spawn(join(root, 'dockerd'), ['30'], { stdio: 'ignore' });
  onTestFinished(() => {
    daemon.kill();
  });
  await new Promise((resolve) => daemon.once('spawn', resolve));
  writeFileSync(docker, String(daemon.pid));
  writeFileSync(containerd, '2147483647');
  cleanup();
  expect(readFileSync(docker, 'utf8')).toBe(String(daemon.pid));
  expect(existsSync(containerd)).toBe(false);
});

it.each([
  ['a live PID held by another program', String(process.pid)],
  ['an empty file', ''],
  ['garbage', 'not-a-pid'],
])('removes %s', (_label, content) => {
  const { docker, cleanup } = fixture();
  writeFileSync(docker, content);
  cleanup();
  expect(existsSync(docker)).toBe(false);
});

it('starts cleanly without PID files', () => {
  fixture().cleanup();
});
