// Gate-signal modes (off / observe / enforce) at gate 2, against real Postgres. Only the outer
// world is mocked: the tree fingerprint, the mode configuration, git attention and the browsers.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import { configService, type FormSchema } from '@haive/shared';
import { advanceStep, buildStepContext } from '../src/step-engine/step-runner.js';
import { ReopenStepFormError, type StepDefinition } from '../src/step-engine/step-definition.js';
import { gate2VerifyApprovalStep } from '../src/step-engine/steps/workflow/09-gate-2-verify-approval.js';
import { recordGateObserved } from '../src/step-engine/steps/workflow/_gate-signals.js';
import {
  loadVerificationStamp,
  persistVerificationStamp,
} from '../src/step-engine/steps/workflow/_commit-verification.js';
import {
  formatVerificationTrailer,
  parseVerificationStamp,
} from '../src/step-engine/verification-trailer.js';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  fingerprint: 'tree-A' as string | null,
  modes: {} as Record<string, string | undefined>,
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/step-engine/steps/workflow/_gate-house-rules.js', async (original) => ({
  ...(await original<object>()),
  taskChangeFingerprint: async () => h.fingerprint,
}));
vi.mock('../src/step-engine/steps/workflow/_gate-attention.js', async (original) => ({
  ...(await original<object>()),
  loadGateAttention: async () => undefined,
}));
vi.mock('../src/sandbox/ddev-runner.js', async (original) => ({
  ...(await original<object>()),
  stopBrowserDesktop: async () => undefined,
}));
vi.mock('../src/sandbox/app-runner.js', async (original) => ({
  ...(await original<object>()),
  stopBrowserDesktop: async () => undefined,
}));

const url = process.env.GATE_MODES_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/gate_modes_test'))
  throw new Error('Use a dedicated gate_modes_test database');

const GATE2 = '09-gate-2-verify-approval';
const CHECK = '08c2-code-audit';
const TAMPER_KEY = 'config:workflow:gateCheckTamperMode';
const STALE_KEY = 'config:workflow:gateStaleCheckMode';
const TAMPER_FILE = 'tests/a.test.ts';
const OBSERVED = 'verification.gate_observed';

type Mode = 'off' | 'observe' | 'enforce';
type Signal = 'none' | 'tamper' | 'stale' | 'both';
type Values = Record<string, unknown>;
interface Seed {
  signal?: Signal;
  /** The check's own tree, when it differs from the current one for another reason. */
  checkTree?: string | null;
  preWorkTree?: string;
  emptyTamper?: boolean;
  task?: Record<string, unknown>;
}

let db: Database;
let userId = '';
let workspace = '';
const userKey = 'gate-modes-test-user';

function setModes(tamper: Mode, stale: Mode = tamper) {
  h.modes = { [TAMPER_KEY]: tamper, [STALE_KEY]: stale };
}

async function seed(opts: Seed = {}): Promise<string> {
  const signal = opts.signal ?? 'none';
  const [task] = await db
    .insert(schema.tasks)
    .values({
      userId,
      type: 'workflow',
      title: 'gate modes',
      status: 'running',
      currentStepId: GATE2,
      currentRound: 0,
      ...opts.task,
    })
    .returning();
  const taskId = task!.id;
  const [check] = await db
    .insert(schema.taskSteps)
    .values({
      taskId,
      stepId: CHECK,
      stepIndex: 1,
      round: 0,
      title: 'Code audit',
      status: 'done',
      output: {},
      endedAt: new Date(Date.now() - 60_000),
    })
    .returning();
  const readAt = new Date(Date.now() - 90_000).toISOString();
  const stale = signal === 'stale' || signal === 'both';
  await db.insert(schema.taskEvents).values({
    taskId,
    taskStepId: check!.id,
    eventType: 'verification.tree',
    payload: {
      version: 1,
      phase: 'completed',
      stepId: CHECK,
      round: 0,
      rerunGeneration: 0,
      iteration: 0,
      changeFingerprint:
        opts.checkTree !== undefined ? opts.checkTree : stale ? 'tree-OLD' : 'tree-A',
      readAt,
      ...(opts.preWorkTree ? { preWork: { changeFingerprint: opts.preWorkTree, readAt } } : {}),
    },
  });
  if (signal === 'tamper' || signal === 'both' || opts.emptyTamper) {
    await db.insert(schema.taskEvents).values({
      taskId,
      eventType: 'verification.check_tamper',
      payload: {
        version: 1,
        records: [
          {
            invocationId: 'inv-1',
            stepId: '07-phase-2-implement',
            round: 0,
            pass: 0,
            state: 'scanned',
            flags: opts.emptyTamper
              ? []
              : [
                  {
                    file: TAMPER_FILE,
                    line: 3,
                    class: 'skip-focus',
                    api: 'test/it/describe.skip|only|todo',
                  },
                ],
            omitted: 0,
          },
        ],
        omittedPasses: 0,
        omittedFlags: 0,
      },
    });
  }
  return taskId;
}

