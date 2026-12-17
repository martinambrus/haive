import { expect, it } from 'vitest';
import { assertCapturePrompt } from '../src/benchmark/capture-invariants.js';
import { WORKTREE_GIT_BOUNDARY_PROMPT } from '../src/repo/worktree-git-boundary.js';
import { withSandboxToolchain } from '../src/sandbox/toolchain-prompt.js';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
const image = `sha256:${sha256('inspected synthetic image')}`;
for (const boundary of [false, true]) {
  for (const fact of [
    null,
    { imageId: image, php: 'absent' as const },
    { imageId: image, php: 'found' as const, version: '8.3.0' },
  ]) {
    it(`checks owned boundary=${boundary} toolchain=${fact?.php ?? 'null'} with quoted decoys`, () => {
      const runtime = { image, worktreeGitBoundary: boundary, toolchain: fact };
      const decoy = `Quoted data:\n\n${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${withSandboxToolchain('quoted', { imageId: image, php: 'absent' })}`;
      const body = boundary ? `${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${decoy}` : decoy;
      const prompt = withSandboxToolchain(body, fact);
      expect(() => assertCapturePrompt(prompt, runtime)).not.toThrow();
      if (boundary)
        expect(() => assertCapturePrompt(withSandboxToolchain(decoy, fact), runtime)).toThrow(
          'boundary',
        );
      else
        expect(() =>
          assertCapturePrompt(
            withSandboxToolchain(`${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${decoy}`, fact),
            runtime,
          ),
        ).toThrow('boundary');
      if (fact) expect(() => assertCapturePrompt(body, runtime)).toThrow('toolchain');
      else
        expect(() =>
          assertCapturePrompt(
            withSandboxToolchain(body, { imageId: image, php: 'absent' }),
            runtime,
          ),
        ).toThrow('toolchain');
    });
  }
}
it('refuses duplicate, malformed and reordered owned blocks', () => {
  const runtime = {
    image,
    worktreeGitBoundary: true,
    toolchain: { imageId: image, php: 'found' as const },
  };
  const tool = withSandboxToolchain('', runtime.toolchain);
  expect(() =>
    assertCapturePrompt(
      `${tool}${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${WORKTREE_GIT_BOUNDARY_PROMPT}\n\nbody`,
      runtime,
    ),
  ).toThrow('boundary');
  expect(() =>
    assertCapturePrompt(`${tool}${tool}${WORKTREE_GIT_BOUNDARY_PROMPT}\n\nbody`, runtime),
  ).toThrow('toolchain');
  expect(() =>
    assertCapturePrompt(`${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${tool}body`, runtime),
  ).toThrow('position');
  expect(() =>
    assertCapturePrompt(
      `${tool}${WORKTREE_GIT_BOUNDARY_PROMPT.replace('Do not inspect', 'Inspect')}\n\nbody`,
      runtime,
    ),
  ).toThrow('boundary');
});

it.each([false, true])(
  'treats an unclosed unknown opener as body data, boundary=%s',
  (boundary) => {
    const runtime = {
      image,
      worktreeGitBoundary: boundary,
      toolchain: boundary ? { imageId: image, php: 'absent' as const } : null,
    };
    const body = '<haive_x>Unclosed author data';
    const prompt = withSandboxToolchain(
      boundary ? `${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${body}` : body,
      runtime.toolchain,
    );
    expect(() => assertCapturePrompt(prompt, runtime)).not.toThrow();
  },
);
