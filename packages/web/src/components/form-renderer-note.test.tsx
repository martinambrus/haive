import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FormSchema } from '@haive/shared';
import { FormRenderer } from './form-renderer';

it.each([undefined, 'info', 'warning'] as const)(
  'renders a plain heading above the markdown body for a %s note',
  (variant) => {
    const schema: FormSchema = {
      title: 'Review',
      fields: [
        { type: 'note', id: 'status', label: '**Origin**', body: 'Check **access**.', variant },
      ],
    };
    const html = renderToStaticMarkup(<FormRenderer schema={schema} onSubmit={() => {}} />);
    expect(html).toMatch(/<h4[^>]*>\*\*Origin\*\*<\/h4>.*Check <strong>access<\/strong>/s);
  },
);
