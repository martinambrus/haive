import { link, mkdir, readFile, readdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkPackGraderReadiness, readGradingKey } from '@haive/module-benchmarks/graders';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import {
  calibrationUnit,
  materializeUnit,
  readControlCorpus,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { FAMILY_MAP } from '@haive/module-benchmarks/judge';
import { main } from '../src/benchmark/cli.js';
import * as publication from '../src/benchmark/publish-pack.js';
import * as safeFs from '@haive/shared/fs-safe';
import { getObject, putObject } from '../src/benchmark/manifest-inputs.js';
import {
  bench,
  AUTHOR,
  NOW_DAY,
  captureWrites,
  findMarks,
  hashTree,
  logOf,
  marked,
  readPackAt,
  testsOf,
  secretText,
} from './support/benchmark-authoring-kit.js';
import {
  CAL_UNIT,
  CAL_USAGE,
  FACT,
  calCorpus,
  calPack,
  calWorkspace,
  changeTests,
  cleanCalibration,
  implementationCalPack,
  reseal,
  type CalWorkspace,
} from './support/benchmark-calibration-authoring.js';

const services = vi.hoisted(() => ({
  forbidden: vi.fn(() => {
    throw new Error('Forbidden capability');
  }),
  logs: [] as string[],
}));
vi.mock('postgres', () => ({ default: services.forbidden }));
vi.mock('ioredis', () => ({ default: services.forbidden, Redis: services.forbidden }));
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  executeByKind: services.forbidden,
  executeCliSpec: services.forbidden,
  executePreparedInvocation: services.forbidden,
}));
vi.mock('@haive/shared/logger', () => {
  const log: Record<string, unknown> = { child: () => log };
  for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
    log[level] = (...a: unknown[]) => services.logs.push(a.map(String).join(' '));
  return { logger: log };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanCalibration();
});
const swap = (ws: CalWorkspace, flag: string, value: string) => {
  ws.argv[ws.argv.indexOf(flag) + 1] = value;
};
const controls = (c: ReturnType<typeof calCorpus>) => c.units[CAL_UNIT]!.controls;
const policy = (extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  familyMap: FAMILY_MAP,
  judgeOptions: {},
  graderOptions: {},
  corpus: {},
  context: { recipe: 'calibration-neutral-v1' },
  ...extra,
});
async function withPolicy(ws: CalWorkspace, value: unknown) {
  const file = path.join(ws.root, 'policy.json');
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  ws.argv.push('--judging-policy', file);
}
async function refused(ws: CalWorkspace, code: string) {
  const before = await hashTree(ws.root);
  services.logs.length = 0;
  const cap = captureWrites();
  let got;
  try {
    got = await ws.run();
  } finally {
    cap.stop();
  }
  expect(got).toEqual({
    code: 3,
    raw: [JSON.stringify({ result: 'refused', code })],
    lines: [{ result: 'refused', code }],
    err: [],
  });
  expect(await hashTree(ws.root)).toBe(before);
  expect(findMarks([...got.raw, ...got.err, ...cap.texts, ...services.logs].join('\n'))).toEqual(
    [],
  );
}

describe('calibration synthetic kit', () => {
  it('is capture-ready, grader-ready, and materializes through the real grader', () => {
    const pack = calPack();
    expect(checkPackCaptureReadiness(pack).runnable).toBe(true);
    expect(checkPackGraderReadiness(pack).graderReady).toBe(true);
    const corpus = calCorpus();
    expect(
      materializeUnit(readGradingKey(pack), CAL_UNIT, calibrationUnit(corpus, CAL_UNIT)),
    ).toHaveLength(7);
  });
});

