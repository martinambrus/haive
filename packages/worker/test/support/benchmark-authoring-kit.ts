import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ObjectRef, Pack } from '@haive/module-benchmarks/contracts';
import { readPackDirectory, sealManifest } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand, type BenchDeps } from '../../src/benchmark/bench-commands.js';
import { getObject, putObject } from '../../src/benchmark/manifest-inputs.js';
import { publishPack } from '../../src/benchmark/publish-pack.js';
import { fixture } from './benchmark-fixture.js';
import { runtimeOf, vendorWithPlan } from './benchmark-verification-pack.js';
import { FOO, HIDDEN, hex, php } from './benchmark-verify-kit.js';

// ---- markers: unique text that must never reach an output channel ----

/** Every marker is `MARK_` plus 12 hex digits; `findMarks` finds them in any text. */
export const MARK = 'MARK_';
const labels = new Map<string, string>();
/** A fresh unique marker; `label` is kept only here, never in the marker, so a leak report can name the field. */
export function marked(label: string): string {
  const mark = `${MARK}${hex(6)}`;
  labels.set(mark, label);
  return mark;
}
export const labelOf = (mark: string): string => labels.get(mark) ?? '?';
export const findMarks = (text: string): string[] => text.match(/MARK_[0-9a-f]{12}/g) ?? [];

// ---- temp directories ----

const dirs: string[] = [];
/** Register with `afterEach(cleanAuthoring)`. */
export const cleanAuthoring = (): void => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
};
const newRoot = (): string => {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'bench-kv-'));
  chmodSync(root, 0o700);
  dirs.push(root);
  return root;
};

// ---- sealed synthetic pack ----

export const newImage = (): string => `sha256:${hex(32)}`;
export const IMPLEMENT_UNIT = 'implement-a';
export const TRIAGE_UNIT = 'triage-a';
export const PRIOR_LOG_DATE = '2026-01-02';

export interface SealedPackOptions {
  /** The runtime object's image (what `plan.image` must equal). */
  image: string;
  vendorSha256?: string;
  /** `key.tests.hidden`; default one marker-free hidden file. */
  hidden?: Record<string, string>;
  /** An existing `key.tests.verification` section, stored as given. */
  verification?: unknown;
  /** Replaces the whole `key.tests` value (for example an array: `pack_invalid`). */
  tests?: unknown;
  /** Replaces the whole correction log value (for example an object: `pack_invalid`). */
  correctionLog?: unknown;
  /** facts, ideals and rubric all reference the tests object, so the old one stays referenced. */
  shareKeyObjects?: boolean;
  /** rubric references the correction log object (wins over `shareKeyObjects` for rubric). */
  shareCorrectionLog?: boolean;
  /** Per unit; default `implement-a` isolated-once, `triage-a` none. */
  applyMode?: Partial<Record<string, 'none' | 'isolated-once'>>;
}

/**
 * A sealed synthetic pack that `validatePack` accepts and `publishTo` + `readPackDirectory` read back.
 * Every key text carries a marker. facts, ideals, rubric, tests and the log are distinct objects unless a
 * share option says otherwise.
 */
