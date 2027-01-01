// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { extractFormDefaults } from '../../../shared/src/step-engine/schemas.js';
import type { FormField, FormSchema } from '@haive/shared';
import { FormRenderer } from './form-renderer';

afterEach(cleanup);
const options = [
  { value: 'first', label: 'First' },
  { value: 'second', label: 'Second' },
];
const fields: FormField[] = [
  { type: 'radio', id: 'radio', label: 'Radio', options },
  { type: 'select', id: 'select', label: 'Select', options },
  { type: 'number', id: 'number', label: 'Number', min: 3 },
];
const schema: FormSchema = { title: 'Defaults', fields };

describe('explicit form defaults', () => {
  it.each(fields)('leaves untouched $type unanswered', async (field) => {
    const submit = vi.fn();
    const { container } = render(
      <FormRenderer schema={{ ...schema, fields: [field] }} onSubmit={submit} />,
    );
    if (field.type === 'radio') {
      expect([...container.querySelectorAll('input')].every((input) => !input.checked)).toBe(true);
    } else if (field.type === 'select') {
      const select = container.querySelector('select')!;
      expect(
        [...select.options].filter((option) => option.selected && option.value === 'first'),
      ).toHaveLength(0);
    } else {
      expect(container.querySelector('input')!.value).toBe('');
    }
    fireEvent.submit(container.querySelector('form')!);
    expect(submit).toHaveBeenCalledWith({});
  });

  it('submits the same untouched keys as server default extraction, including accordion leaves', () => {
    const nested: FormSchema = {
      ...schema,
      fields: [
        ...fields,
        {
          type: 'accordion',
          id: 'group',
          label: 'Group',
          items: [
            {
              title: 'Item',
              fields: [{ type: 'number', id: 'nested', label: 'Nested' }],
            },
          ],
        },
      ],
    };
    const submit = vi.fn();
    const { container } = render(<FormRenderer schema={nested} onSubmit={submit} />);
    fireEvent.submit(container.querySelector('form')!);
    expect(submit).toHaveBeenCalledWith(extractFormDefaults(nested));
  });

  it.each(fields)('renders and sends an explicit $type default', (field) => {
    const value = field.type === 'number' ? 5 : 'second';
    const explicit = { ...field, default: value } as FormField;
    const submit = vi.fn();
    const { container } = render(
      <FormRenderer schema={{ ...schema, fields: [explicit] }} onSubmit={submit} />,
    );
    if (field.type === 'radio')
      expect(container.querySelector<HTMLInputElement>('input[value="second"]')!.checked).toBe(
        true,
      );
    else
      expect(
        container.querySelector<HTMLInputElement | HTMLSelectElement>('input, select')!.value,
      ).toBe(String(value));
    fireEvent.submit(container.querySelector('form')!);
    expect(submit).toHaveBeenCalledWith({ [field.id]: value });
  });

  it.each(['radio', 'select'] as const)(
    'preserves an explicitly chosen empty-string %s option',
    (type) => {
      const submit = vi.fn();
      const { container } = render(
        <FormRenderer
          schema={{
            ...schema,
            fields: [
              {
                type,
                id: 'choice',
                label: 'Choice',
                options: [{ value: '', label: 'None' }, ...options],
              },
            ],
          }}
          onSubmit={submit}
        />,
      );
      const control =
        type === 'select' ? container.querySelector('select')! : container.querySelector('input')!;
      fireEvent.change(control, { target: { value: '' } });
      if (type === 'radio') fireEvent.click(control);
      fireEvent.submit(container.querySelector('form')!);
      expect(submit).toHaveBeenCalledWith({ choice: '' });
    },
  );
  it.each(fields)('requires a person to answer a required $type field', (field) => {
    const submit = vi.fn();
    const { container } = render(
      <FormRenderer
        schema={{ ...schema, fields: [{ ...field, required: true }] }}
        onSubmit={submit}
      />,
    );
    fireEvent.submit(container.querySelector('form')!);
    expect(submit).not.toHaveBeenCalled();
    expect(container.textContent).toContain(`${field.label} is required`);
  });

  it.each([undefined, 'hours'] as const)(
    'omits a number cleared by the person (unit %s)',
    (unit) => {
      const submit = vi.fn();
      const { container } = render(
        <FormRenderer
          schema={{
            ...schema,
            fields: [{ type: 'number', id: 'amount', label: 'Amount', default: 5, unit }],
          }}
          onSubmit={submit}
        />,
      );
      for (const input of container.querySelectorAll('input'))
        fireEvent.change(input, { target: { value: '' } });
      fireEvent.submit(container.querySelector('form')!);
      expect(submit).toHaveBeenCalledWith({});
    },
  );

  it('keeps initial overrides and zero defaults', () => {
    const submit = vi.fn();
    const { container } = render(
      <FormRenderer
        schema={{
          ...schema,
          fields: [...fields, { type: 'number', id: 'zero', label: 'Zero', default: 0 }],
        }}
        initialValues={{ radio: 'second', select: 'second', number: 7 }}
        onSubmit={submit}
      />,
    );
    fireEvent.submit(container.querySelector('form')!);
    expect(submit).toHaveBeenCalledWith({ radio: 'second', select: 'second', number: 7, zero: 0 });
  });

  it('keeps a placeholder separate even when its preferred value is an option', () => {
    const submit = vi.fn();
    const { container } = render(
      <FormRenderer
        schema={{
          ...schema,
          fields: [
            {
              type: 'select',
              id: 'choice',
              label: 'Choice',
              options: [{ value: '__haive_unanswered__', label: 'Real choice' }],
            },
          ],
        }}
        onSubmit={submit}
      />,
    );
    const select = container.querySelector('select')!;
    expect(select.value).not.toBe('__haive_unanswered__');
    fireEvent.change(select, { target: { value: '__haive_unanswered__' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(submit).toHaveBeenCalledWith({ choice: '__haive_unanswered__' });
  });
});
