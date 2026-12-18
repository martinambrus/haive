import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonicalJson, readPackDirectory, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  ensureDirNoFollow,
  fileIdentity,
  openDirNoFollow,
  removeNoFollow,
} from '@haive/shared/fs-safe';
import { loadAuthoring, type CaptureUnitId } from './authored-inputs.js';
import { BENCH_COMMANDS } from './bench-names.js';
import type { BenchDeps } from './bench-commands.js';
import { runCapture, type CaptureDeps } from './capture-controller.js';
import type { UnitDerivation } from './derive/types.js';
import { assertPrivateParent, comparePacks, publishPack } from './publish-pack.js';
import { loadRuntimeEvidence } from './runtime-evidence.js';

export interface CliDeps {
  derivations: Record<CaptureUnitId, UnitDerivation>;
  capture?: CaptureDeps;
  env?: { INIT_CWD?: string };
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Public-mode scratch root; defaults to the OS temporary directory. */
  scratchRoot?: string;
  beforeRename?: () => Promise<void>;
  bench?: BenchDeps;
}

const USAGE =
  'usage: bench capture --pack <dir> --upstream <authoring.json> --producer-build <commit:sha> --runtime-evidence <file> (--out <new dir> | --check) [--private]';
const VALUE_FLAGS = ['pack', 'upstream', 'producer-build', 'runtime-evidence', 'out'] as const;
const SWITCHES = ['check', 'private'] as const;

class UsageError extends Error {}

function parseArgs(argv: readonly string[]) {
  if (argv[0] !== 'capture') throw new UsageError(USAGE);
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    const name = arg.startsWith('--') ? arg.slice(2) : '';
    if ((SWITCHES as readonly string[]).includes(name)) {
      if (switches.has(name)) throw new UsageError(USAGE);
      switches.add(name);
    } else if ((VALUE_FLAGS as readonly string[]).includes(name)) {
      const value = argv[++i];
      if (values.has(name) || value === undefined || value.startsWith('--'))
        throw new UsageError(USAGE);
      values.set(name, value);
    } else throw new UsageError(USAGE);
  }
  const check = switches.has('check');
  for (const flag of VALUE_FLAGS)
    if (flag !== 'out' && !values.has(flag)) throw new UsageError(USAGE);
  if (check === values.has('out')) throw new UsageError(USAGE);
  return { values, check, private: switches.has('private') };
}

async function withScratch<T>(parent: string, use: (dir: string) => Promise<T>): Promise<T> {
  const name = `.bench-scratch-${randomBytes(8).toString('hex')}`;
  await ensureDirNoFollow(parent, name, { mode: 0o700 });
  const held = await openDirNoFollow(parent, name);
  try {
    return await use(path.join(parent, name));
  } finally {
    try {
      await removeNoFollow(parent, name, {
        recursive: true,
        expectedDirectory: await fileIdentity(held),
      });
    } finally {
      await held.close();
    }
  }
}

export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  if (argv[0] !== undefined && (BENCH_COMMANDS as readonly string[]).includes(argv[0])) {
    const { runBenchCommand } = await import('./bench-commands.js');
    return runBenchCommand(argv, deps.bench ?? {});
  }
  const out = deps.stdout ?? ((line) => void process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line) => void process.stderr.write(`${line}\n`));
  try {
    const { values, check, private: isPrivate } = parseArgs(argv);
    const base = path.resolve((deps.env ?? process.env).INIT_CWD ?? deps.cwd ?? process.cwd());
    const resolve = (flag: string) => path.resolve(base, values.get(flag)!);
    const packPath = resolve('pack');
    const outPath = check ? null : resolve('out');
    const ownParent = path.dirname(outPath ?? packPath);
    if (isPrivate) await assertPrivateParent(ownParent);
    const scratchParent = isPrivate ? ownParent : path.resolve(deps.scratchRoot ?? tmpdir());
    const pack = await readPackDirectory(path.dirname(packPath), path.basename(packPath));
    const upstream = resolve('upstream');
    const authored = await loadAuthoring(path.dirname(upstream), path.basename(upstream), pack);
    const evidencePath = resolve('runtime-evidence');
    const runtimeEvidence = await loadRuntimeEvidence(
      path.dirname(evidencePath),
      path.basename(evidencePath),
    );
    const result = await withScratch(scratchParent, (dir) =>
      runCapture(
        {
          pack,
          authored,
          producerBuild: values.get('producer-build')!,
          runtimeEvidence,
          provenance: isPrivate ? 'private-authored' : 'public-authored',
          scratchParent: dir,
          derivations: deps.derivations,
        },
        deps.capture,
      ),
    );
    if (check) {
      const verdict = comparePacks(pack, result.pack);
      out(
        JSON.stringify(
          verdict.same ? { result: 'fresh' } : { result: 'stale', reason: verdict.reason },
        ),
      );
      return verdict.same ? 0 : 1;
    }
    const published = await publishPack(
      result.pack,
      { parent: ownParent, name: path.basename(outPath!) },
      { private: isPrivate, beforeRename: deps.beforeRename },
    );
    out(
      JSON.stringify({
        result: published,
        packId: result.pack.manifest.packId,
        manifestSha256: sha256(canonicalJson(result.pack.manifest)),
        initializedSlots: result.initializedSlots,
        units: result.units.map((u) => ({
          unitId: u.unitId,
          finalPromptSha256: u.finalPromptSha256,
        })),
      }),
    );
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      err(error.message);
      return 2;
    }
    err((error instanceof Error ? error.message : 'capture failed').split('\n')[0]!.slice(0, 300));
    return 1;
  }
}