export function sealedPack(opts: SealedPackOptions): Pack {
  const verification = opts.verification as
    { plan?: { vendor?: { treeSha256?: string } } } | undefined;
  const base = fixture();
  const objects = new Map<string, Buffer>();
  const data: ObjectRef = base.manifest.inputs.tasks[0]!;
  objects.set(data.sha256, base.objects.get(data.sha256)!);
  const first = base.manifest.inputs.fixtures[0]!;
  // Both units copy the base fixture, so its lexical snapshot object stays referenced.
  const snapshot = first.retrievalSnapshot!;
  objects.set(snapshot.sha256, base.objects.get(snapshot.sha256)!);
  const mode: Record<string, string | undefined> = {
    [IMPLEMENT_UNIT]: 'isolated-once',
    [TRIAGE_UNIT]: 'none',
    ...opts.applyMode,
  };
  const fixtures = [IMPLEMENT_UNIT, TRIAGE_UNIT].map((unitId) => ({
    ...first,
    unitId,
    stepId: unitId === IMPLEMENT_UNIT ? '07-phase-2-implement' : '00-triage',
    applyMode: mode[unitId] ?? 'none',
  }));
  const tests =
    opts.tests !== undefined
      ? opts.tests
      : {
          public: { 'tests/FooTest.php': php(marked('public-test')) },
          hidden: opts.hidden ?? { 'hidden/BarTest.php': HIDDEN },
          controls: { cases: { initial: { base: 'initial' } }, note: marked('controls') },
          ...(opts.verification === undefined ? {} : { verification: opts.verification }),
        };
  const log =
    opts.correctionLog !== undefined
      ? opts.correctionLog
      : [
          {
            date: PRIOR_LOG_DATE,
            reason: `prior ${marked('prior-reason')}`,
            previousKeyHash: hex(32),
          },
        ];
  const testsRef = putObject(objects, tests);
  const logRef = putObject(objects, log);
  const shared = opts.shareKeyObjects === true;
  const manifest = {
    ...base.manifest,
    inputs: {
      ...base.manifest.inputs,
      fixtures,
      runtime: putObject(
        objects,
        runtimeOf(opts.image, opts.vendorSha256 ?? verification?.plan?.vendor?.treeSha256),
      ),
    },
    key: {
      facts: shared ? testsRef : putObject(objects, { facts: [marked('facts')] }),
      tests: testsRef,
      ideals: shared ? testsRef : putObject(objects, { ideals: { a: marked('ideals') } }),
      rubric: opts.shareCorrectionLog
        ? logRef
        : shared
          ? testsRef
          : putObject(objects, { rubric: marked('rubric') }),
      correctionLog: logRef,
    },
  };
  return { manifest: sealManifest(manifest), objects };
}

/** `key.tests` of a pack, read the way the tool reads it. */
export const testsOf = (pack: Pack): Record<string, unknown> =>
  getObject(pack.objects, pack.manifest.key.tests) as Record<string, unknown>;
export const logOf = (pack: Pack): unknown[] =>
  getObject(pack.objects, pack.manifest.key.correctionLog) as unknown[];

/** Writes `pack` to the new directory `dir` (parent must exist) and returns `dir`. */
export async function publishTo(dir: string, pack: Pack): Promise<string> {
  await publishPack(pack, { parent: path.dirname(dir), name: path.basename(dir) });
  return dir;
}
export const readPackAt = (dir: string): Promise<Pack> =>
  readPackDirectory(path.dirname(dir), path.basename(dir));

// ---- sections ----

export interface Section {
  plan: Record<string, any>;
  reference: { overlay: Record<string, string> } | null;
}

/** A valid `{plan, reference}` for `image` whose `plan.hidden` is `hidden` (default: the plan builder's own). */
export async function authoringSection(opts: {
  image: string;
  hidden?: Record<string, string>;
  reference?: Section['reference'];
  patch?: Record<string, unknown>;
}): Promise<Section> {
  const { vendorDir, plan } = await vendorWithPlan({
    image: opts.image,
    ...(opts.hidden ? { hidden: opts.hidden } : {}),
    ...opts.patch,
  });
  await rm(vendorDir, { recursive: true, force: true });
  return {
    plan: JSON.parse(JSON.stringify(plan)),
    reference: opts.reference === undefined ? { overlay: { 'src/Fix.php': FOO } } : opts.reference,
  };
}

/** Labels of every free-text field `markedSection` fills; each appears in the section as a marker. */
export const SECTION_LABELS = [
  'restore-path',
  'restore-body',
  'hidden-path',
  'hidden-body',
  'protected-dir',
  'runner',
  'lint',
  'suite-candidate',
  'suite-grading',
  'expect-id-name',
  'command-id',
  'command-argv0',
  'command-argv1',
  'forbidden-path',
  'overlay-path',
  'overlay-body',
] as const;

