import { expect, it } from 'vitest';
import { firstH1 } from '../src/bundle-parser/decoders/_frontmatter.js';

it('a labelled fence line cannot close a block before a fake heading', () => {
  expect(firstH1('~~~~md\n~~~~js\n# Fake\n~~~~\n# Real')).toBe('Real');
});
