import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  CLI_RULES_END,
  CLI_RULES_START,
  CLI_RULES_TEMPLATE_KIND,
  logger,
  normalizeContent,
  sha256Hex,
} from '@haive/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';
import type {
  UpgradePlanEntry,
  UpgradePlanOutput,
} from '../src/step-engine/steps/onboarding-upgrade/01-upgrade-plan.js';
import { upgradeApplyStep } from '../src/step-engine/steps/onboarding-upgrade/02-upgrade-apply.js';
import { upgradeCommitStep } from '../src/step-engine/steps/onboarding-upgrade/03-upgrade-commit.js';
import { buildRtkAwarenessBlock } from '../src/step-engine/steps/onboarding/_rtk-templates.js';
import { REFERENCE_CONTEXT } from '../src/step-engine/template-manifest.js';
import {
  RECORD_WRITE_TABLES,
  ROLLBACK_RECORD_WRITE_TABLES,
} from './support/upgrade-apply-record.js';

const run = promisify(execFile);
const CREATED = '.claude/agents/created.md';
const CLEAN = '.claude/agents/clean.md';
const EDITED = '.claude/agents/edited.md';
const REMOVED = '.claude/agents/removed.md';
const OLD = 'OLD RENDER\n';
const NEW = 'NEW RENDER\n';
const RULES = 'AGENTS.md';
const OLD_REGION = `${CLI_RULES_START}\nOLD RULES\n${CLI_RULES_END}`;
const NEW_REGION = `${CLI_RULES_START}\nNEW RULES\n${CLI_RULES_END}`;
const hashOf = (text: string) => sha256Hex(normalizeContent(text));

