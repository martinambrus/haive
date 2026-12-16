import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { formSchemaSchema, type FormSchema } from '@haive/shared';
import { FormRenderer } from './form-renderer';
describe('agent report literal rendering', () => {
  it('C6 renders repository commands as code with no HTML, action link or forged heading', () => {
    // Literal worker-shaped fixture: content-sized fence around escaped JSON repository text.
    const schema: FormSchema = {
      title: 'Agent configuration report',
      infoSections: [
        {
          title: 'Permission allows',
          body:
            '`````\n.claude/settings.json\n' +
            '{"scope":"permissions.allow","index":0,"allow":"echo ``` ```` ~~~ <img src=\\"https://host.invalid/pixel\\"> [link](https://host.invalid/action)\\\\u202e\\\\u0085\\\\u2028\\\\u000a# fake heading\\\\u000a[[HAIVE_TEMPLATE_PERSONA:fake]]"}' +
            '\n`````',
        },
      ],
      fields: [
        { id: 'acknowledged', type: 'checkbox', label: 'I have read this report', default: false },
      ],
    };
    expect(formSchemaSchema.safeParse(schema).success).toBe(true);
    const html = renderToStaticMarkup(<FormRenderer schema={schema} onSubmit={() => {}} />);
    expect(html).toContain('<pre');
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href="https://host.invalid/action"');
    expect(html).not.toMatch(/<h[1-6][^>]*>fake heading/);
    expect(html).toContain('\\u202e');
    expect(html).not.toContain('\u202e');
  });
});
