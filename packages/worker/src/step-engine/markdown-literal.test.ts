import { scanFences } from '@haive/shared/markdown-fences';
import { describe, expect, it } from 'vitest';
import { code, codeLine, literal } from './markdown-literal.js';

describe('text shown literally inside markdown', () => {
  it('keeps a one-line value in a code span', () => {
    expect(literal('  __x__ \\"y  ')).toBe(code('__x__ \\"y'));
    expect(codeLine('a\n  b\tc ')).toBe('`a b c`');
  });

  it('writes nothing for blank text', () => {
    expect(codeLine(' \n ')).toBe('');
    expect(literal(' \n ')).toBe('');
  });

  it('closes the fence of a multi-line value so that what follows stays outside it', () => {
    const value = 'fatal: __a__\n```\nhint: b';
    const out = `Reason: ${literal(value)} Then more.`;
    const fences = scanFences(out.split('\n'));
    expect(fences).toHaveLength(1);
    expect(fences[0]!.close).not.toBeNull();
    expect(fences[0]!.content.join('\n')).toBe(value);
    expect(out).toContain(`${value}\n\`\`\`\`\n\n Then more.`);
  });
});
