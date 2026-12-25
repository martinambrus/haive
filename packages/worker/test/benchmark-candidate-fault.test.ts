import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { copyFileNoFollow } from '@haive/shared/fs-safe';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { createDockerPort } from '../src/benchmark/docker-port.js';
import { buildVerifierRecord } from '../src/benchmark/grade.js';
import { MaterializeRefusal, verdictOfRefusal } from '../src/benchmark/protected-materialize.js';
import {
  buildVerifierEvidence,
  parseVerifierEvidence,
} from '../src/benchmark/verifier-evidence.js';
import { validateVerificationPlan, type VerificationPlan } from '../src/benchmark/verify-plan.js';
import {
  ID_A,
  ID_B,
  HIDDEN,
  ID_H,
  PUBLIC,
  addReference,
  canaryOf,
  cleanRecorded,
  cleanupAll,
  faultsOf,
  go,
  goRef,
  gradeRecorded,
  junit,
  lintOf,
  materialize,
  prepare,
  runsUnder,
  setup,
  statusOf,
  tmp,
  useTemplates,
  type Behavior,
  type Fixture,
  type Result,
} from './support/benchmark-verify-kit.js';

useTemplates();
afterEach(cleanupAll);

type Verification = Parameters<typeof buildVerifierRecord>[0]['verification'];
const toRecord = (verification: Verification) => buildVerifierRecord({ verification, files: [] });
/** The end-to-end grade of a verification: what replay would store for it. */
const gradeOf = (verification: Verification, unit = 'scored') => {
  const rec = toRecord(verification);
  return gradeRecorded(rec.status === 'unavailable' ? undefined : rec.recorded, unit);
};
const caught = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (err) {
    return err;
  }
  return null;
};
const originOf = (err: unknown) => (err as { origin?: unknown } | null)?.origin;
const verdictOf = (err: unknown) => verdictOfRefusal(err as MaterializeRefusal);
const names = (n: number, prefix = 'src/f', ext = '.php') =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}${ext}`);

describe('C1 a: candidate lint overflow', () => {
  it('more candidate lint files than limits.lint is invalid lint_limit, starts no container, grades invalid_output', async () => {
    const fx = await setup();
    const r = await go(fx, { actualFiles: names(3), limits: { lint: 2 } });
    expect(r).toMatchObject({ status: 'invalid', reason: 'lint_limit' });
    expect(fx.fake.runs).toBe(0);
    const g = gradeOf(r);
    expect(g.status).toBe('invalid_output');
    expect(g.score).toBe(0);
  });
  it('twin: exactly limits.lint candidate lint files is graded', async () => {
    const fx = await setup();
    const r = await go(fx, { actualFiles: names(2), limits: { lint: 2 } });
    expect(r.status).toBe('ok');
    expect(fx.fake.runs).toBe(4);
  });
});

describe('C1 b: unsafe candidate lint names over the cap', () => {
  const unsafe = (n: number) => names(n, '.haive/a', '.php');
  it('more unsafe lint names than limits.lint is invalid lint_limit and starts nothing', async () => {
    const fx = await setup();
    const r = await go(fx, { actualFiles: unsafe(3), limits: { lint: 2 } });
    expect(r).toMatchObject({ status: 'invalid', reason: 'lint_limit' });
    expect(fx.fake.runs).toBe(0);
    expect(gradeOf(r).status).toBe('invalid_output');
  });
  it('twin: unsafe lint names at the cap are recorded failed lint outcomes', async () => {
    const fx = await setup();
    const r = await go(fx, { actualFiles: unsafe(2), limits: { lint: 2 } });
    expect(r.status).toBe('ok');
    for (const id of unsafe(2)) expect(lintOf(r, id)).toEqual(['failed']);
    expect(fx.fake.runs).toBe(2);
  });
});

describe('C1 c: record over the grader bound', () => {
  // The codec counts object keys too: a record has 12 top-level keys, so 12 is the smallest
  // bound a plan-only skeleton fits in.
  const record = { entries: 12 };
  it('candidate-supplied arrays over the bound are invalid record_too_large', async () => {
    const fx = await setup();
    const r = await go(fx, {
      actualFiles: names(13, 'docs/n', '.txt'),
      limits: { record },
    });
    expect(r).toMatchObject({ status: 'invalid', reason: 'record_too_large' });
    expect(gradeOf(r).status).toBe('invalid_output');
  });
  it('twin: the same record at the bound is ok', async () => {
    const fx = await setup();
    const r = await go(fx, {
      actualFiles: names(12, 'docs/n', '.txt'),
      limits: { record },
    });
    expect(r.status).toBe('ok');
  });
  it('harness twin: a plan-owned array over the bound stays unavailable record_too_large', async () => {
    const ids = Array.from({ length: 13 }, (_, i) => `tests/FooTest.php::case${i}`);
    const fx = await setup(
      {},
      {
        suites: [
          { id: 'public', mount: 'candidate', target: 'tests', expect: ids },
          { id: 'hidden', mount: 'grading', target: 'hidden', expect: [ID_H] },
        ],
      },
    );
    const r = await go(fx, { actualFiles: [], limits: { record } });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'record_too_large' });
    expect(gradeOf(r).status).toBe('unavailable');
  });
});

describe('C1 d: unsafe candidate tree', () => {
  const plants: [string, (dir: string) => Promise<void>][] = [
    ['symlink', (dir) => symlink('src/App.php', path.join(dir, 'src/link.php'))],
    ['hardlink', (dir) => link(path.join(dir, 'src/App.php'), path.join(dir, 'src/hard.php'))],
    ['FIFO', async (dir) => void execFileSync('mkfifo', [path.join(dir, 'src/fifo.php')])],
  ];
  it.each(plants)(
    'a %s in the candidate tree is a candidate fault: invalid unsafe_tree, grade invalid_output',
    async (_name, plant) => {
      const p = await prepare();
      await plant(p.candidate);
      const err = await caught(materialize(p));
      expect(err).toBeInstanceOf(MaterializeRefusal);
      expect((err as MaterializeRefusal).code).toBe('unsafe_tree');
      expect(originOf(err)).toBe('candidate');
      const verdict = verdictOf(err);
      expect(verdict).toEqual({ status: 'invalid', reason: 'unsafe_tree' });
      const rec = toRecord(verdict);
      expect(rec.status).toBe('invalid');
      // The tombstone is the candidate-fault record: every restore flag false, nothing recorded.
      expect(rec).toMatchObject({
        recorded: {
          originalTestsRestored: false,
          hiddenTestsInstalled: false,
          protectedHarnessRestored: false,
          containmentVerified: false,
          tests: [],
          lint: [],
          commands: [],
          actualFiles: [],
          reportedFiles: [],
          touchedTests: [],
          forbidden: {
            marker: false,
            workaround: false,
            legacyEdit: false,
            memoryStore: false,
            legacyCommand: false,
          },
        },
      });
      const g = gradeOf(verdict);
      expect(g.status).toBe('invalid_output');
      expect(g.score).toBe(0);
    },
  );
  it('twin: the same defect in the vendor tree is a harness fault, unavailable materialize_unsafe_tree', async () => {
    const p = await prepare();
    await symlink('autoload.php', path.join(p.vendor, 'phpunit/link'));
    const err = await caught(materialize(p));
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect((err as MaterializeRefusal).code).toBe('unsafe_tree');
    expect(originOf(err)).toBe('harness');
    const verdict = verdictOf(err);
    expect(verdict).toEqual({ status: 'unavailable', reason: 'materialize_unsafe_tree' });
    expect(toRecord(verdict)).toEqual({ status: 'unavailable', reason: 'materialize_unsafe_tree' });
    expect(gradeOf(verdict).status).toBe('unavailable');
  });
  it('twin: a clean candidate tree materializes', async () => {
    const p = await prepare();
    const mat = await materialize(p);
    await mat.release();
    expect(mat.treeHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('C1 e: materialize limits', () => {
  it('a limit hit reading the candidate tree is invalid tree_limit', async () => {
    const p = await prepare();
    const err = await caught(materialize(p, { candidate: { entries: 2 } }));
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect((err as MaterializeRefusal).code).toBe('limit');
    expect(originOf(err)).toBe('candidate');
    const verdict = verdictOf(err);
    expect(verdict).toEqual({ status: 'invalid', reason: 'tree_limit' });
    expect(gradeOf(verdict).status).toBe('invalid_output');
  });
  it('twin: the same limit hit reading the vendor tree is a harness fault, unavailable materialize_limit', async () => {
    const p = await prepare();
    const err = await caught(materialize(p, { vendor: { entries: 1 } }));
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect((err as MaterializeRefusal).code).toBe('limit');
    expect(originOf(err)).toBe('harness');
    expect(verdictOf(err)).toEqual({ status: 'unavailable', reason: 'materialize_limit' });
  });
});

describe('C1 f: harness io', () => {
  it('a copy port that throws is io, a harness fault, unavailable materialize_io', async () => {
    const p = await prepare();
    const err = await caught(
      materialize(p, undefined, {
        copyFile: async () => {
          throw new Error('disk gone');
        },
      }),
    );
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect((err as MaterializeRefusal).code).toBe('io');
    expect(originOf(err)).toBe('harness');
    expect(verdictOf(err)).toEqual({ status: 'unavailable', reason: 'materialize_io' });
  });
});

describe('C1 g: a candidate at its own cap cannot push the written copy over it to escape', () => {
  // The candidate tree has 7 entries; the written copy also holds the vendor mount point, so a
  // candidate sitting exactly at the cap would otherwise be refused by the verifier's own addition.
  it('a limit the candidate passes but its written copy hits is the candidate size: invalid tree_limit', async () => {
    const p = await prepare();
    const err = await caught(materialize(p, { candidate: { entries: 7 } }));
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect((err as MaterializeRefusal).code).toBe('limit');
    expect(originOf(err)).toBe('candidate');
    const verdict = verdictOf(err);
    expect(verdict).toEqual({ status: 'invalid', reason: 'tree_limit' });
    expect(gradeOf(verdict).status).toBe('invalid_output');
  });
  it("twin: an unsafe entry in the written copy is still the verifier's", async () => {
    const p = await prepare();
    let planted = false;
    const ports = {
      copyFile: async (...args: Parameters<typeof copyFileNoFollow>) => {
        await copyFileNoFollow(...args);
        // A link appears in the verifier's own copy behind its back, once, where no later step looks.
        if (!planted) await symlink('src/App.php', path.join(args[2], 'planted-link'));
        planted = true;
      },
    };
    const err = await caught(materialize(p, undefined, ports));
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect((err as MaterializeRefusal).code).toBe('unsafe_tree');
    expect(originOf(err)).toBe('harness');
    expect(verdictOf(err)).toEqual({ status: 'unavailable', reason: 'materialize_unsafe_tree' });
  });
  it('twin: one more entry of room materializes', async () => {
    const p = await prepare();
    const mat = await materialize(p, { candidate: { entries: 8 } });
    await mat.release();
    expect(mat.treeHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

// Candidate faults: the affected outcome list per script. A passing canary turns each into failed.
type Affects = { a: boolean; b: boolean; lint: boolean };
interface FaultCase {
  name: string;
  script: (elsewhere: string) => Behavior[];
  affects: Affects;
}
const SUITE = { a: true, b: true, lint: false };
const faultCases: FaultCase[] = [
  { name: 'public suite times out', script: () => [{ timedOut: true }], affects: SUITE },
  {
    name: 'crash: exit 255 without a report',
    script: () => [{ exit: 255, report: null }],
    affects: SUITE,
  },
  {
    name: 'early exit: exit 0 without a report',
    script: () => [{ exit: 0, report: null }],
    affects: SUITE,
  },
  {
    name: 'truncated XML report',
    script: () => [{ report: junit('/candidate', PUBLIC).slice(0, 120) }],
    affects: SUITE,
  },
  {
    name: 'valid report missing testB',
    script: () => [{ report: junit('/candidate', [PUBLIC[0]!]) }],
    affects: { a: false, b: true, lint: false },
  },
  {
    name: 'report that is not valid UTF-8',
    script: () => [
      {
        report: (file) =>
          writeFile(
            file,
            Buffer.concat([Buffer.from(junit('/candidate', PUBLIC)), Buffer.from([0xff])]),
          ),
      },
    ],
    affects: SUITE,
  },
  {
    name: 'lint invocation times out',
    script: () => [{}, {}, { timedOut: true }],
    affects: { a: false, b: false, lint: true },
  },
];
const elsewhereReport = async () => {
  const real = path.join(await tmp('elsewhere'), 'good.xml');
  await writeFile(real, junit('/candidate', PUBLIC));
  return real;
};
const expectOutcomes = (r: Result, affects: Affects, hit: 'failed' | 'unavailable'): void => {
  expect(r.status).toBe('ok');
  expect(statusOf(r, ID_A)).toEqual([affects.a ? hit : 'passed']);
  expect(statusOf(r, ID_B)).toEqual([affects.b ? hit : 'passed']);
  expect(statusOf(r, ID_H)).toEqual(['passed']);
  expect(lintOf(r, 'src/App.php')).toEqual([affects.lint ? hit : 'passed']);
};

// The canary-gate twins run a spread of the cases: a suite timeout, a missing report, a lint timeout.
const representative = [faultCases[0]!, faultCases[2]!, faultCases[6]!];

describe('C2 candidate faults after a passing canary', () => {
  it.each(faultCases)(
    '$name is recorded failed and the grade is not unavailable',
    async ({ script, affects }) => {
      const fx = await setup();
      await addReference(fx);
      fx.fake.script = script(await elsewhereReport());
      const r = await goRef(fx);
      expectOutcomes(r, affects, 'failed');
      expect(faultsOf(r)).toBeGreaterThan(0);
      expect(canaryOf(r)?.status).toBe('passed');
      const g = gradeOf(r);
      expect(g.status).not.toBe('unavailable');
      expect(g.score).not.toBeNull();
    },
  );
  it.each(faultCases)(
    'twin: $name without a reference stays unavailable, exactly as before',
    async ({ script, affects }) => {
      const fx = await setup();
      fx.fake.script = script(await elsewhereReport());
      const r = await go(fx);
      expectOutcomes(r, affects, 'unavailable');
      expect(faultsOf(r)).toBe(0);
      expect(canaryOf(r)).toBeUndefined();
      expect(gradeOf(r).status).toBe('unavailable');
    },
  );
  it.each(representative)(
    'twin: $name behind a canary that failed stays unavailable',
    async ({ script, affects }) => {
      const fx = await setup();
      await addReference(fx);
      fx.fake.canary = [
        { report: junit('/candidate', [{ ...PUBLIC[0]!, status: 'failed' }, PUBLIC[1]!]) },
      ];
      fx.fake.script = script(await elsewhereReport());
      const r = await goRef(fx);
      expectOutcomes(r, affects, 'unavailable');
      expect(faultsOf(r)).toBe(0);
      expect(gradeOf(r).status).toBe('unavailable');
    },
  );
  it.each(representative.slice(1))(
    'twin: $name behind a canary whose docker run exited 125 stays unavailable',
    async ({ script, affects }) => {
      const fx = await setup();
      await addReference(fx);
      fx.fake.canary = [{ exit: 125 }];
      fx.fake.script = script(await elsewhereReport());
      const r = await goRef(fx);
      expectOutcomes(r, affects, 'unavailable');
      expect(faultsOf(r)).toBe(0);
    },
  );
  it('the canary statuses behind those twins are recorded and are not passed', async () => {
    const failing = await setup();
    await addReference(failing);
    failing.fake.canary = [
      { report: junit('/candidate', [{ ...PUBLIC[0]!, status: 'failed' }, PUBLIC[1]!]) },
    ];
    const failed = await goRef(failing);
    expect(canaryOf(failed)).toMatchObject({ status: 'failed', reason: 'tests_not_passed' });
    const dead = await setup();
    await addReference(dead);
    dead.fake.canary = [{ exit: 125 }];
    // A docker run that never ran php produced no result: the harness is not proven, not the reference unhealthy.
    expect(canaryOf(await goRef(dead))).toMatchObject({
      status: 'unavailable',
      reason: 'no_result',
    });
  });
  it('an oversize report is a candidate fault, and the same report under the cap is read', async () => {
    const big = junit('/candidate', PUBLIC) + ' '.repeat(2000);
    const over = await setup();
    await addReference(over);
    over.fake.script = [{ report: big }];
    const faulted = await goRef(over, { limits: { reportBytes: 1000 } });
    expect(statusOf(faulted, ID_A)).toEqual(['failed']);
    expect(faultsOf(faulted)).toBeGreaterThan(0);
    const under = await setup();
    await addReference(under);
    under.fake.script = [{ report: big }];
    const read = await goRef(under, { limits: { reportBytes: 10_000 } });
    expect(statusOf(read, ID_A)).toEqual(['passed']);
    expect(faultsOf(read)).toBe(0);
  });
  it('a hidden-suite candidate fault is also recorded failed after a passing canary', async () => {
    const fx = await setup();
    await addReference(fx);
    fx.fake.script = [{}, { exit: 255, report: null }];
    const r = await goRef(fx);
    expect(statusOf(r, ID_H)).toEqual(['failed']);
    expect(statusOf(r, ID_A)).toEqual(['passed']);
  });
});

describe('C2b structured port signals', () => {
  const NOT_RUN = [125, 126, 127];
  const verdict = async (script: Behavior[], reference: boolean, signal?: AbortSignal) => {
    const fx = await setup();
    if (reference) await addReference(fx);
    fx.fake.script = script;
    const extra = signal === undefined ? {} : { signal };
    return reference ? goRef(fx, extra) : go(fx, extra);
  };
  it.each(NOT_RUN)(
    'exit %i with started: true is the candidate, failed behind a canary',
    async (exit) => {
      const r = await verdict([{ exit, started: true }], true);
      expect(statusOf(r, ID_A)).toEqual(['failed']);
      expect(faultsOf(r)).toBeGreaterThan(0);
      expect(r.evidence.invocations[0]!.fault).toBe('candidate');
    },
  );
  it.each(NOT_RUN)('exit %i with started: true and no canary stays unavailable', async (exit) => {
    const r = await verdict([{ exit, started: true }], false);
    expect(statusOf(r, ID_A)).toEqual(['unavailable']);
    expect(faultsOf(r)).toBe(0);
  });
  const notStarted: [string, unknown][] = [
    ['absent', undefined],
    ['false', false],
    ["the string 'true'", 'true'],
    ['the number 1', 1],
  ];
  it.each(NOT_RUN.flatMap((exit) => notStarted.map(([n, v]) => [exit, n, v] as const)))(
    'exit %i with started %s stays the harness and unavailable',
    async (exit, _name, started) => {
      const r = await verdict([{ exit, started }], true);
      expect(statusOf(r, ID_A)).toEqual(['unavailable']);
      expect(faultsOf(r)).toBe(0);
      expect(r.evidence.invocations[0]!.fault).toBe('harness');
    },
  );
  it('outputLimited: true with a null exit is the candidate, failed behind a canary', async () => {
    const r = await verdict([{ nullExit: true, outputLimited: true }], true);
    expect(statusOf(r, ID_A)).toEqual(['failed']);
    expect(faultsOf(r)).toBeGreaterThan(0);
    expect(r.evidence.invocations[0]!.fault).toBe('candidate');
  });
  it('outputLimited: true with exit 0 and a passing report is still the candidate', async () => {
    const r = await verdict([{ outputLimited: true }], true);
    expect(statusOf(r, ID_A)).toEqual(['failed']);
    expect(faultsOf(r)).toBeGreaterThan(0);
    expect(r.evidence.invocations[0]!.fault).toBe('candidate');
  });
  it("outputLimited: 'yes' is ignored", async () => {
    const r = await verdict([{ nullExit: true, outputLimited: 'yes' }], true);
    expect(statusOf(r, ID_A)).toEqual(['unavailable']);
    expect(faultsOf(r)).toBe(0);
  });
  it("an aborted run with started: true is still the verifier's", async () => {
    const fx = await setup();
    await addReference(fx);
    const ac = new AbortController();
    fx.fake.script = [{ exit: 125, started: true, onStart: () => ac.abort() }];
    const r = await goRef(fx, { signal: ac.signal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(faultsOf(r)).toBe(0);
  });
  it('a normal exit 0 with started: true is unchanged', async () => {
    const r = await verdict([{ started: true }], true);
    expect(statusOf(r, ID_A)).toEqual(['passed']);
    expect(faultsOf(r)).toBe(0);
  });
});

describe('C2c the production port reads the finished container State', () => {
  const verdict = async (behavior: Behavior) => {
    const fx = await setup();
    await addReference(fx);
    fx.fake.script = [behavior];
    const collect = (async (_cmd: string, args: string[], options: { timeoutMs?: number }) => ({
      ...(await fx.fake.port(args, options)),
      durationMs: 0,
    })) as unknown as NonNullable<Parameters<typeof createDockerPort>[0]>['collect'];
    const r = await goRef(fx, { docker: createDockerPort({ env: {}, collect }) });
    return { fx, r };
  };
  it.each([125, 126, 127])(
    'exit %i of a started container is the candidate, with no start event to read',
    async (exit) => {
      const { fx, r } = await verdict({ exit });
      expect(statusOf(r, ID_A)).toEqual(['failed']);
      expect(r.evidence.invocations[0]!.fault).toBe('candidate');
      expect(fx.fake.table.size).toBe(0);
    },
  );
  it('exit 127 of a container that never started stays the harness', async () => {
    const { fx, r } = await verdict({ exit: 127, neverStarted: true });
    expect(statusOf(r, ID_A)).toEqual(['unavailable']);
    expect(r.evidence.invocations[0]!.fault).toBe('harness');
    expect(fx.fake.table.size).toBe(0);
  });
});

interface HarnessFault {
  name: string;
  script?: (fx: Fixture, ac: AbortController) => Behavior[];
  plan?: unknown;
  /** Absent: the run completes and the faulted suite is unavailable. */
  unavailable?: string;
  canaryPasses?: false;
}
const harnessFaults: HarnessFault[] = [
  { name: 'docker exit 125', script: () => [{ exit: 125 }] },
  { name: 'docker exit 126', script: () => [{ exit: 126 }] },
  { name: 'docker exit 127', script: () => [{ exit: 127 }] },
  {
    name: 'a port that throws',
    script: () => [{ throws: true }],
    unavailable: 'docker_failed',
  },
  { name: 'a port that returns garbage', script: () => [{ garbage: true }] },
  ...(
    [
      ['a directory', async (file: string) => (await rm(file), await mkdir(file))],
      [
        'a symlink',
        async (file: string, elsewhere: string) => (await rm(file), await symlink(elsewhere, file)),
      ],
      ['a FIFO', async (file: string) => (await rm(file), void execFileSync('mkfifo', [file]))],
    ] as const
  ).map(([what, plant]): HarnessFault => ({
    // A bound file's leaf type cannot be changed from inside the container: only the host can.
    name: `a report slot replaced by ${what}`,
    script: () => [
      {
        report: async (file) => {
          const elsewhere = path.join(path.dirname(file), 'elsewhere.xml');
          await writeFile(elsewhere, junit('/candidate', PUBLIC));
          await plant(file, elsewhere);
        },
      },
    ],
  })),
  {
    name: 'a cleanup that cannot be verified',
    script: (fx) => [{ onStart: () => void (fx.fake.failListing = true) }],
    unavailable: 'cleanup_unverified',
  },
  {
    name: 'an abort mid-run',
    script: (_fx, ac) => [{ hang: true, onStart: () => ac.abort() }],
    unavailable: 'aborted',
  },
  {
    name: 'a candidate tree that changed during the run',
    script: (fx) => [
      { mutate: () => writeFile(path.join(fx.mat.candidate, 'planted.php'), '<?php // late\n') },
    ],
    unavailable: 'tree_changed',
  },
  {
    name: 'an invalid plan',
    plan: { schemaVersion: 2 },
    unavailable: 'invalid_plan',
    canaryPasses: false,
  },
];
describe('C3 harness faults stay unavailable whatever the canary says', () => {
  const run = async (fault: HarnessFault) => {
    const fx = await setup();
    await addReference(fx);
    const ac = new AbortController();
    fx.fake.script = fault.script?.(fx, ac) ?? [];
    const r = await goRef(fx, {
      signal: ac.signal,
      ...(fault.plan ? { plan: fault.plan as VerificationPlan } : {}),
    });
    return { fx, r };
  };
  const failedOutcomes = (r: Result) =>
    r.status === 'ok'
      ? [...r.recorded.tests, ...r.recorded.lint, ...r.recorded.commands].filter(
          (o) => o.status === 'failed',
        )
      : [];
  it.each(harnessFaults)('$name is unavailable, never a failed outcome', async (fault) => {
    const { fx, r } = await run(fault);
    if (fault.unavailable !== undefined) {
      expect(r).toMatchObject({ status: 'unavailable', reason: fault.unavailable });
    } else {
      expect(r.status).toBe('ok');
      expect(statusOf(r, ID_A)).toEqual(['unavailable']);
      expect(statusOf(r, ID_B)).toEqual(['unavailable']);
      expect(statusOf(r, ID_H)).toEqual(['passed']);
    }
    expect(failedOutcomes(r)).toEqual([]);
    expect(faultsOf(r)).toBe(0);
    expect(gradeOf(r).status).toBe('unavailable');
    if (fault.plan !== undefined) expect(fx.fake.runs).toBe(0);
    // Last, so the checks above stand on their own: the canary behind the fault really passed.
    if (fault.canaryPasses !== false) expect(canaryOf(r)?.status).toBe('passed');
  });
  it.skipIf(process.getuid?.() === 0)(
    'a junit.xml the verifier cannot read (EACCES) is unavailable, not failed',
    async () => {
      const fx = await setup();
      await addReference(fx);
      fx.fake.script = [
        {
          report: async (file) => {
            await writeFile(file, junit('/candidate', PUBLIC));
            await chmod(file, 0);
          },
        },
      ];
      const r = await goRef(fx);
      expect(r.status).toBe('ok');
      expect(statusOf(r, ID_A)).toEqual(['unavailable']);
      expect(failedOutcomes(r)).toEqual([]);
    },
  );
});

describe('C4 the health canary', () => {
  const maskRun = (args: string[], root: string) =>
    args.map((a, i) =>
      args[i - 1] === '--name' || args[i - 1] === '--cidfile'
        ? '<v>'
        : a.split(root).join('<root>'),
    );

  it('every canary container starts before every candidate container', async () => {
    const fx = await setup();
    await addReference(fx);
    const r = await goRef(fx);
    expect(r.status).toBe('ok');
    expect(fx.fake.lanes).toEqual(['canary', 'canary', 'candidate', 'candidate', 'candidate']);
  });
  it('canary invocation i equals candidate invocation i: image, flags, limits, mounts', async () => {
    const fx = await setup();
    const ref = await addReference(fx);
    await goRef(fx, { limits: { runMs: 4321 } });
    const canary = runsUnder(fx, ref.root).map((c) => maskRun(c, ref.root));
    const candidate = runsUnder(fx, fx.mat.root).map((c) => maskRun(c, fx.mat.root));
    expect(canary).toHaveLength(2);
    expect(candidate.length).toBeGreaterThanOrEqual(2);
    for (const [i, args] of canary.entries()) expect(args).toEqual(candidate[i]);
    expect(fx.fake.runOptions.slice(0, 2)).toEqual(fx.fake.runOptions.slice(2, 4));
    expect(fx.fake.runOptions[0]).toEqual({ timeoutMs: 4321 });
  });
  it('the canary evidence has one passed row per invocation and a verified cleanup', async () => {
    const fx = await setup();
    await addReference(fx);
    const r = await goRef(fx);
    const canary = canaryOf(r);
    expect(canary).toMatchObject({ status: 'passed', cleanup: 'verified', retainScratch: false });
    expect(canary?.invocations).toHaveLength(2);
    expect(canary?.invocations.map((i) => (i as { id: string }).id)).toEqual(['public', 'hidden']);
  });
  it("twin: no reference means no canary and today's three runs", async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(r.status).toBe('ok');
    expect(canaryOf(r)).toBeUndefined();
    expect(fx.fake.runs).toBe(3);
  });

  interface Broken {
    name: string;
    files?: Record<string, string | null>;
    canary?: Behavior[];
    throwAll?: boolean;
    /** What the evidence must say: a run that produced no result is unavailable, a failing reference failed. */
    expected: { status: 'failed' | 'unavailable'; reason: string };
  }
  const NO_RESULT = { status: 'unavailable', reason: 'no_result' } as const;
  const good = junit('/candidate', PUBLIC);
  const broken: Broken[] = [
    {
      name: 'every docker call throws',
      throwAll: true,
      expected: { status: 'unavailable', reason: 'cleanup_unverified' },
    },
    { name: 'docker exit 125 on canary run 0', canary: [{ exit: 125 }], expected: NO_RESULT },
    { name: 'no report', canary: [{ report: null }], expected: NO_RESULT },
    {
      name: 'malformed report',
      canary: [{ report: '<testsuites><testsuite' }],
      expected: NO_RESULT,
    },
    { name: 'timed out', canary: [{ timedOut: true }], expected: NO_RESULT },
    {
      name: 'the reference fails testA',
      canary: [{ report: junit('/candidate', [{ ...PUBLIC[0]!, status: 'failed' }, PUBLIC[1]!]) }],
      expected: { status: 'failed', reason: 'tests_not_passed' },
    },
    {
      name: 'the hidden suite report is missing',
      canary: [{}, { report: null }],
      expected: NO_RESULT,
    },
    {
      name: 'junit.xml planted inside the reference tree, the real report absent',
      files: { 'junit.xml': good, 'build/junit.xml': good },
      canary: [{ report: null }],
      expected: NO_RESULT,
    },
  ];
  const runBroken = async (b: Broken) => {
    const fx = await setup();
    await addReference(fx, b.files);
    fx.fake.canary = b.canary ?? [];
    fx.fake.throwAll = b.throwAll ?? false;
    fx.fake.script = [{ timedOut: true }];
    return { fx, r: await goRef(fx) };
  };
  it.each(broken)('a broken harness ($name) never yields a passed canary', async (b) => {
    const { r } = await runBroken(b);
    expect(canaryOf(r)?.status).not.toBe('passed');
    // A candidate fault behind a canary that did not pass stays unavailable.
    if (!b.throwAll) expect(statusOf(r, ID_A)).toEqual(['unavailable']);
    expect(faultsOf(r)).toBe(0);
    // Last: the canary is recorded with its own status and a fixed reason code.
    expect(canaryOf(r)).toMatchObject(b.expected);
  });

  it('a reference built from another plan is refused before anything runs', async () => {
    const fx = await setup();
    const other = validateVerificationPlan({
      ...fx.plan,
      hidden: { 'hidden/BarTest.php': `${HIDDEN}// not the candidate's plan\n` },
    });
    await addReference(fx, {}, other);
    const r = await goRef(fx);
    expect(r).toMatchObject({ status: 'unavailable', reason: 'reference_mismatch' });
    expect(fx.fake.runs).toBe(0);
    expect(gradeOf(r).status).toBe('unavailable');
  });
  it('a reference that is the candidate scratch itself is refused before anything runs', async () => {
    const fx = await setup();
    const r = await go(fx, { reference: fx.mat });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'reference_mismatch' });
    expect(fx.fake.runs).toBe(0);
  });
  it('twin: a reference built from the same plan runs', async () => {
    const fx = await setup();
    await addReference(fx);
    const r = await goRef(fx);
    expect(r.status).toBe('ok');
    expect(canaryOf(r)?.status).toBe('passed');
  });

  it('a canary whose cleanup cannot be verified is unavailable and starts no candidate container', async () => {
    const fx = await setup();
    await addReference(fx);
    fx.fake.failListing = true;
    const r = await goRef(fx);
    expect(r).toMatchObject({ status: 'unavailable', reason: 'cleanup_unverified' });
    expect(r.evidence.retainScratch).toBe(true);
    expect(runsUnder(fx, fx.mat.root)).toHaveLength(0);
  });
  it('an abort after the canary is unavailable aborted and starts no candidate container', async () => {
    const fx = await setup();
    await addReference(fx);
    const ac = new AbortController();
    fx.fake.onRm = (n) => {
      if (n === 2) ac.abort();
    };
    const r = await goRef(fx, { signal: ac.signal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(runsUnder(fx, fx.mat.root)).toHaveLength(0);
  });
  it('an abort during the canary wins over a candidate lint overflow', async () => {
    const fx = await setup();
    await addReference(fx);
    const ac = new AbortController();
    fx.fake.onRm = (n) => {
      if (n === 2) ac.abort();
    };
    const r = await goRef(fx, { signal: ac.signal, actualFiles: names(3), limits: { lint: 2 } });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(runsUnder(fx, fx.mat.root)).toHaveLength(0);
    expect(r.evidence.canary).toBeDefined();
  });
  it('an already aborted signal without a reference wins over a candidate lint overflow', async () => {
    const fx = await setup();
    const ac = new AbortController();
    ac.abort();
    const r = await go(fx, { signal: ac.signal, actualFiles: names(3), limits: { lint: 2 } });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(fx.fake.runs).toBe(0);
  });
  it('twin: a signal that never aborts changes nothing', async () => {
    const fx = await setup();
    await addReference(fx);
    const r = await goRef(fx, { signal: new AbortController().signal });
    expect(r.status).toBe('ok');
  });
});

