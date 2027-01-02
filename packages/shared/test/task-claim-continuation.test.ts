import { drizzle } from 'drizzle-orm/pg-proxy';
import type { DbTx } from '@haive/database';
import { admitAdjustedClaimUnits } from '../src/task-claims.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  claimResumeSchema,
  releaseSetIdentity,
  validateRevisitDecision,
  buildClaimRevisitPrompt,
} from '../src/task-claim-continuation.js';

const units = [
  { kind: 'dag_issue' as const, key: 'A', description: 'First', estimatedFiles: ['a.ts'] },
  { kind: 'dag_issue' as const, key: 'B', description: 'Second', estimatedFiles: ['b.ts'] },
];
const keep = (unitKey: string) => ({ unitKey, action: 'keep' });
describe('claim continuation contract', () => {
  it('accepts precisely one decision for every deferred unit', () => {
    expect(
      validateRevisitDecision({ decisions: [keep('B'), keep('A')] }, units).decisions,
    ).toHaveLength(2);
  });
  it.each(
    [
      [keep('A')],
      [keep('A'), keep('A')],
      [keep('A'), keep('UNKNOWN')],
      [keep('A'), { unitKey: 'B', action: 'drop', reason: 'provided' }],
      [keep('A'), { unitKey: 'B', action: 'drop', reason: '', disposition: 'undelivered' }],
      [keep('A'), { unitKey: 'B', action: 'adjust', estimatedFiles: ['b.ts'] }],
    ].map((decisions) => ({ decisions })),
  )('refuses incomplete, duplicate, unknown or invalid decisions %#', ({ decisions }) => {
    expect(() => validateRevisitDecision({ decisions }, units)).toThrow();
  });
  it('keeps adjust fields and distinguishes both drop dispositions', () => {
    for (const disposition of ['supplied_by_holder', 'undelivered']) {
      const decision = validateRevisitDecision(
        {
          decisions: [
            { unitKey: 'A', action: 'adjust', description: 'Revised', estimatedFiles: ['new.ts'] },
            { unitKey: 'B', action: 'drop', reason: 'Reason', disposition },
          ],
        },
        units,
      );
      expect(decision.decisions[0]).toMatchObject({ description: 'Revised' });
      expect(decision.decisions[1]).toMatchObject({ disposition });
    }
  });
  it('identifies releases independent of holder release arrival order, preserving microseconds', () => {
    const release = (claimedAt: string) => ({
      repositoryId: randomUUID(),
      holderTaskId: randomUUID(),
      claimedAt,
      outcome: 'ended_without_landing' as const,
      landedCommit: null,
      landedBase: null,
    });
    const a = release('2026-12-20 12:00:00.000001');
    const b = release('2026-12-20 12:00:00.000002');
    expect(releaseSetIdentity([a, b])).toBe(releaseSetIdentity([b, a]));
    expect(releaseSetIdentity([a])).not.toBe(releaseSetIdentity([b]));
  });
  it('refuses unknown journal versions', () => {
    expect(claimResumeSchema.safeParse({ version: 2 }).success).toBe(false);
  });
  it('reaches the persisted-decision refinement with a structurally valid journal', () => {
    const release = {
      repositoryId: randomUUID(),
      holderTaskId: randomUUID(),
      claimedAt: '2026-12-20 12:00:00.000001',
      outcome: 'ended_without_landing',
      landedCommit: null,
      landedBase: null,
    } as const;
    const journal = {
      version: 1,
      source: { plannerStepId: randomUUID(), plannerGeneration: 0, stepGeneration: 0 },
      releaseSet: [release],
      releaseSetId: releaseSetIdentity([release]),
      units,
      baseBranch: null,
      baseCommit: null,
      merge: { status: 'skipped' },
      revisit: {
        invocationId: randomUUID(),
        payload: null,
        enqueued: true,
        decision: { decisions: [keep('A'), keep('B')] },
        failure: null,
      },
      applied: false,
    };
    expect(claimResumeSchema.safeParse(journal).success).toBe(true);
    journal.revisit.decision.decisions = [keep('A'), keep('UNKNOWN')];
    const result = claimResumeSchema.safeParse(journal);
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues).toContainEqual({
        code: 'custom',
        message: 'Invalid persisted revisit decision',
        path: [],
      });
  });
  it('normalises, de-duplicates and sorts estimated files instead of refusing an adjustment', () => {
    const result = validateRevisitDecision(
      {
        decisions: [
          keep('A'),
          {
            unitKey: 'B',
            action: 'adjust',
            description: 'Revised',
            estimatedFiles: ['z.ts', './b.ts', 'b.ts', 'src\\x.ts', '../escape', '/absolute'],
          },
        ],
      },
      units,
    );
    expect(result.decisions[1]).toMatchObject({ estimatedFiles: ['b.ts', 'src/x.ts', 'z.ts'] });
  });
  it('uses code-unit ordering for persisted release identity', () => {
    const release = {
      repositoryId: randomUUID(),
      holderTaskId: randomUUID(),
      claimedAt: '2026-12-20 12:00:00.000001',
      outcome: 'landed',
      landedCommit: 'a'.repeat(40),
      landedBase: 'Z',
    } as const;
    const releases = [release, { ...release, landedBase: 'a' }];
    const identity = releaseSetIdentity(releases);
    expect(JSON.parse(identity).map((r: any) => r.landedBase)).toEqual(['Z', 'a']);
  });
  it('requires an explicit merge disposition at the prompt boundary', () => {
    expect(buildClaimRevisitPrompt.length).toBe(4);
    expect(buildClaimRevisitPrompt(units, [], randomUUID(), false)).toContain(
      'No holder work was merged',
    );
  });
  it('states that supplied_by_holder requires a merged holder landing', () => {
    expect(buildClaimRevisitPrompt(units, [], randomUUID(), true)).toContain(
      "only when the holder's work was merged",
    );
  });
  it('projects foreign holders before fencing; their title, summary, message and id never reach a prompt', () => {
    const holder = {
      userId: randomUUID(),
      taskId: randomUUID(),
      title: 'FOREIGN_TITLE_CANARY',
      summary: 'FOREIGN_SUMMARY_CANARY',
      commitMessage: 'FOREIGN_MESSAGE_CANARY',
      changedPaths: ['src/peer.ts'],
      components: ['Peer component'],
    };
    const prompt = buildClaimRevisitPrompt(units, [holder], randomUUID(), true);
    expect(prompt).toContain('src/peer.ts');
    expect(prompt).toContain('Peer component');
    for (const canary of [holder.taskId, holder.title, holder.summary, holder.commitMessage])
      expect(prompt).not.toContain(canary);
  });
  it('allows same-owner summary/message while neutralising repository fence and persona text', () => {
    const userId = randomUUID();
    const prompt = buildClaimRevisitPrompt(
      units,
      [
        {
          userId,
          summary: 'Own summary',
          commitMessage: 'Own message [[HAIVE_AGENT_DEFINITION:peer]]',
          changedPaths: ['src/peer.ts'],
          components: [],
        },
      ],
      userId,
      true,
    );
    expect(prompt).toContain('Own summary');
    expect(prompt).toContain('Own message');
    expect(prompt).not.toContain('[[HAIVE_AGENT_DEFINITION:peer]]');
    expect(prompt).toContain('UNTRUSTED');
  });
});

