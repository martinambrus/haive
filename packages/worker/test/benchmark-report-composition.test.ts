import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/benchmark/cli.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { getObject, putObject } from '../src/benchmark/manifest-inputs.js';
import { sealManifest } from '@haive/module-benchmarks/pack-codec';
import { runtimeFixture, removeRuntimeTemplate } from './support/benchmark-runtime-plan-fixture.js';
import { tempDir, removeTempDirs } from './support/benchmark-bench-support.js';

// Import traps guard the offline command even if no injected dependency is consulted.
vi.mock('../src/benchmark/run-runtime.js', () => {
  throw new Error('execution imported');
});
vi.mock('../src/benchmark/credential-broker.js', async (original) => ({
  ...(await original<typeof import('../src/benchmark/credential-broker.js')>()),
  CredentialBroker: vi.fn(() => {
    throw new Error('credentials opened');
  }),
}));
vi.mock('../src/benchmark/docker-context.js', () => ({
  productionDockerPort: vi.fn(() => {
    throw new Error('docker opened');
  }),
}));
afterAll(removeRuntimeTemplate);
afterEach(removeTempDirs);

const forbidden = () => ({
  openStore: vi.fn(),
  openRunRuntime: vi.fn(),
  readSecret: vi.fn(),
  loadReplay: vi.fn(),
  recoverResources: vi.fn(),
  runtimePins: { docker: vi.fn() },
});
function untouched(deps: ReturnType<typeof forbidden>) {
  for (const fn of [
    deps.openStore,
    deps.openRunRuntime,
    deps.readSecret,
    deps.loadReplay,
    deps.recoverResources,
    deps.runtimePins.docker,
  ])
    expect(fn).not.toHaveBeenCalled();
}

describe('bench composition offline contract', () => {
  it.each(
    [
      [],
      ['--pack', '/x'],
      ['--pack', '/x', '--runtime', 'relative', '--vendor-dir', '/v'],
      ['--pack', '/x', '--runtime', '/r', '--vendor-dir', 'relative'],
      ['--pack', '/x', '--runtime', '/r', '--vendor-dir', '/v', '--credential', 'x'],
      ['--pack', '/x', '--runtime', '/r', '--vendor-dir', '/v', '--runtime', '/r'],
    ].map((args) => ({ args })),
  )('refuses usage before reads: $args', async ({ args }) => {
    const deps = forbidden();
    expect(
      await runBenchCommand(['composition', ...args], {
        ...deps,
        stdout: vi.fn(),
        stderr: vi.fn(),
      }),
    ).toBe(2);
    untouched(deps);
  });
  it.each(['ok', 'runtime', 'vendor', 'verification'] as const)(
    'routes %s with no store, docker, registry, credential or execution port',
    async (kind) => {
      const f = await runtimeFixture();
      try {
        const dir = tempDir();
        if (kind === 'verification') {
          const tests = getObject(f.pack.objects, f.pack.manifest.key.tests) as Record<
            string,
            unknown
          >;
          delete tests.verification;
          const ref = putObject(f.pack.objects, tests);
          f.pack.objects.delete(f.pack.manifest.key.tests.sha256);
          f.pack.manifest = sealManifest({
            ...f.pack.manifest,
            key: { ...f.pack.manifest.key, tests: ref },
          });
        }
        await publishPack(f.pack, { parent: dir, name: 'pack' }, { private: true });
        const file = path.join(dir, 'runtime.json');
        await writeFile(
          file,
          kind === 'runtime' ? '{"schemaVersion":2}' : JSON.stringify(f.runtime),
        );
        if (kind === 'vendor') await writeFile(path.join(f.vendorDir, 'changed.txt'), 'changed');
        const deps = forbidden(),
          output: string[] = [];
        expect(
          await main(
            [
              'composition',
              '--pack',
              path.join(dir, 'pack'),
              '--runtime',
              file,
              '--vendor-dir',
              f.vendorDir,
            ],
            {
              derivations: {} as never,
              bench: {
                ...deps,
                stdout: (line) => output.push(line),
              },
            },
          ),
        ).toBe(kind === 'ok' ? 0 : 3);
        expect(output).toHaveLength(1);
        const result = JSON.parse(output[0]!);
        if (kind === 'ok') {
          expect(Object.keys(result).sort()).toEqual(['composition', 'compositionHash']);
          expect(output[0]).not.toContain('overlay');
          expect(output[0]).not.toContain('hidden');
          expect(output[0]).not.toContain(f.plan.runner);
        } else
          expect(result).toEqual({
            result: 'refused',
            code: {
              runtime: 'runtime_invalid',
              vendor: 'vendor_mismatch',
              verification: 'verification_missing',
            }[kind],
          });
        untouched(deps);
      } finally {
        await import('node:fs/promises').then(({ rm }) =>
          rm(f.vendorDir, { recursive: true, force: true }),
        );
      }
    },
  );
});
