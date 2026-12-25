import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLI_DISPATCH_STEPS, CONFIG_KEYS, configService } from '@haive/shared';
import {
  buildUpcomingCliSteps,
  enrichStepsWithCliPreferences,
} from '../src/routes/tasks/_helpers.js';
import { staticStepFlags } from './step-flags-fixture.js';

const flags = staticStepFlags();

/** buildUpcomingCliSteps only reads preferences — every select below returns no rows, so
 *  these tests exercise the FILTERING (which steps the CLIs tab offers) and the role/seat
 *  attachment, not the preference resolution that enrichStepsWithCliPreferences owns and
 *  that the step-card path already covers. */
function makeFakeDb(autoActOnInsights?: boolean, adversarialQaLevel?: string | null): never {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db: any = {
    select: (cols?: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          const rows =
            (autoActOnInsights !== undefined && cols && 'autoActOnInsights' in cols) ||
            (adversarialQaLevel !== undefined && cols && 'adversarialQaLevel' in cols)
              ? [{ autoActOnInsights, adversarialQaLevel }]
              : [];
          return Object.assign(Promise.resolve(rows), { orderBy: async () => [] });
        },
      }),
    }),
  };
  return db as never;
}

const ids = async (taskType: string, started: string[] = []): Promise<string[]> =>
  (await buildUpcomingCliSteps(makeFakeDb(), flags, 'user-1', 'task-1', taskType, started)).map(
    (s) => s.stepId,
  );

