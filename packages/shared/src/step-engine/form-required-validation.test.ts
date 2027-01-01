import { expect, it } from 'vitest';
import type { FormField, FormSchema } from '../schemas/form.js';
import { validateFormValues } from './schemas.js';

const required = { id: 'value', label: 'Answer', required: true };
const bundle: FormField = {
  ...required,
  type: 'bundle-composer',
  initialBundles: [],
  credentialOptions: [],
  allowAddGit: true,
  allowAddZip: true,
};

function strict(field: FormField, value: unknown) {
  return validateFormValues(
    { title: 'Review', fields: [field] },
    { value },
    { strictRequired: true },
  );
}

it.each<[FormField, unknown]>([
  [{ ...required, type: 'text' }, '   '],
  [{ ...required, type: 'textarea' }, '\n'],
  [{ ...required, type: 'checkbox' }, false],
  [{ ...required, type: 'multi-select', options: [] }, []],
  [{ ...required, type: 'directory-tree', tree: [] }, []],
  [bundle, []],
  [{ ...required, type: 'number' }, Infinity],
])('rejects an invalid required $type only for human submissions', (field, value) => {
  const message = field.type === 'checkbox' ? 'Tick the box to continue' : 'Answer is required';
  expect(strict(field, value)).toEqual({ success: false, issues: [`value: ${message}`] });
  expect(validateFormValues({ title: 'Review', fields: [field] }, { value })).toEqual({
    success: true,
    data: { value },
  });
});

it('keeps accepted values intact and still checks bundle entries', () => {
  const value = [{ id: 'one', name: 'First' }];
  expect(strict(bundle, value)).toEqual({ success: true, data: { value } });
  expect(strict(bundle, [{}]).success).toBe(false);
  expect(strict({ ...required, type: 'number' }, 0).success).toBe(true);
  expect(strict({ ...required, type: 'number' }, '42').success).toBe(false);
  const upload = { ...required, type: 'file-upload' } as const;
  expect(strict(upload, {}).success).toBe(true);
  expect(strict(upload, '').success).toBe(false);
});

it('defers conditional text until defaults resolve and ignores hidden requirements', () => {
  const schema: FormSchema = {
    title: 'Delivery',
    fields: [
      { type: 'textarea', ...required, hidden: true },
      {
        type: 'accordion',
        id: 'address',
        label: 'Address',
        visibleWhen: { field: 'ship', equals: true },
        items: [
          {
            title: 'Destination',
            fields: [{ type: 'text', id: 'city', label: 'City', required: true, default: 'Oslo' }],
          },
        ],
      },
      {
        type: 'text',
        id: 'reply',
        label: 'Reply',
        default: 'Yes',
        requiredWhen: [{ field: 'city', equals: 'Oslo' }],
      },
    ],
  };
  expect(validateFormValues(schema, {}, { strictRequired: true })).toMatchObject({
    success: true,
    data: { city: 'Oslo', reply: 'Yes' },
  });
  expect(validateFormValues(schema, { reply: '' }, { strictRequired: true })).toEqual({
    success: false,
    issues: ['reply: Reply is required'],
  });
});
