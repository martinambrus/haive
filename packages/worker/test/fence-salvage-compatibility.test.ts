import { expect, it } from 'vitest';
import {
  extractFencedJson,
  parseJsonLoose,
  parseJsonLooseValidated,
} from '../src/step-engine/steps/_fenced-json.js';
import { parseLlmAgentOutputWithDiagnostic } from '../src/step-engine/steps/onboarding/06_5-agent-discovery.js';
import { parseSkillEntries } from '../src/step-engine/steps/onboarding/09_5-skill-generation.js';
import { runSequentialSubAgent } from '../src/cli-executor/sub-agent-runner.js';
import { conversationalReply } from '../src/step-engine/steps/plan/_plan-prompt.js';
import { splitIntoBlocks } from '../src/step-engine/steps/kb-author/_citation-scrub.js';

const report = '{"predefined":{"real":true},"custom":[]}';
const layouts = [
  ['json colon', '```json:\n' + report + '\n```'],
  ['markdown label', '```markdown\n' + report + '\n```'],
  ['inline after braces', 'Updated app/{models}. Result: ```json\n' + report + '\n```'],
  ['inline after brackets', 'Marked [final]. Result: ```json\n' + report + '\n```'],
  ['indented four spaces', 'app/{models}\n    ```json\n' + report + '\n    ```'],
  ['jsonc trailing comma', 'Config {"a":1}\n```jsonc\n' + report.replace('[]}', '[],}') + '\n```'],
  ['prose opener', '```yaml is what I meant\n' + report],
  ['unclosed bash', '```bash\nnever closed\n```json\n' + report],
];
it.each(layouts)('JSON salvage keeps reading %s', (_name, text) => {
  expect(parseJsonLoose(text!)).toEqual(JSON.parse(report));
  expect(parseJsonLooseValidated(text!, (v) => v)).toEqual(JSON.parse(report));
  // Only syntactically valid JSON is promised by extractFencedJson.
  expect(extractFencedJson(text!)).toBe(
    text!.includes('jsonc') ? report.replace('[]}', '[],}') : report,
  );
});
it.each([layouts[1]!, layouts[2]!, layouts[4]!])(
  'agent discovery keeps reading %s',
  (_name, text) => {
    expect(parseLlmAgentOutputWithDiagnostic(text!).result?.predefined).toEqual({ real: true });
  },
);
const skill = (id: string) => ({ id, title: id, description: id, overview: id });
const one = JSON.stringify(skill('one'));
const two = JSON.stringify(skill('two'));
it.each([
  ['two unfenced objects', one + '\n' + two],
  ['two fenced objects', '```json\n' + one + '\n' + two + '\n```'],
  [
    'two wrappers',
    JSON.stringify({ skills: [skill('one')] }) + '\n' + JSON.stringify({ skills: [skill('two')] }),
  ],
  ['two unlabelled objects', '```\n' + one + '\n' + two + '\n```'],
])('skill generation keeps every skill in %s', (_name, text) => {
  expect(parseSkillEntries(text).map((s) => s.id)).toEqual(['one', 'two']);
});
it.each(['', 'text'])('skill generation ignores %s examples when json answers exist', (label) => {
  const text =
    '```' +
    label +
    '\n' +
    JSON.stringify({ skills: [skill('example')] }) +
    '\n```\n```json\n' +
    JSON.stringify({ skills: [skill('real')] }) +
    '\n```';
  expect(parseSkillEntries(text).map((s) => s.id)).toEqual(['real']);
});
it.each([
  ['inline', 'Result: ```json\n{"real":true}\n```', { real: true }],
  ['glued close', '```json\n{"real":true}```', { real: true }],
  ['one line', '```json {"real":true}```', { real: true }],
  ['indented', '    ```json\n{"real":true}\n    ```', { real: true }],
  ['jsonc', '```jsonc\n{"real":true}\n```', { __rawFence: 'c\n{"real":true}\n' }],
])('sub-agent synthesis keeps reading %s', async (_name, raw, expected) => {
  const result = await runSequentialSubAgent(
    { mode: 'sequential', steps: [], synthesis: { id: 's', prompt: 'p', expectJsonOutput: true } },
    () => ({ command: 'stub', args: [], env: {} }),
    async () => ({
      stdout: raw as string,
      stderr: '',
      exitCode: 0,
      durationMs: 1,
      timedOut: false,
      resolvedCommand: 'stub',
      wrapperId: null,
    }),
  );
  expect(result.synthesis).toEqual(expected);
});
it.each([
  [
    'inline',
    'Here is the patch: ```json\n{"ops":[]}\n```\nShould I apply it?',
    'Here is the patch: \nShould I apply it?',
  ],
  ['glued close', '```json\n{"ops":[]}```\nShould I apply it?', 'Should I apply it?'],
  ['indented', '    ```json\n{"ops":[]}\n    ```\nShould I apply it?', 'Should I apply it?'],
])('a conversational reply keeps words after %s payloads', (_name, text, expected) => {
  expect(conversationalReply(text!)).toBe(expected);
});
it('citation scrub keeps an indented citation block intact', () => {
  const block = '    ```sh\n    echo same\n\n    echo same\n    ```';
  expect(splitIntoBlocks(block + '\n\nafter')).toEqual([block, 'after']);
});
