import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FormSchema } from '@haive/shared';
import { FormRenderer } from './form-renderer';

it('sets maxLength on both native controls only when configured', () => {
  const schema: FormSchema = {
    title: 'Review',
    fields: [
      { type: 'text', id: 'title', label: 'Title', maxLength: 12 },
      { type: 'textarea', id: 'reply', label: 'Your answer', maxLength: 42 },
      { type: 'text', id: 'other', label: 'Other' },
    ],
  };
  const html = renderToStaticMarkup(<FormRenderer schema={schema} onSubmit={() => {}} />);
  expect(html).toMatch(/<input\b[^>]*maxlength="12"/i);
  expect(html).toMatch(/<textarea\b[^>]*maxlength="42"/i);
  expect(html.match(/maxlength=/gi)).toHaveLength(2);
});
