import { describe, expect, it } from 'vitest';
import {
  filterCandidates,
  promptGuidanceStep,
} from '../src/step-engine/steps/workflow/11e-prompt-guidance.js';
import { parsePromptDefects } from '../src/step-engine/steps/workflow/_prompt-defect.js';

function defects(...lines: string[]) {
  return parsePromptDefects(
    [{ stepId: '08c-code-review', raw: ['## PROMPT-DEFECT', ...lines].join('\n') }],
    {},
  );
}

const AMBIGUITY = '- DEFECT: prompt_ambiguity | Name the target directory | a.ts:1';
const TASK_TEXT = '- DEFECT: task_description_defect | The user never said which page | b.ts:2';

describe('filterCandidates', () => {
  it('offers a fresh defect with seen = 0', () => {
    const out = filterCandidates(defects(AMBIGUITY), [], {});
    expect(out).toHaveLength(1);
    expect(out[0]!.seen).toBe(0);
    expect(out[0]!.disposition).toBe('new');
    expect(out[0]!.targetStep).toBe('07-phase-2-implement');
  });

  it('never re-offers a fingerprint the user already rejected', () => {
    const [d] = defects(AMBIGUITY);
    const out = filterCandidates(
      [d!],
      [{ fingerprint: d!.fingerprint, status: 'rejected', occurrences: 1 }],
      {},
    );
    expect(out).toEqual([]);
  });

  it('carries the occurrence count of an item already active', () => {
    const [d] = defects(AMBIGUITY);
    const out = filterCandidates(
      [d!],
      [{ fingerprint: d!.fingerprint, status: 'active', occurrences: 4 }],
      {},
    );
    expect(out[0]!.seen).toBe(4);
  });

  it('still offers an archived item, so a hand-disabled lesson can be revived', () => {
    const [d] = defects(AMBIGUITY);
    const out = filterCandidates(
      [d!],
      [{ fingerprint: d!.fingerprint, status: 'archived', occurrences: 2 }],
      {},
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.disposition).toBe('new');
    expect(out[0]!.seen).toBe(2);
  });

  it('a rejection at ANY visible scope suppresses the candidate', () => {
    // loadExisting already restricts rows to this repo's own plus the global ones, so a
    // rejected row reaching here is always one this repo is entitled to be bound by.
    const [d] = defects(AMBIGUITY);
    const out = filterCandidates(
      [d!],
      [
        { fingerprint: d!.fingerprint, status: 'active', occurrences: 3 },
        { fingerprint: d!.fingerprint, status: 'rejected', occurrences: 1 },
      ],
      {},
    );
    expect(out).toEqual([]);
  });

  // task_description_defect blames the USER's task text, which 03b-business-requirements
  // and 05-phase-0b5-spec-quality already own. Shown so the signal is not lost, never
  // offered -- storing it as step guidance would append a complaint about one task's
  // wording to every later task's prompt.
  it('surfaces a task_description_defect as display-only', () => {
    const out = filterCandidates(defects(TASK_TEXT), [], {});
    expect(out).toHaveLength(1);
    expect(out[0]!.disposition).toBe('display_only');
  });

  it('drops a defect from a reporter with no registered target step', () => {
    const [d] = defects(AMBIGUITY);
    expect(filterCandidates([{ ...d!, sourceStep: '99-unknown' }], [], {})).toEqual([]);
  });
});

describe('active guidance form counts', () => {
  it.each([false, true])('omits legacy zero counts with a new candidate present: %s', (withNew) => {
    const candidates = filterCandidates(
      defects(AMBIGUITY),
      [{ fingerprint: defects(AMBIGUITY)[0]!.fingerprint, status: 'active', occurrences: 4 }],
      {},
    );
    if (withNew)
      candidates.push({ ...candidates[0]!, id: 'd-new', disposition: 'new', fingerprint: 'new' });
    const form = promptGuidanceStep.form({} as never, {
      candidates,
      projectName: null,
      stackFacets: {},
      activeViews: {
        [candidates[0]!.fingerprint]: {
          outcome: 'observed_not_injected',
          injectedTasks: 0,
          reRaised: 0,
        },
      },
    });
    const copy = JSON.stringify(form);
    expect(copy).toContain('seen again, but it was not in this task');
    expect(copy).not.toContain('applied in 0 tasks');
    expect(copy).not.toContain('re-raised in 0 of them');
  });

  it('words an unrecorded injection and adds no projected re-raise for it', () => {
    const candidates = filterCandidates(
      defects(AMBIGUITY),
      [{ fingerprint: defects(AMBIGUITY)[0]!.fingerprint, status: 'active', occurrences: 4 }],
      {},
    );
    const form = promptGuidanceStep.form({} as never, {
      candidates,
      projectName: null,
      stackFacets: {},
      activeViews: {
        [candidates[0]!.fingerprint]: {
          outcome: 'injection_unrecorded',
          injectedTasks: 2,
          reRaised: 1,
        },
      },
    });
    const copy = JSON.stringify(form);
    expect(copy).toContain('whether it was in this task’s prompt was not recorded');
    expect(copy).toContain('applied in 2 tasks, re-raised in 1 of them');
    expect(copy).not.toContain('re-raised after it was in this task');
  });
});

it('requires a current reporting invocation and fingerprint and keeps motivation out of conflicts and tombstones', async () => {
  const [candidate] = filterCandidates(defects(AMBIGUITY), [], {});
  const invocationId = '00000000-0000-4000-8000-000000000001';
  const findingId = '00000000-0000-4000-8000-000000000002';
  const link = {
    invocationId,
    fingerprint: candidate!.fingerprint,
    motivation: { findingId, title: 'private' },
  };
  const detected = { candidates: [candidate!], projectName: null, stackFacets: {} };
  const run = async (patch: Partial<typeof link>, keep = true) => {
    let inserted: Record<string, unknown> = {},
      update: Record<string, unknown> = {};
    const output = { defectLinks: [{ ...link, ...patch }] };
    const previous = { output, status: 'done', stepId: '11-phase-8-learning' };
    const report = {
      stepId: '08c-code-review',
      raw: '## PROMPT-DEFECT\n' + AMBIGUITY,
      id: invocationId,
    };
    const reports = { orderBy: async () => [report] };
    const db = {
      query: { tasks: { findFirst: async () => ({ repositoryId: 'repo' }) } },
      select: () => ({
        from: () => ({
          where: () => ({ orderBy: () => ({ limit: async () => [previous] }) }),
          innerJoin: () => ({ where: () => reports }),
        }),
      }),
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          inserted = row;
          return {
            onConflictDoNothing: async () => {},
            onConflictDoUpdate: async ({ set }: { set: Record<string, unknown> }) => {
              update = set;
            },
          };
        },
      }),
    };
    await promptGuidanceStep.apply(
      { db, taskId: 'task', logger: { info() {}, warn() {} } } as never,
      { detected, formValues: { keep: keep ? [candidate!.id] : [] } } as never,
    );
    expect(update).not.toHaveProperty('motivation');
    return inserted;
  };
  expect((await run({})).motivation).toEqual({ findingId });
  expect((await run({ invocationId: findingId })).motivation).toBeNull();
  expect((await run({ fingerprint: 'other' })).motivation).toBeNull();
  expect((await run({}, false)).motivation ?? null).toBeNull();
});