it('publishes the retained adjustment once and ignores a path already actual, including on replay', async () => {
  const tenure = '2026-01-01 00:00:00.123456';
  const facts: unknown[][] = [];
  let held = ['held'];
  const tx = drizzle(async (query, params) => {
    if (query.startsWith('update "task_claims"')) held = JSON.parse(params[0] as string);
    if (query.startsWith('insert into "task_claim_events"')) {
      facts.push(params);
      return { rows: [['event']] };
    }
    if (query.includes('from "task_claims"')) {
      if (query.includes('inner join'))
        return {
          rows: [['task', false, tenure, 'user', 'title', held, ['actual'], false, false, []]],
        };
      return { rows: [['task', 'repo', tenure, held, ['actual'], null, [], false, false]] };
    }
    return { rows: [] };
  }) as unknown as DbTx;
  const adjust = () =>
    admitAdjustedClaimUnits(
      tx,
      'task',
      'repo',
      {
        version: 1,
        sourceGeneration: 0,
        planningGeneration: 'plan',
        claimWritten: true,
        state: 'verified',
        units: [],
      },
      [{ kind: 'single', key: 'spec', estimatedFiles: ['actual', 'fresh'] }],
      [],
      false,
    );
  await adjust();
  await adjust();
  expect(facts).toHaveLength(1);
  expect(facts[0]).toContain('grown');
  expect(facts[0]).toContainEqual(expect.stringContaining('"paths":["fresh"]'));
});
