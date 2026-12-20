import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { checkedDirIdentity, removeCheckedEmptyDir } from '../src/benchmark/authoring-shared.js';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertSafeData, readPackDirectory } from '@haive/module-benchmarks/pack-codec';
import {
  loadVerificationSource,
  type VerificationInvalidDetail,
} from '../src/benchmark/verification-source.js';
import { SECTION_MAX_BYTES } from '../src/benchmark/key-verification.js';
import {
  AUTHOR,
  NOW,
  NOW_DAY,
  PRIOR_LOG_DATE,
  SECTION_LABELS,
  USAGE,
  authoringSection,
  bench,
  captureWrites,
  cleanAuthoring,
  findMarks,
  hashTree,
  labelOf,
  marked,
  logOf,
  markedSection,
  newImage,
  publishTo,
  readPackAt,
  recordingLogger,
  sealedPack,
  secretText,
  testsOf,
  workspace,
  type BenchRun,
  type Workspace,
  type WorkspaceOptions,
} from './support/benchmark-authoring-kit.js';
import { php } from './support/benchmark-verify-kit.js';

// The logger is created at module load (`logger.child`), so only a mock that exists before the
// imports sees every call. Same shape as `recordingLogger` in the kit (a factory cannot import it).
const rec = vi.hoisted(() => {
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
  return { calls, logger: make() };
});
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: rec.logger,
}));
vi.mock('@haive/shared/logger', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: rec.logger,
}));

afterEach(cleanAuthoring);

const HASHES = ['keyHash', 'previousKeyHash', 'planSha256', 'verifierHash'] as const;

// ---------------------------------------------------------------------------------------------
// Kit self-tests (green before the tool exists)
// ---------------------------------------------------------------------------------------------

