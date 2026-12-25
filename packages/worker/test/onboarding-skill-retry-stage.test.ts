import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { eq } from 'drizzle-orm';
import { SKILL_WRITES_EVENT, logger, normalizeContent, sha256Hex } from '@haive/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { skillGenerationStep } from '../src/step-engine/steps/onboarding/09_5-skill-generation.js';
import { skillRepairStep } from '../src/step-engine/steps/onboarding/09_5b-skill-repair.js';
import { postOnboardingStep } from '../src/step-engine/steps/onboarding/12-post-onboarding.js';

const run = promisify(execFile);
const DIRS = ['.claude/skills', '.gemini/skills'];

/** A Retry nulls the step output, so the second run of 09_5 or 09_5b names only its own skills.
 *  12 must still commit, and the README still list, what the first run wrote (T911). */
describe('a Retry of the skill steps before the onboarding commit', () => {
  let seed: string;
  let repo: string;
  let fake: ReturnType<typeof newDb>;
  const taskId = randomUUID();
  const genRow = randomUUID();
  const repairRow = randomUUID();

  function newDb() {
    return createFakeDb({
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
      tasks: schema.tasks,
      cliInvocations: schema.cliInvocations,
      onboardingArtifacts: schema.onboardingArtifacts,
      repositories: schema.repositories,
      cliProviders: schema.cliProviders,
      users: schema.users,
    });
  }

  const git = async (...args: string[]) => (await run('git', ['-C', repo, ...args])).stdout;

  const ctx = (taskStepId: string): StepContext =>
    ({
      taskId,
      taskStepId,
      userId: randomUUID(),
      repoPath: repo,
      workspacePath: repo,
      cliProviderId: null,
      db: fake.db,
      logger: logger.child({ test: 'onboarding-skill-retry-stage' }),
      emitProgress: async () => {},
      sandboxWorkdir: '/haive/workdir',
      round: 0,
      signal: new AbortController().signal,
      throwIfCancelled: () => {},
    }) as unknown as StepContext;

  const skill = (id: string, slugs: string[] = ['alpha']) => ({
    id,
    title: `${id} title`,
    description: `${id} description`,
    overview: 'What this domain covers.',
    subSkills: slugs.map((slug) => ({
      slug,
      name: `${id}-${slug}`,
      title: slug,
      description: 'd',
      summary: 's',
      body: '## Purpose\n\nx',
    })),
  });

  const generate = async (skills: ReturnType<typeof skill>[], maxSkills = 10) => {
    const output = await skillGenerationStep.apply(ctx(genRow), {
      detected: {
        framework: 'general',
        language: 'php',
        kbFiles: [],
        requiredDomains: [],
        skillTargetDirs: DIRS,
        bundleSkills: [],
      },
      formValues: { maxSkills },
      iteration: 0,
      previousIterations: [],
      isFinalLlmAttempt: true,
      llmOutput: { skills },
    } as never);
    fake.patch(schema.taskSteps, genRow, { output });
    return output;
  };

  const repair = async (failing: string[], slugs: string[]) => {
    const detected = {
      failingSkills: failing.map((skillId) => ({
        skillId,
        issues: ['broken'],
        skillMdExcerpt: null,
        maxSub: 8,
        bodyLen: '100-250',
        shrunk: false,
      })),
      skillTargetDirs: DIRS,
      framework: null,
      language: null,
      kbFiles: [],
    };
    const output = await skillRepairStep.apply(ctx(repairRow), {
      detected,
      formValues: {},
      iteration: 0,
      previousIterations: [],
      agentMiningResults: failing.map((id) => ({
        agentId: id,
        agentTitle: id,
        status: 'done',
        output: { skills: [skill(id, slugs)] },
        rawOutput: null,
        errorMessage: null,
      })),
    } as never);
    fake.patch(schema.taskSteps, repairRow, { detect: detected, output });
    return output;
  };

  /** Records `text` as what an earlier run wrote into each file of a broken skill. */
  const recordAsHaives = (id: string, slugs: string[], text: string) => {
    const hash = sha256Hex(normalizeContent(text));
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: SKILL_WRITES_EVENT,
      payload: {
        dirs: DIRS,
        id,
        slugs,
        skillHash: hash,
        subSkillHashes: Object.fromEntries(slugs.map((slug) => [slug, hash])),
      },
    });
  };

  const retry = (rowId: string) => fake.patch(schema.taskSteps, rowId, { output: null });

  const commit = () =>
    postOnboardingStep.apply(ctx(randomUUID()), {
      detected: { hasGit: true },
      formValues: { commit: true, commitMessage: 'onboard' },
    } as never);

  const headFiles = async () =>
    (await git('ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);

  const listed = async (dir: string) =>
    [...(await git('show', `HEAD:${dir}/README.md`)).matchAll(/^\| \[([^\]]+)\]\(/gm)].map(
      (m) => m[1],
    );

  const files = (id: string, slugs: string[] = ['alpha']) =>
    DIRS.flatMap((dir) => [
      `${dir}/${id}/SKILL.md`,
      ...slugs.map((s) => `${dir}/${id}/sub-skills/${s}.md`),
    ]);

  beforeAll(async () => {
    seed = await mkdtemp(join(tmpdir(), 'haive-t911-seed-'));
    const gitIn = (...args: string[]) => run('git', ['-C', seed, ...args]);
    await gitIn('init', '-q');
    await gitIn('config', 'user.email', 't@example.com');
    await gitIn('config', 'user.name', 'T');
    await gitIn('config', 'gc.auto', '0');
    await writeFile(join(seed, 'README.md'), 'hi\n');
    await gitIn('add', '-A');
    await gitIn('commit', '-qm', 'seed');
  });

  afterAll(async () => {
    await rm(seed, { recursive: true, force: true });
  });

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'haive-t911-'));
    await cp(seed, repo, { recursive: true });
    fake = newDb();
    fake.insert(schema.tasks, { id: taskId, userId: randomUUID(), repositoryId: null });
    for (const [id, stepId] of [
      [genRow, '09_5-skill-generation'],
      [repairRow, '09_5b-skill-repair'],
    ] as const) {
      fake.insert(schema.taskSteps, { id, taskId, stepId, round: 0, output: null });
    }
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it.each([
    ['only a again', ['a'], 1],
    ['a and a new d', ['a', 'd'], 10],
  ])('commits and lists the first run skills when the Retry writes %s', async (_, again, max) => {
    await generate([skill('a'), skill('b'), skill('c')]);
    retry(genRow);
    await generate(
      again.map((id) => skill(id)),
      max,
    );
    expect((await commit()).commitPerformed).toBe(true);
    const all = [...new Set(['a', 'b', 'c', ...again])].sort();
    expect(await headFiles()).toEqual(expect.arrayContaining(all.flatMap((id) => files(id))));
    for (const dir of DIRS) expect(await listed(dir)).toEqual(all);
  });

  it('takes nothing from a person dir, a deleted skill or a superseded sub-skill', async () => {
    await generate([skill('a', ['old']), skill('b'), skill('c')]);
    for (const dir of DIRS) {
      await rm(join(repo, dir, 'b'), { recursive: true });
      await mkdir(join(repo, dir, 'mine'), { recursive: true });
      await writeFile(join(repo, dir, 'mine', 'SKILL.md'), '# Mine\n');
    }
    retry(genRow);
    await generate([skill('a', ['new'])], 1);
    expect((await commit()).commitPerformed).toBe(true);
    const head = await headFiles();
    expect(head).toEqual(expect.arrayContaining([...files('a', ['new']), ...files('c')]));
    expect(head.filter((p) => /\/(mine|b)\/|\/old\.md$/.test(p))).toEqual([]);
    for (const dir of DIRS) expect(await listed(dir)).toEqual(['a', 'c']);
  });

  it('commits the sub-skills a first repair added and removed', async () => {
    for (const rel of files('broken', ['old'])) {
      await mkdir(join(repo, rel, '..'), { recursive: true });
      await writeFile(join(repo, rel), '# Before\n');
    }
    await git('add', '-A');
    await git('commit', '-qm', 'broken skill');
    recordAsHaives('broken', ['old'], '# Before\n');
    await repair(['broken'], ['new']);
    retry(repairRow);
    expect((await repair([], [])).repaired).toEqual([]);
    expect((await commit()).commitPerformed).toBe(true);
    const head = await headFiles();
    expect(head).toEqual(expect.arrayContaining(files('broken', ['new'])));
    expect(head.filter((p) => p.endsWith('/old.md'))).toEqual([]);
    expect(await git('show', `HEAD:${DIRS[0]}/broken/SKILL.md`)).toContain('broken title');
  });

  it('records the hashes of the bytes each run wrote, for the reset', async () => {
    const hashed = async (rel: string) =>
      sha256Hex(normalizeContent(await readFile(join(repo, rel), 'utf8')));
    const expectLatestRecord = async (slug: string) => {
      const record = fake
        .rows(schema.taskEvents)
        .filter((e) => e.eventType === SKILL_WRITES_EVENT)
        .at(-1)!.payload as Record<string, unknown>;
      expect(record.skillHash).toBe(await hashed(`${DIRS[1]}/a/SKILL.md`));
      expect(record.subSkillHashes).toEqual({
        [slug]: await hashed(`${DIRS[1]}/a/sub-skills/${slug}.md`),
      });
    };
    await generate([skill('a', ['old'])]);
    await expectLatestRecord('old');
    await repair(['a'], ['new']);
    await expectLatestRecord('new');
  });

  const personSkill = async () => {
    for (const dir of DIRS) {
      await mkdir(join(repo, dir, 'mine'), { recursive: true });
      await writeFile(join(repo, dir, 'mine', 'SKILL.md'), '# Mine\n');
    }
  };

  const indexed = async (dir: string) =>
    [
      ...(await readFile(join(repo, dir, 'README.md'), 'utf8')).matchAll(/^\| \[([^\]]+)\]\(/gm),
    ].map((m) => m[1]);

  it.each([
    ['with their records', false],
    ['from a run that left no record', true],
  ])('indexes, after a repair, only the skills the commit holds (%s)', async (_, noRecords) => {
    await mkdir(join(repo, DIRS[0]!, 'tracked'), { recursive: true });
    await writeFile(join(repo, DIRS[0]!, 'tracked', 'SKILL.md'), '# Tracked\n');
    await git('add', '-A');
    await git('commit', '-qm', 'tracked skill');
    // And one HEAD tracks as a submodule entry, which lists the directory rather than its files.
    await mkdir(join(repo, DIRS[0]!, 'linked'), { recursive: true });
    await writeFile(join(repo, DIRS[0]!, 'linked', 'SKILL.md'), '# Linked\n');
    const commitId = (await git('rev-parse', 'HEAD')).trim();
    await git('update-index', '--add', '--cacheinfo', `160000,${commitId},${DIRS[0]}/linked`);
    await git('commit', '-qm', 'linked skill');
    await generate([skill('gen')]);
    if (noRecords)
      await fake.db.delete(schema.taskEvents).where(eq(schema.taskEvents.taskId, taskId));
    await personSkill();
    await mkdir(join(repo, DIRS[0]!, 'broken'), { recursive: true });
    await writeFile(join(repo, DIRS[0]!, 'broken', 'SKILL.md'), '# Before\n');
    recordAsHaives('broken', [], '# Before\n');
    await repair(['broken'], ['new']);
    expect(await indexed(DIRS[0]!)).toEqual(['broken', 'gen', 'linked', 'tracked']);
    expect(await indexed(DIRS[1]!)).toEqual(['broken', 'gen']);
    expect((await commit()).commitPerformed).toBe(true);
    const head = await headFiles();
    for (const dir of DIRS) {
      for (const id of await indexed(dir)) {
        expect(head).toContain(id === 'linked' ? `${dir}/${id}` : `${dir}/${id}/SKILL.md`);
      }
    }
  });

  it('indexes every skill where the commit takes the whole tree', async () => {
    await rm(join(repo, '.git'), { recursive: true });
    await personSkill();
    recordAsHaives('broken', [], '# Before\n');
    await repair(['broken'], ['new']);
    expect(await indexed(DIRS[0]!)).toEqual(['broken', 'mine']);
  });
});
