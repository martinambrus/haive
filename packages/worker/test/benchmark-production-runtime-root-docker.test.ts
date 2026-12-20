import { readdir } from 'node:fs/promises';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assertDaemonVisibleRoot } from '../src/benchmark/runtime-bind-root.js';
import type { DockerPort } from '../src/benchmark/resource-owner.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { SANDBOX_UID } from '../src/sandbox/sandbox-identity.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';

const label = 'haive.benchmark.fix=runtime-bind-root-fix';
const docker: DockerPort = (args, opts) =>
  spawnAndCollect('docker', args, { ...opts, timeoutMs: opts?.timeoutMs ?? 10000 });
afterEach(removeTempDirs);

describe.skipIf(process.env.BENCHMARK_RUNTIME_ROOT_DOCKER_TEST !== '1')(
  'sandbox identity bind proof against local Docker',
  () => {
    let image: string;
    beforeAll(async () => {
      expect(process.getuid!()).toBe(SANDBOX_UID);
      const local = process.env.BENCHMARK_RUNTIME_ROOT_IMAGE ?? 'node:26-bookworm-slim';
      const r = await docker(['image', 'inspect', '--format', '{{.Id}}', local], {
        timeoutMs: 10000,
      });
      expect(r.exitCode).toBe(0);
      image = r.stdout.trim();
      expect(image).toMatch(/^sha256:[0-9a-f]{64}$/);
      const before = await docker(['ps', '-a', '--filter', `label=${label}`, '-q'], {
        timeoutMs: 10000,
      });
      expect(before.exitCode).toBe(0);
      expect(before.stdout.trim()).toBe('');
    });

    it.each([false, true])(
      'root-owned marker = %s: proves only sandbox-readable bytes',
      async (rootOwned) => {
        const root = tempDir('bench-root-docker-');
        const made: string[] = [];
        let mount: string;
        const port: DockerPort = async (args, opts) => {
          if (args[0] === 'create') {
            mount = args[args.indexOf('--mount') + 1]!;
            args = [args[0], '--label', label, ...args.slice(1)];
          }
          if (rootOwned && args[0] === 'start') {
            const helper = await docker(
              [
                'create',
                '--pull',
                'never',
                '--label',
                label,
                '--network',
                'none',
                '--read-only',
                '--user',
                '0:0',
                '--cap-drop',
                'ALL',
                '--cap-add',
                'CHOWN',
                '--security-opt',
                'no-new-privileges',
                '--mount',
                mount!.replace(',readonly', ''),
                '--entrypoint',
                '/bin/chown',
                image,
                '0:0',
                '/probe',
              ],
              { timeoutMs: 10000 },
            );
            const id = helper.stdout.trim();
            if (/^[a-f0-9]{64}$/.test(id)) made.push(id);
            expect(helper.exitCode).toBe(0);
            expect((await docker(['start', '-a', id], { timeoutMs: 10000 })).exitCode).toBe(0);
          }
          const r = await docker(args, opts);
          if (args[0] === 'create' && /^[a-f0-9]{64}$/.test(r.stdout.trim()))
            made.push(r.stdout.trim());
          return r;
        };
        try {
          const result = assertDaemonVisibleRoot({
            root,
            docker: port,
            image,
            liveInstallId: 'root_probe_test',
          });
          if (rootOwned) await expect(result).rejects.toMatchObject({ code: 'bind_unavailable' });
          else await result;
          expect(await readdir(root)).toEqual([]);
        } finally {
          for (const id of made.reverse()) {
            const exists = await docker(['inspect', id], { timeoutMs: 10000 });
            if (exists.exitCode === 0)
              expect((await docker(['rm', '-f', '-v', id], { timeoutMs: 10000 })).exitCode).toBe(0);
          }
          const after = await docker(['ps', '-a', '--filter', `label=${label}`, '-q'], {
            timeoutMs: 10000,
          });
          expect(after.exitCode).toBe(0);
          expect(after.stdout.trim()).toBe('');
        }
      },
      60000,
    );
  },
);
