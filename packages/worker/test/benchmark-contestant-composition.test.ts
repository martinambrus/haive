import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { visitCredentials } from '@haive/shared/credential-scan';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { TransportPolicy } from '../src/cli-adapters/transport-policy.js';
import {
  createContestant,
  CONTESTANT_REFUSAL_CODES,
  VERIFICATION_INSPECT_TIMEOUT_MS,
  VERIFIER_UNWIRED_RECORD,
  type ContestantDeps,
  type ContestantProfile,
} from '../src/benchmark/contestant-composition.js';
import { decodeLexicalCorpus, readLexicalSnapshot } from '../src/benchmark/payloads.js';
import { getObject, putObject } from '../src/benchmark/manifest-inputs.js';
import { promptBytes, readPreparation, type FixtureRef } from '../src/benchmark/capture.js';
import { buildMutationManifest, type CandidateTree } from '../src/benchmark/mutation.js';
import { lexicalRepositoryId } from '../src/benchmark/retrieval-restore.js';
import { deliveryHash, type prepareBenchmarkUnit } from '../src/benchmark/prepare-unit.js';
import { RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import type { ObservationRequest } from '../src/benchmark/run.js';
import type { SettledOutcome } from '../src/benchmark/settlement.js';
import { example, provider, replaceReads, tree } from './support/benchmark-capture-example.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import {
  removeVerificationTempDirs,
  vendorWithPlan,
  verificationPack,
  withGradingKey,
} from './support/benchmark-verification-pack.js';
import { loadVerificationSource } from '../src/benchmark/verification-source.js';

type Example = Awaited<ReturnType<typeof example>>;
type Plan = Awaited<ReturnType<typeof prepareBenchmarkUnit>>;

const SPEC = {
  command: 'codex',
  args: ['exec', '--json'],
  cwd: '/host/only/path',
  env: { LANG: 'C' },
  timeoutMs: 1000,
  stdin: undefined,
};
const TRANSPORT = { model: null, effort: null, toolsOff: true } as unknown as TransportPolicy;
const profile = (over: Partial<ContestantProfile> = {}): ContestantProfile => ({
  provider,
  effortLevel: 'high',
  transportPolicy: TRANSPORT,
  cacheTtl: '5m',
  steeringRequested: false,
  ...over,
});
const packOf = (ref: FixtureRef) =>
  ({
    manifest: { packId: ref.packId, inputs: { fixtures: [ref.fixture] } },
    objects: ref.objects,
  }) as unknown as Pack;

function requestFor(ex: Example, over: Record<string, unknown> = {}, runId = randomUUID()) {
  const f = ex.ref.fixture;
  const snapshot = {
    unitId: f.unitId,
    sourcePromptHash: f.sourcePrompt.sha256,
    finalPromptHash: f.finalPrompt.sha256,
    requestedModel: provider.model,
    effort: 'high',
    effortSource: 'step',
    cliVersion: provider.cliVersion,
    ...over,
  };
  return { run: { id: runId, snapshot }, snapshot } as unknown as ObservationRequest;
}

function planFor(ex: Example, over: Record<string, unknown> = {}) {
  const dispatchPlan = {
    mode: 'run',
    invocation: { kind: 'cli', spec: { ...SPEC } },
    effectivePrompt: promptBytes(ex.ref, ex.ref.fixture.finalPrompt),
    effort: { level: 'high', source: 'step' },
    ...over,
  };
  return { sourcePrompt: ex.prompt, dispatchPlan } as unknown as Plan;
}

