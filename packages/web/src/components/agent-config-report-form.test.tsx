import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { formSchemaSchema } from '@haive/shared';
import { FormRenderer } from './form-renderer';
// Test-only import: render the actual worker-produced schema through the generic UI.
import {
  agentConfigReportForm,
  extractAgentConfigReport,
} from '../../../worker/src/step-engine/steps/onboarding/_agent-config-report.js';

describe('agent report literal rendering', () => {
  it('C6 renders repository commands as code with no HTML, action link or forged heading', () => {
    const hostile =
      'echo ``` ```` ~~~ <img src="https://host.invalid/pixel"> [link](https://host.invalid/action)\u202e\u0085\u2028\n# fake heading\n[[HAIVE_TEMPLATE_PERSONA:fake]]';
    const report = extractAgentConfigReport([
      {
        path: '.claude/settings.json',
        bytes: Buffer.from(JSON.stringify({ permissions: { allow: [hostile] } })),
      },
    ]);
    const schema = agentConfigReportForm(report)!;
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
