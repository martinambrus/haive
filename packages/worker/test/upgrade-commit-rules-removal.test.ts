import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  CLI_RULES_END,
  CLI_RULES_START,
  CLI_RULES_TEMPLATE_KIND,
  normalizeContent,
  sha256Hex,
} from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';
import type { UpgradePlanOutput } from '../src/step-engine/steps/onboarding-upgrade/01-upgrade-plan.js';
import { upgradeApplyStep } from '../src/step-engine/steps/onboarding-upgrade/02-upgrade-apply.js';
import { upgradeCommitStep } from '../src/step-engine/steps/onboarding-upgrade/03-upgrade-commit.js';
import { REFERENCE_CONTEXT } from '../src/step-engine/template-manifest.js';
import { gitTemplate } from './support/git-template.js';
import { RECORD_WRITE_TABLES, recordWritten } from './support/upgrade-apply-record.js';

const run = promisify(execFile);

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const ONBOARDING = '00000000-0000-4000-8000-0000000000c2';

const REGION = `${CLI_RULES_START}\nOLD RULES\n${CLI_RULES_END}`;
// The whole of a rules file Haive created for the region.
const AGENTS = `${REGION}\n`;
const hashOf = (text: string) => sha256Hex(normalizeContent(text));

const repoWithRules = gitTemplate(async (repo) => {
  const git = (...args: string[]) => run('git', ['-C', repo, ...args]);
  await git('init', '-q');
  await git('config', 'user.email', 't@example.com');
  await git('config', 'user.name', 'T');
  await git('config', 'gc.auto', '0');
  await writeFile(join(repo, 'AGENTS.md'), AGENTS);
  await git('add', 'AGENTS.md');
  await git('commit', '-qm', 'onboarding');
});

async function setup() {
  const { dir: root } = await repoWithRules.copy();
  const git = async (...args: string[]) => (await run('git', ['-C', root, ...args])).stdout;
  const fake = createFakeDb({
    onboardingArtifacts: schema.onboardingArtifacts,
    repositories: schema.repositories,
    customBundles: schema.customBundles,
    customBundleItems: schema.customBundleItems,
    cliProviders: schema.cliProviders,
    ...RECORD_WRITE_TABLES,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'acme',
    source: 'blank',
    status: 'ready',
    rtkEnabled: false,
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding_upgrade',
    title: 'upgrade',
    status: 'running',
  });
  const liveRow = fake.insert(schema.onboardingArtifacts, {
    userId: USER,
    repositoryId: REPO,
    taskId: ONBOARDING,
    diskPath: 'AGENTS.md',
    templateId: 'cli-rules',
    templateKind: CLI_RULES_TEMPLATE_KIND,
    templateSchemaVersion: 1,
    templateContentHash: hashOf(REGION),
    writtenHash: hashOf(REGION),
    writtenContent: REGION,
    lastObservedDiskHash: hashOf(REGION),
    formValuesSnapshot: {},
    sourceStepId: '12-post-onboarding',
    source: 'onboarding',
  }).id as string;
  const plan = {
    repositoryId: REPO,
    ranBackfill: false,
    entries: [
      {
        entryId: 'e:AGENTS.md',
        bucket: 'obsolete',
        templateId: 'cli-rules',
        templateKind: CLI_RULES_TEMPLATE_KIND,
        diskPath: 'AGENTS.md',
        liveArtifactId: liveRow,
        currentContent: REGION,
        newContent: null,
        baselineContent: REGION,
        currentHash: hashOf(REGION),
        baselineWrittenHash: hashOf(REGION),
        newContentHash: null,
        baselineTemplateContentHash: hashOf(REGION),
        currentTemplateContentHash: null,
        templateSchemaVersion: 1,
        delta: null,
      },
    ],
    counts: {
      unchanged: 0,
      clean_update: 0,
      adopt: 0,
      conflict: 0,
      new_artifact: 0,
      user_deleted: 0,
      obsolete: 1,
      foreign: 0,
    },
    installedTemplateSetHash: null,
    currentTemplateSetHash: 'set',
    renderCtxSnapshot: REFERENCE_CONTEXT as unknown as Record<string, unknown>,
    backfilledRows: 0,
  } as UpgradePlanOutput;
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  const ctx = {
    db: fake.db,
    repoPath: root,
    taskId: TASK,
    userId: USER,
    throwIfCancelled: noop,
    logger,
  } as unknown as StepContext;
  const apply = () =>
    recordWritten(
      upgradeApplyStep.apply(ctx, {
        detected: plan,
        formValues: { selectedObsoleteRemovals: ['e:AGENTS.md'] },
        iteration: 0,
        previousIterations: [],
      }),
    );
  /** 03 with 02's output, as the runner hands it over. */
  const commit = async (applyOutput: unknown) => {
    const rows = [{ detectOutput: null, output: applyOutput, iterations: [] }];
    const chain: Record<string, unknown> = {};
    Object.assign(chain, {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: async () => rows,
    });
    const db = {
      // 02's events are read from the fake store; everything else is its persisted output.
      select: (fields: Parameters<typeof fake.db.select>[0]) => ({
        from: (table: Parameters<ReturnType<typeof fake.db.select>['from']>[0]) =>
          table === schema.taskEvents ? fake.db.select(fields).from(table) : chain,
      }),
      query: {
        cliProviders: { findMany: async () => [] },
        tasks: { findFirst: async () => null },
        users: { findFirst: async () => null },
      },
    };
    return upgradeCommitStep.apply(
      { db, repoPath: root, taskId: TASK, userId: USER, logger } as never as StepContext,
      { detected: { hasGit: true }, formValues: { commit: true, commitMessage: 'up' } } as never,
    );
  };
  return {
    root,
    fake,
    apply,
    commit,
    headAgents: () => git('show', 'HEAD:AGENTS.md'),
    diskAgents: () => readFile(join(root, 'AGENTS.md'), 'utf8'),
  };
}

describe('the upgrade commit after 02 removes the rules block of a file Haive created', () => {
  const failFirstCommit = (s: Awaited<ReturnType<typeof setup>>) => {
    let failed = false;
    s.fake.hooks.beforeCommit = () => {
      if (!failed) {
        failed = true;
        throw new Error('commit refused');
      }
    };
  };

  it('commits the file as it stands, without the block', async () => {
    const s = await setup();
    await s.commit(await s.apply());
    expect(await s.diskAgents()).toBe('\n');
    expect(await s.headAgents()).toBe('\n');
  });

  it('still commits it when the attempt that removed the block failed and was retried', async () => {
    const s = await setup();
    failFirstCommit(s);
    await expect(s.apply()).rejects.toThrow('commit refused');
    await s.commit(await s.apply());
    expect(await s.headAgents()).toBe('\n');
  });

  it('leaves a block the person removed before the upgrade ran for them to commit', async () => {
    const s = await setup();
    await writeFile(join(s.root, 'AGENTS.md'), 'my own notes\n');
    failFirstCommit(s);
    await expect(s.apply()).rejects.toThrow('commit refused');
    await s.commit(await s.apply());
    expect(await s.headAgents()).toBe(AGENTS);
  });
});