function build(
  ex: Example,
  over: {
    plan?: Plan;
    profile?: ContestantProfile;
    fail?: Error;
    pack?: Pack;
    verification?: ContestantDeps['verification'];
  } = {},
) {
  const loadPack = vi.fn(async (..._args: unknown[]) => over.pack ?? packOf(ex.ref));
  const prepareUnit = vi.fn(async (..._args: unknown[]) => {
    if (over.fail) throw over.fail;
    return over.plan ?? planFor(ex);
  });
  const inspect = vi.fn(async () => {
    throw new Error('unused');
  });
  const real = createContestant({
    loadPack: loadPack as never,
    contestant: async () => over.profile ?? profile(),
    sourceAnchor: '/anchor',
    prepareUnit: prepareUnit as unknown as typeof prepareBenchmarkUnit,
    inspect: inspect as never,
    ...(over.verification ? { verification: over.verification } : {}),
  });
  // The port hands `finish` the tree `prepare` returned; this stands in for that, per request.
  const trees = new WeakMap<object, CandidateTree | null>();
  const contestant = {
    prepare: async (req: ObservationRequest, c: { repoPath: string; scopeHome: string }) => {
      const prepared = await real.prepare(req, c);
      trees.set(req, prepared.preRunTree ?? null);
      return prepared;
    },
    finish: (
      req: ObservationRequest,
      c: { outcome: SettledOutcome | null; repoPath: string; preRunTree?: CandidateTree | null },
    ) => real.finish(req, { preRunTree: trees.get(req) ?? null, ...c }),
  };
  return { contestant, real, prepareUnit, inspect, loadPack };
}

async function refusal(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a refusal');
}

let triage: Example;
let implement: Example;
beforeAll(async () => {
  triage = await example('00-triage');
  implement = await example('07-phase-2-implement');
});
afterAll(removeTempDirs);
afterEach(removeVerificationTempDirs);

const ctxFor = (repoPath: string) => ({ repoPath, scopeHome: '/scope-home' });

describe('prepare mapping (P1)', () => {
  it('maps a stubbed plan field by field and strips the host cwd', async () => {
    const { contestant, prepareUnit, inspect } = build(triage);
    const req = requestFor(triage);
    const prepared = await contestant.prepare(req, ctxFor('/repo'));
    const { cwd: _cwd, stdin: _stdin, ...rest } = SPEC;
    expect(prepared.spec).toEqual(rest);
    expect('cwd' in prepared.spec).toBe(false);
    expect(prepared.prompts.source).toEqual(Buffer.from(triage.prompt));
    expect(prepared.prompts.final).toEqual(
      Buffer.from(promptBytes(triage.ref, triage.ref.fixture.finalPrompt)),
    );
    expect(prepared.effortDecision).toEqual({ level: 'high', source: 'step' });
    expect(prepared.provider).toEqual({
      name: provider.name,
      authMode: provider.authMode,
      cacheTtl: '5m',
      modelKey: provider.model,
    });
    expect(prepared).not.toHaveProperty('observedCliVersion');
    expect(prepareUnit).toHaveBeenCalledTimes(1);
    expect(prepareUnit.mock.calls[0]).toEqual([
      { packId: triage.ref.packId, fixture: triage.ref.fixture, objects: triage.ref.objects },
      {
        repositoryAnchor: '/repo',
        sourceAnchor: '/anchor',
        provider,
        effortLevel: 'high',
        steeringRequested: false,
        transportPolicy: TRANSPORT,
        inspect,
      },
    ]);
  });

  it('delivery is the canonical bytes of the spec without cwd', async () => {
    const plan = planFor(triage);
    const { contestant } = build(triage, { plan });
    const prepared = await contestant.prepare(requestFor(triage), ctxFor('/repo'));
    const delivery = prepared.delivery!;
    expect(sha256(delivery)).toBe(deliveryHash(plan.dispatchPlan));
    expect(delivery.toString('utf8')).not.toContain('/host/only/path');
    expect(delivery.toString('utf8')).not.toContain('cwd');
  });

  it.each([
    ['a key', randomBytes(24).toString('hex')],
    ['the fixed word an Ollama run gets', 'ollama'],
  ])('stores the delivery without the login value: %s', async (_name, value) => {
    const env = {
      ANTHROPIC_API_KEY: value,
      ANTHROPIC_AUTH_TOKEN: value,
      ANTHROPIC_MODEL: 'm:cloud',
    };
    const spec = { ...SPEC, env };
    const plan = planFor(triage, { invocation: { kind: 'cli', spec } });
    const { contestant } = build(triage, { plan });
    const prepared = await contestant.prepare(requestFor(triage), ctxFor('/repo'));
    const stored = prepared.delivery!.toString('utf8');
    const hits: string[] = [];
    visitCredentials(stored, (_line, kind) => hits.push(kind));
    expect(hits).toEqual([]);
    expect(JSON.parse(stored).env).toEqual({
      ANTHROPIC_API_KEY: '<redacted>',
      ANTHROPIC_AUTH_TOKEN: '<redacted>',
      ANTHROPIC_MODEL: 'm:cloud',
    });
    // The CLI itself still gets the value.
    expect(prepared.spec.env).toEqual(env);
  });

  it('refuses a plan that is not a cli invocation', async () => {
    const plan = planFor(triage, { invocation: { kind: 'mcp', spec: {} } });
    const { contestant } = build(triage, { plan });
    const e = await refusal(contestant.prepare(requestFor(triage), ctxFor('/repo')));
    expect(e.message).toBe('plan_not_cli');
  });
});

