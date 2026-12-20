import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { precheckStartup } from '../src/benchmark/startup-precheck.js';
import { buildRuntimePlan } from '../src/benchmark/runtime-plan.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { runtimeFixture, removeRuntimeTemplate } from './support/benchmark-runtime-plan-fixture.js';
afterAll(removeRuntimeTemplate);

it('real precheck rejects usage and missing approval without a scan', async () => {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    out.push(String(chunk));
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => {
    err.push(String(chunk));
    return true;
  });
  try {
    expect(await precheckStartup(['run', '--unknown', 'x'])).toBe(2);
    expect(
      await precheckStartup([
        'run',
        '--pack',
        '/missing',
        '--input',
        '/missing',
        '--account-ref',
        'acct',
        '--artifact-root',
        '/missing',
      ]),
    ).toBe(2);
    expect(out).toEqual([]);
    expect(err).toHaveLength(2);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}, 30000);

it('real precheck resolves its loader from the installation, whatever the caller directory', async () => {
  const outside = await mkdtemp(path.join(tmpdir(), 'bench-precheck-cwd-'));
  const before = process.cwd();
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    process.chdir(outside);
    expect(await precheckStartup(['run', '--unknown', 'x'])).toBe(2);
  } finally {
    process.chdir(before);
    stderr.mockRestore();
    await rm(outside, { recursive: true, force: true });
  }
}, 30000);

it('real precheck rejects an unapproved hash and accepts only for a later measured admission', async () => {
  const s = await runtimeFixture();
  const root = await mkdtemp(path.join(tmpdir(), 'bench-preapproval-'));
  const lines: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    await publishPack(s.pack, { parent: root, name: 'pack' }, { private: true });
    await writeFile(path.join(root, 'input.json'), canonicalJson(s.input));
    await writeFile(path.join(root, 'runtime.json'), canonicalJson(s.runtime));
    const built = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    const args = [
      'run',
      '--pack',
      path.join(root, 'pack'),
      '--input',
      path.join(root, 'input.json'),
      '--runtime',
      path.join(root, 'runtime.json'),
      '--vendor-dir',
      s.vendorDir,
      '--account-ref',
      s.input.providerRef,
      '--artifact-root',
      path.join(root, 'untouched'),
      '--approved-plan-hash',
    ];
    expect(await precheckStartup([...args, sha256('wrong')])).toBe(3);
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { result: 'refused', code: 'plan_not_approved' },
    ]);
    lines.length = 0;
    expect(await precheckStartup([...args, built.planHash])).toBe(0);
    expect(lines).toEqual([]);
  } finally {
    stdout.mockRestore();
    await rm(root, { recursive: true, force: true });
    await rm(s.vendorDir, { recursive: true, force: true });
  }
}, 30000);
