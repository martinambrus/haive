import { logger, serializeError } from '@haive/shared/logger';
import * as plan from '../src/plan/merge.js';
import * as gitPush from '../src/repo/git-push.js';
import { withToolOutput } from '../src/tool-output-error.js';
import { expect, it, vi } from 'vitest';
import {
  chmodNoFollow,
  ensureDirNoFollow,
  readTextNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { fastForwardCheckout, landPlanMergeWithRecovery } from '../src/step-engine/fast-forward.js';
import * as merge from '../src/step-engine/git-merge.js';
import { git, repoFixture } from './support/nested-repo.js';

it.skipIf(process.getuid?.() === 0)(
  'hands back a real partial fast-forward when Git cannot write the second file',
  async () => {
    const { repo, cleanup } = await repoFixture();
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    try {
      const before = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['switch', '-c', 'incoming']);
      await writeFileNoFollow(repo, 'a-new', 'incoming');
      await ensureDirNoFollow(repo, 'blocked');
      await writeFileNoFollow(repo, 'blocked/new', 'incoming');
      await git(repo, ['add', '-A']);
      await git(repo, ['commit', '-m', 'two new files']);
      const tip = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['switch', 'main']);
      await ensureDirNoFollow(repo, 'blocked');
      await chmodNoFollow(repo, 'blocked', 0o555);
      try {
        const result = await fastForwardCheckout(
          repo,
          { ref: 'refs/heads/main', sha: before },
          tip,
        );
        expect(result).toMatchObject({ code: 1, after: before, recovery: 'dirty' });
        expect(result.stderr).toContain('blocked/new');
        expect((await git(repo, ['status', '--porcelain'])).trim()).toBe('?? a-new');
        expect(await readTextNoFollow(repo, 'a-new')).toBe('incoming');
        expect(handBack).toHaveBeenCalledWith(repo, before, true, tip);
      } finally {
        await chmodNoFollow(repo, 'blocked', 0o755);
      }
    } finally {
      handBack.mockRestore();
      await cleanup();
    }
  },
);

it.skipIf(process.getuid?.() === 0)(
  'hands back when Git wrote only an ignored incoming file before failing',
  async () => {
    const { repo, cleanup } = await repoFixture();
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    try {
      await writeFileNoFollow(repo, '.gitignore', 'a-ignored\n');
      await git(repo, ['add', '-A']);
      await git(repo, ['commit', '-m', 'ignore']);
      const before = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['switch', '-c', 'incoming']);
      await writeFileNoFollow(repo, 'a-ignored', 'incoming');
      await ensureDirNoFollow(repo, 'blocked');
      await writeFileNoFollow(repo, 'blocked/new', 'incoming');
      await git(repo, ['add', '-f', 'a-ignored', 'blocked/new']);
      await git(repo, ['commit', '-m', 'an ignored file and a blocked one']);
      const tip = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['switch', 'main']);
      await ensureDirNoFollow(repo, 'blocked');
      await chmodNoFollow(repo, 'blocked', 0o555);
      try {
        const result = await fastForwardCheckout(
          repo,
          { ref: 'refs/heads/main', sha: before },
          tip,
        );
        expect(result).toMatchObject({ code: 1, after: before, recovery: 'clean' });
        expect(await readTextNoFollow(repo, 'a-ignored')).toBe('incoming');
        expect(handBack).toHaveBeenCalledWith(repo, before, true, tip);
      } finally {
        await chmodNoFollow(repo, 'blocked', 0o755);
      }
    } finally {
      handBack.mockRestore();
      await cleanup();
    }
  },
);

it.each(['checkout', 'plan'])(
  'identifies a held %s and lets the logger serialize the failure',
  async (site) => {
    const before = 'a'.repeat(40);
    const tip = 'b'.repeat(40);
    const err =
      site === 'plan'
        ? withToolOutput(new plan.PlanLandingError(before, 'private output'))
        : new TypeError('unexpected state');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      vi.spyOn(plan, 'headCommit').mockResolvedValue(before);
      vi.spyOn(plan, 'landPlanMerge').mockRejectedValue(err);
      const run = vi
        .spyOn(gitPush, 'gitRun')
        .mockResolvedValue({ code: 1, stderr: '', stdout: '' });
      if (site === 'checkout') run.mockRejectedValueOnce(err);
      await expect(
        site === 'plan'
          ? landPlanMergeWithRecovery('/fixture', 'main', tip)
          : fastForwardCheckout('/fixture', { ref: 'refs/heads/main', sha: before }, tip),
      ).rejects.toMatchObject({ cause: err });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ err, before, tip, branch: 'main' }),
        expect.any(String),
      );
      expect(serializeError(err)).toMatchObject(
        site === 'plan' ? { type: 'PlanLandingError' } : { message: 'unexpected state' },
      );
      expect(JSON.stringify(serializeError(err))).not.toContain('private output');
    } finally {
      vi.restoreAllMocks();
    }
  },
);