describe('prepare refusals (P2)', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['source prompt hash', { sourcePromptHash: sha256('other') }, 'source_prompt_mismatch'],
    ['final prompt hash', { finalPromptHash: sha256('other') }, 'final_prompt_mismatch'],
    ['requested model', { requestedModel: 'another-model' }, 'model_mismatch'],
    ['cli version', { cliVersion: '9.9.9' }, 'cli_version_mismatch'],
    ['effort level', { effort: 'low' }, 'effort_mismatch'],
    ['effort source', { effortSource: 'provider' }, 'effort_mismatch'],
  ];
  it.each(cases)('refuses a %s mismatch with its own code', async (_name, over, code) => {
    // the implementation unit's final prompt differs from its source prompt, so each hash is checked on its own
    expect(implement.ref.fixture.sourcePrompt.sha256).not.toBe(
      implement.ref.fixture.finalPrompt.sha256,
    );
    const { contestant } = build(implement);
    const e = await refusal(contestant.prepare(requestFor(implement, over), ctxFor('/repo')));
    expect(e.message).toBe(code);
    expect(e.message).not.toContain(implement.prompt.slice(0, 20));
    expect(CONTESTANT_REFUSAL_CODES).toContain(code);
  });

  it('the codes of the five mismatches are distinct and closed', () => {
    expect(new Set(CONTESTANT_REFUSAL_CODES).size).toBe(CONTESTANT_REFUSAL_CODES.length);
  });

  it('spells no effort as none on the snapshot and null on the decision', async () => {
    const plan = planFor(triage, { effort: null });
    const { contestant } = build(triage, { plan });
    const none = requestFor(triage, { effort: 'none', effortSource: 'none' });
    const prepared = await contestant.prepare(none, ctxFor('/repo'));
    expect(prepared.effortDecision).toBeNull();
    const e = await refusal(contestant.prepare(requestFor(triage), ctxFor('/repo')));
    expect(e.message).toBe('effort_mismatch');
  });

  it('refuses a missing fixture', async () => {
    const { contestant } = build(triage);
    const e = await refusal(
      contestant.prepare(requestFor(triage, { unitId: 'no-such-unit' }), ctxFor('/repo')),
    );
    expect(e.message).toBe('fixture_missing');
  });

  it('maps a throwing prepareUnit to prepare_unit_failed without its message', async () => {
    const secretText = `boom-${randomUUID()} ${triage.prompt.slice(0, 12)}`;
    const { contestant } = build(triage, { fail: new Error(secretText) });
    const e = await refusal(contestant.prepare(requestFor(triage), ctxFor('/repo')));
    expect(e.message).toBe('prepare_unit_failed');
    expect(String(e.stack)).not.toContain(secretText);
    expect(JSON.stringify(e)).not.toContain(secretText);
    expect(e.cause).toBeUndefined();
  });
});

