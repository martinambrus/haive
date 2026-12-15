import { expect, it, vi } from 'vitest';
vi.mock('../src/templates/rtk-settings.js', async (original) => ({
  ...(await original<any>()),
  RTK_HOOK_CLAUDE_COMMAND: 'rtk hook template-control',
}));
import { RTK_HOOK_CLAUDE_COMMAND } from '../src/templates/rtk-settings.js';
import { projectClaudeSettings } from '../src/tooling/project-tooling.js';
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