const gateRow = async (taskId: string) =>
  (await db.query.taskSteps.findFirst({
    where: and(eq(schema.taskSteps.taskId, taskId), eq(schema.taskSteps.stepId, GATE2)),
  }))!;
const events = async (taskId: string, type?: string) =>
  db
    .select()
    .from(schema.taskEvents)
    .where(
      type
        ? and(eq(schema.taskEvents.taskId, taskId), eq(schema.taskEvents.eventType, type))
        : eq(schema.taskEvents.taskId, taskId),
    )
    .orderBy(asc(schema.taskEvents.createdAt));
const decisions = async (taskId: string) =>
  (await events(taskId, 'verification.tree')).filter(
    (e) => (e.payload as { phase?: string }).phase === 'decision',
  );

const params = (
  taskId: string,
  stepDef: StepDefinition = gate2VerifyApprovalStep as unknown as StepDefinition,
  formValues?: Values,
) => ({
  db,
  taskId,
  userId,
  repoPath: workspace,
  workspacePath: workspace,
  cliProviderId: null,
  stepDef,
  ...(formValues ? { formValues: formValues as never } : {}),
});

const advance = (taskId: string, stepDef?: StepDefinition) => advanceStep(params(taskId, stepDef));

/** Park the gate, then answer it the way the submit route does. */
async function park(taskId: string): Promise<FormSchema> {
  const result = await advance(taskId);
  if (result.status !== 'waiting_form')
    throw new Error(`expected a parked form, got ${JSON.stringify(result, null, 1)}`);
  return result.formSchema;
}
async function submit(taskId: string, values: Values) {
  const row = await gateRow(taskId);
  await db
    .update(schema.taskSteps)
    .set({ formValues: values as never, waitingStartedAt: null })
    .where(eq(schema.taskSteps.id, row.id));
  return advanceStep(params(taskId, undefined, values));
}

const field = (form: FormSchema, id: string) =>
  form.fields.find((f) => f.id === id) as
    { id: string; type: string; default?: unknown } | undefined;
const outputOf = async (taskId: string) => (await gateRow(taskId)).output as Values;

async function directCtx(taskId: string) {
  const row = await gateRow(taskId);
  return buildStepContext(params(taskId), row, new AbortController().signal, () => {});
}

const normalize = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value ?? null)
      .replaceAll(workspace, '<ws>')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<ts>'),
  );

