import {
  WORKTREE_GIT_BOUNDARY_PROMPT,
  WORKTREE_GIT_BOUNDARY_MARKER,
} from '../repo/worktree-git-boundary.js';
import {
  SANDBOX_TOOLCHAIN_MARKER,
  leadingHaiveBlocks,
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
  for (const { marker, block } of leadingHaiveBlocks(prompt)) {
    if (block === null) {
      if (marker === WORKTREE_GIT_BOUNDARY_MARKER || marker === SANDBOX_TOOLCHAIN_MARKER)
        throw new Error('Malformed owned capture block');
      break;
    }
    blocks.push({ marker, text: block });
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