describe('buildUpcomingCliSteps', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("offers only the CLI steps of the task's own pipeline", async () => {
    const workflow = await ids('workflow');
    expect(workflow).toContain('08a-browser-verify');
    expect(workflow).toContain('07b-phase-4-validate');
    // onboarding + kb_author steps belong to other pipelines
    expect(workflow).not.toContain('09_5-skill-generation');
    expect(workflow).not.toContain('01-kb-enrich');
    expect(await ids('onboarding')).toContain('09_5-skill-generation');
    expect(await ids('kb_author')).toEqual(['01-kb-enrich']);
  });

  it('lists a type without a snapshot in run order, by the catalog step index', async () => {
    const swapped = new Map(flags);
    swapped.set('08c-code-review', { ...flags.get('08c-code-review')!, stepIndex: -1 });
    const out = await buildUpcomingCliSteps(
      makeFakeDb(),
      swapped,
      'user-1',
      'task-1',
      'workflow',
      [],
    );
    expect(out[0]?.stepId).toBe('08c-code-review');
    const expected = CLI_DISPATCH_STEPS.filter(
      (s) => s.workflowType === 'workflow' && s.id !== '00-model-health-workflow',
    ).map((s) => s.id);
    expect(await ids('workflow')).toEqual(expected);
  });

  it('excludes steps that already have a row', async () => {
    const started = ['08a-browser-verify', '07b-phase-4-validate'];
    const out = await ids('workflow', started);
    expect(out).not.toContain('08a-browser-verify');
    expect(out).not.toContain('07b-phase-4-validate');
    expect(out).toContain('08c-code-review');
  });

  it('excludes the model-health canary — its CLI is the task default, not a step pref', async () => {
    expect(await ids('workflow')).not.toContain('00-model-health-workflow');
    expect(await ids('onboarding')).not.toContain('00-model-health-onboarding');
  });

  it("carries the catalog title and each step's loop roles / fan-out seats", async () => {
    const out = await buildUpcomingCliSteps(
      makeFakeDb(),
      flags,
      'user-1',
      'task-1',
      'workflow',
      [],
    );
    const browser = out.find((s) => s.stepId === '08a-browser-verify');
    expect(browser?.title).toBe('Phase 5a: Browser validation');
    expect(browser?.cliRoles?.map((r) => r.id)).toEqual(['tester', 'fixer']);
    expect(browser?.miningSeats).toBeUndefined();

    // A task that does not act on insights automatically never dispatches the Triage seat.
    const insight = out.find((s) => s.stepId === '08e-insights-triage');
    expect(insight?.miningSeats?.map((s) => s.id)).toEqual(['implementer']);
    expect(insight?.cliRoles).toBeUndefined();
    const review = out.find((s) => s.stepId === '08c-code-review');
    expect(review?.miningSeats?.map((r) => r.id)).toContain('security-code-reviewer');
    // Fan-out seats must NOT surface as cliRoles: that field's length is loopPassesPerRound.
    expect(review?.cliRoles).toBeUndefined();
  });

  it.each([
    ['an automatic task', 'task-1', true, ['triage', 'implementer']],
    ['a manual task', 'task-1', false, ['implementer']],
    ['no task yet', null, undefined, ['triage', 'implementer']],
  ] as const)(
    'lists the insight Triage seat for %s accordingly',
    async (_, taskId, auto, seats) => {
      const out = await buildUpcomingCliSteps(
        makeFakeDb(auto),
        flags,
        'user-1',
        taskId,
        'workflow',
        [],
      );
      const insight = out.find((s) => s.stepId === '08e-insights-triage');
      expect(insight?.miningSeats?.map((s) => s.id)).toEqual(seats);
      expect(Object.keys(insight?.miningSeatProviders ?? {})).toEqual(seats);
    },
  );

  const panelSettings = (values: Record<string, boolean | number>) => {
    vi.spyOn(configService, 'getBoolean').mockImplementation(
      async (key, fallback) => (values[key] as boolean | undefined) ?? fallback!,
    );
    vi.spyOn(configService, 'getNumber').mockImplementation(
      async (key, fallback) => (values[key] as number | undefined) ?? fallback!,
    );
  };
  const REFUTERS = ['refuter:reach', 'refuter:impact', 'refuter:defense'];
  const GENERIC_REFUTER = 'refuter';
  const BASE = ['peer-reviewer', 'security-code-reviewer'];
  const LENSES = [
    'operational-reviewer',
    'performance-reviewer',
    'simplicity-reviewer',
    'test-quality-reviewer',
  ];
  it.each([
    ['a standard task', 'task-1', 'standard', [...BASE, 'operational-reviewer', ...REFUTERS]],
    ['an enterprise task', 'task-1', 'enterprise', [...BASE, ...LENSES, ...REFUTERS]],
    ['a none task', 'task-1', 'none', [...BASE, ...REFUTERS]],
    ['a task with no level yet', 'task-1', null, [...BASE, ...REFUTERS]],
    ['no task yet', null, undefined, [...BASE, ...LENSES, ...REFUTERS, GENERIC_REFUTER]],
  ] as const)("lists 08c's lens seats for %s by its QA level", async (_, taskId, level, seats) => {
    panelSettings({});
    const out = await buildUpcomingCliSteps(
      makeFakeDb(undefined, level),
      flags,
      'user-1',
      taskId,
      'workflow',
      [],
    );
    const review = out.find((s) => s.stepId === '08c-code-review');
    expect(review?.miningSeats?.map((s) => s.id)).toEqual(seats);
    expect(Object.keys(review?.miningSeatProviders ?? {})).toEqual(seats);
  });

  const ADVERSARIES = [
    'edge-case-breaker',
    'workflow-disruptor',
    'auth-bandit',
    'injection-infector',
    'logic-lunatic',
    'chaos-creator',
  ];
  const VERIFIERS = ['qa-verify:execute', 'qa-verify:target', 'qa-verify:linkage'];
  const GENERIC_VERIFIER = 'qa-verify';
  const ALL_VERIFIERS = [...VERIFIERS, GENERIC_VERIFIER];
  it.each([
    ['a poc task', 'task-1', 'poc', [...ADVERSARIES.slice(0, 2), ...ALL_VERIFIERS]],
    ['a standard task', 'task-1', 'standard', [...ADVERSARIES.slice(0, 4), ...ALL_VERIFIERS]],
    ['an enterprise task', 'task-1', 'enterprise', [...ADVERSARIES, ...ALL_VERIFIERS]],
    // 08d is skipped at none or with no level, so it dispatches neither adversary nor verifier.
    ['a none task', 'task-1', 'none', []],
    ['a task with no level yet', 'task-1', null, []],
    ['no task yet', null, undefined, [...ADVERSARIES, ...ALL_VERIFIERS]],
  ] as const)("lists 08d's seats for %s by its QA level", async (_, taskId, level, seats) => {
    panelSettings({});
    const out = await buildUpcomingCliSteps(
      makeFakeDb(undefined, level),
      flags,
      'user-1',
      taskId,
      'workflow',
      [],
    );
    const qa = out.find((s) => s.stepId === '08d-adversarial-qa');
    expect(qa?.miningSeats?.map((s) => s.id)).toEqual(seats);
    expect(Object.keys(qa?.miningSeatProviders ?? {})).toEqual(seats);
  });

  const seatsOf = async (stepId: string): Promise<string[] | undefined> => {
    const out = await buildUpcomingCliSteps(
      makeFakeDb(undefined, 'standard'),
      flags,
      'user-1',
      'task-1',
      'workflow',
      [],
    );
    return out.find((s) => s.stepId === stepId)?.miningSeats?.map((s) => s.id);
  };
  const REVIEWERS = [...BASE, 'operational-reviewer'];

  it.each([
    ['default settings', {}, [...REVIEWERS, ...REFUTERS]],
    ['the refuter pass off', { [CONFIG_KEYS.REVIEW_REFUTE_ENABLED]: false }, REVIEWERS],
    [
      'one refuter lens',
      { [CONFIG_KEYS.REVIEW_REFUTE_LENSES]: 1 },
      [...REVIEWERS, GENERIC_REFUTER],
    ],
  ])("lists 08c's refuter seats under %s", async (_, values, seats) => {
    panelSettings(values);
    expect(await seatsOf('08c-code-review')).toEqual(seats);
  });

  it('lists every seat when the panel settings cannot be read', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new Error('database down'));
    vi.spyOn(configService, 'getNumber').mockRejectedValue(new Error('database down'));
    expect(await seatsOf('08c-code-review')).toEqual([...REVIEWERS, ...REFUTERS, GENERIC_REFUTER]);
  });

  const RUNNERS = ADVERSARIES.slice(0, 4);
  it.each([
    ['default settings', {}, [...RUNNERS, ...ALL_VERIFIERS]],
    ['the verifier pass off', { [CONFIG_KEYS.QA_VERIFY_ENABLED]: false }, RUNNERS],
    ['one verifier lens', { [CONFIG_KEYS.QA_VERIFY_LENSES]: 1 }, [...RUNNERS, GENERIC_VERIFIER]],
  ])("lists 08d's verifier seats under %s", async (_, values, seats) => {
    panelSettings(values);
    expect(await seatsOf('08d-adversarial-qa')).toEqual(seats);
  });

  const startedSeats = async (stepId: string, detectOutput: unknown) =>
    (
      await enrichStepsWithCliPreferences(
        makeFakeDb(undefined, 'standard'),
        flags,
        'user-1',
        [{ stepId, detectOutput }],
        'task-1',
      )
    )[0]!.miningSeats?.map((s) => s.id);

  it.each([
    [
      '08c-code-review',
      CONFIG_KEYS.REVIEW_REFUTE_ENABLED,
      { refuteEnabled: true, refuteLensCount: 3 },
      [...REVIEWERS, ...REFUTERS],
    ],
    ['08c-code-review', 'none', { refuteEnabled: false, refuteLensCount: 3 }, REVIEWERS],
    [
      '08c-code-review',
      'none',
      { refuteEnabled: true, refuteLensCount: 1 },
      [...REVIEWERS, GENERIC_REFUTER],
    ],
    [
      '08d-adversarial-qa',
      CONFIG_KEYS.QA_VERIFY_ENABLED,
      { verifyEnabled: true, verifyLensCount: 3 },
      [...RUNNERS, ...ALL_VERIFIERS],
    ],
    [
      '08d-adversarial-qa',
      'none',
      { verifyEnabled: true, verifyLensCount: 1 },
      [...RUNNERS, GENERIC_VERIFIER],
    ],
  ])(
    'lists a started %s by the panel settings its detect stored (live off: %s)',
    async (stepId, off, detectOutput, seats) => {
      panelSettings(off === 'none' ? {} : { [off]: false });
      expect(await startedSeats(stepId, detectOutput)).toEqual(seats);
    },
  );

  it('returns nothing for a pipeline with no CLI steps of its own', async () => {
    expect(await ids('env_replicate')).toEqual([]);
    expect(await ids('run_app')).toEqual([]);
    // ...and nothing once every CLI step of the pipeline has started.
    const every = CLI_DISPATCH_STEPS.filter((s) => s.workflowType === 'workflow').map((s) => s.id);
    expect(await ids('workflow', every)).toEqual([]);
  });
});

