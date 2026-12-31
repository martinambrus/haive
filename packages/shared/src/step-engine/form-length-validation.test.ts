import { describe, expect, it } from 'vitest';
import { formSchemaSchema, type FormSchema } from '../schemas/form.js';
import { validateFormValues } from './schemas.js';

describe.each(['text', 'textarea'] as const)('%s maxLength', (type) => {
  const field = { type, id: 'reply', label: 'Your answer' };
  const schema: FormSchema = { title: 'Review', fields: [{ ...field, maxLength: 3 }] };

  it('preserves a positive integer and allows the limit to be omitted', () => {
    expect(formSchemaSchema.parse(schema)).toEqual(schema);
    expect(formSchemaSchema.parse({ title: 'Review', fields: [field] }).fields).toEqual([field]);
  });

  it.each([0, -1, 1.5, '3', null])('refuses an invalid limit of %j', (maxLength) => {
    expect(
      formSchemaSchema.safeParse({ title: 'Review', fields: [{ ...field, maxLength }] }).success,
    ).toBe(false);
  });

  it('counts UTF-16 code units without trimming an optional answer', () => {
    expect(validateFormValues(schema, { reply: '🌱 ' })).toEqual({
      success: true,
      data: { reply: '🌱 ' },
    });
    expect(validateFormValues(schema, { reply: ' 🌱 ' })).toEqual({
      success: false,
      issues: ['Your answer must be at most 3 characters'],
    });
  });
});

it('checks a supplied hidden value and a restored default before they reach apply', () => {
  const schema: FormSchema = {
    title: 'Review',
    fields: [
      { type: 'textarea', id: 'draft', label: 'Draft', hidden: true, maxLength: 2, default: 'abc' },
    ],
  };
  for (const values of [{ draft: 'xyz' }, {}]) {
    expect(validateFormValues(schema, values)).toEqual({
      success: false,
      issues: ['Draft must be at most 2 characters'],
    });
  }
});
