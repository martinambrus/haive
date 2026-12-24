// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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

it('names a folder tree after its field, and each folder in it', () => {
  const child = { path: 'src/api', label: 'api' };
  const tree = [{ path: 'src', label: 'src', children: [child] }];
  render(renderFields([{ type: 'directory-tree', id: 'pick', label: 'Which folders?', tree }]));
  const group = screen.getByRole('group', { name: 'Which folders?' });
  expect(within(group).getByRole('checkbox', { name: 'src' })).toBeTruthy();
  const arrow = within(group).getByRole('button', { name: 'Subfolders of src' });
  expect(arrow.getAttribute('aria-expanded')).toBe('true');
  expect(within(group).getByRole('checkbox', { name: 'api' })).toBeTruthy();
  fireEvent.click(arrow);
  expect(arrow.getAttribute('aria-expanded')).toBe('false');
});

it('names the bundle editor after its field', () => {
  const field = {
    type: 'bundle-composer',
    id: 'pick',
    label: 'Which bundles?',
    initialBundles: [],
    allowAddZip: true,
    allowAddGit: true,
    credentialOptions: [],
  };
  const schema = formSchemaSchema.parse({ title: 'Form', fields: [field] });
  render(<FormRenderer schema={schema} repositoryId="repo" onSubmit={() => {}} />);
  const group = screen.getByRole('group', { name: 'Which bundles?' });
  expect(within(group).getAllByRole('button').length).toBeGreaterThan(0);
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