/** A valid section with a fresh marker in every free-text field the schemas allow. */
export async function markedSection(image: string): Promise<Section> {
  const m = marked;
  const foo = `tests/${m('restore-path')}Foo.php`;
  const bar = `tests/${m('restore-path')}Bar.php`;
  const hid = `hidden/${m('hidden-path')}Bar.php`;
  const idA = `${foo}::test${m('expect-id-name')}`;
  const idB = `${bar}::test${m('expect-id-name')}`;
  const idH = `${hid}::test${m('expect-id-name')}`;
  return authoringSection({
    image,
    reference: {
      overlay: { [`src/${m('overlay-path')}.php`]: php(m('overlay-body')) },
    },
    patch: {
      restore: {
        [foo]: php(m('restore-body')),
        [bar]: php(m('restore-body')),
        [`tests/${m('restore-path')}Boot.php`]: php(m('restore-body')),
      },
      protectedDirs: ['tests', m('protected-dir')],
      hidden: { [hid]: php(m('hidden-body')) },
      runner: `vendor/${m('runner')}/phpunit`,
      lint: [`src/${m('lint')}.php`],
      suites: [
        { id: m('suite-candidate'), mount: 'candidate', target: foo, expect: [idA, idB] },
        { id: m('suite-grading'), mount: 'grading', target: 'hidden', expect: [idH] },
      ],
      commands: [
        {
          id: m('command-id'),
          argv: [`vendor/bin/${m('command-argv0')}`, `--filter=${m('command-argv1')}`],
        },
      ],
      forbidden: { marker: { tests: [idA], paths: [`src/${m('forbidden-path')}.php`] } },
    },
  });
}

/** A runtime-built text the pack scanner refuses (never a literal). */
export const secretText = (): string => `api_key = "${randomBytes(24).toString('hex')}"`;

// ---- workspace: pack + section + out + repo under one private root ----

export const NOW = new Date('2026-12-19T23:30:00.000Z');
export const NOW_DAY = '2026-12-19';
export const AUTHOR = 'h1-author';
export const USAGE =
  'usage: bench key-verification --pack <abs dir> --section <abs file> --out <abs dir> --author <id>';

export interface WorkspaceOptions {
  /** Runtime image of the pack; default the plan's image. */
  packImage?: string;
  /** `key.tests.hidden` of the pack; default the section's `plan.hidden`. */
  packHidden?: Record<string, string>;
  /** Replaces the default marked section (null reference: pass `{ reference: null }` via `edit`). */
  section?: Section;
  /** Edits the section before it is written; returns what the file holds (any shape). */
  edit?: (section: Section) => unknown;
  /** Raw bytes of the section file instead of JSON; `null` leaves the file missing. */
  sectionText?: string | Buffer | null;
  pack?: Omit<SealedPackOptions, 'image' | 'hidden'>;
  author?: string;
}

export interface Workspace {
  root: string;
  repo: string;
  packDir: string;
  sectionFile: string;
  /** Absent until a test makes it. */
  out: string;
  pack: Pack;
  section: Section;
  author: string;
  deps: BenchDeps;
  argv: string[];
  run: (extra?: { argv?: string[]; deps?: BenchDeps }) => Promise<BenchRun>;
}

