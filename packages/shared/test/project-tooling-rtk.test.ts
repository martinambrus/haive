import { expect, it, vi } from 'vitest';
vi.mock('../src/templates/rtk-settings.js', async (original) => ({
  ...(await original<any>()),
  RTK_HOOK_CLAUDE_COMMAND: 'rtk hook template-control',
  RTK_HOOK_GEMINI_COMMAND: 'rtk hook gemini-template-control',
}));
import { RTK_HOOK_CLAUDE_COMMAND, RTK_HOOK_GEMINI_COMMAND } from '../src/templates/rtk-settings.js';
import { projectClaudeSettings, projectGeminiSettings } from '../src/tooling/project-tooling.js';
it('normalizes the command supplied by the RTK template contract', () => {
  const inputs = [
    {
      path: '.claude/settings.json',
      bytes: Buffer.from(
        JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: 'Bash', hooks: [{ type: 'command', command: RTK_HOOK_CLAUDE_COMMAND }] },
            ],
          },
        }),
      ),
    },
  ];
  expect(projectClaudeSettings(inputs, {}, {}).hooks).toBeUndefined();
});

it('normalizes Gemini using its template command while preserving augmented hooks', () => {
  const entry = {
    matcher: 'run_shell_command',
    hooks: [{ type: 'command', command: RTK_HOOK_GEMINI_COMMAND }],
  };
  const project = (group: unknown) =>
    projectGeminiSettings([
      {
        path: '.gemini/settings.json',
        bytes: Buffer.from(JSON.stringify({ hooks: { BeforeTool: [group] } })),
      },
    ]);
  expect(project(entry)).toEqual({});
  const augmented = { ...entry, sequential: false };
  expect(project(augmented).hooks).toEqual({ BeforeTool: [augmented] });
});
