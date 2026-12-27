import {
  PROJECT_STATE_JOURNAL_DIR,
  PROJECT_STATE_JOURNAL_ASIDE_PREFIX,
} from '@haive/shared/project-state';

/** Atomic fs-safe writers create this name beside the destination before renaming it.
 *  Keep those partial files out of every root add, even if the writer is still active. */
export const PROJECTION_TEMP_EXCLUDE = ':(top,exclude,glob)**/.*.haive-tmp-*';
export const FS_RECOVERY_EXCLUDES = [
  PROJECTION_TEMP_EXCLUDE,
  // An untrusted entry can be a file, a link or a directory without a usable ignore file.
  `:(top,exclude,literal)${PROJECT_STATE_JOURNAL_DIR}`,
  `:(top,exclude,glob)${PROJECT_STATE_JOURNAL_ASIDE_PREFIX}*`,
  `:(top,exclude,glob)${PROJECT_STATE_JOURNAL_ASIDE_PREFIX}*/**`,
  ':(top,exclude,glob)**/.*.haive-alias-*',
  ':(top,exclude,glob)**/.*.haive-park-*',
  // Skill repair renames a skill aside (`.<id>.haive-old-*`) and builds its replacement beside it
  // (`.<id>.haive-new-*`); a run that dies part-way leaves either directory. A glob `*` stops at a
  // slash, so the trailing `/**` is what keeps the files inside them out.
  ':(top,exclude,glob)**/.*.haive-old-*/**',
  ':(top,exclude,glob)**/.*.haive-new-*/**',
];

/** The pathspec `git add -A` stages through: everything, minus recovery artifacts and the excluded
 *  repositories. A status read given the same list shows exactly what an add would stage. */
export function stagePathspec(excluded: readonly string[] = []): string[] {
  return [
    '.',
    ...FS_RECOVERY_EXCLUDES,
    ...excluded.map((p) => `:(top,exclude,literal)${p.slice(0, -1)}`),
  ];
}

/** Shared by the real add and scratch-index checks of what it would stage. */
export function stageAllArgs(excluded: readonly string[] = []): string[] {
  return ['add', '-A', '--', ...stagePathspec(excluded)];
}
