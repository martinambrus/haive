import { CLAIM_PARK_MESSAGE } from '../task-claim-paths.js';
import { describe, it, expect } from 'vitest';
import { deriveSlotWait, STALE_PARK_MS, type SlotWaitStep } from './slot-wait.js';

const NOW = Date.parse('2026-07-24T12:00:00Z');
const agoMs = (ms: number) => new Date(NOW - ms).toISOString();

const step = (over: Partial<SlotWaitStep> = {}): SlotWaitStep => ({
  id: 'row-1',
  stepId: '01c-ddev-env',
  round: 0,
  status: 'pending',
  waitingStartedAt: agoMs(5 * 60_000),
  statusMessage: 'Waiting for a free runtime slot (limit 2; 1 ahead in the queue)',
  updatedAt: agoMs(10_000),
  ...over,
});

const derive = (
  over: Partial<Parameters<typeof deriveSlotWait>[0]> = {},
  steps: SlotWaitStep[] = [step()],
) =>
  deriveSlotWait({
    taskStatus: 'running',
    currentStepId: '01c-ddev-env',
    currentRound: 0,
    steps,
    queuedInvocationStepRowIds: new Set<string>(),
    paused: false,
    nowMs: NOW,
    ...over,
  });

describe('deriveSlotWait', () => {
  it('uses a structural provider marker even on module steps and with unrelated copy', () => {
    const stepId = 'module.acme.rebuild';
    const held = step({
      stepId,
      providerWaitProviderId: 'off',
      statusMessage: 'arbitrary copy',
    });
    expect(derive({ currentStepId: stepId }, [held])?.kind).toBe('provider');
    expect(derive({ currentStepId: stepId, paused: true }, [held])).toBeNull();
    expect(derive({ currentStepId: stepId }, [{ ...held, status: 'done' }])).toBeNull();
    expect(
      derive({ currentStepId: stepId }, [{ ...held, providerWaitProviderId: null }])?.kind,
    ).toBe('module');
  });

  it('derives claim only from its live marker, with stable age and stale heartbeat', () => {
    const claimed = step({
      claimWaitId: 'park',
      claimParkState: 'waiting',
      statusMessage: 'unrelated copy',
    } as Partial<SlotWaitStep>);
    expect(derive({}, [claimed])).toMatchObject({
      kind: 'claim',
      since: agoMs(5 * 60_000),
      stale: false,
    });
    expect(derive({ nowMs: NOW + STALE_PARK_MS }, [claimed])).toMatchObject({
      kind: 'claim',
      since: agoMs(5 * 60_000),
      stale: true,
    });
    expect(derive({ paused: true }, [claimed])).toBeNull();
    expect(derive({ taskStatus: 'failed' }, [claimed])).toBeNull();
    expect(derive({}, [{ ...claimed, waitingStartedAt: null }])).toBeNull();
    expect(derive({}, [{ ...claimed, claimParkState: 'proceeded' }])).toBeNull();
    expect(derive({}, [{ ...claimed, claimParkState: null }])).toBeNull();
    expect(derive({}, [step({ statusMessage: CLAIM_PARK_MESSAGE })])?.kind).toBe('runtime');
    expect(derive({}, [{ ...claimed, providerWaitProviderId: 'off' }])?.kind).toBe('provider');
  });

  it('reports a runtime park (pending + marker) on the current step', () => {
    expect(derive()).toEqual({
      kind: 'runtime',
      since: agoMs(5 * 60_000),
      stepId: '01c-ddev-env',
      message: 'Waiting for a free runtime slot (limit 2; 1 ahead in the queue)',
      stale: false,
    });
  });

  it('is null while the step is genuinely running', () => {
    expect(derive({}, [step({ status: 'running', waitingStartedAt: null })])).toBeNull();
  });

  it('is null for a pending step with no marker (plain not-yet-run row)', () => {
    expect(derive({}, [step({ waitingStartedAt: null })])).toBeNull();
  });

  it('ignores a park marker on a step that is NOT the current one', () => {
    // An earlier round parked, then the fix loop moved on: the stale marker/message survive
    // on that row while the task works elsewhere.
    const steps = [
      step({ id: 'row-old', stepId: '07b-phase-4-validate', round: 2 }),
      step({ id: 'row-cur', status: 'running', waitingStartedAt: null }),
    ];
    expect(derive({}, steps)).toBeNull();
  });

  it('matches on round, not just step id', () => {
    expect(derive({ currentRound: 1 }, [step({ round: 0 })])).toBeNull();
    expect(derive({ currentRound: 1 }, [step({ round: 1 })])?.kind).toBe('runtime');
  });

  it.each(['failed', 'cancelled', 'completed', 'waiting_user', 'queued'])(
    'is null for a %s task even with a parked row',
    (taskStatus) => {
      expect(derive({ taskStatus })).toBeNull();
    },
  );

  it('flags a cold park as stale (dead poll loop = wedged, not queued)', () => {
    const fresh = derive({}, [step({ updatedAt: agoMs(STALE_PARK_MS) })]);
    expect(fresh?.stale).toBe(false);
    const cold = derive({}, [step({ updatedAt: agoMs(STALE_PARK_MS + 1) })]);
    expect(cold?.stale).toBe(true);
  });

  it('reports an agent-slot wait for waiting_cli with an unstarted invocation', () => {
    const row = step({ id: 'row-cli', status: 'waiting_cli', statusMessage: null });
    const got = derive({ queuedInvocationStepRowIds: new Set(['row-cli']) }, [row]);
    expect(got).toEqual({
      kind: 'agent',
      since: agoMs(5 * 60_000),
      stepId: '01c-ddev-env',
      message: null,
      stale: false,
    });
  });

  it('is null for waiting_cli whose invocation is already running', () => {
    const row = step({ id: 'row-cli', status: 'waiting_cli', waitingStartedAt: null });
    expect(derive({ queuedInvocationStepRowIds: new Set(['row-other']) }, [row])).toBeNull();
  });

  it('reports an agent-slot wait for a RUNNING step whose fan-out is entirely queued', () => {
    // The mining / DAG fan-out barrier reports waiting_cli upward without writing it to the step
    // row, which reads `running` until the hand-off writes it: a step blocked on N queued agents
    // must not read as working meanwhile.
    const row = step({ id: 'row-fanout', stepId: '03-phase-0a-discovery', status: 'running' });
    const got = derive(
      {
        currentStepId: '03-phase-0a-discovery',
        queuedInvocationStepRowIds: new Set(['row-fanout']),
      },
      [row],
    );
    expect(got?.kind).toBe('agent');
    expect(got?.stepId).toBe('03-phase-0a-discovery');
  });

  it('is null for a running step once one of its fan-out agents starts', () => {
    // findQueuedInvocationStepIds drops a step the moment any invocation starts, so the
    // step leaves the set and the task reads as working again — that half of the test, not
    // the status, is what keeps `running` from over-matching real work.
    const row = step({ id: 'row-fanout', status: 'running' });
    expect(derive({ queuedInvocationStepRowIds: new Set(['row-other']) }, [row])).toBeNull();
  });

  it('is null when the task has no current step', () => {
    expect(derive({ currentStepId: null })).toBeNull();
  });

  it('is null for a paused task parked the way a runtime park looks', () => {
    // The pause park writes the SAME `pending` + waiting_started_at row the runtime park
    // does, so without the paused guard a held task would advertise a capacity wait it is
    // not in — and would land in the ?status=waiting_slot filter alongside genuinely
    // starved tasks.
    expect(derive()?.kind).toBe('runtime');
    expect(derive({ paused: true })).toBeNull();
  });

  it('is null for a paused task whose CLI job was deferred at pickup', () => {
    // Gate B leaves the invocation enqueued-but-unstarted, which is byte-identical to an
    // agent-slot wait. Same reasoning as above.
    const row = step({ id: 'row-cli', status: 'waiting_cli', statusMessage: null });
    const queued = { queuedInvocationStepRowIds: new Set(['row-cli']) };
    expect(derive(queued, [row])?.kind).toBe('agent');
    expect(derive({ ...queued, paused: true }, [row])).toBeNull();
  });

  describe('on a module step', () => {
    const MODULE_STEP_ID = 'module.acme.rebuild';
    const SCHEMA_MESSAGE =
      "Module acme's schema is being set up on this worker, so step module.acme.rebuild starts when it is done.";

    const moduleStep = (over: Partial<SlotWaitStep> = {}) =>
      step({ id: 'row-module', stepId: MODULE_STEP_ID, statusMessage: SCHEMA_MESSAGE, ...over });
    const deriveModule = (
      over: Partial<Parameters<typeof deriveSlotWait>[0]> = {},
      steps: SlotWaitStep[] = [moduleStep()],
    ) => derive({ currentStepId: MODULE_STEP_ID, ...over }, steps);

    it('reports the module kind for a pending row with a wait marker', () => {
      expect(deriveModule()).toEqual({
        kind: 'module',
        since: agoMs(5 * 60_000),
        stepId: MODULE_STEP_ID,
        message: SCHEMA_MESSAGE,
        stale: false,
      });
    });

    it('flags a cold module park as stale, like a runtime park', () => {
      const fresh = deriveModule({}, [moduleStep({ updatedAt: agoMs(STALE_PARK_MS) })]);
      expect(fresh).toMatchObject({ kind: 'module', stale: false });
      const cold = deriveModule({}, [moduleStep({ updatedAt: agoMs(STALE_PARK_MS + 1) })]);
      expect(cold).toMatchObject({ kind: 'module', stale: true });
    });

    it.each(['07_7-secret-sweep', 'custom.acme.rebuild'])(
      'keeps the runtime kind for the same park on the non-module step %s',
      (stepId) => {
        expect(derive({ currentStepId: stepId }, [step({ stepId })])?.kind).toBe('runtime');
      },
    );

    // The park's copy is display text: the kind comes from the step id and nothing the row says.
    it.each([
      ['no copy at all', null],
      ['the runtime park copy', step().statusMessage],
    ])('reports the module kind whatever the park copy is: %s', (_name, statusMessage) => {
      expect(deriveModule({}, [moduleStep({ statusMessage })])).toMatchObject({
        kind: 'module',
        message: statusMessage,
      });
    });

    it('keeps the runtime kind for a core step that carries the schema copy', () => {
      expect(derive({}, [step({ statusMessage: SCHEMA_MESSAGE })])?.kind).toBe('runtime');
    });

    it('is null for a paused task', () => {
      expect(deriveModule()).not.toBeNull();
      expect(deriveModule({ paused: true })).toBeNull();
    });

    it('keeps the agent kind for a waiting_cli step with a queued invocation', () => {
      const row = moduleStep({ id: 'row-cli', status: 'waiting_cli', statusMessage: null });
      expect(deriveModule({ queuedInvocationStepRowIds: new Set(['row-cli']) }, [row])).toEqual({
        kind: 'agent',
        since: agoMs(5 * 60_000),
        stepId: MODULE_STEP_ID,
        message: null,
        stale: false,
      });
    });

    it('is null for a step that holds no park', () => {
      expect(deriveModule({}, [moduleStep({ waitingStartedAt: null })])).toBeNull();
      expect(
        deriveModule({}, [moduleStep({ status: 'running', waitingStartedAt: null })]),
      ).toBeNull();
    });

    it.each(['failed', 'cancelled', 'completed', 'waiting_user', 'queued'])(
      'is null for a %s task even with a parked row',
      (taskStatus) => {
        expect(deriveModule()).not.toBeNull();
        expect(deriveModule({ taskStatus })).toBeNull();
      },
    );
  });
});

