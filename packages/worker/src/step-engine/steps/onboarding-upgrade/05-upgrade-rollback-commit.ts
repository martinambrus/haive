import { CLI_RULES_DISK_PATH, RTK_SETTINGS_PATHS } from '@haive/shared';
import { RTK_BLOCK_FILES } from '@haive/shared/rules-files';
import type { StepDefinition } from '../../step-definition.js';
import { rollbackPaths, shouldRunRollback } from './04-upgrade-rollback.js';
import {
  commitForm,
  commitPaths,
  detectCommitRepo,
  presentPaths,
  provenGone,
  type CommitTexts,
  type UpgradeCommitDetect,
  type UpgradeCommitOutput,
} from './_upgrade-commit.js';

const TEXTS: CommitTexts = {
  title: 'Commit rollback changes',
  description:
    'Stage and commit the files the rollback restored or deleted, or skip and commit later.',
  submitLabel: 'Finish rollback',
  commitLabel: 'Stage and commit rollback changes',
  initNoteFiles: 'rolled-back',
  defaultMessage: [
    'chore: roll back Haive onboarding upgrade',
    '',
    'Restores what the last onboarding-upgrade replaced and removes what it added.',
  ].join('\n'),
  initMessage: [
    'chore: initial commit after rolling back a Haive onboarding upgrade',
    '',
    'Initializes the repository with the existing project files after the rollback',
    'of an onboarding-upgrade.',
  ].join('\n'),
};

export const upgradeRollbackCommitStep: StepDefinition<UpgradeCommitDetect, UpgradeCommitOutput> = {
  metadata: {
    id: '05-upgrade-rollback-commit',
    workflowType: 'onboarding_upgrade',
    index: 5,
    title: 'Commit rollback',
    description: 'Optionally stage and commit the rolled-back changes.',
    requiresCli: false,
  },

  async shouldRun(ctx) {
    if (!(await shouldRunRollback(ctx))) return false;
    const { written, deleted } = await rollbackPaths(ctx.db, ctx.taskId);
    return written.length > 0 || deleted.length > 0;
  },

  async detect(ctx): Promise<UpgradeCommitDetect> {
    return detectCommitRepo(ctx);
  },

  form(_ctx, detected) {
    return commitForm(detected, TEXTS);
  },

  async apply(ctx, args): Promise<UpgradeCommitOutput> {
    const values = args.formValues;
    const warnings: string[] = [];
    const nothing: UpgradeCommitOutput = {
      commitPerformed: false,
      commitSha: null,
      stagedPaths: [],
      warnings,
    };
    if (values.commit !== true) return nothing;

    const { written, deleted } = await rollbackPaths(ctx.db, ctx.taskId);
    const add = await presentPaths(ctx.repoPath, written);
    const remove = await provenGone(ctx.repoPath, deleted, warnings);
    if (add.length === 0 && remove.length === 0) {
      warnings.push('no rollback files found to stage');
      return nothing;
    }

    return commitPaths(ctx, {
      values,
      add,
      remove,
      checked: new Set([CLI_RULES_DISK_PATH, ...RTK_BLOCK_FILES, ...RTK_SETTINGS_PATHS]),
      texts: TEXTS,
      warnings,
      logTag: 'upgrade-rollback-commit',
      errorPrefix: 'Staging or committing the rollback changes failed: ',
    });
  },
};
