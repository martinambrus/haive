import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { decodeAuthoring } from '../../src/benchmark/authored-inputs.js';
import { deriveUnitSeeds } from '../../src/benchmark/seed-reader.js';
import { restoreSelectedUnit } from '../../src/benchmark/restore-unit.js';
import type { DerivationInput } from '../../src/benchmark/derive/types.js';
import { authoredPacket } from './benchmark-authoring.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Synthetic',
      '-c',
      'user.email=synthetic@invalid.test',
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
      encoding: 'utf8',
    },
  ).trim();

export const REVIEW_OVERLAY = [
  { path: '.haive/spec.md', mode: '100644' as const, content: 'Requested scope.\n' },
  {
    path: '.haive-data/knowledge_base/index.md',
    mode: '100644' as const,
    content: '[Background](background.md)\n',
  },
  {
    path: '.haive-data/knowledge_base/background.md',
    mode: '100644' as const,
    content: 'Ordinary conventions.\n',
  },
];

/** Initial commit, then a review commit that modifies one file, adds one and deletes one. */
export async function buildReviewRepo(scratch: string) {
  const source = path.join(scratch, 'source');
  await mkdir(source);
  git(source, 'init', '-q');
  await writeFile(path.join(source, 'keep.php'), '<?php\n// keep\n');
  await writeFile(path.join(source, 'changed.php'), '<?php\n$a = 1;\n$b = 2;\n');
  await writeFile(path.join(source, 'deleted.php'), '<?php\n// gone\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Initial');
  git(source, 'tag', 'initial');
  const initial = git(source, 'rev-parse', 'HEAD');
  await writeFile(path.join(source, 'changed.php'), '<?php\n$a = 1;\n$b = 3;\n$c = 4;\n');
  await writeFile(path.join(source, 'added.php'), '<?php\necho 1;\n');
  await rm(path.join(source, 'deleted.php'));
  git(source, 'add', '-A');
  git(source, 'commit', '-qm', 'Review');
  git(source, 'tag', 'review');
  git(source, 'bundle', 'create', path.join(scratch, 'review.bundle'), 'refs/tags/review');
  return {
    initialCommit: initial,
    review: {
      bytes: await readFile(path.join(scratch, 'review.bundle')),
      commit: git(source, 'rev-parse', 'HEAD'),
      ref: 'refs/tags/review' as const,
    },
    reviewTree: git(source, 'rev-parse', 'HEAD^{tree}'),
  };
}
export type ReviewRepo = Awaited<ReturnType<typeof buildReviewRepo>>;

export function restoreReview(
  repo: ReviewRepo,
  scratch: string,
  directory: string,
  overlay: typeof REVIEW_OVERLAY = REVIEW_OVERLAY,
) {
  return restoreSelectedUnit(repo.review, {
    parentAnchor: scratch,
    directory,
    gitTree: repo.reviewTree,
    initialCommit: repo.initialCommit,
    overlay,
  });
}

export function peerInput(
  repo: ReviewRepo,
  restored: Awaited<ReturnType<typeof restoreReview>>,
  authoredUnit: Record<string, unknown> = {},
): DerivationInput {
  const p = authoredPacket();
  const authored = decodeAuthoring(p.authoring, p);
  authored.repository.initial.commit = repo.initialCommit;
  Object.assign(authored.units['peer-review-c'], authoredUnit);
  return {
    authored,
    unitId: 'peer-review-c',
    seeds: deriveUnitSeeds(authored, 'peer-review-c'),
    repositoryAnchor: restored.repositoryAnchor,
    tree: restored.tree,
    commit: restored.commit,
  };
}
