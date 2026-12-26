import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  mkdirSync(join(root, 'containerd'));
  return {
    docker: join(root, 'docker.pid'),
    containerd: join(root, 'containerd/containerd.pid'),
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

it('keeps a live PID while removing a stale one', () => {
  const { docker, containerd, cleanup } = fixture();
  writeFileSync(docker, String(process.pid));
  writeFileSync(containerd, '2147483647');
  cleanup();
  expect(readFileSync(docker, 'utf8')).toBe(String(process.pid));
  expect(existsSync(containerd)).toBe(false);
});

it('starts cleanly without PID files', () => {
  fixture().cleanup();
});