export async function workspace(opts: WorkspaceOptions = {}): Promise<Workspace> {
  const root = newRoot();
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const image = newImage();
  const section = opts.section ?? (await markedSection(image));
  const pack = sealedPack({
    ...opts.pack,
    image: opts.packImage ?? section.plan.image,
    hidden: opts.packHidden ?? section.plan.hidden,
    vendorSha256: section.plan.vendor.treeSha256,
  });
  const packDir = await publishTo(path.join(root, 'pack'), pack);
  const sectionFile = path.join(root, 'section.json');
  if (opts.sectionText !== null) {
    const body =
      opts.sectionText ?? JSON.stringify(opts.edit ? opts.edit(structuredClone(section)) : section);
    await writeFile(sectionFile, body);
  }
  const author = opts.author ?? AUTHOR;
  const out = path.join(root, 'out');
  const argv = [
    'key-verification',
    '--pack',
    packDir,
    '--section',
    sectionFile,
    '--out',
    out,
    '--author',
    author,
  ];
  const deps: BenchDeps = { now: () => NOW, authoring: { repoRoot: repo } };
  const ws: Workspace = {
    root,
    repo,
    packDir,
    sectionFile,
    out,
    pack,
    section,
    author,
    deps,
    argv,
    run: (extra = {}) => bench(extra.argv ?? argv, extra.deps ?? deps),
  };
  return ws;
}

// ---- running the command and capturing every channel ----

export interface BenchRun {
  code: number;
  /** stdout lines as printed. */
  raw: string[];
  /** stdout lines parsed; an unparsable line is `{ unparsable: true }`. */
  lines: Record<string, unknown>[];
  err: string[];
}

export async function bench(argv: string[], deps: BenchDeps = {}): Promise<BenchRun> {
  const raw: string[] = [];
  const err: string[] = [];
  const code = await runBenchCommand(argv, {
    ...deps,
    stdout: (line) => raw.push(line),
    stderr: (line) => err.push(line),
  });
  const parse = (line: string): Record<string, unknown> => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      return { unparsable: true };
    }
  };
  return { code, raw, lines: raw.map(parse), err };
}

/** Records every `process.stdout/stderr.write` until `stop()`; the stream still gets nothing. */
export function captureWrites(): { texts: string[]; stop: () => void } {
  const texts: string[] = [];
  const originals = [process.stdout.write, process.stderr.write] as const;
  const patch = (stream: NodeJS.WriteStream) => {
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      texts.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString());
      for (const arg of rest) if (typeof arg === 'function') (arg as () => void)();
      return true;
    }) as typeof stream.write;
  };
  patch(process.stdout);
  patch(process.stderr);
  return {
    texts,
    stop: () => {
      process.stdout.write = originals[0];
      process.stderr.write = originals[1];
    },
  };
}

/**
 * A logger whose methods and every `child()` record their arguments as text. It cannot be built inside a
 * `vi.mock` factory by importing this file (the factory would wait on modules that wait on the mock), so a
 * test file repeats these few lines in `vi.hoisted`; this copy serves tests that need only the shape.
 */
export function recordingLogger(): { logger: Record<string, unknown>; calls: string[] } {
  const calls: string[] = [];
  const text = (args: unknown[]) =>
    args
      .map((arg) => {
        try {
          return arg instanceof Error ? `${arg.name}: ${arg.message}` : JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      })
      .join(' ');
  const make = (): Record<string, unknown> => {
    const log: Record<string, unknown> = { level: 'info', child: () => make() };
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
      log[level] = (...args: unknown[]) => void calls.push(text(args));
    return log;
  };
  return { logger: make(), calls };
}

// ---- byte-identical checks ----

/** sha256 over every entry under `dir` (type, mode, link target, content); `absent` for a missing path. Follows no link. */
export async function hashTree(dir: string): Promise<string> {
  const h = createHash('sha256');
  const visit = async (abs: string, rel: string): Promise<void> => {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) h.update(`l\0${rel}\0${await readlink(abs)}\0`);
    else if (st.isDirectory()) {
      h.update(`d\0${rel}\0${st.mode & 0o777}\0`);
      for (const name of (await readdir(abs)).sort())
        await visit(path.join(abs, name), `${rel}/${name}`);
    } else {
      h.update(`f\0${rel}\0${st.mode & 0o777}\0`)
        .update(await readFile(abs))
        .update('\0');
    }
  };
  try {
    await visit(dir, '');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 'absent';
  }
  return h.digest('hex');
}
