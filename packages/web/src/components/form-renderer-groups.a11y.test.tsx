// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { formSchemaSchema } from '@haive/shared/schemas';
import { FormRenderer, type FormValues } from './form-renderer';

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];

function renderFields(fields: object[], initialValues: FormValues = {}) {
  const schema = formSchemaSchema.parse({ title: 'Form', fields });
  return <FormRenderer schema={schema} initialValues={initialValues} onSubmit={() => {}} />;
}

afterEach(cleanup);

it('names a radio group after its field', () => {
  render(renderFields([{ type: 'radio', id: 'pick', label: 'Which one?', options }]));
  const group = screen.getByRole('radiogroup', { name: 'Which one?' });
  expect(within(group).getAllByRole('radio')).toHaveLength(2);
});

it('names a radio group with a custom answer, and the custom answer box', () => {
  render(
    renderFields(
      [{ type: 'radio-with-textarea', id: 'pick', label: 'Which one?', predefined: options }],
      { pick: 'something else' },
    ),
  );
  const group = screen.getByRole('radiogroup', { name: 'Which one?' });
  expect(within(group).getAllByRole('radio')).toHaveLength(3);
  expect(within(group).getByRole('textbox', { name: 'Custom answer' })).toBeTruthy();
});

it('names a list of checkboxes after its field', () => {
  render(renderFields([{ type: 'multi-select', id: 'pick', label: 'Which ones?', options }]));
  const group = screen.getByRole('group', { name: 'Which ones?' });
  expect(within(group).getAllByRole('checkbox')).toHaveLength(2);
});

it('names a dropdown with a custom answer, and the custom answer box', () => {
  render(
    renderFields(
      [{ type: 'select-with-text', id: 'pick', label: 'Which one?', predefined: options }],
      { pick: 'something else' },
    ),
  );
  expect(screen.getByRole('combobox', { name: 'Which one?' })).toBeTruthy();
  expect(screen.getByRole('textbox', { name: 'Which one?' })).toBeTruthy();
});

it('keeps two forms with the same field id apart', () => {
  render(
    <>
      {renderFields([{ type: 'radio', id: 'pick', label: 'First?', options }])}
      {renderFields([{ type: 'radio', id: 'pick', label: 'Second?', options }])}
    </>,
  );
  expect(screen.getByRole('radiogroup', { name: 'First?' })).toBeTruthy();
  expect(screen.getByRole('radiogroup', { name: 'Second?' })).toBeTruthy();
});

it('keeps two dropdowns with the same field id apart', () => {
  const dropdown = (label: string) =>
    renderFields([{ type: 'select-with-text', id: 'pick', label, predefined: options }]);
  render(
    <>
      {dropdown('First?')}
      {dropdown('Second?')}
    </>,
  );
  const second = screen.getByRole('combobox', { name: 'Second?' });
  expect(second).not.toBe(screen.getByRole('combobox', { name: 'First?' }));
  expect((screen.getByText('Second?') as HTMLLabelElement).control).toBe(second);
});
