import { describe, expect, it } from 'vitest';
import type { PromptSteps } from './prompt-step-editing';
import {
  answeredReplacements,
  applyReplacements,
  carriedPresets,
  carryBindings,
  carrySettings,
  pendingReplacements,
  presetsBySlug,
  readReplacements,
  replacementQuestion,
  replacementSchema,
} from './task-type-draft-carry';

type Step = PromptSteps[string];

const step = (slug: string, over: Partial<Step> = {}): Step => ({
  slug,
  title: slug,
  template: 't',
  capabilities: [],
  tools: [],
  timeoutMs: 60_000,
  ...over,
});
const steps = (...list: Step[]): PromptSteps =>
  Object.fromEntries(list.map((entry) => [entry.slug, entry]));

describe('carrySettings', () => {
  it('carries what a draft cannot, and overwrites nothing the target holds', () => {
    const source = step('a', {
      title: 'Old',
      description: 'old',
      agentPool: '*',
      judgesChange: true,
      integrations: [],
    });
    const carried = carrySettings(step('b', { description: 'new' }), source);
    expect(carried).toMatchObject({ slug: 'b', title: 'b', description: 'new' });
    expect(carried.agentPool).toBe('*');
    expect(carried.judgesChange).toBe(true);
    expect(carried).not.toHaveProperty('integrations');
  });

  it('carries a key that no list names', () => {
    const source = { ...step('a'), later: 'kept' } as Step;
    expect(carrySettings(step('b'), source)).toHaveProperty('later', 'kept');
  });
});

describe('pendingReplacements', () => {
  const held = step('a', { description: 'note' });

  it('is null when nothing was removed', () => {
    expect(pendingReplacements({}, steps(step('b')), {}, {})).toBeNull();
  });

  it('keeps the settings of a step that came back bare and went again', () => {
    const first = pendingReplacements(steps(held), {}, {}, { a: { n: 1 } });
    const back = pendingReplacements({}, steps(step('a')), {}, {}, first);
    const again = pendingReplacements(steps(step('a')), steps(step('b')), {}, {}, back);
    expect(again?.removed.a?.description).toBe('note');
    expect(again?.presets).toEqual({ a: { n: 1 } });
    expect(again?.added).toEqual(['b']);
  });

  it('holds the answers a step took over ahead of its stored ones', () => {
    const pending = pendingReplacements(steps(step('a')), {}, { a: { n: 2 } }, { a: { n: 1 } });
    expect(pending?.presets).toEqual({ a: { n: 2 } });
  });

  it('reads stored answers by slug, never off the prototype', () => {
    const saved = presetsBySlug({ 'custom.tt.a': { n: 1 }, '01-built-in': { n: 2 } });
    expect(saved).toEqual({ a: { n: 1 } });
    const pending = pendingReplacements(steps(step('constructor')), {}, {}, saved);
    expect(Object.keys(pending!.presets)).toEqual([]);
  });

  it('takes a __proto__ slug as an own key', () => {
    const before = Object.fromEntries([['__proto__', step('__proto__')]]);
    expect(Object.keys(pendingReplacements(before, {}, {}, {})!.removed)).toEqual(['__proto__']);
  });
});