it('distinguishes an integration wait from runtime/module capacity without reading copy', () => {
  const args = {
    taskStatus: 'running',
    currentStepId: 'module.mail.audit',
    currentRound: 0,
    steps: [
      {
        id: 'row',
        stepId: 'module.mail.audit',
        round: 0,
        status: 'pending',
        waitingStartedAt: '2026-11-02T10:00:00Z',
        updatedAt: '2026-11-02T10:00:10Z',
        statusMessage: 'old runtime copy',
        integrationWait: { causes: [{ reason: 'connection-unavailable' }] },
      },
    ],
    queuedInvocationStepRowIds: new Set<string>(),
    paused: false,
    nowMs: Date.parse('2026-11-02T10:00:20Z'),
  };
  expect(deriveSlotWait(args)?.kind).toBe('integration');
  expect(deriveSlotWait({ ...args, paused: true })).toBeNull();
  expect(deriveSlotWait({ ...args, taskStatus: 'failed' })).toBeNull();
});

it('a continuation without an active integration cause keeps the current module/runtime wait kind', () => {
  const args = {
    taskStatus: 'running',
    currentStepId: 'module.fx.audit',
    currentRound: 0,
    steps: [
      {
        id: 'row',
        stepId: 'module.fx.audit',
        round: 0,
        status: 'pending',
        waitingStartedAt: '2026-11-02T10:00:00Z',
        updatedAt: '2026-11-02T10:00:10Z',
        statusMessage: 'Module fx schema is being set up.',
        integrationWait: { causes: [] },
      },
    ],
    queuedInvocationStepRowIds: new Set<string>(),
    paused: false,
    nowMs: Date.parse('2026-11-02T10:00:20Z'),
  };
  expect(deriveSlotWait(args)?.kind).toBe('module');
  expect(
    deriveSlotWait({
      ...args,
      currentStepId: 'core-step',
      steps: [{ ...args.steps[0]!, stepId: 'core-step' }],
    })?.kind,
  ).toBe('runtime');
});

it.each(['pending', 'waiting_cli', 'running'])(
  'claim wait remains visible while polling in %s',
  (status) => {
    const result = deriveSlotWait({
      taskStatus: 'running',
      currentStepId: '06c-dag-execute',
      currentRound: 0,
      steps: [
        {
          id: 'step',
          stepId: '06c-dag-execute',
          round: 0,
          status,
          claimWaitId: 'park',
          claimParkState: 'waiting',
          waitingStartedAt: new Date(0),
          updatedAt: new Date(0),
          statusMessage: null,
        },
      ],
      queuedInvocationStepRowIds: new Set(),
      paused: false,
      nowMs: 1000,
    });
    expect(result?.kind).toBe('claim');
  },
);

it.each(['running', 'waiting_user', 'waiting_pr'])(
  'keeps an open claim guidance form as needs-input (%s)',
  (taskStatus) => {
    const row = step({ status: 'waiting_form', claimWaitId: 'park', claimParkState: 'resuming' });
    expect(derive({ taskStatus }, [row])).toBeNull();
    expect(derive({ taskStatus }, [{ ...row, status: 'pending' }])?.kind).toBe('claim');
  },
);
