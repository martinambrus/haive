import { describe, expect, it } from 'vitest';
import { validateControlInputs, validateControlTree } from '../src/control-inputs.js';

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
