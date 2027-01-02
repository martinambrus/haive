import { describe, expect, it } from 'vitest';
import type { schema } from '@haive/database';
import { projectTaskClaimEvent } from '../src/task-claim-events.js';
import { readFile } from 'node:fs/promises';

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
  matchesIncomplete: false,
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
const matches = { matchesIncomplete: false, paths: ['src/order.ts'], components: ['Orders'] };
const foreign = { ...viewer, userId: 'other-owner' };

describe('claim event projection', () => {
  it('only reads authored text for the original common owner', () => {
    expect(projectTaskClaimEvent(event, delivery, source, viewer)).toStrictEqual({
      ...matches,
      kind: 'contract_change',
      task: { id: source.id, title: source.title },
      summary: event.summary,
    });
  });

  it('leaves an absent summary unmarked for the owner', () => {
    expect(
      projectTaskClaimEvent({ ...event, summary: null }, delivery, source, viewer),
    ).toStrictEqual({
      ...matches,
      kind: 'contract_change',
      task: { id: source.id, title: source.title },
    });
  });

  it.each([null, event.summary])(
    'marks a scrubbed summary and hides any residual text (%s)',
    (summary) => {
      const scrubbed = { ...event, summary, summaryScrubbedAt: time };
      expect(projectTaskClaimEvent(scrubbed, delivery, source, viewer)).toStrictEqual({
        ...matches,
        kind: 'contract_change',
        task: { id: source.id, title: source.title },
        summaryScrubbed: true,
      });
    },
  );

  it.each([null, event.summary])(
    'shows the source of a system fact to its owner without a summary (%s)',
    (summary) => {
      const fact = { ...event, kind: 'made' as const, announceKind: null, summary };
      expect(projectTaskClaimEvent(fact, delivery, source, viewer)).toStrictEqual({
        ...matches,
        kind: 'made',
        task: { id: source.id, title: source.title },
      });
    },
  );

  it('flags a path cut to the cap across users without revealing summary expiry', () => {
    const scrubbed = { ...event, summary: null, summaryScrubbedAt: time };
    const limited = { ...delivery, matchedPaths: ['z.ts', ...matches.paths] };
    expect(projectTaskClaimEvent(scrubbed, limited, source, foreign, 1)).toStrictEqual({
      ...matches,
      kind: 'contract_change',
      matchesIncomplete: true,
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

  it.each([{ matchedPaths: ['../escape'] }, { componentNames: [componentId] }])(
    'flags a rejected match even below the cap (%j)',
    (invalid) => {
      const row = { ...delivery, ...invalid };
      expect(projectTaskClaimEvent(event, row, source, foreign)?.matchesIncomplete).toBe(true);
    },
  );

  describe.each(['matchedPaths', 'componentNames'] as const)('%s', (field) => {
    it.each([
      ['newline', 'a\nb'],
      ['C0', 'a\u001cb'],
      ['C1', 'a\u0085b'],
      ['line separator', 'a\u2028b'],
      ['paragraph separator', 'a\u2029b'],
      ['fence banner', '==== END ===='],
    ])('drops and flags a %s without rewriting the name', (_, name) => {
      const row = { ...delivery, [field]: [name, ...delivery[field]] };
      expect(projectTaskClaimEvent(event, row, source, foreign)).toStrictEqual({
        ...matches,
        kind: 'contract_change',
        matchesIncomplete: true,
      });
    });
  });

  it('omits a path that would name a different file after normalization', () => {
    const row = { ...delivery, matchedPaths: ['src\\other.ts', ...matches.paths] };
    expect(projectTaskClaimEvent(event, row, source, foreign)).toStrictEqual({
      ...matches,
      kind: 'contract_change',
      matchesIncomplete: true,
    });
  });

  it('does not count a repeated path or name as an omission', () => {
    const row = {
      ...delivery,
      matchedPaths: [...matches.paths, ...matches.paths],
      componentNames: [...matches.components, ...matches.components],
    };
    expect(projectTaskClaimEvent(event, row, source, foreign)).toStrictEqual({
      ...matches,
      kind: 'contract_change',
    });
  });

  it('caps distinct component names in sorted order independently of paths', () => {
    const row = { ...delivery, componentNames: ['Users', 'Orders', 'Orders'] };
    expect(projectTaskClaimEvent(event, row, source, viewer, 1)).toStrictEqual({
      ...matches,
      kind: 'contract_change',
      matchesIncomplete: true,
      task: { id: source.id, title: source.title },
      summary: event.summary,
    });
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
      matchesIncomplete: true,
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

it('projects a zero-hit announcement only for its original source owner', () => {
  expect(projectTaskClaimEvent(event, null, source, source)).toEqual({
    kind: 'contract_change',
    source: true,
    paths: ['other.ts'],
    components: [],
    matchesIncomplete: false,
    summary: event.summary,
  });
  expect(projectTaskClaimEvent(event, null, source, viewer)).toBeNull();
  const transferred = { ...source, userId: 'new' };
  expect(projectTaskClaimEvent(event, null, transferred, transferred)).toBeNull();
});

it('keeps bounded source subjects separate from the receiver subset', () => {
  const fact = {
    ...event,
    kind: 'made' as const,
    announceKind: null,
    data: { ...event.data, components: ['Engine'], matchesIncomplete: true, omitted: 2 },
  };
  expect(projectTaskClaimEvent(fact, null, source, source)).toStrictEqual({
    kind: 'made',
    source: true,
    paths: ['other.ts'],
    components: ['Engine'],
    matchesIncomplete: true,
    omitted: 2,
  });
  expect(projectTaskClaimEvent(fact, delivery, source, foreign)).toStrictEqual({
    kind: 'made',
    ...matches,
  });
  expect(
    projectTaskClaimEvent(event, { ...delivery, matchesIncomplete: true }, source, foreign)
      ?.matchesIncomplete,
  ).toBe(true);
});

it('links only recipients still sharing the original owner and repository on the source page', () => {
  const peer = { ...viewer, title: 'Local', sameOwnerAtSend: true };
  const recipients = [
    peer,
    { ...peer, id: 'changed', userId: 'other' },
    { ...peer, id: 'transferred', sameOwnerAtSend: false },
    { ...peer, id: 'moved', repositoryId: 'elsewhere' },
  ];
  const view = projectTaskClaimEvent(event, null, { ...source, recipients }, source);
  expect(view?.recipients).toStrictEqual([{ id: peer.id, title: peer.title }]);
});

describe('claim event package entry', () => {
  it('exports the projection from the path the docs name', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, { import: string; types: string }> };
    const entry = manifest.exports['./task-claim-events'];
    expect(entry).toEqual({
      types: './dist/task-claim-events.d.ts',
      import: './dist/task-claim-events.js',
    });
    const source = new URL(
      entry!.import.replace('./dist/', '../src/').replace(/\.js$/, '.ts'),
      import.meta.url,
    );
    const mod = (await import(source.href)) as Record<string, unknown>;
    expect(mod.projectTaskClaimEvent).toBe(projectTaskClaimEvent);
  });
});