describe('replacementQuestion', () => {
  const pending = {
    removed: steps(step('a', { description: 'note' }), step('bare'), step('preset')),
    added: ['b', 'gone'],
    presets: { preset: { x: 1 }, bare: {} },
  };

  it('offers the removed steps that hold something, preset answers included', () => {
    const question = replacementQuestion(pending, steps(step('b')));
    expect(question).toEqual({
      added: ['b'],
      candidates: [
        { slug: 'a', settings: ['description'] },
        { slug: 'preset', settings: ['preset answers'] },
      ],
    });
    expect(replacementSchema(question!).fields).toMatchObject([
      {
        id: 'replaces:b',
        label: '"b" replaces',
        default: '',
        options: [
          { value: '', label: 'None: it is a new step' },
          { value: 'a', label: 'a (description)' },
          { value: 'preset', label: 'preset (preset answers)' },
        ],
      },
    ]);
  });

  it('is null with no new step or nothing to carry', () => {
    expect(replacementQuestion(pending, {})).toBeNull();
    expect(
      replacementQuestion(
        { removed: steps(step('bare')), added: ['b'], presets: {} },
        steps(step('b')),
      ),
    ).toBeNull();
  });

  it('offers a step that came back only until it has been answered for', () => {
    const removed = steps(step('a', { description: 'note' }));
    const listed = steps(step('a'), step('b'));
    const offered = (added: string[]) =>
      replacementQuestion({ removed, added, presets: {} }, listed)?.candidates.map((c) => c.slug);
    expect(offered(['a', 'b'])).toEqual(['a']);
    expect(offered(['b'])).toBeUndefined();
  });
});

describe('answers', () => {
  it('reads the choices, and refuses one removed step chosen twice', () => {
    expect(readReplacements({ 'replaces:b': 'a', 'replaces:c': '' }, ['b', 'c'])).toEqual({
      replacements: new Map([['b', 'a']]),
    });
    expect(readReplacements({ 'replaces:b': 'a', 'replaces:c': 'a' }, ['b', 'c'])).toEqual({
      error: '"a" can be replaced by only one step.',
    });
  });

  it('carries settings and hands over preset answers, a swap included', () => {
    const pending = {
      removed: steps(step('a', { description: 'A' }), step('b', { description: 'B' })),
      added: ['a', 'b'],
      presets: { a: { n: 1 }, b: { n: 2 } },
    };
    const next = applyReplacements(
      { promptSteps: steps(step('a'), step('b')), taken: { other: { n: 3 } } },
      pending,
      new Map([
        ['b', 'a'],
        ['a', 'b'],
      ]),
    );
    expect(next.promptSteps.a?.description).toBe('B');
    expect(next.promptSteps.b?.description).toBe('A');
    expect(next.taken).toEqual({ a: { n: 2 }, b: { n: 1 }, other: { n: 3 } });
  });

  it('forgets the answered steps, and everything once no removed step is left', () => {
    const pending = {
      removed: steps(step('a'), step('x')),
      added: ['b', 'c'],
      presets: { a: { n: 1 }, x: { n: 2 } },
    };
    const left = answeredReplacements(pending, ['b'], new Map([['b', 'a']]), {});
    expect(Object.keys(left!.removed)).toEqual(['x']);
    expect(left!.added).toEqual(['c']);
    expect(left!.presets).toEqual({ x: { n: 2 } });
    expect(answeredReplacements(left!, ['c'], new Map([['c', 'x']]), {})).toBeNull();
  });

  it('keeps a listed step its stored answers unless it took others, and lists no other step', () => {
    const saved = {
      'custom.tt.a': { n: 1 },
      'custom.tt.b': { n: 2 },
      'custom.tt.gone': { n: 3 },
      '01-built-in': { n: 4 },
    };
    const ids = ['01-built-in', 'custom.tt.a', 'custom.tt.b', 'custom.tt.bare'];
    expect(carriedPresets(saved, { b: { n: 9 } }, ids)).toEqual({
      '01-built-in': { n: 4 },
      'custom.tt.a': { n: 1 },
      'custom.tt.b': { n: 9 },
    });
  });
});

