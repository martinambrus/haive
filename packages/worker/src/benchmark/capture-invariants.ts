import {
  WORKTREE_GIT_BOUNDARY_PROMPT,
  WORKTREE_GIT_BOUNDARY_MARKER,
} from '../repo/worktree-git-boundary.js';
import {
  SANDBOX_TOOLCHAIN_MARKER,
  sandboxToolchainBlock,
  withSandboxToolchain,
} from '../sandbox/toolchain-prompt.js';
import type { FrozenReadSet } from './manifest-inputs.js';

/** Inspect only Haive's leading owned block sequence. Quoted blocks in the body remain data. */
export function assertCapturePrompt(
  prompt: string,
  runtime: Pick<FrozenReadSet['runtime'], 'image' | 'worktreeGitBoundary' | 'toolchain'>,
) {
  const blocks: { marker: string; text: string }[] = [];
  const opener = /<haive_\w+>/y;
  let at = 0;
  for (;;) {
    opener.lastIndex = at;
    const marker = opener.exec(prompt)?.[0];
    if (!marker) break;
    const close = `\n</${marker.slice(1)}`;
    let end = prompt.indexOf(close, at + marker.length);
    while (end !== -1 && end + close.length < prompt.length && prompt[end + close.length] !== '\n')
      end = prompt.indexOf(close, end + 1);
    if (end === -1) throw new Error('Malformed owned capture block');
    blocks.push({ marker, text: prompt.slice(at, end + close.length) });
    at = end + close.length;
    while (prompt[at] === '\n') at++;
  }
  const boundary = blocks.filter((b) => b.marker === WORKTREE_GIT_BOUNDARY_MARKER);
  if (
    runtime.worktreeGitBoundary
      ? boundary.length !== 1 || boundary[0]!.text !== WORKTREE_GIT_BOUNDARY_PROMPT
      : boundary.length !== 0
  )
    throw new Error('Captured worktree boundary block mismatch');
  const toolchain = blocks.filter((b) => b.marker === SANDBOX_TOOLCHAIN_MARKER);
  const expected = sandboxToolchainBlock(withSandboxToolchain('', runtime.toolchain));
  if (expected ? toolchain.length !== 1 || toolchain[0]!.text !== expected : toolchain.length !== 0)
    throw new Error('Captured sandbox toolchain block mismatch');
  // The dispatcher prepends in reverse order. A target block moved across another owned
  // block is not at its production position even when its complete bytes are unchanged.
  const order = [
    '<haive_agent_rules>',
    '<haive_house_rules>',
    '<haive_model_capability_boundary>',
    '<haive_global_kb_index>',
    SANDBOX_TOOLCHAIN_MARKER,
    '<haive_app_reach>',
    '<haive_mcp_surface>',
    '<haive_ddev_generated_boundary>',
    WORKTREE_GIT_BOUNDARY_MARKER,
  ];
  let prior = -1;
  for (const block of blocks) {
    const index = order.indexOf(block.marker);
    if (index < 0) continue;
    if (index < prior) throw new Error('Captured owned block position mismatch');
    prior = index;
  }
}