describe('buildUpcomingCliSteps for a task with a run list snapshot', () => {
  const CUSTOM = ['01-worktree-setup', '07-phase-2-implement', '08c-code-review'];
  const bySnapshot = async (
    taskType: string,
    snapshot: string[] | null,
    started: string[] = [],
  ): Promise<string[]> =>
    (
      await buildUpcomingCliSteps(
        makeFakeDb(),
        flags,
        'user-1',
        'task-1',
        taskType,
        started,
        false,
        snapshot,
      )
    ).map((s) => s.stepId);

  it('offers the CLI steps a custom task will run, and no others', async () => {
    const out = await bySnapshot('review_only', CUSTOM);
    expect(out).toContain('07-phase-2-implement');
    expect(out).toContain('08c-code-review');
    expect(out).not.toContain('01-worktree-setup');
    expect(out).not.toContain('08a-browser-verify');
  });

  it('lists the steps in the order the snapshot runs them', async () => {
    expect(await bySnapshot('review_only', ['08c-code-review', '07-phase-2-implement'])).toEqual([
      '08c-code-review',
      '07-phase-2-implement',
    ]);
  });

  it('drops a snapshot step that already has a row, and the model-health canary', async () => {
    const out = await bySnapshot(
      'review_only',
      ['00-model-health-workflow', ...CUSTOM],
      ['07-phase-2-implement'],
    );
    expect(out).toEqual(['08c-code-review']);
  });

  it('answers a task without a snapshot by its type, as before', async () => {
    expect(await bySnapshot('workflow', null)).toEqual(await ids('workflow'));
    expect(await bySnapshot('kb_author', null)).toEqual(['01-kb-enrich']);
    expect(await bySnapshot('review_only', null)).toEqual([]);
  });

  it('answers a built-in static type with its own steps the same either way', async () => {
    const onboarding = CLI_DISPATCH_STEPS.filter((s) => s.workflowType === 'onboarding').map(
      (s) => s.id,
    );
    expect(await bySnapshot('onboarding', onboarding)).toEqual(await ids('onboarding'));
  });
});