describe.skipIf(!url)('gate 2 signal modes', () => {
  beforeAll(async () => {
    db = createDatabase(url!);
    h.db = db;
    workspace = mkdtempSync(path.join(tmpdir(), 'gate-modes-'));
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, userKey));
    const [user] = await db
      .insert(schema.users)
      .values({ emailEncrypted: 'x', emailBlindIndex: userKey, passwordHash: 'x' })
      .returning();
    userId = user!.id;
    const read = async (key: string) => h.modes[key] ?? null;
    vi.spyOn(configService, 'get').mockImplementation(read);
    vi.spyOn(configService, 'getFresh').mockImplementation(read);
    vi.spyOn(configService, 'getBoolean').mockImplementation(async (_k, fallback = false) => {
      return fallback;
    });
    vi.spyOn(configService, 'getNumber').mockImplementation(async (_k, fallback = 0) => fallback);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await db?.delete(schema.users).where(eq(schema.users.id, userId));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  beforeEach(() => {
    h.fingerprint = 'tree-A';
    h.modes = {};
  });

  it('off: a standing signal asks for nothing and writes nothing', async () => {
    setModes('off');
    const taskId = await seed({ signal: 'tamper' });
    expect(field(await park(taskId), 'overrideReason')).toBeUndefined();
    expect((await submit(taskId, { decision: 'approve' })).status).toBe('done');
    expect(Object.keys(await outputOf(taskId)).sort()).toEqual([
      'auditFindings',
      'decision',
      'feedback',
      'runtimeErrors',
    ]);
    expect(await events(taskId, OBSERVED)).toEqual([]);
  });

  it('observe: approves and writes the event', async () => {
    setModes('observe');
    const taskId = await seed({ signal: 'tamper' });
    expect(field(await park(taskId), 'overrideReason')).toBeUndefined();
    expect((await submit(taskId, { decision: 'approve' })).status).toBe('done');
    expect(await outputOf(taskId)).not.toHaveProperty('acceptedBlocks');
    const observed = await events(taskId, OBSERVED);
    expect(observed).toHaveLength(1);
    expect(observed[0]!.payload).toEqual({
      version: 1,
      stepId: GATE2,
      round: 0,
      signals: [{ signal: 'checkTamper', paths: [TAMPER_FILE] }],
    });
  });

  it('enforce: refuses a blank reason and reopens the form', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'stale' });
    expect(field(await park(taskId), 'overrideReason')!.type).toBe('textarea');
    const result = await submit(taskId, { decision: 'approve', overrideReason: '' });
    expect(result.status).toBe('waiting_form');
    expect((await gateRow(taskId)).status).toBe('waiting_form');
    expect(await decisions(taskId)).toEqual([]);
  });

  it('enforce: a reason approves and is stored', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'stale' });
    await park(taskId);
    const result = await submit(taskId, {
      decision: 'approve',
      overrideReason: 'checked by hand',
    });
    expect(result.status).toBe('done');
    expect((await outputOf(taskId)).acceptedBlocks).toEqual([
      { signal: 'staleCheck', reason: 'checked by hand' },
    ]);
  });

  it('enforce: a reject needs no reason and stores none', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'tamper' });
    await park(taskId);
    const result = await submit(taskId, { decision: 'reject', feedback: '' });
    expect(result.status).toBe('loop_back');
    expect(await outputOf(taskId)).not.toHaveProperty('acceptedBlocks');
  });

  it.each([
    ['a tree that could not be read at the check', { checkTree: null }, 'tree-A'],
    ['a tree that cannot be read now', { checkTree: 'tree-OLD' }, null],
    ['changed during the check', { checkTree: 'tree-A', preWorkTree: 'tree-PRE' }, 'tree-A'],
    ['a tamper history without flags', { emptyTamper: true }, 'tree-A'],
  ] as const)('does not stand: %s', async (_name, opts, now) => {
    setModes('enforce');
    h.fingerprint = now;
    const taskId = await seed(opts);
    expect(field(await park(taskId), 'overrideReason')).toBeUndefined();
    expect((await submit(taskId, { decision: 'approve' })).status).toBe('done');
    expect(await outputOf(taskId)).not.toHaveProperty('acceptedBlocks');
  });

  it.each([
    ['tamper', 'enforce', 'enforce'],
    ['tamper enforced, stale observed', 'enforce', 'observe'],
    ['stale enforced, tamper observed', 'observe', 'enforce'],
  ] as const)('both signals standing: %s', async (_name, tamper, stale) => {
    setModes(tamper, stale);
    const taskId = await seed({ signal: 'both' });
    expect(field(await park(taskId), 'overrideReason')).toBeDefined();
    expect((await submit(taskId, { decision: 'approve' })).status).toBe('waiting_form');
    const result = await submit(taskId, { decision: 'approve', overrideReason: '  looked  ' });
    expect(result.status).toBe('done');
    const enforced = [
      ...(tamper === 'enforce' ? ['checkTamper'] : []),
      ...(stale === 'enforce' ? ['staleCheck'] : []),
    ];
    const accepted = (await outputOf(taskId)).acceptedBlocks as { signal: string }[];
    expect([...accepted].sort((a, b) => a.signal.localeCompare(b.signal))).toEqual(
      enforced.map((signal) => ({ signal, reason: 'looked' })),
    );
    const observeOnly = tamper === 'observe' ? 'checkTamper' : stale === 'observe' && 'staleCheck';
    const observed = await events(taskId, OBSERVED);
    if (observeOnly) {
      expect(observed).toHaveLength(1);
      const signals = (observed[0]!.payload as { signals: { signal: string }[] }).signals;
      expect(signals.map((s) => s.signal)).toContain(observeOnly);
    }
  });

  it('observe builds the same form as off', async () => {
    for (const signal of ['tamper', 'stale'] as const) {
      setModes('off');
      const off = await park(await seed({ signal }));
      setModes('observe');
      const taskId = await seed({ signal });
      expect(normalize(await park(taskId))).toEqual(normalize(off));
      // Guards the equality above: observe must be live for it to mean anything.
      await submit(taskId, { decision: 'approve' });
      expect(await events(taskId, OBSERVED)).toHaveLength(1);
    }
  });

  it('observe writes one event per step row and generation, without file contents', async () => {
    setModes('observe');
    const taskId = await seed({ signal: 'tamper' });
    await park(taskId);
    const row = await gateRow(taskId);
    await db
      .update(schema.taskSteps)
      .set({ status: 'running' })
      .where(eq(schema.taskSteps.id, row.id));
    const ctx = await directCtx(taskId);
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const apply = () =>
      gate2VerifyApprovalStep.apply(ctx, {
        detected,
        formValues: { decision: 'approve' },
      } as never);
    await apply();
    await apply();
    expect(await events(taskId, OBSERVED)).toHaveLength(1);
    await db
      .update(schema.taskSteps)
      .set({ rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, row.id));
    ctx.rerunGeneration = 1;
    await apply();
    await apply();
    const written = await events(taskId, OBSERVED);
    expect(written).toHaveLength(2);
    expect(JSON.stringify(written.map((e) => e.payload))).not.toContain('describe.skip');
  });

  it.each(['rerun generation', 'task epoch'] as const)(
    'writes no observation for a pass whose %s moved on',
    async (moved) => {
      setModes('observe');
      const taskId = await seed({ signal: 'tamper' });
      await park(taskId);
      const row = await gateRow(taskId);
      await db
        .update(schema.taskSteps)
        .set({ status: 'running' })
        .where(eq(schema.taskSteps.id, row.id));
      const ctx = await directCtx(taskId);
      ctx.epoch = (await db.query.tasks.findFirst({
        where: eq(schema.tasks.id, taskId),
      }))!.orchestrationEpoch;
      if (moved === 'rerun generation') {
        await db
          .update(schema.taskSteps)
          .set({ rerunGeneration: 1 })
          .where(eq(schema.taskSteps.id, row.id));
      } else {
        await db
          .update(schema.tasks)
          .set({ orchestrationEpoch: ctx.epoch + 1 })
          .where(eq(schema.tasks.id, taskId));
      }
      await recordGateObserved(ctx, GATE2, [{ signal: 'checkTamper' }]);
      expect(await events(taskId, OBSERVED)).toEqual([]);
    },
  );

  it('enforce apply refuses a blank reason with a reusable, user-facing reopen', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'tamper' });
    await park(taskId);
    const row = await gateRow(taskId);
    await db
      .update(schema.taskSteps)
      .set({ status: 'running' })
      .where(eq(schema.taskSteps.id, row.id));
    const ctx = await directCtx(taskId);
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    for (const overrideReason of [undefined, '', '  \n\t ']) {
      const error = await gate2VerifyApprovalStep
        .apply(ctx, { detected, formValues: { decision: 'approve', overrideReason } } as never)
        .then(
          () => null,
          (err: unknown) => err,
        );
      expect(error).toBeInstanceOf(ReopenStepFormError);
      expect(error).toMatchObject({ notice: true, reuseFormValues: true });
    }
    expect(await decisions(taskId)).toEqual([]);
  });

  it('trims the reason and keeps at most 1000 code points of it', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'stale' });
    await park(taskId);
    await submit(taskId, { decision: 'approve', overrideReason: `  ${'𝔘'.repeat(1200)}  ` });
    const [block] = (await outputOf(taskId)).acceptedBlocks as { reason: string }[];
    expect(block!.reason).toBe('𝔘'.repeat(1000));
  });

  it('a standing signal is not described as informational under enforce', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'both' });
    const form = await park(taskId);
    expect(field(form, 'overrideReason')).toBeDefined();
    const text = JSON.stringify(form);
    expect(text).not.toContain('the gate decision is unchanged');
    expect(text).not.toContain('Enforce is not enabled');
    expect(text).not.toContain('approval is unchanged');
  });

  it('person path: refused without a reason, done with one', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'tamper' });
    await park(taskId);
    const refused = await submit(taskId, { decision: 'approve' });
    expect(refused.status).toBe('waiting_form');
    const row = await gateRow(taskId);
    expect(row.status).toBe('waiting_form');
    expect(row.formValues).toBeNull();
    expect(row.waitingStartedAt).not.toBeNull();
    expect(field(row.formSchema as FormSchema, 'reopenedFormNotice')).toBeDefined();
    const done = await submit(taskId, { decision: 'approve', overrideReason: 'reviewed' });
    expect(done.status).toBe('done');
    expect((await outputOf(taskId)).acceptedBlocks).toEqual([
      { signal: 'checkTamper', reason: 'reviewed' },
    ]);
  });

  it.each(['off', 'observe'] as const)(
    'a form built under %s and decided under enforce is refused and keeps the answers',
    async (before) => {
      setModes(before);
      const taskId = await seed({ signal: 'tamper' });
      expect(field(await park(taskId), 'overrideReason')).toBeUndefined();
      setModes('enforce');
      const result = await submit(taskId, { decision: 'approve', feedback: 'typed text' });
      expect(result.status).toBe('waiting_form');
      const form = (await gateRow(taskId)).formSchema as FormSchema;
      expect(field(form, 'overrideReason')).toBeDefined();
      expect(field(form, 'reopenedFormNotice')).toBeDefined();
      expect(field(form, 'feedback')!.default).toBe('typed text');
      expect(field(form, 'decision')!.default).toBe('approve');
    },
  );

  it('a form built under enforce and decided under off approves and ignores the reason', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'tamper' });
    expect(field(await park(taskId), 'overrideReason')).toBeDefined();
    setModes('off');
    const result = await submit(taskId, { decision: 'approve', overrideReason: 'typed' });
    expect(result.status).toBe('done');
    expect(await outputOf(taskId)).not.toHaveProperty('acceptedBlocks');
  });

  describe('no self-submitted approval passes enforce', () => {
    const answers = {
      'decision only': { decision: 'approve' },
      'decision and reason': { decision: 'approve', overrideReason: 'auto' },
    };
    const parkedNotDone = async (taskId: string, status: string) => {
      const row = await gateRow(taskId);
      expect([status, row.status]).toEqual(['waiting_form', 'waiting_form']);
      expect(row.output ?? {}).not.toHaveProperty('acceptedBlocks');
    };

    describe.each(Object.entries(answers))('pre-answer with %s', (_name, answer) => {
      const preTask = () =>
        seed({ signal: 'tamper', task: { preAnswers: { [GATE2]: answer }, autoContinue: true } });

      it('control: off mode ends done', async () => {
        setModes('off');
        expect((await advance(await preTask())).status).toBe('done');
      });

      it('enforce parks', async () => {
        setModes('enforce');
        const taskId = await preTask();
        await parkedNotDone(taskId, (await advance(taskId)).status);
      });
    });

    const switchedOn = async (mode: Mode) => {
      setModes(mode);
      const taskId = await seed({
        signal: 'tamper',
        task: { preAnswers: { [GATE2]: answers['decision and reason'] }, autoContinue: false },
      });
      await park(taskId);
      await db.update(schema.tasks).set({ autoContinue: true }).where(eq(schema.tasks.id, taskId));
      return { taskId, result: await advance(taskId) };
    };

    it('control: autoContinue switched on for a parked form ends done under off', async () => {
      expect((await switchedOn('off')).result.status).toBe('done');
    });

    it('autoContinue switched on for a parked form stays parked under enforce', async () => {
      const { taskId, result } = await switchedOn('enforce');
      await parkedNotDone(taskId, result.status);
    });

    const reusing = {
      ...gate2VerifyApprovalStep,
      metadata: {
        ...gate2VerifyApprovalStep.metadata,
        reuseLastCompletedFormValues: true,
        autoSubmitDefaults: true,
      },
    } as unknown as StepDefinition;

    async function reuseTask(): Promise<string> {
      const [repo] = await db
        .insert(schema.repositories)
        .values({ userId, name: `gate-modes-${Math.random()}`, source: 'local_path' })
        .returning();
      const [prior] = await db
        .insert(schema.tasks)
        .values({
          userId,
          repositoryId: repo!.id,
          type: 'workflow',
          title: 'prior',
          status: 'completed',
          completedAt: new Date(),
        })
        .returning();
      await db.insert(schema.taskSteps).values({
        taskId: prior!.id,
        stepId: GATE2,
        stepIndex: 2,
        round: 0,
        title: 'Gate 2',
        status: 'done',
        formValues: { decision: 'approve', feedback: '', overrideReason: 'auto' } as never,
      });
      return seed({ signal: 'tamper', task: { repositoryId: repo!.id, autoContinue: true } });
    }

    it('control: reused answers of a prior task end done under off', async () => {
      setModes('off');
      expect((await advance(await reuseTask(), reusing)).status).toBe('done');
    });

    it('reused answers of a prior task stay parked under enforce', async () => {
      setModes('enforce');
      const taskId = await reuseTask();
      await parkedNotDone(taskId, (await advance(taskId, reusing)).status);
    });
  });

  it('stamps the accepted blocks and keeps the reason out of the commit trailer', async () => {
    setModes('enforce');
    const taskId = await seed({ signal: 'both' });
    await park(taskId);
    const reason = 'secret rationale 7f3c';
    expect((await submit(taskId, { decision: 'approve', overrideReason: reason })).status).toBe(
      'done',
    );
    const ctx = await directCtx(taskId);
    const stamp = await loadVerificationStamp(ctx);
    await persistVerificationStamp(ctx, stamp);
    const task = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, taskId) });
    const stored = parseVerificationStamp(task!.verificationStamp) as unknown as {
      acceptedBlocks?: { signal: string; reason: string }[];
    } | null;
    expect(stored).not.toBeNull();
    expect([...(stored!.acceptedBlocks ?? [])].map((b) => b.signal).sort()).toEqual([
      'checkTamper',
      'staleCheck',
    ]);
    expect(stored!.acceptedBlocks!.every((b) => b.reason === reason)).toBe(true);
    const trailer = JSON.stringify(formatVerificationTrailer(task!.verificationStamp!));
    for (const hidden of [reason, 'checkTamper', 'staleCheck'])
      expect(trailer).not.toContain(hidden);
  });

  it('off capture: form, output and events for fixed inputs', async () => {
    setModes('off');
    const captured: Record<string, unknown> = {};
    for (const decision of ['approve', 'reject'] as const) {
      const taskId = await seed({ signal: 'both' });
      const form = await park(taskId);
      await submit(taskId, { decision, feedback: 'capture feedback' });
      const rows = (await events(taskId)).map((e) =>
        normalize({ eventType: e.eventType, payload: e.payload }),
      );
      captured[decision] = {
        form: normalize(form),
        output: normalize(await outputOf(taskId)),
        events: rows.map((r) => JSON.stringify(r)).sort(),
      };
    }
    const dir = process.env.GATE_CAPTURE_DIR;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'off.json'), `${JSON.stringify(captured, null, 2)}\n`);
    }
    expect(Object.keys(captured)).toEqual(['approve', 'reject']);
  });
});
