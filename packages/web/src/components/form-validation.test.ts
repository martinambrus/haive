import { describe, it, expect } from 'vitest';
import type { FormSchema } from '@haive/shared';
import { validateRequired } from './form-validation';

/** The shape that fails without a visibility check: a required text field the
 *  renderer hides. Submitting was blocked by an error naming a field that is not
 *  on screen, with nothing the user could do about it. */
const gateSchema: FormSchema = {
  title: 'Gate 4: Push',
  fields: [
    {
      type: 'text',
      id: 'remoteUrl',
      label: 'Origin remote URL',
      required: true,
      visibleWhen: { field: 'push', equals: true },
    },
    { type: 'checkbox', id: 'push', label: 'Add origin and push', default: false },
  ],
};

describe('validateRequired honors visibleWhen', () => {
  it('does not require a field the predicate hides', () => {
    expect(validateRequired(gateSchema, { push: false })).toBeNull();
  });

  it('still requires the field once the predicate shows it', () => {
    expect(validateRequired(gateSchema, { push: true })).toBe('Origin remote URL is required');
  });

  it('accepts the field when shown and supplied', () => {
    expect(
      validateRequired(gateSchema, { push: true, remoteUrl: 'https://e.com/r.git' }),
    ).toBeNull();
  });

  it('leaves an ungated required field enforced', () => {
    const schema: FormSchema = {
      title: 't',
      fields: [{ type: 'text', id: 'name', label: 'Name', required: true }],
    };
    expect(validateRequired(schema, {})).toBe('Name is required');
  });

  it('honors an `in` set — the RAG connection string shape', () => {
    const schema: FormSchema = {
      title: 't',
      fields: [
        {
          type: 'text',
          id: 'ragConnectionString',
          label: 'PostgreSQL connection string',
          required: true,
          visibleWhen: { field: 'ragMode', in: ['ddev', 'external'] },
        },
        { type: 'text', id: 'ragMode', label: 'Mode' },
      ],
    };
    expect(validateRequired(schema, { ragMode: 'internal' })).toBeNull();
    expect(validateRequired(schema, { ragMode: 'none' })).toBeNull();
    expect(validateRequired(schema, { ragMode: 'ddev' })).toBe(
      'PostgreSQL connection string is required',
    );
    expect(
      validateRequired(schema, { ragMode: 'ddev', ragConnectionString: 'postgres://h/d' }),
    ).toBeNull();
  });
});

it('requires a database version only while both select conditions match', () => {
  const schema: FormSchema = {
    title: 'Dependencies',
    fields: [
      {
        type: 'text',
        id: 'databaseVersion',
        label: 'Database version',
        requiredWhen: [
          { field: 'containerTool', equals: 'ddev' },
          { field: 'databaseKind', in: ['mysql', 'mariadb', 'postgres'] },
        ],
      },
    ],
  };
  const blank = { containerTool: 'ddev', databaseKind: 'mysql', databaseVersion: '  ' };
  expect(validateRequired(schema, blank)).toBe('Database version is required');
  expect(validateRequired(schema, { ...blank, containerTool: 'docker' })).toBeNull();
  expect(validateRequired(schema, { ...blank, databaseKind: 'sqlite' })).toBeNull();
  expect(validateRequired(schema, { ...blank, databaseVersion: '8.0' })).toBeNull();
});

it('requires a leaf only when its accordion is visible', () => {
  const schema: FormSchema = {
    title: 'Delivery',
    fields: [
      { type: 'checkbox', id: 'ship', label: 'Ship' },
      {
        type: 'accordion',
        id: 'address',
        label: 'Address',
        visibleWhen: { field: 'ship', equals: true },
        items: [
          {
            title: 'Destination',
            fields: [{ type: 'text', id: 'city', label: 'City', required: true }],
          },
        ],
      },
    ],
  };
  expect(validateRequired(schema, { ship: false })).toBeNull();
  expect(validateRequired(schema, { ship: true })).toBe('City is required');
  expect(validateRequired(schema, { ship: true, city: 'Oslo' })).toBeNull();
});

it.each(['text', 'textarea'] as const)(
  'checks the untrimmed UTF-16 length of optional %s',
  (type) => {
    const schema: FormSchema = {
      title: 'Review',
      fields: [{ type, id: 'reply', label: 'Your answer', maxLength: 3 }],
    };
    expect(validateRequired(schema, {})).toBeNull();
    expect(validateRequired(schema, { reply: '🌱 ' })).toBeNull();
    expect(validateRequired(schema, { reply: ' 🌱 ' })).toBe(
      'Your answer must be at most 3 characters',
    );
  },
);

it('checks the length of a hidden answer that the form still submits', () => {
  const schema: FormSchema = {
    title: 'Review',
    fields: [
      { type: 'textarea', id: 'draft', label: 'Draft', hidden: true, maxLength: 2, default: 'abc' },
    ],
  };
  expect(validateRequired(schema, { draft: 'xyz' })).toBe('Draft must be at most 2 characters');
  expect(validateRequired(schema, { draft: '' })).toBe('Draft must be at most 2 characters');
});
