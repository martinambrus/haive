import { afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInSandbox } from '../src/sandbox/sandbox-runner.js';
import { codexMcpInventory } from '../src/sandbox/codex-mcp.js';
import { resolveTaskAuthMounts } from '../src/sandbox/task-auth-volume.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
it('D4 prepares nonempty inventory through runInSandbox with an unadmitted login', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-admission-'));
  roots.push(root);
  for (const dir of ['source', 'private', 'wrappers', 'bin', 'nodebin']) mkdirSync(join(root, dir));
  // A bare `codex` finds this decoy first: the prelude must run the configured command instead.
  writeFileSync(join(root, 'nodebin/codex'), '#!/bin/sh\nexit 77\n', { mode: 0o755 });
  // node is not in /usr/bin on every runner (CI keeps it in a toolcache dir), so the PATH below names it here.
  symlinkSync(process.execPath, join(root, 'nodebin/node'));
  writeFileSync(join(root, 'calls'), '');
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/bin/sh
 echo "$2 $3" >> '${root}/calls'
 [ "$2" = remove ] || exit 44
 `,
    { mode: 0o755 },
  );
  const mounts = resolveTaskAuthMounts('codex', 'unadmitted-fixture');
  mounts[0]!.codexLogin = {
    taskId: randomUUID(),
    invocationId: randomUUID(),
    withLock: async (run) => run(),
  };
  const docker = {
    volumeExists: async () => false,
    run: async (opts: DockerRunOpts) => {
      const inventory = opts.mounts!.find((m) => m.target === '/haive/codex-mcp.json')!;
      expect(inventory).toBeDefined();
      const script = opts.cmd[2]!.replaceAll('/haive/private-copy/0', join(root, 'source'))
        .replaceAll('/home/node/.codex', join(root, 'private'))
        .replaceAll('/haive/codex-mcp.json', join(root, 'wrappers', inventory.subpath!));
      const done = spawnSync('/bin/sh', ['-c', script, 'sh', '/bin/true'], {
        encoding: 'utf8',
        env: { PATH: join(root, 'nodebin') + ':/usr/bin:/bin' },
      });
      return {
        exitCode: done.status,
        stdout: done.stdout,
        stderr: done.stderr,
        durationMs: 0,
        timedOut: false,
      };
    },
  } as unknown as DockerRunner;
  const result = await runInSandbox(
    {
      command: join(root, 'bin/codex'),
      args: [],
      extraFiles: [
        codexMcpInventory([{ name: 'haive-rag', command: 'node', args: ['/fixture/rag.mjs'] }]),
      ],
    },
    {
      image: 'fixture-image',
      docker,
      extraMounts: mounts,
      wrapperWorkerPath: join(root, 'wrappers'),
    },
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(readFileSync(join(root, 'calls'), 'utf8')).not.toMatch(/list|add/);
  expect(readFileSync(join(root, 'calls'), 'utf8')).toContain('remove git');
  expect(readFileSync(join(root, 'private/config.toml'), 'utf8')).toContain('/fixture/rag.mjs');
});