describe('retrieval material (P3)', () => {
  it('on: carries all six fields from the frozen preparation', async () => {
    const ex = await example('00-triage');
    const ragMode = 'internal' as const;
    replaceReads(ex.ref, {
      ...ex.reads,
      runtime: { ...ex.reads.runtime, ragMode },
    });
    const { contestant } = build(ex);
    const prepared = await contestant.prepare(requestFor(ex), ctxFor('/repo'));
    const reads = readPreparation(ex.ref).readSet;
    const m = prepared.retrieval!;
    expect(Object.keys(m).sort()).toEqual(
      ['corpus', 'lspAvailable', 'repositoryId', 'settings', 'snapshot', 'treeBefore'].sort(),
    );
    expect(m.corpus).toEqual(
      decodeLexicalCorpus(getObject(ex.ref.objects, reads.retrieval.corpus)),
    );
    expect(m.settings).toEqual(m.corpus.settings);
    expect(m.snapshot).toEqual(
      readLexicalSnapshot(ex.ref.fixture.retrievalSnapshot, ex.ref.objects),
    );
    expect(m).not.toHaveProperty('snapshotId');
    // The id in the read set still names the restore row; it is no longer a lookup key.
    expect(reads.retrieval.settings.snapshotId).toBe('unit');
    expect(m.repositoryId).toBe(lexicalRepositoryId('unit'));
    expect(m.treeBefore).toEqual(tree);
    expect(m.lspAvailable).toBe(false);
  });

  it("reads the unit's own snapshot, not the first fixture of a multi-fixture pack", async () => {
    const ex = await example('00-triage');
    replaceReads(ex.ref, {
      ...ex.reads,
      runtime: { ...ex.reads.runtime, ragMode: 'internal' as const },
    });
    const own = readLexicalSnapshot(ex.ref.fixture.retrievalSnapshot, ex.ref.objects);
    const decoyRef = putObject(ex.ref.objects, { ...own, role: 'review' });
    const decoyFixture = { ...ex.ref.fixture, unitId: 'decoy-unit', retrievalSnapshot: decoyRef };
    const pack = {
      manifest: { packId: ex.ref.packId, inputs: { fixtures: [decoyFixture, ex.ref.fixture] } },
      objects: ex.ref.objects,
    } as unknown as Pack;
    const { contestant } = build(ex, { pack });
    const prepared = await contestant.prepare(requestFor(ex), ctxFor('/repo'));
    expect(prepared.retrieval!.snapshot).toEqual(own);
    expect(prepared.retrieval!.snapshot.role).not.toBe('review');
  });

  it('on by default for a preparation without a rag mode', async () => {
    const { contestant } = build(triage);
    const prepared = await contestant.prepare(requestFor(triage), ctxFor('/repo'));
    expect(prepared.retrieval).not.toBeNull();
    expect(prepared.retrieval).toBeDefined();
  });

  it('off: null', async () => {
    const ex = await example('00-triage');
    replaceReads(ex.ref, { ...ex.reads, runtime: { ...ex.reads.runtime, ragMode: 'none' } });
    const { contestant } = build(ex);
    const prepared = await contestant.prepare(requestFor(ex), ctxFor('/repo'));
    expect(prepared.retrieval).toBeNull();
  });

  it('off: null without reading the snapshot', async () => {
    const ex = await example('00-triage');
    replaceReads(ex.ref, { ...ex.reads, runtime: { ...ex.reads.runtime, ragMode: 'none' } });
    delete ex.ref.fixture.retrievalSnapshot;
    const { contestant } = build(ex);
    const prepared = await contestant.prepare(requestFor(ex), ctxFor('/repo'));
    expect(prepared.retrieval).toBeNull();
  });

  it.each([
    [
      'missing ref',
      (ex: Example) => {
        delete ex.ref.fixture.retrievalSnapshot;
      },
    ],
    [
      'absent object',
      (ex: Example) => {
        ex.ref.objects.delete(ex.ref.fixture.retrievalSnapshot!.sha256);
      },
    ],
    [
      'wrong-shape object',
      (ex: Example) => {
        ex.ref.fixture.retrievalSnapshot = putObject(ex.ref.objects, { not: 'a snapshot' });
      },
    ],
  ])('on: refuses %s with retrieval_material_invalid', async (_name, corrupt) => {
    const ex = await example('00-triage');
    corrupt(ex);
    const { contestant, prepareUnit } = build(ex);
    const e = await refusal(contestant.prepare(requestFor(ex), ctxFor('/repo')));
    expect(e.message).toBe('retrieval_material_invalid');
    expect(prepareUnit).toHaveBeenCalled();
  });
});

function writeTree(root: string) {
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'a.txt'), 'alpha\n');
  writeFileSync(path.join(root, 'b.txt'), 'bravo\n');
}