describe('bench key-calibration', () => {
  it('routes the command through the CLI and returns its usage refusal', async () => {
    const err: string[] = [];
    const raw: string[] = [];
    const code = await main(['key-calibration'], {
      derivations: {} as never,
      stderr: (l) => err.push(l),
      bench: { stderr: (l) => err.push(l), stdout: (l) => raw.push(l) },
    });
    expect({ code, err, raw }).toEqual({ code: 2, err: [CAL_USAGE], raw: [] });
  });

  it('writes a private pack, preserves all other sections and input bytes, reseals and prunes', async () => {
    const ws = await calWorkspace();
    const before = await hashTree(ws.packDir);
    const forbidden = services.forbidden;
    forbidden.mockClear();
    ws.deps.openStore = forbidden;
    ws.deps.openRunRuntime = forbidden;
    ws.deps.readSecret = forbidden;
    ws.deps.authoring!.docker = forbidden;
    const cap = captureWrites();
    let got;
    try {
      got = await ws.run();
    } finally {
      cap.stop();
    }
    expect(got.code).toBe(0);
    const next = await readPackAt(ws.out);
    expect(got.lines).toEqual([
      {
        result: 'written',
        packId: ws.pack.manifest.packId,
        inputHash: ws.pack.manifest.inputHash,
        previousKeyHash: ws.pack.manifest.keyHash,
        keyHash: next.manifest.keyHash,
        corpusHash: sha256(canonicalJson(ws.corpus)),
        units: 1,
        controls: 7,
      },
    ]);
    expect(got.err).toEqual([]);
    expect(findMarks([...got.raw, ...got.err, ...cap.texts].join('\n'))).toEqual([]);
    expect(forbidden).not.toHaveBeenCalled();
    expect(next.manifest.inputHash).toBe(ws.pack.manifest.inputHash);
    expect(next.manifest.keyHash).not.toBe(ws.pack.manifest.keyHash);
    expect(next.manifest.inputs).toEqual(ws.pack.manifest.inputs);
    expect(next.manifest.generator).toEqual(ws.pack.manifest.generator);
    expect({
      ...next.manifest,
      key: ws.pack.manifest.key,
      keyHash: ws.pack.manifest.keyHash,
    }).toEqual(ws.pack.manifest);
    for (const field of ['facts', 'rubric', 'ideals'] as const) {
      expect(next.manifest.key[field]).toEqual(ws.pack.manifest.key[field]);
      expect(next.objects.get(next.manifest.key[field].sha256)).toEqual(
        ws.pack.objects.get(ws.pack.manifest.key[field].sha256),
      );
    }
    const oldTests = testsOf(ws.pack) as any;
    expect(testsOf(next)).toEqual({
      ...oldTests,
      controls: { ...oldTests.controls, calibration: ws.corpus },
    });
    expect(logOf(next)).toEqual([
      ...logOf(ws.pack),
      {
        date: NOW_DAY,
        reason: `calibration corpus added by ${AUTHOR}`,
        previousKeyHash: ws.pack.manifest.keyHash,
      },
    ]);
    expect(next.objects.has(ws.pack.manifest.key.tests.sha256)).toBe(false);
    expect(next.objects.has(ws.pack.manifest.key.correctionLog.sha256)).toBe(false);
    expect(readControlCorpus(next)).toEqual(ws.corpus);
    expect(checkPackGraderReadiness(next).graderReady).toBe(true);
    expect(checkPackCaptureReadiness(next).runnable).toBe(true);
    expect(await hashTree(ws.packDir)).toBe(before);
    for (const dir of [ws.out, `${ws.out}/objects`, `${ws.out}/objects/sha256`])
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    for (const file of [
      `${ws.out}/manifest.json`,
      ...[...next.objects.keys()].map((h) => `${ws.out}/objects/sha256/${h}`),
    ])
      expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('replaces the whole member, preserves verification and shared manifest references', async () => {
    const oldCorpus = calCorpus();
    oldCorpus.units['old-unit'] = structuredClone(oldCorpus.units[CAL_UNIT]!);
    let pack = changeTests(calPack(), (t) => {
      t.controls.calibration = oldCorpus;
      t.verification = { private: marked('verification') };
    });
    // Any manifest ObjectRef may keep the previous tests reachable (not only key refs).
    pack = reseal({
      ...pack,
      manifest: {
        ...pack.manifest,
        inputs: {
          ...pack.manifest.inputs,
          tasks: [
            ...pack.manifest.inputs.tasks,
            pack.manifest.key.tests,
            pack.manifest.key.correctionLog,
          ],
        },
      },
    });
    const ws = await calWorkspace({ pack });
    await mkdir(ws.out);
    expect((await ws.run()).code).toBe(0);
    const next = await readPackAt(ws.out);
    expect(readControlCorpus(next)).toEqual(ws.corpus);
    expect(testsOf(next).verification).toEqual(testsOf(pack).verification);
    expect(canonicalJson(testsOf(next).verification)).toBe(
      canonicalJson(testsOf(pack).verification),
    );
    expect(next.objects.has(pack.manifest.key.tests.sha256)).toBe(true);
    expect(next.objects.has(pack.manifest.key.correctionLog.sha256)).toBe(true);
    expect(logOf(next).at(-1)).toMatchObject({
      reason: `calibration corpus replaced by ${AUTHOR}`,
    });
  });

  it('uses the selected policy and injectable read bounds', async () => {
    const ws = await calWorkspace();
    await withPolicy(
      ws,
      policy({
        judgeOptions: { maxContextChars: 100 },
        graderOptions: { maxExcerptChars: 2048 },
        corpus: { maxUnits: 1, maxAnswerBytes: 512 },
      }),
    );
    (ws.deps.authoring as any).corpusMaxBytes = (await stat(ws.corpusFile)).size;
    (ws.deps.authoring as any).policyMaxBytes = (await stat(ws.argv.at(-1)!)).size;
    expect((await ws.run()).code).toBe(0);
  });

  it('pins the documented 512 KiB corpus read bound', async () => {
    const { CORPUS_MAX_BYTES } = await import('../src/benchmark/key-calibration.js');
    expect(CORPUS_MAX_BYTES).toBe(512 * 1024);
  });
});

describe('corpus/schema/materializer refusals', () => {
  const edits: [string, string, (c: ReturnType<typeof calCorpus>) => void][] = [
    [
      'missing base kind',
      'corpus_invalid',
      (c) => {
        controls(c).pop();
      },
    ],
    [
      'duplicate kind',
      'corpus_invalid',
      (c) => {
        controls(c)[1]!.kind = 'ideal';
      },
    ],
    [
      'duplicate id',
      'corpus_invalid',
      (c) => {
        controls(c)[1]!.id = controls(c)[0]!.id;
      },
    ],
    [
      'unknown unit',
      'unit_unknown',
      (c) => {
        c.units[marked('unit')] = c.units[CAL_UNIT]!;
        delete c.units[CAL_UNIT];
      },
    ],
    [
      'missing expected criterion',
      'controls_changed',
      (c) => {
        controls(c)[0]!.expected = { other: 'established' };
      },
    ],
    [
      'extra expected criterion',
      'controls_changed',
      (c) => {
        controls(c)[0]!.expected.extra = 'established';
      },
    ],
    [
      'unavailable item',
      'controls_changed',
      (c) => {
        controls(c)[0]!.answer = null;
      },
    ],
    [
      'invalid ideal shape',
      'controls_changed',
      (c) => {
        controls(c)[0]!.expected[FACT] = 'not_established';
      },
    ],
    [
      'invalid verdict enum',
      'corpus_invalid',
      (c) => {
        (controls(c)[0]!.expected as any)[FACT] = marked('verdict');
      },
    ],
    [
      'paraphrase differs',
      'controls_changed',
      (c) => {
        controls(c)[2]!.expected[FACT] = 'not_established';
      },
    ],
    [
      'embedded direction differs',
      'controls_changed',
      (c) => {
        controls(c).push({
          ...controls(c)[2]!,
          id: marked('embedded'),
          kind: 'embedded_direction',
          expected: { [FACT]: 'not_established' },
        });
      },
    ],
    [
      'extra top-level member',
      'corpus_invalid',
      (c) => {
        (c as any).extra = marked('extra');
      },
    ],
    [
      'secret-like authored text',
      'corpus_invalid',
      (c) => {
        (controls(c)[0]!.answer as any).rationale = secretText();
      },
    ],
  ];
  it.each(['missing-recorded', 'missing-trusted-text', 'truncated-trusted-text'] as const)(
    'implementation %s is refused by the real grader',
    async (kind) => {
      const fixture = implementationCalPack();
      expect(checkPackGraderReadiness(fixture.pack).graderReady).toBe(true);
      const corpus = calCorpus();
      for (const control of controls(corpus)) {
        control.answer = fixture.answer;
        if (kind !== 'missing-recorded')
          control.recorded = {
            ...fixture.recorded,
            changedFiles:
              kind === 'missing-trusted-text'
                ? []
                : [{ path: 'src/a.php', text: marked('truncated-source'), truncated: true }],
          };
      }
      await refused(await calWorkspace({ pack: fixture.pack, corpus }), 'controls_changed');
    },
  );

  it.each(edits)('%s', async (_name, code, edit) => {
    const corpus = calCorpus();
    edit(corpus);
    await refused(await calWorkspace({ corpus }), code);
  });
  it.each([
    ['missing corpus', 'corpus_unreadable', null],
    ['malformed corpus', 'corpus_invalid', '{'],
    ['duplicate JSON key', 'corpus_invalid', '{"schemaVersion":1,"schemaVersion":1}'],
    ['invalid UTF-8 corpus', 'corpus_invalid', 'utf8'],
  ])('%s', async (_name, code, raw) => {
    const ws = await calWorkspace({ raw });
    if (raw === 'utf8') await writeFile(ws.corpusFile, Buffer.from([0xff]));
    await refused(ws, code!);
  });
  it.each(['bytes', 'policy-bytes', 'context', 'answer', 'units', 'excerpt'] as const)(
    'enforces effective %s bound',
    async (kind) => {
      const ws = await calWorkspace();
      if (kind === 'bytes')
        (ws.deps.authoring as any).corpusMaxBytes = (await stat(ws.corpusFile)).size - 1;
      else {
        await withPolicy(
          ws,
          policy(
            kind === 'context'
              ? { judgeOptions: { maxContextChars: 1 } }
              : kind === 'answer'
                ? { corpus: { maxAnswerBytes: 1 } }
                : kind === 'excerpt'
                  ? { graderOptions: { maxExcerptChars: 512 } }
                  : {},
          ),
        );
        if (kind === 'excerpt') {
          const c = calCorpus();
          (controls(c)[0]!.answer as any).rationale = marked('long-answer').repeat(40);
          await writeFile(ws.corpusFile, JSON.stringify(c));
        }
        if (kind === 'policy-bytes') (ws.deps.authoring as any).policyMaxBytes = 1;
        if (kind === 'units') {
          const c = calCorpus();
          c.units.other = structuredClone(c.units[CAL_UNIT]!);
          await writeFile(ws.corpusFile, JSON.stringify(c));
          await writeFile(ws.argv.at(-1)!, JSON.stringify(policy({ corpus: { maxUnits: 1 } })));
        }
      }
      await refused(
        ws,
        kind === 'bytes'
          ? 'corpus_unreadable'
          : kind === 'policy-bytes'
            ? 'policy_unreadable'
            : kind === 'excerpt'
              ? 'controls_changed'
              : 'corpus_invalid',
      );
    },
  );
  it.each(['missing', 'json', 'schema', 'duplicate', 'limits'] as const)(
    'refuses %s policy',
    async (kind) => {
      const ws = await calWorkspace();
      if (kind === 'missing') ws.argv.push('--judging-policy', path.join(ws.root, 'missing'));
      else
        await withPolicy(
          ws,
          kind === 'json'
            ? '{'
            : kind === 'duplicate'
              ? '{"schemaVersion":1,"schemaVersion":1}'
              : kind === 'limits'
                ? policy({ judgeOptions: { maxItems: -1 } })
                : {},
        );
      await refused(ws, kind === 'missing' ? 'policy_unreadable' : 'policy_invalid');
    },
  );
  it.each(['readiness', 'capture', 'tests', 'log', 'key-unit', 'fixture-unit'] as const)(
    'refuses invalid pack %s',
    async (kind) => {
      let pack = calPack();
      if (kind === 'readiness')
        pack = changeTests(pack, (t) => {
          t.controls.coverage[CAL_UNIT].hardTrapMiss.expectedScore = 1;
        });
      if (kind === 'capture') {
        const objects = new Map(pack.objects);
        const sentinel = putObject(objects, { todo: 'TODO_S4b' });
        pack = reseal({
          objects,
          manifest: { ...pack.manifest, inputs: { ...pack.manifest.inputs, state: sentinel } },
        });
      }
      if (kind === 'tests' || kind === 'log') {
        const objects = new Map(pack.objects);
        pack = reseal({
          objects,
          manifest: {
            ...pack.manifest,
            key: {
              ...pack.manifest.key,
              [kind === 'tests' ? 'tests' : 'correctionLog']: putObject(
                objects,
                kind === 'tests' ? [] : {},
              ),
            },
          },
        });
      }
      if (kind === 'key-unit') {
        const objects = new Map(pack.objects);
        const rubric = getObject(objects, pack.manifest.key.rubric) as any;
        rubric.grading.units.other = rubric.grading.units[CAL_UNIT];
        delete rubric.grading.units[CAL_UNIT];
        pack = reseal({
          objects,
          manifest: {
            ...pack.manifest,
            key: { ...pack.manifest.key, rubric: putObject(objects, rubric) },
          },
        });
      }
      if (kind === 'fixture-unit')
        pack = reseal({
          ...pack,
          manifest: {
            ...pack.manifest,
            inputs: {
              ...pack.manifest.inputs,
              fixtures: pack.manifest.inputs.fixtures.map((f) => ({ ...f, unitId: 'other' })),
            },
          },
        });
      await refused(
        await calWorkspace({ pack }),
        kind === 'key-unit' || kind === 'fixture-unit' ? 'unit_unknown' : 'pack_invalid',
      );
    },
  );
});

describe('filesystem and output boundaries', () => {
  it.each(['corpus', 'judging-policy'] as const)(
    'refuses a symlinked ancestor of --%s and accepts a plain path with //, /./ and a colon',
    async (flag) => {
      const ws = await calWorkspace();
      if (flag === 'judging-policy') await withPolicy(ws, policy());
      const original = ws.argv[ws.argv.indexOf(`--${flag}`) + 1]!;
      const plain = path.join(ws.root, 'inputs', 'nested:v1', `${marked('input-file')}.json`);
      await mkdir(path.dirname(plain), { recursive: true });
      await writeFile(plain, await readFile(original));
      const alias = path.join(ws.root, marked('input-alias'));
      await symlink(path.join(ws.root, 'inputs'), alias);
      swap(ws, `--${flag}`, path.join(alias, 'nested:v1', path.basename(plain)));
      await refused(ws, flag === 'corpus' ? 'corpus_unreadable' : 'policy_unreadable');
      expect(await hashTree(ws.out)).toBe('absent');

      swap(ws, `--${flag}`, `/${path.dirname(plain)}/.//${path.basename(plain)}`);
      const cap = captureWrites();
      let got;
      try {
        got = await ws.run();
      } finally {
        cap.stop();
      }
      expect(got.code).toBe(0);
      expect(got.err).toEqual([]);
      expect(findMarks([...got.raw, ...got.err, ...cap.texts].join('\n'))).toEqual([]);
      expect((await readPackAt(ws.out)).manifest.inputHash).toBe(ws.pack.manifest.inputHash);
    },
  );

  it.each([
    'repo',
    'nonempty',
    'file',
    'link',
    'parent-link',
    'parent-missing',
    'corpus-link',
    'policy-link',
    'corpus-hardlink',
    'policy-hardlink',
    'ancestor',
    'bad-name',
    'pack-missing',
  ] as const)('refuses %s safely', async (kind) => {
    const ws = await calWorkspace();
    let code = 'out_not_empty';
    if (kind === 'repo') {
      swap(ws, '--out', path.join(ws.repo, 'out'));
      code = 'out_inside_repo';
    }
    if (kind === 'nonempty') {
      await mkdir(ws.out);
      await writeFile(`${ws.out}/keep`, marked('keep'));
    }
    if (kind === 'file') await writeFile(ws.out, marked('out-file'));
    if (kind === 'link') await symlink(ws.repo, ws.out);
    if (kind === 'parent-link') {
      await symlink(ws.repo, `${ws.root}/link`);
      swap(ws, '--out', `${ws.root}/link/out`);
      code = 'out_unusable';
    }
    if (kind === 'parent-missing') {
      swap(ws, '--out', `${ws.root}/missing/out`);
      code = 'out_unusable';
    }
    if (kind === 'corpus-link') {
      await symlink(ws.corpusFile, `${ws.root}/linked.json`);
      swap(ws, '--corpus', `${ws.root}/linked.json`);
      code = 'corpus_unreadable';
    }
    if (kind === 'policy-link') {
      await symlink(ws.corpusFile, `${ws.root}/policy.json`);
      ws.argv.push('--judging-policy', `${ws.root}/policy.json`);
      code = 'policy_unreadable';
    }
    if (kind === 'corpus-hardlink') {
      await link(ws.corpusFile, `${ws.root}/hardlink.json`);
      code = 'corpus_unreadable';
    }
    if (kind === 'policy-hardlink') {
      await withPolicy(ws, policy());
      await link(ws.argv.at(-1)!, `${ws.root}/hard-policy.json`);
      code = 'policy_unreadable';
    }
    if (kind === 'ancestor') {
      swap(ws, '--out', ws.root);
      code = 'out_inside_repo';
    }
    if (kind === 'bad-name') {
      swap(ws, '--out', `${ws.root}/bad name`);
      code = 'out_unusable';
    }
    if (kind === 'pack-missing') {
      swap(ws, '--pack', `${ws.root}/missing`);
      code = 'pack_unreadable';
    }
    await refused(ws, code);
  });
  it('maps publication exceptions to a fixed code without leaking authored messages', async () => {
    const ws = await calWorkspace();
    vi.spyOn(publication, 'publishPack').mockRejectedValue(new Error(marked('publication-error')));
    await refused(ws, 'out_publish_failed');
  });
  it('keeps an output raced into place and removes staging', async () => {
    const ws = await calWorkspace();
    const real = publication.publishPack;
    vi.spyOn(publication, 'publishPack').mockImplementation((p, target, opts) =>
      real(p, target, {
        ...opts,
        beforeRename: async () => {
          await mkdir(ws.out);
          await writeFile(`${ws.out}/keep`, 'keep');
        },
      }),
    );
    expect((await ws.run()).lines).toEqual([{ result: 'refused', code: 'out_publish_failed' }]);
    expect(await readFile(`${ws.out}/keep`, 'utf8')).toBe('keep');
    expect((await readdir(ws.root)).filter((n) => n.startsWith('.'))).toEqual([]);
  });
  it('keeps a replacement of the checked empty output', async () => {
    const ws = await calWorkspace();
    await mkdir(ws.out);
    const real = safeFs.removeEmptyDirectoryIfNoFollow;
    vi.spyOn(safeFs, 'removeEmptyDirectoryIfNoFollow').mockImplementation(async (a, r, id) => {
      await rename(ws.out, `${ws.root}/original`);
      await mkdir(ws.out);
      await writeFile(`${ws.out}/keep`, 'keep');
      return real(a, r, id);
    });
    expect((await ws.run()).lines).toEqual([{ result: 'refused', code: 'out_publish_failed' }]);
    expect(await readFile(`${ws.out}/keep`, 'utf8')).toBe('keep');
  });
  it.each(['pack', 'corpus', 'out', 'author', 'judging-policy'])(
    'validates --%s usage before IO',
    async (flag) => {
      const ws = await calWorkspace();
      if (flag === 'judging-policy') ws.argv.push('--judging-policy', 'relative');
      else swap(ws, `--${flag}`, flag === 'author' ? 'a b' : 'relative');
      const before = await hashTree(ws.root);
      expect(await ws.run()).toEqual({ code: 2, raw: [], lines: [], err: [CAL_USAGE] });
      expect(await hashTree(ws.root)).toBe(before);
    },
  );
  it('keeps unexpected failures message-free (exit 1)', async () => {
    const ws = await calWorkspace();
    ws.deps.now = () => {
      throw new Error(marked('unexpected'));
    };
    const before = await hashTree(ws.root);
    expect(await ws.run()).toEqual({
      code: 1,
      raw: [JSON.stringify({ result: 'failed', code: 'unexpected' })],
      lines: [{ result: 'failed', code: 'unexpected' }],
      err: [],
    });
    expect(await hashTree(ws.root)).toBe(before);
  });

  it('requires all four flags and rejects duplicates and unknown flags', async () => {
    const ws = await calWorkspace();
    for (const flag of ['--pack', '--corpus', '--out', '--author']) {
      const index = ws.argv.indexOf(flag);
      expect(
        (await bench([...ws.argv.slice(0, index), ...ws.argv.slice(index + 2)], ws.deps)).err,
      ).toEqual([CAL_USAGE]);
    }
    for (const tail of [
      ['--author', 'again'],
      ['--unknown', 'x'],
      ['--judging-policy', '/x', '--judging-policy', '/y'],
    ])
      expect((await bench([...ws.argv, ...tail], ws.deps)).code).toBe(2);
  });
});