describe('a step moved onto a kept slug', () => {
  const a = step('a', { template: 'A', description: 'of a' });
  const b = step('b', { template: 'B', agentPool: '*' });
  const onto = steps(step('b', { template: ' A\n', agentPool: '*' }));
  const saved = { a: { n: 1 }, b: { n: 2 } };
  const movedOnto = () => pendingReplacements(steps(a, b), onto, {}, saved)!;
  const fieldsOf = (pending: ReturnType<typeof movedOnto> | null, listed: PromptSteps) =>
    replacementQuestion(pending!, listed)?.moved?.map((m) => [
      m.slug,
      m.sources.map((source) => source.slug),
    ]);

  it('is noticed', () => {
    const pending = movedOnto();
    expect(pending.moved).toEqual({ b: ['a'] });
    expect(pending.added).toEqual([]);
  });

  it('is not noticed for a new text, an unchanged one, an empty one or a new slug', () => {
    const asks = (before: PromptSteps, after: PromptSteps) => {
      const pending = pendingReplacements(before, after, {}, {});
      return pending && replacementQuestion(pending, after);
    };
    expect(asks(steps(a, b), steps(a, step('b', { template: 'new' })))).toBeNull();
    expect(pendingReplacements(steps(a, b), steps(a, b), {}, {})).toBeNull();
    const blank = step('c', { template: ' ' });
    expect(asks(steps(blank, b), steps(blank, step('b', { template: '' })))).toBeNull();
    expect(asks(steps(a), steps(a, step('c', { template: 'A' })))).toBeNull();
  });

  it('is asked through later text, until the step is gone or its own text is back', () => {
    const later = steps(step('b', { template: 'A, and count them', agentPool: '*' }));
    const next = pendingReplacements(onto, later, {}, {}, movedOnto())!;
    expect(fieldsOf(next, later)).toEqual([['b', ['a']]]);
    expect(replacementQuestion(next, {})).toBeNull();
    const back = steps(step('b', { template: 'B', agentPool: '*' }));
    expect(replacementQuestion(movedOnto(), back)).toBeNull();
  });

  it('asks a slug that was removed by hand and drafted again only once', () => {
    const pending = pendingReplacements({}, onto, {}, saved, movedOnto())!;
    const question = replacementQuestion(pending, onto)!;
    expect(question.added).toEqual([]);
    expect(question.moved?.map((m) => m.slug)).toEqual(['b']);
  });

  it('notices a swap that two loads make', () => {
    const half = steps(step('a', { template: 'new', description: 'of a' }), onto.b!);
    const first = pendingReplacements(steps(a, b), half, {}, saved)!;
    const whole = steps(step('a', { template: 'B', description: 'of a' }), onto.b!);
    const next = pendingReplacements(half, whole, {}, saved, first);
    expect(fieldsOf(next, whole)).toEqual([
      ['b', ['a']],
      ['a', ['b']],
    ]);
  });

  it('notices it on a slug an earlier load brought in', () => {
    const x = step('x', { template: 'X' });
    const first = steps(a, step('c', { template: 'new' }));
    const pending = pendingReplacements(steps(a, x), first, {}, {})!;
    const then = steps(step('a', { template: 'other', description: 'of a' }), {
      ...step('c', { template: 'A' }),
    });
    const next = pendingReplacements(first, then, {}, {}, pending);
    expect(fieldsOf(next, then)).toEqual([['c', ['a']]]);
    expect(replacementQuestion(next!, then)!.added).toEqual([]);
  });

  it('matches a step quote across a changed type slug', () => {
    const quoting = (type: string) => `Read {{step:custom.${type}.z}}`;
    const before = steps(step('a', { template: quoting('old'), description: 'of a' }), b);
    const after = steps(step('b', { template: quoting('new'), agentPool: '*' }));
    expect(pendingReplacements(before, after, {}, {})?.moved).toEqual({ b: ['a'] });
  });

  it('offers and hands over what a listed source holds when the choice is made', () => {
    const swapped = steps(
      step('a', { template: 'B', description: 'of a' }),
      step('b', { template: 'A', agentPool: '*' }),
    );
    const pending = pendingReplacements(steps(a, b), swapped, {}, {})!;
    const edited = steps(
      step('a', { template: 'B', description: 'of a', judgesChange: true }),
      swapped.b!,
    );
    const offered = replacementQuestion(pending, edited)!.moved!;
    expect(offered.find((m) => m.slug === 'b')!.sources[0]!.settings).toEqual([
      'description',
      'Judges the change',
    ]);
    const next = applyReplacements(
      { promptSteps: edited, taken: {} },
      pending,
      new Map([
        ['b', 'a'],
        ['a', 'b'],
      ]),
    );
    expect(next.promptSteps.b?.judgesChange).toBe(true);
    expect(next.promptSteps.a?.agentPool).toBe('*');
    expect(next.promptSteps.a).not.toHaveProperty('judgesChange');
  });

  it('offers what a dropped step held even when its slug comes back bare', () => {
    const back = steps(step('a', { template: 'C' }), onto.b!);
    const next = pendingReplacements(onto, back, {}, saved, movedOnto())!;
    expect(replacementQuestion(next, back)!.moved![0]!.sources[0]!.settings).toEqual([
      'description',
      'preset answers',
    ]);
  });

  it('notices a text a step got on an earlier load', () => {
    const x = step('x', { template: 'X', description: 'of x' });
    const edited = steps(step('a', { template: 'A2', description: 'of a' }), b);
    const pending = pendingReplacements(steps(a, b, x), edited, {}, {})!;
    const copied = steps(edited.a!, step('b', { template: 'A2', agentPool: '*' }));
    expect(pendingReplacements(edited, copied, {}, {}, pending)?.moved).toEqual({ b: ['a'] });
  });

  it('reads an answered step afresh on the next load', () => {
    const x = step('x', { template: 'X', description: 'of x' });
    const swapped = steps(
      step('a', { template: 'B', description: 'of a' }),
      step('b', { template: 'A', agentPool: '*' }),
    );
    const pending = pendingReplacements(steps(a, b, x), swapped, {}, {})!;
    const choice = new Map([
      ['b', 'a'],
      ['a', 'b'],
    ]);
    const done = applyReplacements({ promptSteps: swapped, taken: {} }, pending, choice);
    const left = answeredReplacements(pending, ['b', 'a'], choice, {})!;
    const undone = steps(
      { ...done.promptSteps.a!, template: 'A' },
      { ...done.promptSteps.b!, template: 'B' },
    );
    const next = pendingReplacements(done.promptSteps, undone, done.taken, {}, left)!;
    expect(fieldsOf(next, undone)).toEqual([
      ['a', ['b']],
      ['b', ['a']],
    ]);
  });

  it('remembers no new slug while nothing is removed', () => {
    const before = steps(step('a', { template: 'A' }), step('b', { template: 'B' }));
    const after = steps(
      step('a', { template: 'B' }),
      step('b', { template: 'A' }),
      step('n', { template: 'N' }),
    );
    expect(pendingReplacements(before, after, {}, {})?.added).toEqual([]);
  });

  it('asks only about sources that differ, and names the settings', () => {
    const question = replacementQuestion(movedOnto(), onto)!;
    expect(question).toEqual({
      added: [],
      candidates: [{ slug: 'a', settings: ['description', 'preset answers'] }],
      moved: [
        {
          slug: 'b',
          own: ['agent pool', 'preset answers'],
          sources: [{ slug: 'a', settings: ['description', 'preset answers'] }],
        },
      ],
    });
    expect(replacementSchema(question)).toMatchObject({
      title: 'Did the draft move a step?',
      fields: [
        {
          id: 'replaces:b',
          label: '"b" took over the content of "a"',
          default: '',
          options: [
            { value: '', label: 'Keep its own settings (agent pool, preset answers)' },
            { value: 'a', label: 'Take those of "a" (description, preset answers)' },
          ],
        },
      ],
    });
    const same = {
      removed: steps(a),
      added: [],
      presets: {},
      moved: { b: ['a'] },
    };
    const alike = steps(step('b', { template: 'A', description: 'of a' }));
    expect(replacementQuestion(same, alike)).toBeNull();
  });

  it('labels a bare side "none", several sources, and both kinds of question', () => {
    const question = {
      added: ['c'],
      candidates: [{ slug: 'x', settings: ['description'] }],
      moved: [
        {
          slug: 'b',
          own: [],
          sources: [
            { slug: 'a', settings: [] },
            { slug: 'd', settings: ['agent pool'] },
          ],
        },
      ],
    };
    const schema = replacementSchema(question);
    expect(schema.title).toBe('Did the draft rename or move a step?');
    expect(schema.fields[1]).toMatchObject({
      label: '"b" took over the content of "a" or "d"',
      options: [
        { value: '', label: 'Keep its own settings (none)' },
        { value: 'a', label: 'Take those of "a" (none)' },
        { value: 'd', label: 'Take those of "d" (agent pool)' },
      ],
    });
  });

  it('reads moved choices with the added ones, one source once', () => {
    const moved = [{ slug: 'b' }];
    expect(readReplacements({ 'replaces:b': 'a' }, [], moved)).toEqual({
      replacements: new Map([['b', 'a']]),
    });
    expect(readReplacements({ 'replaces:c': 'a', 'replaces:b': 'a' }, ['c'], moved)).toEqual({
      error: '"a" can be replaced by only one step.',
    });
  });

  it('replaces the settings and answers of the moved slug, keeping its draftable fields', () => {
    const pending = movedOnto();
    const next = applyReplacements(
      { promptSteps: onto, taken: {} },
      pending,
      new Map([['b', 'a']]),
    );
    expect(next.promptSteps.b).toEqual({ ...onto.b, agentPool: undefined, description: 'of a' });
    expect(next.promptSteps.b).not.toHaveProperty('agentPool');
    expect(next.taken).toEqual({ b: { n: 1 } });
    expect(answeredReplacements(pending, ['b'], new Map([['b', 'a']]), {})).toBeNull();
  });

  it('stores no answers for a slug that took an empty set', () => {
    expect(carriedPresets({ 'custom.tt.b': { n: 2 } }, { b: {} }, ['custom.tt.b'])).toEqual({});
  });

  it('takes what a returned source holds now over what it held when it went', () => {
    const pending = {
      removed: steps(step('a', { description: 'old', agentPool: '*' })),
      added: [],
      presets: {},
      texts: { a: 'A', b: 'B' },
      moved: { b: ['a'] },
    };
    const now = steps(
      step('a', { description: 'typed', template: 'N' }),
      step('b', { template: 'A' }),
    );
    const out = applyReplacements({ promptSteps: now, taken: {} }, pending, new Map([['b', 'a']]));
    expect(out.promptSteps.b).toMatchObject({ description: 'typed', agentPool: '*' });
  });

  it('looks for a text a step had before a load that asked nothing', () => {
    const at = (a: string, b: string) =>
      steps(step('a', { template: a, description: 'note' }), step('b', { template: b }));
    const first = pendingReplacements(at('A', 'B'), at('A2', 'B'), {}, {});
    const second = pendingReplacements(at('A2', 'B'), at('A2', 'A'), {}, {}, first);
    const question = second && replacementQuestion(second, at('A2', 'A'));
    expect(question?.moved?.map((m) => m.slug)).toEqual(['b']);
  });
});

