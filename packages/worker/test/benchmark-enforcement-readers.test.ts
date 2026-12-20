import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { makeInput, makePack } from './support/benchmark-bench-support.js';
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
it.each(['cohort', 'dry-plan', 'run'])(
  '%s refuses duplicate runtime keys and linked parent directories before any paid capability',
  async (command) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'bench-reader-'));
    roots.push(root);
    const pack = makePack();
    await publishPack(pack, { parent: root, name: 'pack' }, { private: true });
    await writeFile(path.join(root, 'input.json'), canonicalJson(makeInput(pack)));
    await mkdir(path.join(root, 'real'));
    await writeFile(path.join(root, 'real/runtime.json'), '{"schemaVersion":1,"schemaVersion":2}');
    await symlink(path.join(root, 'real'), path.join(root, 'alias'));
    for (const name of ['real', 'alias']) {
      if (name === 'alias') await writeFile(path.join(root, 'real/runtime.json'), '{}');
      const output: string[] = [];
      const args = [
        command,
        '--pack',
        path.join(root, 'pack'),
        '--runtime',
        path.join(root, name, 'runtime.json'),
        '--vendor-dir',
        root,
      ];
      if (command === 'cohort') args.push('--unit', 'triage-a');
      else args.push('--input', path.join(root, 'input.json'));
      if (command === 'run')
        args.push(
          '--approved-plan-hash',
          'a'.repeat(64),
          '--account-ref',
          'acct-1',
          '--artifact-root',
          path.join(root, 'untouched'),
        );
      const trap = async () => {
        throw new Error('paid capability reached');
      };
      expect(
        await runBenchCommand(args, {
          stdout: (l) => output.push(l),
          openStore: trap,
          openRunRuntime: trap,
        }),
      ).toBe(3);
      expect(output.map((l) => JSON.parse(l))).toEqual([
        { result: 'refused', code: 'input_unreadable' },
      ]);
    }
  },
);