/** A Retry from 01 finds every applied file already current, so 02 reports writing nothing (T920). */
describe('03 after a retried upgrade', () => {
  let seed: string;
  let repo: string;
  const repos: string[] = [];

  const gitIn = async (dir: string, ...args: string[]) =>
    (await run('git', ['-C', dir, ...args])).stdout;

  beforeAll(async () => {
    seed = await mkdtemp(join(tmpdir(), 'haive-t920-seed-'));
    await gitIn(seed, 'init', '-q');
    await gitIn(seed, 'config', 'user.email', 't@example.com');
    await gitIn(seed, 'config', 'user.name', 'T');
    await gitIn(seed, 'config', 'gc.auto', '0');
    await mkdir(join(seed, '.claude/agents'), { recursive: true });
    for (const rel of [CLEAN, EDITED, REMOVED]) await writeFile(join(seed, rel), OLD);
    await writeFile(join(seed, RULES), `${OLD_REGION}\n`);
    await gitIn(seed, 'add', '-A');
    await gitIn(seed, 'commit', '-qm', 'seed');
  });

  afterAll(async () => {
    await rm(seed, { recursive: true, force: true });
    for (const dir of repos) await rm(dir, { recursive: true, force: true });
  });

  /** A checkout the upgrade has not touched, its plan, and 02 and 03 against it. */
  async function setup(withRules = false, rtkOffered = false) {
    repo = await mkdtemp(join(tmpdir(), 'haive-t920-'));
    repos.push(repo);
    await cp(seed, repo, { recursive: true });
    const userId = randomUUID();
    const repositoryId = randomUUID();
    const taskId = randomUUID();
    const fake = createFakeDb({
      onboardingArtifacts: schema.onboardingArtifacts,
      repositories: schema.repositories,
      customBundles: schema.customBundles,
      customBundleItems: schema.customBundleItems,
      cliProviders: schema.cliProviders,
      users: schema.users,
      ...RECORD_WRITE_TABLES,
      ...ROLLBACK_RECORD_WRITE_TABLES,
    });
    fake.insert(schema.repositories, {
      id: repositoryId,
      userId,
      status: 'ready',
      name: 'acme',
      source: 'blank',
      rtkEnabled: rtkOffered,
    });
    fake.insert(schema.tasks, {
      id: taskId,
      userId,
      repositoryId,
      type: 'onboarding_upgrade',
      title: 'upgrade',
      status: 'running',
    });
    const entry = (
      diskPath: string,
      bucket: UpgradePlanEntry['bucket'],
      current: string | null,
      next: string | null,
    ): UpgradePlanEntry => ({
      entryId: `e:${diskPath}`,
      diskPath,
      bucket,
      templateId: `agent.${diskPath}`,
      templateKind: 'agent',
      liveArtifactId:
        current === null
          ? null
          : (fake.insert(schema.onboardingArtifacts, {
              userId,
              repositoryId,
              taskId: randomUUID(),
              diskPath,
              templateId: `agent.${diskPath}`,
              templateKind: 'agent',
              templateSchemaVersion: 1,
              templateContentHash: hashOf(current),
              writtenHash: hashOf(current),
              writtenContent: current,
              lastObservedDiskHash: hashOf(current),
              sourceStepId: '12-post-onboarding',
              source: 'onboarding',
            }).id as string),
      currentContent: current,
      newContent: next,
      baselineContent: null,
      currentHash: current === null ? null : hashOf(current),
      baselineWrittenHash: current === null ? null : hashOf(current),
      newContentHash: next === null ? null : hashOf(next),
      baselineTemplateContentHash: current === null ? null : hashOf(current),
      currentTemplateContentHash: next === null ? null : hashOf(next),
      templateSchemaVersion: 2,
      delta: null,
    });
    const entries = [
      entry(CREATED, 'new_artifact', null, NEW),
      entry(CLEAN, 'clean_update', OLD, NEW),
      entry(EDITED, 'clean_update', OLD, NEW),
      entry(REMOVED, 'obsolete', OLD, null),
    ];
    if (withRules) {
      const rulesRow = fake.insert(schema.onboardingArtifacts, {
        userId,
        repositoryId,
        taskId: randomUUID(),
        diskPath: RULES,
        templateId: 'cli-rules',
        templateKind: CLI_RULES_TEMPLATE_KIND,
        templateSchemaVersion: 1,
        templateContentHash: hashOf(OLD_REGION),
        writtenHash: hashOf(OLD_REGION),
        writtenContent: OLD_REGION,
        lastObservedDiskHash: hashOf(OLD_REGION),
        formValuesSnapshot: {},
        sourceStepId: '12-post-onboarding',
        source: 'onboarding',
      }).id as string;
      entries.push({
        ...entry(RULES, 'clean_update', null, NEW_REGION),
        templateId: 'cli-rules',
        templateKind: CLI_RULES_TEMPLATE_KIND,
        liveArtifactId: rulesRow,
        currentContent: OLD_REGION,
        currentHash: hashOf(OLD_REGION),
        baselineWrittenHash: hashOf(OLD_REGION),
        baselineTemplateContentHash: hashOf(OLD_REGION),
      });
    }
    const plan = {
      repositoryId,
      ranBackfill: false,
      entries,
      counts: {},
      installedTemplateSetHash: null,
      currentTemplateSetHash: 'set',
      renderCtxSnapshot: { ...REFERENCE_CONTEXT, rtkEnabled: rtkOffered } as unknown as Record<
        string,
        unknown
      >,
      ...(rtkOffered ? { rtkFollowsLive: true, rtkBlockRestorable: [RULES] } : {}),
      backfilledRows: 0,
    } as unknown as UpgradePlanOutput;
    const row = fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId,
      stepId: '02-upgrade-apply',
      round: 0,
      output: null,
    });
    const ctx = {
      db: fake.db,
      repoPath: repo,
      taskId,
      taskStepId: row.id,
      userId,
      throwIfCancelled: () => {},
      logger: logger.child({ test: 'upgrade-commit-retry-stage' }),
    } as unknown as StepContext;
    const ticked = {
      selectedUpdates: [`e:${CLEAN}`, `e:${EDITED}`, ...(withRules ? [`e:${RULES}`] : [])],
      selectedNew: [`e:${CREATED}`],
      selectedObsoleteRemovals: [`e:${REMOVED}`],
    };
    const apply = (detected: UpgradePlanOutput, formValues: Record<string, unknown> = ticked) =>
      upgradeApplyStep.apply(ctx, { detected, formValues, iteration: 0, previousIterations: [] });
    /** The retry plans again: what was applied is unchanged, and the removed row is gone. */
    const replanned = {
      ...plan,
      entries: entries.slice(0, 3).map((e) => ({ ...e, bucket: 'unchanged' as const })),
    };
    const commit = async (applied: Awaited<ReturnType<typeof apply>>) => {
      fake.patch(schema.taskSteps, row.id as string, { output: applied });
      return upgradeCommitStep.apply(ctx, {
        detected: { hasGit: true },
        formValues: { commit: true, commitMessage: 'upgrade' },
      } as never);
    };
    const headFiles = async () =>
      (await gitIn(repo, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n');
    const head = (rel: string) => gitIn(repo, 'show', `HEAD:${rel}`);
    return { plan, replanned, apply, commit, headFiles, head };
  }

  it('commits what the first attempt applied and removed, but not a later edit', async () => {
    const { plan, replanned, apply, commit, headFiles, head } = await setup();
    await apply(plan);
    await writeFile(join(repo, EDITED), 'my own words\n');
    const retried = await apply(replanned);
    expect(retried.writtenPaths ?? []).not.toContain(CLEAN);

    const out = await commit(retried);

    expect(out.commitPerformed, out.warnings.join('\n')).toBe(true);
    const files = await headFiles();
    expect(files).toContain(CREATED);
    expect(files).not.toContain(REMOVED);
    expect(await head(CLEAN)).toBe(NEW);
    expect(await head(EDITED)).toBe(OLD);
  });

  it('leaves a file the person changed only in whitespace to them', async () => {
    const { plan, replanned, apply, commit, head } = await setup();
    await apply(plan);
    await writeFile(join(repo, CLEAN), `${NEW.trimEnd()}  \n`);
    await commit(await apply(replanned));
    expect(await head(CLEAN)).toBe(OLD);
  });

  it('leaves out what the retried apply has unticked, and puts it back', async () => {
    const { plan, apply, commit, headFiles, head } = await setup();
    await apply(plan);
    await commit(await apply(plan, {}));
    const files = await headFiles();
    expect(files).not.toContain(CREATED);
    expect(files).toContain(REMOVED);
    expect(await head(CLEAN)).toBe(OLD);
    expect(await readFile(join(repo, REMOVED), 'utf8')).toBe(OLD);
    expect(await readFile(join(repo, CLEAN), 'utf8')).toBe(OLD);
    await expect(readFile(join(repo, CREATED), 'utf8')).rejects.toThrow('ENOENT');
  });

  it('puts a rules update back when the retried apply has unticked it, and commits no part of it', async () => {
    const { plan, apply, commit, head } = await setup(true);
    await apply(plan);
    expect(await readFile(join(repo, RULES), 'utf8')).toContain('NEW RULES');

    const out = await commit(await apply(plan, {}));

    // The project state record is still committed.
    expect(out.commitPerformed, out.warnings.join('\n')).toBe(true);
    const committed = (await gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).split('\n');
    expect(committed).not.toContain(RULES);
    expect(await readFile(join(repo, RULES), 'utf8')).toBe(`${OLD_REGION}\n`);
    expect(await head(RULES)).toBe(`${OLD_REGION}\n`);
  });

  it('commits a restore the retried apply wrote into the file of an unticked update', async () => {
    const { plan, apply, commit, head } = await setup(true, true);
    await apply(plan);

    const retried = await apply(plan, { restoreRtkBlock: true });
    expect(await readFile(join(repo, RULES), 'utf8')).toContain(buildRtkAwarenessBlock().trim());

    const out = await commit(retried);

    expect(out.commitPerformed, out.warnings.join('\n')).toBe(true);
    expect(await head(RULES)).toContain(buildRtkAwarenessBlock().trim());
  });
});
