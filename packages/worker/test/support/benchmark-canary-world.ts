import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pack } from '@haive/module-benchmarks/contracts';
import type { BenchDeps } from '../../src/benchmark/bench-commands.js';
import { snapshotVendor } from '../../src/benchmark/protected-materialize.js';
import { BENCHMARK_LABEL, type DockerPort } from '../../src/benchmark/resource-owner.js';
import { ReplayRefusal, type ReplayDeps } from '../../src/benchmark/replay.js';
import {
  IMPLEMENT_UNIT,
  NOW,
  TRIAGE_UNIT,
  bench,
  markedSection,
  newImage,
  publishTo,
  sealedPack,
  type BenchRun,
  type Section,
} from './benchmark-authoring-kit.js';
import { vendorWithPlan } from './benchmark-verification-pack.js';
import { withGradingKey, type UnitKeyOverride } from './benchmark-grading-key.js';
import {
  BASE_CANDIDATE,
  FOO,
  FakeDocker,
  hex,
  junit,
  type Behavior,
} from './benchmark-verify-kit.js';

export const CANARY_USAGE =
  'usage: bench verify-canary --pack <abs dir> --unit <unitId> --vendor-dir <abs dir> [--detail-file <abs file>]';
export const LIVE_INSTALL = 'live_a';

export type ReferenceLane = 'pass' | 'one-fails' | 'no-report' | 'throws';
export type BaseLane = 'some' | 'all' | 'crash' | 'throws';

export interface CanaryOptions {
  /** Reference lane: every test passes, the first expected test fails, no report is written, or docker cannot start a suite. */
  reference?: ReferenceLane;
  /** Base lane: the last test of the first suite fails (and the command), all pass, every run crashes, or docker cannot start one. */
  base?: BaseLane;
  /** The section's reference overlay; `null` is `reference: null`. Default `{ 'src/Fix.php': FOO }`. */
  overlay?: Record<string, string> | null;
  /** A marker in every free-text field of the section (plan ids, hidden, overlay, commands, suites). */
  marked?: boolean;
  /** The unit asked for; default the isolated-once one. */
  unit?: string;
  /** Per-unit overrides of the pack's grading key. */
  keyUnits?: Record<string, UnitKeyOverride>;
  /** The key keeps `sealedPack`'s marker rubric, which `readGradingKey` cannot read. */
  unreadableKey?: boolean;
  /** Per-unit apply mode of the pack. */
  applyMode?: Partial<Record<string, 'none' | 'isolated-once'>>;
  /** `missing`: no verification section; `invalid`: a plan the schema refuses. */
  section?: 'missing' | 'invalid';
  imageMismatch?: boolean;
  runtimeVendorMismatch?: boolean;
  hiddenMismatch?: boolean;
  imageAbsent?: boolean;
  /** The docker seam throws. */
  dockerThrows?: boolean;
  /** No docker seam at all (production port); pair with `env`. */
  noDockerSeam?: boolean;
  env?: Record<string, string | undefined>;
  /**
   * `docker ps` fails from the first container of the canary on (`true`) or from the first of the
   * base lane on (`'base'`): cleanup cannot be verified.
   */
  listingFails?: boolean | 'base';
  /** Writes into the vendor directory after the plan pinned its hash. */
  mutateVendor?: (dir: string) => void;
  signal?: AbortSignal;
  /** Leave `deps.scratchRoot` out (the handler's default: beside the vendor dir). */
  defaultScratch?: boolean;
  /** The first or the second restore refuses, as the production restore does with `restore_unavailable`. */
  restoreRefuses?: 'first' | 'second';
}

/** Test ids a plan expects, in suite order. */
export const expectedIds = (plan: Record<string, any>): string[] =>
  (plan.suites as { expect: string[] }[]).flatMap((s) => s.expect);

const dirs: string[] = [];
/** Register with `afterEach(cleanCanary)`. */
export const cleanCanary = (): void => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
};

const result = (exitCode: number, stdout = '') => ({
  exitCode,
  stdout,
  stderr: '',
  timedOut: false,
});

/** The junit report a suite writes: every expected id, the ids in `failing` failed. */
function reportOf(
  suite: { mount: string; expect: string[] },
  failing: ReadonlySet<string>,
): string {
  const root = suite.mount === 'grading' ? '/grading' : '/candidate';
  return junit(
    root,
    suite.expect.map((id) => {
      const at = id.indexOf('::');
      return {
        file: id.slice(0, at),
        name: id.slice(at + 2),
        status: failing.has(id) ? ('failed' as const) : ('passed' as const),
      };
    }),
  );
}