describe('base capture (P4)', () => {
  it('captures only for an isolated-once fixture', async () => {
    const missing = path.join(tempDir(), 'not-there');
    const a = build(triage);
    // a unit with applyMode none never walks the tree, and finishes without a base
    const req = requestFor(triage);
    await a.contestant.prepare(req, ctxFor(missing));
    await expect(a.contestant.finish(req, { outcome: null, repoPath: missing })).resolves.toEqual(
      {},
    );
    // an isolated-once unit walks the tree in prepare, so an unreadable one fails there
    const b = build(implement);
    await expect(b.contestant.prepare(requestFor(implement), ctxFor(missing))).rejects.toThrow();
  });

  it('a second prepare for the same run replaces the base', async () => {
    const root = tempDir();
    writeTree(root);
    const { contestant } = build(implement);
    const req = requestFor(implement, {}, randomUUID());
    await contestant.prepare(req, ctxFor(root));
    writeFileSync(path.join(root, 'c.txt'), 'charlie\n');
    await contestant.prepare(req, ctxFor(root));
    const done = await contestant.finish(req, { outcome: null, repoPath: root });
    expect(done.candidate!.base.files.map((f) => f.path)).toContain('c.txt');
    expect(done.candidate!.base.hash).toBe(done.candidate!.result.hash);
  });

  it('F3: the pre-run tree travels on the prepared value, so no instance retains it', async () => {
    const root = tempDir();
    writeTree(root);
    const first = build(implement);
    const req = requestFor(implement, {}, randomUUID());
    const prepared = await first.real.prepare(req, ctxFor(root));
    expect(prepared.preRunTree!.files.map((f) => f.path)).toContain('src/a.txt');
    writeFileSync(path.join(root, 'c.txt'), 'charlie\n');
    // A contestant that never prepared this run finishes it from the carried tree alone.
    const other = build(implement);
    const done = await other.real.finish(req, {
      outcome: null,
      repoPath: root,
      preRunTree: prepared.preRunTree!,
    });
    expect(done.candidate!.base).toBe(prepared.preRunTree);
    expect(done.candidate!.result.files.map((f) => f.path)).toContain('c.txt');
    const triaged = await build(triage).real.prepare(requestFor(triage), ctxFor(root));
    expect(triaged.preRunTree).toBeNull();
  });
});

const outcomeOf = (rawOutput: unknown) => ({ rawOutput }) as unknown as SettledOutcome;

describe('answer (F1)', () => {
  it('is the raw output bytes', async () => {
    const { contestant } = build(triage);
    const req = requestFor(triage);
    await contestant.prepare(req, ctxFor('/repo'));
    const done = await contestant.finish(req, {
      outcome: outcomeOf('héllo answer'),
      repoPath: '/repo',
    });
    expect(done.answer).toEqual(Buffer.from('héllo answer', 'utf8'));
  });

  it.each([null, outcomeOf(''), outcomeOf(null), outcomeOf(undefined), outcomeOf(5)])(
    'has no answer key for %j',
    async (outcome) => {
      const { contestant } = build(triage);
      const req = requestFor(triage);
      await contestant.prepare(req, ctxFor('/repo'));
      const done = await contestant.finish(req, { outcome, repoPath: '/repo' });
      expect('answer' in done).toBe(false);
    },
  );
});

describe('implementation unit finish (F2)', () => {
  it('builds the candidate and the incomplete verifier pair on a real tree', async () => {
    const root = tempDir();
    writeTree(root);
    const { contestant } = build(implement);
    const req = requestFor(implement, {}, randomUUID());
    await contestant.prepare(req, ctxFor(root));
    writeFileSync(path.join(root, 'c.txt'), 'charlie\n');
    writeFileSync(path.join(root, 'b.txt'), 'bravo changed\n');
    const done = await contestant.finish(req, { outcome: outcomeOf('ok'), repoPath: root });
    const { base, result, blobs } = done.candidate!;
    expect(base.hash).not.toBe(result.hash);
    expect([...blobs.keys()].sort()).toEqual(
      [sha256('bravo changed\n'), sha256('charlie\n')].sort(),
    );
    for (const [hash, bytes] of blobs) expect(sha256(bytes)).toBe(hash);
    expect(blobs.get(sha256('charlie\n'))).toEqual(Buffer.from('charlie\n'));
    const manifest = buildMutationManifest(base, result);
    expect(manifest.entries.map((e) => e.path).sort()).toEqual(['b.txt', 'c.txt']);
    expect(done.verifier).toEqual(Buffer.from(VERIFIER_UNWIRED_RECORD));
    expect(done.incomplete).toEqual([RUN_MEMBER.verifier]);
    expect('postApplyHash' in done).toBe(false);
    expect('apply' in done).toBe(false);
  });

  it('pins the unwired verifier record bytes', () => {
    expect(VERIFIER_UNWIRED_RECORD).toBe('{"reason":"verifier_unwired","status":"incomplete"}');
    expect(VERIFIER_UNWIRED_RECORD).toBe(
      canonicalJson({ status: 'incomplete', reason: 'verifier_unwired' }),
    );
  });
});