describe('authoring kit', () => {
  it.each(['restore', 'hidden', 'vendor'] as const)(
    'T871-B3: writer refuses a materializer-owned overlay %s before publishing',
    async (kind) => {
      const ws = await workspace({
        edit: (section) => {
          const rel =
            kind === 'vendor' ? 'vendor/autoload.php' : Object.keys(section.plan[kind])[0]!;
          return { ...section, reference: { overlay: { [rel]: 'synthetic' } } };
        },
      });
      await expectRefused(ws, 'verification_overlay_conflict');
    },
  );

  it('T871-B4: writer refuses a section with a different vendor hash before publishing', async () => {
    const ws = await workspace({
      edit: (section) => ({
        ...section,
        plan: { ...section.plan, vendor: { path: 'vendor', treeSha256: 'a'.repeat(64) } },
      }),
    });
    await expectRefused(ws, 'verification_runtime_vendor_mismatch');
  });

  it('builds a sealed pack that is valid, publishable and readable', async () => {
    const ws = await workspace();
    const read = await readPackAt(ws.packDir);
    expect(read.manifest).toEqual(ws.pack.manifest);
    const m = read.manifest;
    expect(m.inputs.fixtures.map((f) => [f.unitId, f.applyMode])).toEqual([
      ['implement-a', 'isolated-once'],
      ['triage-a', 'none'],
    ]);
    const key = [m.key.facts, m.key.tests, m.key.ideals, m.key.rubric, m.key.correctionLog];
    expect(new Set(key.map((r) => r.sha256)).size).toBe(5);
    expect(Object.keys(testsOf(read)).sort()).toEqual(['controls', 'hidden', 'public']);
    expect(logOf(read)).toHaveLength(1);
    expect(logOf(read)[0]).toMatchObject({ date: PRIOR_LOG_DATE });
    // the runtime object is a real runtime document of the plan's image
    expect(loadVerificationSource(sealedWith(ws)).image).toBe(ws.section.plan.image);
  });

  it('shares key objects on request, still a valid pack', async () => {
    const image = newImage();
    for (const opts of [{ shareKeyObjects: true }, { shareCorrectionLog: true }]) {
      const pack = sealedPack({ image, ...opts });
      const ws = await workspace();
      const dir = await publishTo(`${ws.root}/shared`, pack);
      const read = await readPackDirectory(ws.root, 'shared');
      expect(dir).toBe(`${ws.root}/shared`);
      const k = read.manifest.key;
      if (opts.shareKeyObjects)
        expect([k.facts.sha256, k.ideals.sha256, k.rubric.sha256]).toEqual(
          Array(3).fill(k.tests.sha256),
        );
      else expect(k.rubric.sha256).toBe(k.correctionLog.sha256);
    }
  });

  it('honours the per-unit apply mode', () => {
    const pack = sealedPack({ image: newImage(), applyMode: { 'implement-a': 'none' } });
    expect(pack.manifest.inputs.fixtures.map((f) => f.applyMode)).toEqual(['none', 'none']);
  });

  it('builds a section the loader accepts, with a marker in every free-text field', async () => {
    const ws = await workspace();
    const text = JSON.stringify(ws.section);
    const seen = new Set(findMarks(text).map(labelOf));
    expect([...SECTION_LABELS].filter((label) => !seen.has(label))).toEqual([]);
    const source = loadVerificationSource(sealedWith(ws));
    expect(source.reference?.overlay).toEqual(ws.section.reference?.overlay);
    expect(source.plan.hidden).toEqual(ws.section.plan.hidden);
  });

  it('reaches each loader refusal the controls rely on', async () => {
    const image = newImage();
    const section = await markedSection(image);
    const base = { section, verification: section };
    const code = (pack: ReturnType<typeof sealedPack>) => {
      try {
        loadVerificationSource(pack);
        return 'ok';
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    expect(code(sealedPack({ image, hidden: section.plan.hidden, ...base }))).toBe('ok');
    expect(code(sealedPack({ image: newImage(), hidden: section.plan.hidden, ...base }))).toBe(
      'verification_image_mismatch',
    );
    expect(code(sealedPack({ image, hidden: { 'hidden/X.php': php('x') }, ...base }))).toBe(
      'verification_hidden_mismatch',
    );
    const bad = { ...section, plan: { ...section.plan, schemaVersion: 2 } };
    expect(code(sealedPack({ image, hidden: section.plan.hidden, verification: bad }))).toBe(
      'verification_invalid',
    );
    expect(code(sealedPack({ image, hidden: section.plan.hidden }))).toBe('verification_missing');
  });

  it('plain section builder follows the pack hidden and image', async () => {
    const image = newImage();
    const hidden = { 'hidden/BarTest.php': php('h') };
    const section = await authoringSection({ image, hidden, reference: null });
    expect(section.plan.image).toBe(image);
    expect(section.plan.hidden).toEqual(hidden);
    expect(section.reference).toBeNull();
  });

  it('secretText is refused by the pack scanner and is never a literal', () => {
    expect(() => assertSafeData({ a: secretText() })).toThrow(/Secret/);
    expect(secretText()).not.toBe(secretText());
  });

  it('hashTree sees content, names, links, empty directories and absence', async () => {
    const ws = await workspace();
    const dir = path.join(ws.root, 'tree');
    await mkdir(dir);
    const empty = await hashTree(dir);
    expect(await hashTree(path.join(ws.root, 'nope'))).toBe('absent');
    await mkdir(path.join(dir, 'sub'));
    const withDir = await hashTree(dir);
    await writeFile(path.join(dir, 'a'), 'one');
    const one = await hashTree(dir);
    expect(new Set([empty, withDir, one]).size).toBe(3);
    expect(await hashTree(dir)).toBe(one);
    await writeFile(path.join(dir, 'a'), 'two');
    const two = await hashTree(dir);
    await symlink('a', path.join(dir, 'l'));
    const linked = await hashTree(dir);
    expect(new Set([one, two, linked]).size).toBe(3);
    expect(await hashTree(ws.packDir)).toBe(await hashTree(ws.packDir));
  });

  it('bench returns parsed stdout lines, raw lines and stderr', async () => {
    const got = await bench(['key-verification']);
    expect(got).toEqual({ code: 2, raw: [], lines: [], err: [USAGE] });
  });

  it('captureWrites sees process writes and stops cleanly; the recorder records child loggers', () => {
    const cap = captureWrites();
    process.stdout.write('one\n');
    process.stderr.write(Buffer.from('two\n'));
    cap.stop();
    expect(cap.texts).toEqual(['one\n', 'two\n']);
    const { logger, calls } = recordingLogger();
    (logger.child as () => { info: (...a: unknown[]) => void })().info({ a: 'x' }, 'msg');
    (logger.warn as (...a: unknown[]) => void)(new Error('boom'));
    expect(calls).toEqual(['{"a":"x"} "msg"', 'Error: boom']);
    (rec.logger.info as (...a: unknown[]) => void)('seen');
    expect(rec.calls.splice(0)).toEqual(['"seen"']);
  });
});

/** The workspace pack with the workspace section in its tests (what the tool writes). */
function sealedWith(ws: Workspace) {
  return sealedPack({
    image: ws.section.plan.image,
    hidden: ws.section.plan.hidden,
    verification: ws.section,
  });
}

// ---------------------------------------------------------------------------------------------
// Controls (red until `bench key-verification` exists)
// ---------------------------------------------------------------------------------------------

/** K1 checks shared by every success control. */
async function expectWritten(
  ws: Workspace,
  got: BenchRun,
  reason: string,
  inputHash: string,
): Promise<void> {
  expect(got.code).toBe(0);
  expect(got.err).toEqual([]);
  expect(got.raw).toHaveLength(1);
  const line = got.lines[0]!;
  expect(Object.keys(line).sort()).toEqual(
    ['result', 'packId', 'keyHash', 'previousKeyHash', 'planSha256', 'verifierHash'].sort(),
  );
  expect(line.result).toBe('written');
  for (const key of HASHES) expect(line[key]).toMatch(/^[0-9a-f]{64}$/);

  const old = ws.pack;
  const next = await readPackAt(ws.out);
  const strip = (m: typeof old.manifest) => ({ ...m, key: undefined, keyHash: undefined });
  expect(strip(next.manifest)).toEqual(strip(old.manifest));
  expect(next.manifest.inputHash).toBe(old.manifest.inputHash);
  expect(next.manifest.keyHash).not.toBe(old.manifest.keyHash);
  expect(line.keyHash).toBe(next.manifest.keyHash);
  expect(line.previousKeyHash).toBe(old.manifest.keyHash);
  expect(line.packId).toBe(old.manifest.packId);
  for (const k of ['facts', 'ideals', 'rubric'] as const)
    expect(next.manifest.key[k]).toEqual(old.manifest.key[k]);

  const onDisk = JSON.parse(await readFile(ws.sectionFile, 'utf8')) as unknown;
  expect(testsOf(next)).toEqual({ ...testsOf(old), verification: onDisk });
  expect(logOf(next)).toEqual([
    ...logOf(old),
    { date: NOW_DAY, reason, previousKeyHash: old.manifest.keyHash },
  ]);
  const source = loadVerificationSource(next);
  expect(line.planSha256).toBe(source.planSha256);
  expect(line.verifierHash).toBe(source.verifierHash);
  // K5: the input is untouched
  expect(await hashTree(ws.packDir)).toBe(inputHash);
}

async function runWritten(ws: Workspace, reason: string): Promise<BenchRun> {
  const inputHash = await hashTree(ws.packDir);
  const got = await ws.run();
  await expectWritten(ws, got, reason, inputHash);
  return got;
}

const NAMES_LEFT = async (ws: Workspace) =>
  (
    await Promise.all(
      [ws.root, path.dirname(ws.out)].map((dir) => readdir(dir).catch(() => [] as string[])),
    )
  )
    .flat()
    .filter((name) => name.startsWith('.'));

/** K7 + K5 + K10: exit 3, the exact single line, nothing written anywhere under the root. */
async function expectRefused(
  ws: Workspace,
  code: string,
  detail?: VerificationInvalidDetail,
): Promise<void> {
  const before = await hashTree(ws.root);
  const got = await ws.run();
  expect(got.code).toBe(3);
  expect(got.raw).toEqual([JSON.stringify({ result: 'refused', code, detail })]);
  expect(got.err).toEqual([]);
  expect(await hashTree(ws.root)).toBe(before);
  expect(await NAMES_LEFT(ws)).toEqual([]);
}

const setFlag = (ws: Workspace, flag: string, value: string) => {
  ws.argv[ws.argv.indexOf(flag) + 1] = value;
};

interface Scenario {
  name: string;
  /** `null`: the run must succeed. */
  code: string | null;
  detail?: VerificationInvalidDetail;
  make: () => Promise<Workspace>;
}

const sectionOf = () => markedSection(newImage());
/** A workspace whose section read bound is the section file's size plus `delta` bytes. */
const withSectionLimit = async (delta: number) => {
  const ws = await workspace();
  const size = (await stat(ws.sectionFile)).size;
  ws.deps.authoring = { ...ws.deps.authoring, sectionMaxBytes: size + delta };
  return ws;
};
const prepared = (
  opts: WorkspaceOptions,
  prep: (ws: Workspace) => Promise<void>,
): (() => Promise<Workspace>) => {
  return async () => {
    const ws = await workspace(opts);
    await prep(ws);
    return ws;
  };
};

const SUCCESSES: Scenario[] = [
  { name: 'new section', code: null, make: () => workspace() },
  {
    name: 'reference null',
    code: null,
    make: () => workspace({ edit: (s) => ({ ...s, reference: null }) }),
  },
  {
    name: 'replaced section',
    code: null,
    make: async () => {
      const section = await sectionOf();
      const old = {
        plan: { ...section.plan, lint: [`src/${marked('old-lint')}.php`] },
        reference: { overlay: { 'src/Old.php': php(marked('old-overlay')) } },
      };
      return workspace({ section, pack: { verification: old } });
    },
  },
  {
    name: 'shared key objects',
    code: null,
    make: () => workspace({ pack: { shareKeyObjects: true, shareCorrectionLog: true } }),
  },
  { name: 'empty out directory', code: null, make: prepared({}, (ws) => mkdir(ws.out)) },
  { name: 'section file exactly at the read limit', code: null, make: () => withSectionLimit(0) },
];

const REFUSALS: Scenario[] = [
  {
    name: 'section file missing',
    code: 'section_unreadable',
    make: () => workspace({ sectionText: null }),
  },
  {
    name: 'section file one byte over the read limit',
    code: 'section_unreadable',
    make: () => withSectionLimit(-1),
  },
  {
    name: 'section not JSON',
    code: 'section_invalid',
    make: () => workspace({ sectionText: `not json ${marked('raw')} {` }),
  },
  {
    name: 'section with a duplicate key',
    code: 'section_invalid',
    make: async () => {
      const s = await sectionOf();
      const plan = JSON.stringify(s.plan);
      return workspace({
        section: s,
        sectionText: `{"plan":${plan},"plan":${plan},"reference":${JSON.stringify(s.reference)}}`,
      });
    },
  },
  {
    name: 'section with an extra top-level key',
    code: 'section_invalid',
    make: () => workspace({ edit: (s) => ({ ...s, extra: marked('extra') }) }),
  },
  {
    name: 'reference is an empty object',
    code: 'section_invalid',
    make: () => workspace({ edit: (s) => ({ ...s, reference: {} }) }),
  },
  {
    name: 'overlay carries secret-looking text',
    code: 'section_invalid',
    make: () =>
      workspace({
        edit: (s) => ({
          ...s,
          reference: { overlay: { ...s.reference!.overlay, 'src/Leak.php': secretText() } },
        }),
      }),
  },
  {
    name: 'plan is invalid',
    code: 'verification_invalid',
    detail: 'invalid_plan',
    make: () => workspace({ edit: (s) => ({ ...s, plan: { ...s.plan, schemaVersion: 2 } }) }),
  },
  {
    name: 'plan image differs from the pack runtime',
    code: 'verification_image_mismatch',
    make: () => workspace({ packImage: newImage() }),
  },
  {
    name: 'plan hidden differs from the pack hidden',
    code: 'verification_hidden_mismatch',
    make: async () => {
      const section = await sectionOf();
      const [file] = Object.keys(section.plan.hidden);
      return workspace({ section, packHidden: { [file!]: php(marked('other-hidden')) } });
    },
  },
  {
    name: 'correction log is not an array',
    code: 'pack_invalid',
    make: () => workspace({ pack: { correctionLog: { log: marked('log') } } }),
  },
  {
    name: 'tests is not an object',
    code: 'pack_invalid',
    make: () => workspace({ pack: { tests: [marked('tests')] } }),
  },
  {
    name: 'pack directory missing',
    code: 'pack_unreadable',
    make: prepared({}, async (ws) => setFlag(ws, '--pack', path.join(ws.root, 'no-pack'))),
  },
  {
    name: 'pack directory is not a pack',
    code: 'pack_unreadable',
    make: prepared({}, async (ws) => {
      const dir = path.join(ws.root, 'not-a-pack');
      await mkdir(dir);
      await writeFile(path.join(dir, 'file.txt'), marked('junk'));
      setFlag(ws, '--pack', dir);
    }),
  },
  {
    name: 'out inside the repository',
    code: 'out_inside_repo',
    make: prepared({}, async (ws) => setFlag(ws, '--out', path.join(ws.repo, 'out'))),
  },
  {
    name: 'out contains the repository',
    code: 'out_inside_repo',
    make: prepared({}, async (ws) => {
      const outer = path.join(ws.root, 'work');
      const repo = path.join(outer, 'repo');
      await mkdir(repo, { recursive: true });
      ws.deps.authoring = { repoRoot: repo };
      setFlag(ws, '--out', outer);
    }),
  },
  {
    name: 'out is a non-empty directory',
    code: 'out_not_empty',
    make: prepared({}, async (ws) => {
      await mkdir(ws.out);
      await writeFile(path.join(ws.out, 'keep.txt'), marked('keep'));
    }),
  },
  {
    name: 'out is a file',
    code: 'out_not_empty',
    make: prepared({}, (ws) => writeFile(ws.out, marked('file'))),
  },
  {
    name: 'out is a symlink to an empty directory',
    code: 'out_not_empty',
    make: prepared({}, async (ws) => {
      await mkdir(path.join(ws.root, 'target'));
      await symlink(path.join(ws.root, 'target'), ws.out);
    }),
  },
  {
    name: 'out parent is missing',
    code: 'out_unusable',
    make: prepared({}, async (ws) => setFlag(ws, '--out', path.join(ws.root, 'gone', 'out'))),
  },
  {
    name: 'out parent path crosses a symlink',
    code: 'out_unusable',
    make: prepared({}, async (ws) => {
      await mkdir(path.join(ws.root, 'real'));
      await symlink(path.join(ws.root, 'real'), path.join(ws.root, 'link'));
      setFlag(ws, '--out', path.join(ws.root, 'link', 'out'));
    }),
  },
];

describe('bench key-verification', () => {
  it('refuses a symlinked ancestor of --section and accepts a plain path with //, /./ and a colon', async () => {
    const ws = await workspace();
    const plain = path.join(ws.root, 'inputs', 'nested:v1', `${marked('input-file')}.json`);
    await mkdir(path.dirname(plain), { recursive: true });
    await writeFile(plain, await readFile(ws.sectionFile));
    const alias = path.join(ws.root, marked('input-alias'));
    await symlink(path.join(ws.root, 'inputs'), alias);
    setFlag(ws, '--section', path.join(alias, 'nested:v1', path.basename(plain)));
    rec.calls.length = 0;
    const cap = captureWrites();
    try {
      await expectRefused(ws, 'section_unreadable');
      expect(await hashTree(ws.out)).toBe('absent');
      setFlag(ws, '--section', `/${path.dirname(plain)}/.//${path.basename(plain)}`);
      const got = await runWritten(ws, `verification plan added by ${AUTHOR}`);
      expect(findMarks([...got.raw, ...got.err].join('\n'))).toEqual([]);
    } finally {
      cap.stop();
    }
    expect(findMarks([...cap.texts, ...rec.calls].join('\n'))).toEqual([]);
  });

  it('K1 writes the new pack, prints hashes only and reseals the key', async () => {
    const ws = await workspace();
    const old = ws.pack;
    await runWritten(ws, `verification plan added by ${AUTHOR}`);
    const next = await readPackAt(ws.out);
    // the superseded tests and log objects are not referenced any more, so they are gone
    expect(next.objects.has(old.manifest.key.tests.sha256)).toBe(false);
    expect(next.objects.has(old.manifest.key.correctionLog.sha256)).toBe(false);
    // the overlay reaches the loader intact
    expect(loadVerificationSource(next).reference?.overlay).toEqual(ws.section.reference?.overlay);
  });

  it('K2 replaces an existing section and says so', async () => {
    const [scenario] = SUCCESSES.filter((s) => s.name === 'replaced section');
    const ws = await scenario!.make();
    expect(testsOf(ws.pack)).toHaveProperty('verification');
    await runWritten(ws, `verification plan replaced by ${AUTHOR}`);
  });

  it('K3 accepts a null reference', async () => {
    const [scenario] = SUCCESSES.filter((s) => s.name === 'reference null');
    const ws = await scenario!.make();
    await runWritten(ws, `verification plan added by ${AUTHOR}`);
    expect(loadVerificationSource(await readPackAt(ws.out)).reference).toBeNull();
  });

  it('K4 keeps an old object another key reference still uses', async () => {
    const ws = await workspace({ pack: { shareKeyObjects: true } });
    await runWritten(ws, `verification plan added by ${AUTHOR}`);
    const next = await readPackAt(ws.out);
    expect(next.objects.has(ws.pack.manifest.key.tests.sha256)).toBe(true);
    expect(next.manifest.key.facts).toEqual(ws.pack.manifest.key.tests);
    // the log object is unshared here and must be gone
    expect(next.objects.has(ws.pack.manifest.key.correctionLog.sha256)).toBe(false);

    const second = await workspace({ pack: { shareCorrectionLog: true } });
    await runWritten(second, `verification plan added by ${AUTHOR}`);
    const kept = await readPackAt(second.out);
    expect(kept.objects.has(second.pack.manifest.key.correctionLog.sha256)).toBe(true);
    expect(kept.manifest.key.rubric).toEqual(second.pack.manifest.key.correctionLog);
    expect(kept.objects.has(second.pack.manifest.key.tests.sha256)).toBe(false);
  });

  it('K5 leaves the input pack byte-identical on success', async () => {
    const ws = await workspace();
    const before = await hashTree(ws.packDir);
    expect((await ws.run()).code).toBe(0);
    expect(await hashTree(ws.packDir)).toBe(before);
    expect(await readPackDirectory(ws.root, 'pack')).toEqual(await readPackAt(ws.packDir));
  });

  it('K1b dates the log entry by the UTC day of now in any time zone', async () => {
    // 23:30 UTC is already the next day at UTC+14; the process time zone is switched at run time.
    const before = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati';
    try {
      expect(NOW.getDate()).not.toBe(NOW.getUTCDate());
      const ws = await workspace();
      await runWritten(ws, `verification plan added by ${AUTHOR}`);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('K6 accepts an existing empty out directory and fills it', async () => {
    const ws = await workspace();
    await mkdir(ws.out);
    await runWritten(ws, `verification plan added by ${AUTHOR}`);
    expect((await readdir(ws.out)).sort()).toEqual(['manifest.json', 'objects']);
    expect(await NAMES_LEFT(ws)).toEqual([]);
  });

  it('K6b accepts an out beside the repository, in a directory named like it', async () => {
    const ws = await workspace();
    const beside = path.join(ws.root, 'repo-out');
    await mkdir(beside);
    ws.out = path.join(beside, 'pack');
    setFlag(ws, '--out', ws.out);
    await runWritten(ws, `verification plan added by ${AUTHOR}`);
    expect((await readdir(ws.out)).sort()).toEqual(['manifest.json', 'objects']);
  });

  it('reads the section file under a 512 KiB bound in production', () => {
    expect(SECTION_MAX_BYTES).toBe(512 * 1024);
  });

  describe('K7 refusals (K5 and K10 included: input and root untouched, nothing left beside out)', () => {
    it.each(REFUSALS.map((r) => [r.name, r] as const))('%s', async (_name, scenario) => {
      await expectRefused(await scenario.make(), scenario.code!, scenario.detail);
    });
  });

  describe('K8 usage errors', () => {
    const cases: [string, (argv: string[]) => string[]][] = [
      ['relative --pack', (a) => swap(a, '--pack', 'rel/pack')],
      ['relative --section', (a) => swap(a, '--section', 'section.json')],
      ['relative --out', (a) => swap(a, '--out', './out')],
      ['missing --pack', (a) => drop(a, '--pack')],
      ['missing --section', (a) => drop(a, '--section')],
      ['missing --out', (a) => drop(a, '--out')],
      ['missing --author', (a) => drop(a, '--author')],
      ['repeated --author', (a) => [...a, '--author', 'second']],
      ['repeated --out', (a) => [...a, '--out', '/tmp/x-out']],
      ['author with a space', (a) => swap(a, '--author', 'a b')],
    ];
    const swap = (argv: string[], flag: string, value: string) =>
      argv.map((arg, i) => (argv[i - 1] === flag ? value : arg));
    const drop = (argv: string[], flag: string) => {
      const at = argv.indexOf(flag);
      return [...argv.slice(0, at), ...argv.slice(at + 2)];
    };
    it.each(cases)('%s', async (_name, change) => {
      const ws = await workspace();
      const before = await hashTree(ws.root);
      const got = await ws.run({ argv: change(ws.argv) });
      expect(got.code).toBe(2);
      expect(got.raw).toEqual([]);
      expect(got.err).toEqual([USAGE]);
      expect(await hashTree(ws.root)).toBe(before);
    });
  });

  describe('K9 hygiene: no section, test, overlay, hidden or key text on any channel', () => {
    it.each([...SUCCESSES, ...REFUSALS].map((s) => [s.name, s] as const))(
      '%s',
      async (_name, scenario) => {
        const ws = await scenario.make();
        // the inputs really carry markers: the section file and the pack's own key objects
        const file = await readFile(ws.sectionFile, 'utf8').catch(() => null);
        if (file !== null) expect(findMarks(file)).not.toEqual([]);
        expect(findMarks(JSON.stringify([...ws.pack.objects.values()].map(String)))).not.toEqual(
          [],
        );

        rec.calls.length = 0;
        const cap = captureWrites();
        let got: BenchRun;
        try {
          got = await ws.run();
        } finally {
          cap.stop();
        }
        expect(got.code).toBe(scenario.code === null ? 0 : 3);
        if (scenario.code !== null)
          expect(got.raw).toEqual([
            JSON.stringify({ result: 'refused', code: scenario.code, detail: scenario.detail }),
          ]);
        expect({
          stdout: findMarks(got.raw.join('\n')),
          stderr: findMarks(got.err.join('\n')),
          writes: findMarks(cap.texts.join('')),
          logs: findMarks(rec.calls.join('\n')),
        }).toEqual({ stdout: [], stderr: [], writes: [], logs: [] });
      },
    );
  });

  it('K10 leaves no partial output: an out that was absent stays absent, an empty one stays empty', async () => {
    const absent = await workspace({ edit: (s) => ({ ...s, extra: 1 }) });
    await expectRefused(absent, 'section_invalid');
    expect(await hashTree(absent.out)).toBe('absent');

    const empty = await workspace({
      edit: (s) => ({ ...s, plan: { ...s.plan, schemaVersion: 2 } }),
    });
    await mkdir(empty.out);
    await expectRefused(empty, 'verification_invalid', 'invalid_plan');
    expect(await readdir(empty.out)).toEqual([]);
  });
});

describe('removeCheckedEmptyDir (the --out removal both authoring writers and runtime-pins use)', () => {
  it('removes the checked empty directory and keeps whatever replaced it', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'bench-kv-out-'));
    try {
      await mkdir(path.join(parent, 'out'));
      const same = await lstatNoFollow(parent, 'out', { bigint: true });
      await removeCheckedEmptyDir(parent, 'out', checkedDirIdentity(same!));
      expect(await lstatNoFollow(parent, 'out')).toBeNull();

      for (const replace of [(p: string) => writeFile(p, 'keep'), (p: string) => mkdir(p)]) {
        await mkdir(path.join(parent, 'out'));
        const checked = checkedDirIdentity((await lstatNoFollow(parent, 'out', { bigint: true }))!);
        // Created before the original goes, so it can never reuse the original's inode.
        await replace(path.join(parent, 'next'));
        await rm(path.join(parent, 'out'), { recursive: true });
        await rename(path.join(parent, 'next'), path.join(parent, 'out'));
        await expect(removeCheckedEmptyDir(parent, 'out', checked)).rejects.toThrow();
        expect(await lstatNoFollow(parent, 'out')).not.toBeNull();
        await rm(path.join(parent, 'out'), { recursive: true });
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
