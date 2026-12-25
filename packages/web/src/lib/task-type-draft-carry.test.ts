import { describe, expect, it } from 'vitest';
import type { PromptSteps } from './prompt-step-editing';
import {
  answeredReplacements,
  applyReplacements,
  carriedPresets,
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
    const left = answeredReplacements(pending, ['b'], new Map([['b', 'a']]));
    expect(Object.keys(left!.removed)).toEqual(['x']);
    expect(left!.added).toEqual(['c']);
    expect(left!.presets).toEqual({ x: { n: 2 } });
    expect(answeredReplacements(left!, ['c'], new Map([['c', 'x']]))).toBeNull();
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

  it('is noticed with what both held at that load', () => {
    const pending = movedOnto();
    expect(pending.moved).toEqual({
      b: { was: 'B', answers: { n: 2 }, sources: [{ from: 'a', step: a, answers: { n: 1 } }] },
    });
    expect(pending.added).toEqual([]);
  });

  it('is not noticed for a new text, an unchanged one, an empty one or a new slug', () => {
    const rewritten = steps(a, step('b', { template: 'new' }));
    expect(pendingReplacements(steps(a, b), rewritten, {}, {})).toBeNull();
    expect(pendingReplacements(steps(a, b), steps(a, b), {}, {})).toBeNull();
    const blank = step('c', { template: ' ' });
    expect(
      pendingReplacements(steps(blank, b), steps(blank, step('b', { template: '' })), {}, {}),
    ).toBeNull();
    expect(
      pendingReplacements(steps(a), steps(a, step('c', { template: 'A' })), {}, {}),
    ).toBeNull();
  });

  it('is kept through later text, and dropped with the step or when its own text is back', () => {
    const first = movedOnto();
    expect(pendingReplacements(onto, onto, {}, {}, first)?.moved).toEqual(first.moved);
    expect(pendingReplacements(onto, {}, {}, {}, first)?.moved).toBeUndefined();
    const rewritten = steps(step('b', { template: 'A, and count them' }));
    expect(pendingReplacements(onto, rewritten, {}, {}, first)?.moved).toEqual(first.moved);
    const back = steps(step('b', { template: 'B' }));
    expect(pendingReplacements(onto, back, {}, {}, first)?.moved).toBeUndefined();
  });

  it('leaves a new slug to the replaced-step question when its text changes later', () => {
    const x = step('x', { template: 'X', description: 'of x' });
    const added = steps(step('c', { template: 'new' }));
    const first = pendingReplacements(steps(x), added, {}, {})!;
    const next = pendingReplacements(added, steps(step('c', { template: 'X' })), {}, {}, first)!;
    expect(next.moved).toBeUndefined();
    expect(next.added).toEqual(['c']);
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
    const pending = movedOnto();
    const question = replacementQuestion(pending, onto)!;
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
      b: { was: 'B', answers: { n: 1 }, sources: [{ from: 'a', step: b, answers: { n: 1 } }] },
    };
    expect(
      replacementQuestion({ removed: {}, added: [], presets: {}, moved: same }, onto),
    ).toBeNull();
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
    expect(answeredReplacements(pending, ['b'], new Map([['b', 'a']]))).toBeNull();
  });

  it('stores no answers for a slug that took an empty set', () => {
    expect(carriedPresets({ 'custom.tt.b': { n: 2 } }, { b: {} }, ['custom.tt.b'])).toEqual({});
  });
});