describe('input bindings of a step that another takes over from', () => {
  const id = (slug: string) => `custom.tt.${slug}`;
  const bind = (consumer: string, producer: string, input = 'review') => ({
    executionPath: null,
    consumerStepId: consumer,
    input,
    producerStepId: producer,
  });
  const renamed = { removed: steps(step('old')), added: ['new'], presets: {} };
  const carry = (
    bindings: ReturnType<typeof bind>[],
    promptSteps: PromptSteps,
    pending: Parameters<typeof carryBindings>[1],
    replacements: [string, string][],
  ) => carryBindings({ bindings, promptSteps, typeSlug: 'tt' }, pending, new Map(replacements));

  it('moves them to the new step, as consumer and as producer', () => {
    const bindings = [bind(id('old'), 'core'), bind(id('other'), id('old'), 'spec')];
    const after = carry(bindings, steps(step('new')), renamed, [['new', 'old']]);
    expect(after).toHaveLength(2);
    expect(after).toEqual(
      expect.arrayContaining([bind(id('new'), 'core'), bind(id('other'), id('new'), 'spec')]),
    );
  });

  it('keeps what the new step already holds for an input', () => {
    const bindings = [bind(id('old'), 'core'), bind(id('new'), 'mine')];
    expect(carry(bindings, steps(step('new')), renamed, [['new', 'old']])).toEqual([
      bind(id('new'), 'mine'),
    ]);
  });

  it('changes nothing when nothing was replaced', () => {
    const bindings = [bind(id('old'), 'core')];
    expect(carry(bindings, steps(step('new')), renamed, [])).toEqual(bindings);
  });

  const moved = { removed: {}, added: [], presets: {}, moved: { a: ['b'], b: ['a'] } };

  it('swaps them when two steps swap content', () => {
    const bindings = [bind(id('a'), 'one'), bind(id('b'), 'two'), bind(id('c'), id('a'), 'x')];
    const after = carry(bindings, steps(step('a'), step('b')), moved, [
      ['b', 'a'],
      ['a', 'b'],
    ]);
    expect(after).toHaveLength(3);
    expect(after).toEqual(
      expect.arrayContaining([
        bind(id('b'), 'one'),
        bind(id('a'), 'two'),
        bind(id('c'), id('b'), 'x'),
      ]),
    );
  });

  it('replaces the own ones of a slug that takes those of a step that is gone', () => {
    const gone = { removed: steps(step('a')), added: [], presets: {}, moved: { b: ['a'] } };
    const bindings = [bind(id('a'), 'one'), bind(id('b'), 'two', 'spec')];
    expect(carry(bindings, steps(step('b')), gone, [['b', 'a']])).toEqual([bind(id('b'), 'one')]);
  });

  it('copies them from a step that stays and keeps its own', () => {
    const bindings = [bind(id('a'), 'one'), bind(id('b'), 'two', 'spec')];
    expect(carry(bindings, steps(step('a'), step('b')), moved, [['b', 'a']])).toEqual([
      bind(id('a'), 'one'),
      bind(id('b'), 'one'),
    ]);
  });

  const bound = (bindings: ReturnType<typeof bind>[]) => ({ bindings, typeSlug: 'tt' });

  it('moves what a chain of taken-over steps held, and only that', () => {
    const chain = { removed: {}, added: [], presets: {}, moved: { b: ['a'], c: ['b'] } };
    const bindings = [bind(id('b'), id('a'), 'x'), bind(id('c'), id('b'), 'x')];
    const after = carry(bindings, steps(step('a'), step('b'), step('c')), chain, [
      ['b', 'a'],
      ['c', 'b'],
    ]);
    // c takes what b was bound to, and gives up its own.
    expect(after).toEqual([bind(id('c'), id('a'), 'x')]);
  });

  it('offers a removed step that holds nothing else', () => {
    const question = replacementQuestion(
      renamed,
      steps(step('new')),
      bound([bind(id('old'), 'c')]),
    );
    expect(question?.candidates).toEqual([{ slug: 'old', settings: ['input bindings'] }]);
  });

  it('asks about a moved step when only the bindings differ, and not when they are equal', () => {
    const pending = {
      removed: {},
      added: [],
      presets: {},
      texts: { a: 'one', b: 'two' },
      moved: { b: ['a'] },
    };
    const after = steps(step('a', { template: 'two' }), step('b', { template: 'one' }));
    const differ = replacementQuestion(pending, after, bound([bind(id('a'), 'core')]));
    expect(differ?.moved).toEqual([
      { slug: 'b', own: [], sources: [{ slug: 'a', settings: ['input bindings'] }] },
    ]);
    const same = bound([bind(id('a'), 'core'), bind(id('b'), 'core')]);
    expect(replacementQuestion(pending, after, same)).toBeNull();
  });
});
