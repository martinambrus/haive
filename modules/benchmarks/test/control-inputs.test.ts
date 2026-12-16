import { describe, expect, it } from 'vitest';
import { scratchDir, validateControlInputs, validateControlTree } from '../src/control-inputs.js';

const image = `sha256:${'a'.repeat(64)}`;
const input = (path = 'tests/PublicTest.php', chosenImage = image) => ({
  runtime: { image: chosenImage, packages: [{ package: 'vendor/package' }] },
  tests: { public: { [path]: 'body' }, hidden: {}, controls: {} },
  ideals: {},
});

describe('offline PHP control input admission (no IO or Docker)', () => {
  it('refuses traversal pack keys and option-like images before materialization', () => {
    expect(() => validateControlInputs(input('../escape'))).toThrow();
    expect(() => validateControlInputs(input('safe', '--privileged'))).toThrow();
    expect(() => validateControlInputs(input())).not.toThrow();
  });

  it('checks public, hidden and every nested mutation path', () => {
    for (const path of ['/absolute', '../escape', 'a/../b', 'a\0b', 'a\\b']) {
      expect(() => validateControlInputs(input(path))).toThrow();
      const hidden = input();
      hidden.tests.hidden = { [path]: 'body' };
      expect(() => validateControlInputs(hidden)).toThrow();
      for (const parent of ['ideals', 'tests'] as const) {
        const mutations = input();
        Object.assign(mutations[parent], { nested: { mutations: { [path]: 'body' } } });
        expect(() => validateControlInputs(mutations)).toThrow();
      }
    }
  });

  it('rejects tree traversal and links and checks modes on either tree', () => {
    const files = [{ path: 'src/Entry.php', mode: '100644' }];
    const tree = (path: string, mode = '100644') => `${mode} blob ${'a'.repeat(40)}\t${path}\0`;
    expect(validateControlTree(tree(files[0]!.path), files)).toEqual(files);
    for (const raw of [
      tree('../escape'),
      tree('/escape'),
      tree(files[0]!.path, '120000'),
      tree(files[0]!.path, '100755'),
    ]) {
      expect(() => validateControlTree(raw, files)).toThrow();
    }
  });
});

describe('pack-supplied control names stay inside the scratch root', () => {
  const plan = (controls: Record<string, unknown>) => {
    const value = input();
    Object.assign(value.tests.controls, controls);
    return value;
  };
  const cases = { initial: { base: 'initial' } };
  const suites = { public: { target: 'tests' } };
  const partial = (overrides: Record<string, unknown> = {}) => ({
    id: 'implement-a-hard-miss',
    case: 'initial',
    suite: 'public',
    mutations: { 'src/A.php': 'body' },
    ...overrides,
  });

  it('refuses a crafted case name in every position before anything is written', () => {
    for (const name of ['../escape', '../../etc', '/abs', 'a/b', '.hidden', '', 'a\0b', 'a\\b']) {
      expect(() => validateControlInputs(plan({ cases: { [name]: { base: 'initial' } } }))).toThrow(
        'Unsafe control name',
      );
      expect(() =>
        validateControlInputs(plan({ cases, suites, partials: [partial({ case: name })] })),
      ).toThrow();
      expect(() =>
        validateControlInputs(plan({ cases, suites, behavior: { [name]: {} } })),
      ).toThrow();
      expect(() => validateControlInputs(plan({ suites: { [name]: { target: 'x' } } }))).toThrow();
      expect(() => scratchDir('/scratch', name)).toThrow('Unsafe control name');
    }
  });

  it('refuses partial and behavior references that name no declared case or suite', () => {
    expect(() =>
      validateControlInputs(plan({ cases, suites, partials: [partial({ case: 'other' })] })),
    ).toThrow('Unknown partial case');
    expect(() =>
      validateControlInputs(plan({ cases, suites, partials: [partial({ suite: 'other' })] })),
    ).toThrow('Unknown partial suite');
    expect(() => validateControlInputs(plan({ cases, suites, behavior: { other: {} } }))).toThrow(
      'Unknown behavior case',
    );
    expect(() =>
      validateControlInputs(plan({ cases, suites, behavior: { initial: { other: {} } } })),
    ).toThrow('Unknown behavior suite');
    expect(() =>
      validateControlInputs(plan({ cases: { initial: { base: 'initial', mutation: '../x' } } })),
    ).toThrow('Unsafe mutation reference');
  });

  it('accepts a well-formed plan and resolves every name beneath the scratch root', () => {
    expect(() =>
      validateControlInputs(
        plan({ cases, suites, partials: [partial()], behavior: { initial: { public: {} } } }),
      ),
    ).not.toThrow();
    expect(scratchDir('/scratch', 'b-alt')).toBe('/scratch/b-alt');
  });
});
