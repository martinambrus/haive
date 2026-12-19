import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readPackDirectory } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import { buildPinsPack, vendorDir } from './support/benchmark-runtime-pins-fixture.js';

afterEach(removeTempDirs);

describe.skipIf(process.env.BENCHMARK_RUNTIME_PINS_DOCKER_TEST !== '1')(
  'bench runtime-pins against real docker',
  () => {
    it('D1 measures php and composer in a real image and leaves no container behind', async () => {
      const tag = process.env.BENCHMARK_RUNTIME_PINS_IMAGE ?? 'composer:2';
      const inspected = await spawnAndCollect(
        'docker',
        ['image', 'inspect', '--format', '{{.Id}}', tag],
        { timeoutMs: 30000 },
      );
      expect(inspected.exitCode).toBe(0);
      const id = inspected.stdout.trim();
      expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);

      const built = await buildPinsPack({ image: id, phpVersion: undefined });
      const vendor = await vendorDir();
      const outParent = tempDir('bench-pins-docker-out-');
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runBenchCommand(
        [
          'runtime-pins',
          '--pack',
          built.dir,
          '--vendor-dir',
          vendor,
          '--composer-image',
          id,
          '--out',
          path.join(outParent, 'out'),
        ],
        { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
      );
      expect(stderr).toEqual([]);
      expect(code).toBe(0);
      const line = JSON.parse(stdout[0]!) as Record<string, unknown>;
      expect(Object.keys(line)).toEqual([
        'packId',
        'inputHash',
        'previousInputHash',
        'runtimeSha256',
        'vendorSha256',
        'previousVendorSha256',
        'php',
        'packages',
      ]);
      expect(line.php).toMatch(/^\d+\.\d+\.\d+/);
      const out = await readPackDirectory(outParent, 'out');
      const runtime = JSON.parse(
        out.objects.get(line.runtimeSha256 as string)!.toString('utf8'),
      ) as { composerPharSha256: string };
      expect(runtime.composerPharSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(await readdir(outParent)).toEqual(['out']);

      const left = await spawnAndCollect(
        'docker',
        ['ps', '-a', '--filter', 'label=haive.benchmark.owner=runtime-pins', '-q'],
        { timeoutMs: 30000 },
      );
      expect(left.exitCode).toBe(0);
      expect(left.stdout.trim()).toBe('');
    });
  },
);