/** One behavior per invocation, in the order the plan runs them: suites, lint, commands. */
function scriptFor(plan: Record<string, any>, mode: ReferenceLane | BaseLane): Behavior[] {
  const suites = plan.suites as { mount: string; expect: string[] }[];
  const failing = new Set<string>();
  if (mode === 'one-fails') failing.add(suites[0]!.expect[0]!);
  if (mode === 'some') failing.add(suites[0]!.expect.at(-1)!);
  const crash = mode === 'crash';
  const out: Behavior[] = suites.map((suite) =>
    mode === 'throws'
      ? { throws: true }
      : mode === 'no-report'
        ? { report: null }
        : crash
          ? { report: null, exit: 139 }
          : { report: reportOf(suite, failing) },
  );
  for (let i = 0; i < (plan.lint as string[]).length; i++) out.push(crash ? { exit: 139 } : {});
  for (let i = 0; i < (plan.commands as unknown[]).length; i++)
    out.push(crash ? { exit: 139 } : mode === 'some' ? { exit: 1 } : {});
  return out;
}

/** What the fake created: name, id and labels, kept after the box is removed. */
export interface Created {
  name: string;
  id: string;
  labels: Record<string, string>;
}

export async function canaryWorld(opts: CanaryOptions = {}) {
  const root = realpathSync(mkdtempSync(path.join(realpathSync(os.tmpdir()), 'bench-canary-')));
  chmodSync(root, 0o700);
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const vendorParent = path.join(root, 'vendor-parent');
  const vendorDir = path.join(vendorParent, 'vendor');
  const scratchRoot = path.join(root, 'scratch');
  const detailDir = path.join(root, 'detail');
  for (const dir of [repo, vendorParent, scratchRoot, detailDir]) mkdirSync(dir);
  mkdirSync(path.join(vendorDir, 'phpunit'), { recursive: true });
  await writeFile(path.join(vendorDir, 'autoload.php'), `<?php // ${hex(8)}\n`);
  const vendorHash = (await snapshotVendor(vendorDir)).hash;

  const image = newImage();
  const overlay = opts.overlay === undefined ? { 'src/Fix.php': FOO } : opts.overlay;
  let reference: { overlay: Record<string, string> } | null = overlay === null ? null : { overlay };
  let section: Section;
  if (opts.marked) {
    section = await markedSection(image);
    section.plan.vendor.treeSha256 = vendorHash;
    if (opts.overlay !== undefined) section.reference = reference;
  } else {
    const built = await vendorWithPlan({
      image,
      vendor: { path: 'vendor', treeSha256: vendorHash },
      lint: ['src/App.php'],
      commands: [{ id: 'cmd-a', argv: ['vendor/bin/phpstan', 'analyse'] }],
    });
    await rm(built.vendorDir, { recursive: true, force: true });
    section = { plan: JSON.parse(JSON.stringify(built.plan)), reference };
  }
  const plan = section.plan;
  reference = section.reference;
  const hiddenKey = Object.keys(plan.hidden)[0]!;
  const verification =
    opts.section === 'missing'
      ? undefined
      : opts.section === 'invalid'
        ? { plan: { ...plan, schemaVersion: 2 }, reference }
        : { plan, reference };
  const sealed: Pack = sealedPack({
    image: opts.imageMismatch ? newImage() : plan.image,
    vendorSha256: opts.runtimeVendorMismatch ? hex(32) : vendorHash,
    hidden: opts.hiddenMismatch
      ? { ...plan.hidden, [hiddenKey]: `${plan.hidden[hiddenKey]}x` }
      : plan.hidden,
    verification,
    ...(opts.applyMode ? { applyMode: opts.applyMode } : {}),
  });
  const pack = opts.unreadableKey ? sealed : withGradingKey(sealed, opts.keyUnits);
  const packDir = await publishTo(path.join(root, 'pack'), pack);
  opts.mutateVendor?.(vendorDir);

  // ---- fake docker ----
  const fake = new FakeDocker();
  fake.canary = scriptFor(plan, opts.reference ?? 'pass');
  fake.script = scriptFor(plan, opts.base ?? 'some');
  const created: Created[] = [];
  const overlayEntry = reference === null ? undefined : Object.entries(reference.overlay)[0];
  let listingFlipped = false;
  /** The scratch root a `docker run` mounts its trees from. */
  const scratchOf = (args: string[]): string | undefined => {
    for (const arg of args) {
      const found = /src=(.*?\/\.verify-canary-[^/,]+\/[^/,]+)\//.exec(arg)?.[1];
      if (found !== undefined) return found;
    }
    return undefined;
  };
  /** The text of the overlay file in the candidate tree of a scratch root, or null when it is absent. */
  const overlayText = (scratch: string, rel: string): string | null => {
    try {
      return readFileSync(path.join(scratch, 'candidate', rel), 'utf8');
    } catch {
      return null;
    }
  };
  /** For every `docker run`, in order: the lane, and what its candidate tree held at the overlay path. */
  const overlaySeen: { lane: 'canary' | 'candidate'; text: string | null }[] = [];
  const port: DockerPort = async (args, options) => {
    if (args[0] === 'image' && args[1] === 'inspect') {
      fake.calls.push([...args]);
      return opts.imageAbsent ? result(1) : result(0, `${args.at(-1)}\n`);
    }
    const scratch = args[0] === 'run' ? scratchOf(args) : undefined;
    if (scratch !== undefined && fake.refRoot === undefined && overlayEntry !== undefined) {
      // The reference lane is the one whose candidate tree holds the overlay file.
      if (overlayText(scratch, overlayEntry[0]) === overlayEntry[1]) fake.refRoot = scratch;
    }
    const got = await fake.port(args, options);
    if (args[0] === 'run') {
      if (scratch !== undefined && overlayEntry !== undefined)
        overlaySeen.push({ lane: fake.lanes.at(-1)!, text: overlayText(scratch, overlayEntry[0]) });
      const box = fake.table.get(args[args.indexOf('--name') + 1]!);
      if (box && !created.some((c) => c.id === box.id))
        created.push({ name: box.name, id: box.id, labels: { ...box.labels } });
      if (
        opts.listingFails &&
        !listingFlipped &&
        (opts.listingFails === true || fake.lanes.at(-1) === 'candidate')
      ) {
        listingFlipped = true;
        fake.failListing = true;
      }
    }
    return got;
  };
  const dockerRuns = (): string[][] => fake.calls.filter((c) => c[0] === 'run');
  const removedIds = (): string[] =>
    fake.ordering.filter((o) => o.startsWith('rm:')).map((o) => o.slice(3));

  // ---- fake restore ----
  const restoreCalls: {
    parent: string;
    parentMode: number;
    unitId: string;
    anchor: string;
    released: boolean;
  }[] = [];
  let restoreAttempts = 0;
  const restoreBase: NonNullable<ReplayDeps['restoreBase']> = async (_pack, unitId, parent) => {
    if (opts.restoreRefuses === (restoreAttempts++ === 0 ? 'first' : 'second'))
      throw new ReplayRefusal('restore_unavailable');
    const dir = path.join(parent, `replay-${randomUUID()}`);
    for (const [rel, text] of Object.entries(BASE_CANDIDATE)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), text);
    }
    const entry = {
      parent,
      parentMode: statSync(parent).mode & 0o777,
      unitId,
      anchor: dir,
      released: false,
    };
    restoreCalls.push(entry);
    return {
      anchor: dir,
      directory: path.basename(dir),
      release: async () => {
        entry.released = true;
        await rm(dir, { recursive: true, force: true });
      },
    };
  };

  const env = opts.env ?? { HAIVE_INSTALL_ID: LIVE_INSTALL };
  const deps: BenchDeps = {
    now: () => NOW,
    ...(opts.defaultScratch ? {} : { scratchRoot }),
    authoring: {
      repoRoot: repo,
      ...(opts.noDockerSeam
        ? {}
        : {
            docker: async () => {
              if (opts.dockerThrows) throw new Error('docker unreachable');
              return port;
            },
          }),
      restoreBase,
      env,
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
  };
  const unit = opts.unit ?? IMPLEMENT_UNIT;
  const argv = ['verify-canary', '--pack', packDir, '--unit', unit, '--vendor-dir', vendorDir];
  const detailFile = path.join(detailDir, 'detail.json');
  const world = {
    pack,
    packDir,
    vendorDir,
    vendorParent,
    section,
    plan,
    root,
    repo,
    scratchRoot,
    detailDir,
    /** Absent until a run creates it. */
    detailFile,
    fake,
    created,
    overlaySeen,
    dockerRuns,
    removedIds,
    restoreCalls,
    deps,
    argv,
    argvDetail: [...argv, '--detail-file', detailFile],
    run: (extra: { argv?: string[]; deps?: BenchDeps } = {}): Promise<BenchRun> =>
      bench(extra.argv ?? argv, extra.deps ?? deps),
  };
  return world;
}
export type CanaryWorld = Awaited<ReturnType<typeof canaryWorld>>;

export { BENCHMARK_LABEL, TRIAGE_UNIT, IMPLEMENT_UNIT };