describe('non-implementation unit finish (F3)', () => {
  it('returns neither candidate nor verifier', async () => {
    const { contestant } = build(triage);
    const req = requestFor(triage);
    await contestant.prepare(req, ctxFor('/repo'));
    const done = await contestant.finish(req, {
      outcome: outcomeOf('x'),
      repoPath: '/repo',
    });
    for (const key of ['candidate', 'verifier', 'incomplete', 'postApplyHash', 'apply'])
      expect(key in done).toBe(false);
  });
});

describe('replay expectation (F4)', () => {
  // bundleMembers in run.ts is not exported, so this asserts on the evidence shape it reads:
  // a verifier member present and named in `incomplete` is published `complete: false`
  // (`whole(name) = !ev.incomplete?.includes(name)`).
  it('the finish result of an impl unit publishes the verifier member incomplete', async () => {
    const root = tempDir();
    writeTree(root);
    const { contestant } = build(implement);
    const req = requestFor(implement, {}, randomUUID());
    await contestant.prepare(req, ctxFor(root));
    const done = await contestant.finish(req, { outcome: outcomeOf('ok'), repoPath: root });
    const evidence = { verifier: done.verifier ?? null, incomplete: done.incomplete };
    expect(evidence.verifier).not.toBeNull();
    expect(evidence.incomplete?.includes(RUN_MEMBER.verifier)).toBe(true);
    expect(evidence.incomplete).toEqual([RUN_MEMBER.verifier]);
  });
});

describe('finish reads only its own state (F5, F6, F7)', () => {
  it('F5: finish never loads the pack again, whatever that load would do', async () => {
    for (const ex of [triage, implement]) {
      const root = tempDir();
      writeTree(root);
      const { contestant, loadPack } = build(ex);
      const req = requestFor(ex, {}, randomUUID());
      await contestant.prepare(req, ctxFor(root));
      expect(loadPack).toHaveBeenCalledTimes(1);
      loadPack.mockImplementation(async () => {
        throw new Error('pack unreadable');
      });
      const done = await contestant.finish(req, { outcome: outcomeOf('ok'), repoPath: root });
      expect(loadPack).toHaveBeenCalledTimes(1);
      expect(done.answer).toEqual(Buffer.from('ok'));
    }
  });

  it('F6: blobs are exactly the added, modified and mode-only files', async () => {
    const root = tempDir();
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'same.txt'), `same-${randomUUID()}\n`);
    writeFileSync(path.join(root, 'edit.txt'), `before-${randomUUID()}\n`);
    writeFileSync(path.join(root, 'tool.sh'), `tool-${randomUUID()}\n`);
    const { contestant } = build(implement);
    const req = requestFor(implement, {}, randomUUID());
    await contestant.prepare(req, ctxFor(root));
    const added = Buffer.from(`added-${randomUUID()}\n`);
    const edited = Buffer.from(`after-${randomUUID()}\n`);
    writeFileSync(path.join(root, 'new.txt'), added);
    writeFileSync(path.join(root, 'edit.txt'), edited);
    chmodSync(path.join(root, 'tool.sh'), 0o755);
    const done = await contestant.finish(req, { outcome: null, repoPath: root });
    const { base, result, blobs } = done.candidate!;
    const sha = (name: string) => result.files.find((f) => f.path === name)!.sha256;
    expect([...blobs.keys()].sort()).toEqual(
      [sha('new.txt'), sha('edit.txt'), sha('tool.sh')].sort(),
    );
    expect(blobs.has(sha('same.txt'))).toBe(false);
    expect(blobs.get(sha('new.txt'))).toEqual(added);
    expect(blobs.get(sha('edit.txt'))).toEqual(edited);
    const manifest = buildMutationManifest(base, result);
    expect(manifest.entries.map((e) => e.path).sort()).toEqual(['edit.txt', 'new.txt', 'tool.sh']);
    for (const e of manifest.entries)
      if (e.kind === 'file' && (e.op === 'add' || e.op === 'modify'))
        expect(blobs.has(e.after.sha256)).toBe(true);
  });
});

