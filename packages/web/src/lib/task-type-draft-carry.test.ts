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
