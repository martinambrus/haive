import { describe, expect, it } from 'vitest';
import type { schema } from '@haive/database';
import { projectTaskClaimEvent } from '../src/task-claim-events.js';

const source = {
  id: 'source-task',
  repositoryId: 'repository',
  userId: 'owner',
  title: 'Private task',
};
const viewer = { id: 'receiver-task', repositoryId: source.repositoryId, userId: source.userId };
const time = '2026-12-20 10:11:12.123456';
const componentId = 'c03f120b-8098-470e-b055-2d7fe530d595';
const event = {
  id: 'source-event',
  publicationKey: 'private-key',
  version: 1,
  kind: 'announce',
  announceKind: 'contract_change',
  repositoryId: source.repositoryId,
  sourceTaskId: source.id,
  sourceUserId: source.userId,
  sourceClaimedAt: time,
  createdAt: time,
  sourceStepId: 'private-step',
  sourceInvocationId: 'private-invocation',
  parkId: 'private-park',
  data: { paths: ['other.ts'], componentIds: [componentId], proceededBy: 'private-actor' },
  summary: 'Private summary',
  summaryScrubbedAt: null,
} satisfies typeof schema.taskClaimEvents.$inferSelect;
const delivery = {
  eventId: event.id,
  receiverTaskId: viewer.id,
  receiverClaimedAt: time,
  matchedPaths: ['src/order.ts'],
  componentNames: ['Orders'],
  sameOwnerAtSend: true,
  orderKey: 74n,
  state: 'prompted',
  targetInvocationId: 'steer-target',
  attemptId: 'private-attempt',
  deadlineAt: time,
  steerWrittenAt: time,
  steerConsumedAt: null,
  promptInvocationId: 'prompt-target',
  promptReservedAt: time,
  promptedAt: time,
  replayedAt: null,
  settledAt: time,
  reason: 'no_evidence',
} satisfies typeof schema.taskClaimEventDeliveries.$inferSelect;
const matches = { paths: ['src/order.ts'], components: ['Orders'] };
const foreign = { ...viewer, userId: 'other-owner' };

describe('claim event projection', () => {
  it('only reads authored text for the original common owner', () => {
    expect(projectTaskClaimEvent(event, delivery, source, viewer)).toStrictEqual({
      ...matches,
      kind: 'contract_change',
      task: { id: source.id, title: source.title },
      summary: event.summary,
    });
    const scrubbed = { ...event, summary: null, summaryScrubbedAt: time };
    expect(projectTaskClaimEvent(scrubbed, delivery, source, viewer)).toStrictEqual({
      ...matches,
      kind: 'contract_change',
      task: { id: source.id, title: source.title },
    });
  });

  it.each(['made', 'grown', 'landed', 'ended_without_landing', 'proceeded'] as const)(
    'exposes only the %s label and matched subjects across users',
    (kind) => {
      const fact = { ...event, kind, announceKind: null, summary: null };
      expect(
        projectTaskClaimEvent(fact, { ...delivery, sameOwnerAtSend: false }, source, foreign),
      ).toStrictEqual({ ...matches, kind });
    },
  );

  it.each(['contract_change', 'rename', 'removal', 'new_api'] as const)(
    'exposes only the closed %s kind and matches without reading private text',
    (announceKind) => {
      const row = {
        ...event,
        announceKind,
        get summary(): string {
          throw new Error('read foreign summary');
        },
      };
      const peer = {
        ...source,
        get title(): string {
          throw new Error('read foreign title');
        },
      };
      expect(
        projectTaskClaimEvent(row, { ...delivery, sameOwnerAtSend: false }, peer, foreign),
      ).toStrictEqual({ ...matches, kind: announceKind });
    },
  );

  it.each([
    [false, 'owner', 'owner'],
    [true, 'owner', 'other-owner'],
    [true, 'other-owner', 'owner'],
    [true, 'other-owner', 'other-owner'],
    [true, null, 'owner'],
    [true, 'owner', null],
    [true, null, null],
  ] as const)(
    'never expands access after a transfer or missing owner (%s, %s, %s)',
    (sameOwnerAtSend, peer, reader) => {
      expect(
        projectTaskClaimEvent(
          event,
          { ...delivery, sameOwnerAtSend },
          { ...source, userId: peer },
          { ...viewer, userId: reader },
        ),
      ).toStrictEqual({ ...matches, kind: 'contract_change' });
    },
  );

  it('refuses a mismatched address, event, task or repository', () => {
    expect(
      projectTaskClaimEvent(event, { ...delivery, eventId: 'other' }, source, viewer),
    ).toBeNull();
    expect(projectTaskClaimEvent(event, delivery, { ...source, id: 'other' }, viewer)).toBeNull();
    expect(projectTaskClaimEvent(event, delivery, source, { ...viewer, id: 'other' })).toBeNull();
    expect(
      projectTaskClaimEvent(event, delivery, { ...source, repositoryId: null }, viewer),
    ).toBeNull();
    expect(
      projectTaskClaimEvent(event, delivery, source, { ...viewer, repositoryId: 'other' }),
    ).toBeNull();
  });

  it('drops malformed JSON entries and component ids and bounds matched paths again', () => {
    const malformed = {
      ...delivery,
      matchedPaths: ['../escape', 'b.ts', 'a.ts', { id: 'private' }] as string[],
      componentNames: [
        'Orders',
        componentId,
        componentId.replaceAll('-', ''),
        'Orders',
        { title: 'private' },
      ] as string[],
    };
    expect(projectTaskClaimEvent(event, malformed, source, foreign, 1)).toStrictEqual({
      kind: 'contract_change',
      paths: ['a.ts'],
      components: ['Orders'],
    });
  });

  it('never promotes an unknown value to a fact or announce label', () => {
    expect(
      projectTaskClaimEvent({ ...event, kind: 'private' as never }, delivery, source, foreign),
    ).toBeNull();
    expect(
      projectTaskClaimEvent(
        { ...event, announceKind: 'private' as never },
        delivery,
        source,
        foreign,
      ),
    ).toBeNull();
    expect(
      projectTaskClaimEvent({ ...event, announceKind: null }, delivery, source, foreign),
    ).toBeNull();
  });
});