describe('verification pre-spend checks (R2)', () => {
  type Reply = Awaited<ReturnType<NonNullable<ContestantDeps['verification']>['docker']>>;
  const reply = (over: Partial<Reply> = {}): Reply => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    ...over,
  });
  type Opts = Parameters<typeof verificationPack>[1];
  async function wired(
    packOpts: Partial<Opts> = {},
    docker?: (image: string, args: string[]) => Promise<Reply>,
    mutateVendor?: (dir: string) => void,
    keyed: (pack: Pack) => Pack = (pack) => pack,
  ) {
    const { vendorDir, plan } = await vendorWithPlan();
    mutateVendor?.(vendorDir);
    const pack = keyed(verificationPack(packOf(implement.ref), { plan, ...packOpts }));
    const fake = vi.fn(async (args: string[], _opts?: unknown) =>
      docker ? docker(plan.image, args) : reply({ stdout: `${plan.image}\n` }),
    );
    const b = build(implement, { pack, verification: { vendorDir, docker: fake as never } });
    return { ...b, plan, pack, vendorDir, fake };
  }
  const repo = () => {
    const root = tempDir();
    writeTree(root);
    return root;
  };
  const code = async (w: Awaited<ReturnType<typeof wired>>) =>
    (await refusal(w.contestant.prepare(requestFor(implement), ctxFor(repo())))).message;

  afterEach(() => vi.useRealTimers());

  it('pins the volatile inspect timeout and the new codes', () => {
    expect(VERIFICATION_INSPECT_TIMEOUT_MS).toBe(30_000);
    for (const c of [
      'verification_missing',
      'verification_invalid',
      'verification_image_mismatch',
      'verification_hidden_mismatch',
      'verification_overlay_conflict',
      'verification_runtime_vendor_mismatch',
      'verification_image_absent',
      'verification_vendor_mismatch',
    ])
      expect(CONTESTANT_REFUSAL_CODES).toContain(c);
    expect(CONTESTANT_REFUSAL_CODES).toHaveLength(18);
  });

  it.each([
    ['a missing section', { section: 'drop' as const }, 'verification_missing'],
    [
      'an invalid plan',
      { section: { replace: { plan: { nope: 1 }, reference: null } } },
      'verification_invalid',
    ],
    [
      'a runtime image mismatch',
      { runtimeImage: `sha256:${sha256('other')}` },
      'verification_image_mismatch',
    ],
    ['a hidden mismatch', { flipHiddenByte: true }, 'verification_hidden_mismatch'],
    [
      'a dropped reference overlay',
      { reference: { overlay: { 'vendor/ignored.php': 'synthetic' } } },
      'verification_overlay_conflict',
    ],
  ])('%s refuses with its code and never calls docker', async (_n, packOpts, expected) => {
    const w = await wired(packOpts);
    expect(await code(w)).toBe(expected);
    expect(w.fake).not.toHaveBeenCalled();
  });

  it('a captured runtime vendor mismatch has its own code before Docker access', async () => {
    const w = await wired();
    const runtime = getObject(w.pack.objects, w.pack.manifest.inputs.runtime) as Record<
      string,
      unknown
    >;
    w.pack.manifest.inputs.runtime = putObject(w.pack.objects, {
      ...runtime,
      vendorSha256: sha256('different-vendor'),
    });
    expect(await code(w)).toBe('verification_runtime_vendor_mismatch');
    expect(w.fake).not.toHaveBeenCalled();
  });

  it.each([
    ['another id', (_i: string) => Promise.resolve(reply({ stdout: `sha256:${sha256('x')}\n` }))],
    ['exit 1', (_i: string) => Promise.resolve(reply({ exitCode: 1 }))],
    [
      'a timed out inspect',
      (i: string) => Promise.resolve(reply({ stdout: `${i}\n`, timedOut: true })),
    ],
    ['a rejection', (_i: string) => Promise.reject(new Error('daemon down'))],
  ])('an inspect answering %s is verification_image_absent', async (_n, answer) => {
    const w = await wired({}, (i) => answer(i));
    expect(await code(w)).toBe('verification_image_absent');
  });

  it('an inspect that never settles is absent once the pinned timeout passes', async () => {
    vi.useFakeTimers();
    let called!: () => void;
    const seen = new Promise<void>((r) => (called = r));
    const w = await wired({}, () => {
      called();
      return new Promise<Reply>(() => {});
    });
    const result = refusal(w.contestant.prepare(requestFor(implement), ctxFor(repo())));
    await seen;
    await vi.advanceTimersByTimeAsync(VERIFICATION_INSPECT_TIMEOUT_MS);
    expect((await result).message).toBe('verification_image_absent');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a vendor tree with another hash is verification_vendor_mismatch', async () => {
    const w = await wired({}, undefined, (dir) => writeFileSync(path.join(dir, 'extra.php'), 'x'));
    expect(await code(w)).toBe('verification_vendor_mismatch');
  });

  it('a vendor tree with a symlink is verification_vendor_mismatch', async () => {
    const w = await wired({}, undefined, (dir) => symlinkSync('/etc', path.join(dir, 'link')));
    expect(await code(w)).toBe('verification_vendor_mismatch');
  });

  it('a missing vendor dir is verification_vendor_mismatch', async () => {
    const w = await wired({}, undefined, (dir) => {
      rmSync(dir, { recursive: true, force: true });
    });
    expect(await code(w)).toBe('verification_vendor_mismatch');
  });

  it('a valid run carries image, hash and the loaded pack; docker saw exactly one inspect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = await wired({}, undefined, undefined, (pack) => withGradingKey(pack));
    const prepared = await w.contestant.prepare(requestFor(implement), ctxFor(repo()));
    expect(vi.getTimerCount()).toBe(0);
    const source = loadVerificationSource(w.pack);
    expect(prepared.verification).toMatchObject({
      image: w.plan.image,
      verifierHash: source.verifierHash,
      unitId: implement.ref.fixture.unitId,
    });
    expect((prepared.verification as unknown as { pack: Pack }).pack).toBe(w.pack);
    expect(w.loadPack).toHaveBeenCalledTimes(1);
    expect(w.fake.mock.calls).toEqual([
      [
        ['image', 'inspect', '--format', '{{.Id}}', w.plan.image],
        { timeoutMs: VERIFICATION_INSPECT_TIMEOUT_MS },
      ],
    ]);
  });

  it('carries the lint extensions of the unit of the grading key', async () => {
    const w = await wired({}, undefined, undefined, (pack) =>
      withGradingKey(pack, ['.php', '.inc']),
    );
    const prepared = await w.contestant.prepare(requestFor(implement), ctxFor(repo()));
    expect(prepared.verification).toMatchObject({ lintExtensions: ['.php', '.inc'] });
  });

  it('a grading key that cannot be read refuses verification_invalid', async () => {
    const w = await wired();
    expect(await code(w)).toBe('verification_invalid');
  });

  it('unwired: no verification key', async () => {
    const { contestant } = build(implement);
    const prepared = await contestant.prepare(requestFor(implement), ctxFor(repo()));
    expect('verification' in prepared).toBe(false);
  });

  it('a unit that does not edit the repository: no key and docker is never called', async () => {
    const { vendorDir, plan } = await vendorWithPlan();
    const pack = verificationPack(packOf(triage.ref), { plan });
    const fake = vi.fn(async () => reply({ stdout: `${plan.image}\n` }));
    const { contestant } = build(triage, {
      pack,
      verification: { vendorDir, docker: fake as never },
    });
    const prepared = await contestant.prepare(requestFor(triage), ctxFor('/repo'));
    expect('verification' in prepared).toBe(false);
    expect(fake).not.toHaveBeenCalled();
  });
});

it.each([undefined, 7, null])(
  'refuses a legacy preparation with snapshotId %s',
  async (snapshotId) => {
    const ex = await example('00-triage');
    replaceReads(ex.ref, {
      ...ex.reads,
      retrieval: {
        ...ex.reads.retrieval,
        settings: snapshotId === undefined ? {} : { snapshotId },
      },
      runtime: { ...ex.reads.runtime, ragMode: 'internal' },
    });
    expect(readPreparation(ex.ref).schemaVersion).toBeUndefined();
    const { contestant, prepareUnit } = build(ex);
    const e = await refusal(contestant.prepare(requestFor(ex), ctxFor('/repo')));
    expect(prepareUnit).toHaveBeenCalledOnce();
    expect(e.message).toBe('retrieval_material_invalid');
  },
);
