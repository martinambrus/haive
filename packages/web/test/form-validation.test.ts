import { describe, expect, it } from 'vitest';
import type { FormSchema } from '@haive/shared';
import { validateRequired } from '../src/components/form-validation.js';

function schema(...fields: FormSchema['fields']): FormSchema {
  return { title: 't', fields };
}

describe('validateRequired', () => {
  it('returns null when no fields are required', () => {
    const s = schema({ type: 'text', id: 'a', label: 'A' });
    expect(validateRequired(s, {})).toBeNull();
  });

  it('skips non-required fields even if empty', () => {
    const s = schema({ type: 'text', id: 'a', label: 'A' });
    expect(validateRequired(s, { a: '' })).toBeNull();
  });

  it.each(['Confirm', 'I understand the risks.'])('requires the checkbox labelled %s', (label) => {
    const s = schema({ type: 'checkbox', id: 'ack', label, required: true });
    expect(validateRequired(s, { ack: false })).toBe('Tick the box to continue');
    expect(validateRequired(s, { ack: true })).toBeNull();
    expect(validateRequired(s, {})).toBe('Tick the box to continue');
  });

  it('enforces required multi-select must be non-empty array', () => {
    const s = schema({
      type: 'multi-select',
      id: 'tags',
      label: 'Tags',
      required: true,
      options: [{ value: 'x', label: 'X' }],
    });
    expect(validateRequired(s, { tags: [] })).toBe('Tags is required');
    expect(validateRequired(s, { tags: ['x'] })).toBeNull();
    expect(validateRequired(s, { tags: 'x' as unknown })).toBe('Tags is required');
  });

  it('enforces required directory-tree same as multi-select', () => {
    const s = schema({
      type: 'directory-tree',
      id: 'dirs',
      label: 'Dirs',
      required: true,
      tree: [{ path: '', label: 'root', children: [] }],
    });
    expect(validateRequired(s, { dirs: [] })).toBe('Dirs is required');
    expect(validateRequired(s, { dirs: ['a'] })).toBeNull();
  });

  it('enforces required number rejects empty, null, undefined, NaN', () => {
    const s = schema({ type: 'number', id: 'n', label: 'N', required: true });
    expect(validateRequired(s, { n: '' })).toBe('N is required');
    expect(validateRequired(s, { n: null })).toBe('N is required');
    expect(validateRequired(s, {})).toBe('N is required');
    expect(validateRequired(s, { n: Number.NaN })).toBe('N is required');
    expect(validateRequired(s, { n: 0 })).toBeNull();
    expect(validateRequired(s, { n: 42 })).toBeNull();
  });

  it('enforces required text/textarea/select must be non-empty string', () => {
    const s = schema(
      { type: 'text', id: 'a', label: 'A', required: true },
      { type: 'textarea', id: 'b', label: 'B', required: true },
    );
    expect(validateRequired(s, { a: '', b: 'ok' })).toBe('A is required');
    expect(validateRequired(s, { a: '  ', b: 'ok' })).toBe('A is required');
    expect(validateRequired(s, { a: 'ok', b: '' })).toBe('B is required');
    expect(validateRequired(s, { a: 'ok', b: 'ok' })).toBeNull();
  });

  it('enforces required radio-with-textarea must be non-empty string (predefined or custom)', () => {
    const s = schema({
      type: 'radio-with-textarea',
      id: 'q',
      label: 'Q',
      required: true,
      predefined: [
        { value: 'yes', label: 'Yes' },
        { value: 'no', label: 'No' },
      ],
    });
    expect(validateRequired(s, { q: '' })).toBe('Q is required');
    expect(validateRequired(s, { q: '   ' })).toBe('Q is required');
    expect(validateRequired(s, {})).toBe('Q is required');
    expect(validateRequired(s, { q: 'yes' })).toBeNull();
    expect(validateRequired(s, { q: 'custom answer text' })).toBeNull();
  });

  it('skips non-required radio-with-textarea even if empty', () => {
    const s = schema({
      type: 'radio-with-textarea',
      id: 'q',
      label: 'Q',
      predefined: [{ value: 'yes', label: 'Yes' }],
    });
    expect(validateRequired(s, { q: '' })).toBeNull();
    expect(validateRequired(s, {})).toBeNull();
  });

  it('returns the first missing field in declaration order', () => {
    const s = schema(
      { type: 'text', id: 'a', label: 'A', required: true },
      { type: 'checkbox', id: 'b', label: 'B', required: true },
    );
    expect(validateRequired(s, { a: '', b: false })).toBe('A is required');
    expect(validateRequired(s, { a: 'x', b: false })).toBe('Tick the box to continue');
  });
});

describe('validateRequired inside an accordion', () => {
  // Required-ness has to reach through a collapsed accordion, or a required field a
  // user never expanded would submit empty. (06-run-config's dimension list is
  // deliberately NOT required — apply() resolves an empty set to the repository
  // policy — so this covers the wrapper, not that field.)
  const dimensionForm = (defaults: string[]): FormSchema =>
    schema({
      type: 'accordion',
      id: 'reviewDimensionsSection',
      label: 'Review dimensions',
      items: [
        {
          title: 'Dimensions scored',
          fields: [
            {
              type: 'multi-select',
              id: 'reviewDimensions',
              label: 'Score these dimensions',
              required: true,
              options: [
                { value: 'security', label: 'Security' },
                { value: 'accessibility', label: 'Accessibility' },
              ],
              defaults,
            },
          ],
        },
      ],
    });

  it('rejects an empty selection nested in a collapsed section', () => {
    expect(validateRequired(dimensionForm(['security']), { reviewDimensions: [] })).toBe(
      'Score these dimensions is required',
    );
  });

  it('accepts a narrowed but non-empty selection', () => {
    expect(
      validateRequired(dimensionForm(['security']), { reviewDimensions: ['security'] }),
    ).toBeNull();
  });
});

it('requires a nonempty bundle selection', () => {
  const form = schema({
    type: 'bundle-composer',
    id: 'bundles',
    label: 'Selection',
    required: true,
    initialBundles: [],
    credentialOptions: [],
    allowAddGit: true,
    allowAddZip: true,
  });
  expect(validateRequired(form, { bundles: [] })).toBe('Selection is required');
  expect(validateRequired(form, { bundles: [{ id: 'one' }] })).toBeNull();
});

it.each([Infinity, '42'])('refuses %s in a required number field', (n) => {
  const form = schema({ type: 'number', id: 'n', label: 'Count', required: true });
  expect(validateRequired(form, { n })).toBe('Count is required');
});