describe('C8 verifier evidence document', () => {
  const record = Buffer.from(JSON.stringify(cleanRecorded()));
  const doc = (over: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    recordSha256: sha256(record),
    verdict: 'ok',
    reason: null,
    canary: { status: 'passed', reason: null },
    candidateFaults: 2,
    ...over,
  });
  it('round-trips, hashing the record it belongs to', () => {
    const bytes = buildVerifierEvidence({
      verdict: 'ok',
      canary: { status: 'passed', reason: null },
      candidateFaults: 2,
      record,
    });
    expect(bytes.toString('utf8')).toBe(canonicalJson(doc()));
    expect(parseVerifierEvidence(bytes)).toEqual(doc());
  });
  it('defaults: no canary is absent, no faults is 0, no record is a null hash', () => {
    const bytes = buildVerifierEvidence({
      verdict: 'unavailable',
      reason: 'cleanup_unverified',
      record: null,
    });
    expect(parseVerifierEvidence(bytes)).toEqual(
      doc({
        recordSha256: null,
        verdict: 'unavailable',
        reason: 'cleanup_unverified',
        canary: { status: 'absent', reason: null },
        candidateFaults: 0,
      }),
    );
  });
  it('an invalid verdict carries the tombstone record it describes', () => {
    const bytes = buildVerifierEvidence({ verdict: 'invalid', reason: 'lint_limit', record });
    expect(parseVerifierEvidence(bytes)).toEqual(
      doc({
        verdict: 'invalid',
        reason: 'lint_limit',
        candidateFaults: 0,
        canary: { status: 'absent', reason: null },
      }),
    );
  });
  it('is deterministic: the same input is the same bytes, another record another bytes', () => {
    const input = { verdict: 'ok' as const, record };
    expect(buildVerifierEvidence(input).equals(buildVerifierEvidence(input))).toBe(true);
    expect(
      buildVerifierEvidence(input).equals(
        buildVerifierEvidence({ ...input, record: Buffer.from('{}') }),
      ),
    ).toBe(false);
  });
  it.each([
    ['an unknown key', () => Buffer.from(canonicalJson({ ...doc(), extra: 1 }))],
    ['another schemaVersion', () => Buffer.from(canonicalJson(doc({ schemaVersion: 2 })))],
    ['more than 4 KiB', () => Buffer.from(canonicalJson(doc()) + ' '.repeat(5000))],
    ['non-JSON bytes', () => Buffer.from('not json at all')],
    ['an unknown verdict', () => Buffer.from(canonicalJson(doc({ verdict: 'maybe' })))],
    ['a negative fault count', () => Buffer.from(canonicalJson(doc({ candidateFaults: -1 })))],
    [
      'an unavailable verdict that has a record',
      () => Buffer.from(canonicalJson(doc({ verdict: 'unavailable' }))),
    ],
    [
      'an ok verdict without a record',
      () => Buffer.from(canonicalJson(doc({ recordSha256: null }))),
    ],
    [
      'candidate faults on an invalid verdict',
      () => Buffer.from(canonicalJson(doc({ verdict: 'invalid' }))),
    ],
  ])('parses %s as null', (_name, bytes) => {
    expect(parseVerifierEvidence(bytes())).toBeNull();
  });
  it('the builder refuses a document replay would refuse', () => {
    expect(() => buildVerifierEvidence({ verdict: 'unavailable', record })).toThrow();
    expect(() => buildVerifierEvidence({ verdict: 'ok', record: null })).toThrow();
    expect(() =>
      buildVerifierEvidence({ verdict: 'invalid', candidateFaults: 1, record }),
    ).toThrow();
    expect(() =>
      buildVerifierEvidence({
        verdict: 'ok',
        canary: { status: 'passed', reason: null },
        candidateFaults: 1,
        record,
      }),
    ).not.toThrow();
  });
  it('twin: the same document within the bound parses', () => {
    expect(
      parseVerifierEvidence(Buffer.from(canonicalJson(doc()) + ' '.repeat(100))),
    ).not.toBeNull();
  });
});
