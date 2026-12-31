import { describe, it, expect } from 'vitest';
import type { FormSchema } from '../schemas/form.js';
import { formSchemaSchema, isFieldVisible } from '../schemas/form.js';
import { validateFormValues } from './schemas.js';

/** The exact shape that failed a live task: a required text field gated behind an
 *  unticked checkbox (11a-gate-4-push's `remoteUrl` behind `push`). */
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

describe('validateFormValues honors visibleWhen', () => {
  it('does not require a field the predicate hides', () => {
    // Declining the push is an input 11a-gate-4-push's apply() explicitly handles
    // (`if (!values.push) return ... 'push skipped'`). Before the fix this failed with
    // `remoteUrl: required` and took the whole task to `failed`.
    const res = validateFormValues(gateSchema, { push: false });
    expect(res.success).toBe(true);
  });

  it('still requires the field once the predicate shows it', () => {
    const res = validateFormValues(gateSchema, { push: true });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.issues).toContain('remoteUrl: required');
  });

  it('accepts the field when shown and supplied', () => {
    const res = validateFormValues(gateSchema, {
      push: true,
      remoteUrl: 'https://example.com/o/r.git',
    });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.remoteUrl).toBe('https://example.com/o/r.git');
  });

  it('leaves an ungated required field enforced', () => {
    const schema: FormSchema = {
      title: 't',
      fields: [{ type: 'text', id: 'name', label: 'Name', required: true }],
    };
    const res = validateFormValues(schema, {});
    expect(res.success).toBe(false);
    if (!res.success) expect(res.issues).toContain('name: required');
  });

  it('honors notEquals gating', () => {
    const schema: FormSchema = {
      title: 't',
      fields: [
        {
          type: 'text',
          id: 'reason',
          label: 'Reason',
          required: true,
          visibleWhen: { field: 'mode', notEquals: 'skip' },
        },
        { type: 'text', id: 'mode', label: 'Mode' },
      ],
    };
    expect(validateFormValues(schema, { mode: 'skip' }).success).toBe(true);
    expect(validateFormValues(schema, { mode: 'run' }).success).toBe(false);
  });

  it('honors `in` gating across several choices of one select', () => {
    // 04-tooling-infrastructure's shape: one connection string that two of the four
    // RAG modes need and the other two must not be asked for.
    const schema: FormSchema = {
      title: 't',
      fields: [
        {
          type: 'text',
          id: 'ragConnectionString',
          label: 'Connection string',
          required: true,
          visibleWhen: { field: 'ragMode', in: ['ddev', 'external'] },
        },
        { type: 'text', id: 'ragMode', label: 'Mode' },
      ],
    };
    expect(validateFormValues(schema, { ragMode: 'internal' }).success).toBe(true);
    expect(validateFormValues(schema, { ragMode: 'none' }).success).toBe(true);
    expect(validateFormValues(schema, { ragMode: 'ddev' }).success).toBe(false);
    expect(validateFormValues(schema, { ragMode: 'external' }).success).toBe(false);
    expect(
      validateFormValues(schema, { ragMode: 'ddev', ragConnectionString: 'postgres://h/d' })
        .success,
    ).toBe(true);
  });
});

describe('isFieldVisible', () => {
  const f = (vw?: {
    field: string;
    equals?: string | boolean;
    notEquals?: string | boolean;
    in?: string[];
  }) => ({ visibleWhen: vw });

  it('shows a field with no predicate', () => {
    expect(isFieldVisible(f(), {})).toBe(true);
  });

  it('compares with strict equality, so booleans and strings do not cross over', () => {
    expect(isFieldVisible(f({ field: 'p', equals: true }), { p: true })).toBe(true);
    expect(isFieldVisible(f({ field: 'p', equals: true }), { p: 'true' })).toBe(false);
  });

  it('treats an absent parent value as not matching an equals predicate', () => {
    expect(isFieldVisible(f({ field: 'p', equals: true }), {})).toBe(false);
  });

  it('matches any member of an `in` set, and nothing else', () => {
    const vw = { field: 'p', in: ['ddev', 'external'] };
    expect(isFieldVisible(f(vw), { p: 'ddev' })).toBe(true);
    expect(isFieldVisible(f(vw), { p: 'external' })).toBe(true);
    expect(isFieldVisible(f(vw), { p: 'internal' })).toBe(false);
    // Absent, and non-string values, must not match — `in` is string-only.
    expect(isFieldVisible(f(vw), {})).toBe(false);
    expect(isFieldVisible(f({ field: 'p', in: ['true'] }), { p: true })).toBe(false);
  });
});

describe('a hidden textarea', () => {
  const schema: FormSchema = {
    title: 't',
    fields: [
      { type: 'textarea', id: 'message', label: 'Message' },
      { type: 'textarea', id: 'draft', label: 'Editor state', hidden: true },
    ],
  };

  it('is never visible, whatever its predicate says', () => {
    const [, hidden] = schema.fields;
    expect(isFieldVisible(hidden!, {})).toBe(false);
    const gated = { ...hidden!, visibleWhen: { field: 'p', equals: true } };
    expect(isFieldVisible(gated, { p: true })).toBe(false);
  });

  it('is kept by the schema that parses a stored form', () => {
    const parsed = formSchemaSchema.parse(schema);
    expect(parsed.fields.map((f) => (f.type === 'textarea' ? f.hidden : undefined))).toEqual([
      undefined,
      true,
    ]);
  });

  it('is not required of the person, but a value it is sent still reaches the step', () => {
    const required: FormSchema = {
      title: 't',
      fields: [
        { type: 'textarea', id: 'draft', label: 'Editor state', required: true, hidden: true },
      ],
    };
    expect(validateFormValues(required, {}).success).toBe(true);
    const res = validateFormValues(required, { draft: '{"slug":"x"}' });
    expect(res.success && res.data.draft).toBe('{"slug":"x"}');
  });
});

it('uses select defaults for required text, but does not restore an explicitly cleared version', () => {
  const schema = formSchemaSchema.parse({
    title: 'Versions',
    fields: [
      {
        type: 'text',
        id: 'version',
        label: 'Version',
        default: '8.0',
        requiredWhen: [{ field: 'tool', equals: 'ddev' }],
      },
      {
        type: 'select',
        id: 'tool',
        label: 'Tool',
        default: 'ddev',
        options: [{ value: 'ddev', label: 'DDEV' }],
      },
    ],
  });
  expect(validateFormValues(schema, {})).toMatchObject({ success: true, data: { version: '8.0' } });
  for (const version of ['', null, '  ']) {
    expect(validateFormValues(schema, { version })).toEqual({
      success: false,
      issues: ['Version is required'],
    });
  }
});

describe('validateFormValues inside a conditional accordion', () => {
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
            fields: [
              { type: 'text', id: 'city', label: 'City', required: true, default: 'Oslo' },
              {
                type: 'text',
                id: 'street',
                label: 'Street',
                requiredWhen: [{ field: 'city', equals: 'Oslo' }],
              },
            ],
          },
        ],
      },
    ],
  };

  it('keeps defaults without enforcing either requirement while hidden', () => {
    expect(validateFormValues(schema, { ship: false })).toEqual({
      success: true,
      data: { ship: false, city: 'Oslo', street: null },
    });
  });

  it('enforces both kinds of requirement when shown', () => {
    expect(validateFormValues(schema, { ship: true })).toEqual({
      success: false,
      issues: ['city: required'],
    });
    expect(validateFormValues(schema, { ship: true, city: 'Oslo' })).toEqual({
      success: false,
      issues: ['Street is required'],
    });
  });
});
