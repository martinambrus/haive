import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { COMMIT_BYTES_EVENT, KB_WRITES_EVENT, SKILL_WRITES_EVENT, logger } from '@haive/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';

const promote = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));

vi.mock('../src/step-engine/steps/_global-kb-promote.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/step-engine/steps/_global-kb-promote.js')>()),
  clearTaskPromotedDrafts: async () => 0,
  promoteToGlobalKbDraft: promote,
}));

import type { AgentRenderTarget } from '../src/step-engine/steps/onboarding/_agent-templates.js';
import {
  commitBytesOf,
  SETTLED,
  textHashes,
} from '../src/step-engine/steps/onboarding/_stage-record.js';
import { ripgrepConfigStep } from '../src/step-engine/steps/onboarding/01_5-ripgrep-config.js';
import {
  findUnmanagedAgentFiles,
  generateFilesStep,
  type GenerateFilesDetect,
  type ProjectInfo,
} from '../src/step-engine/steps/onboarding/07-generate-files.js';
import { knowledgeAcquisitionStep } from '../src/step-engine/steps/onboarding/08-knowledge-acquisition.js';
import { knowledgeQaReviewStep } from '../src/step-engine/steps/onboarding/09_3-qa-review.js';
import { skillGenerationStep } from '../src/step-engine/steps/onboarding/09_5-skill-generation.js';
import { skillRepairStep } from '../src/step-engine/steps/onboarding/09_5b-skill-repair.js';
import { postOnboardingStep } from '../src/step-engine/steps/onboarding/12-post-onboarding.js';

const run = promisify(execFile);
const KB = '.haive-data/knowledge_base';
const CLAUDE: AgentRenderTarget = { dir: '.claude/agents', format: 'markdown', supportsLsp: true };
const SKILL_DIRS = ['.claude/skills', '.gemini/skills'];

/** 12 commits a file a step wrote only while it holds what that step left (T933). */
describe('12 commits what each writing step left (T933)', () => {
  /** The seeded repository, built once; each test works on its own copy. */
  let seed: string;
  let repo: string;
  let fake: ReturnType<typeof newDb>;
  const taskId = randomUUID();
  const userId = randomUUID();
  /** The task the steps run as: `taskId`, unless a test plays an earlier onboarding. */
  let running = taskId;
  const rows = {
    ripgrep: randomUUID(),
    generate: randomUUID(),
    knowledge: randomUUID(),
    review: randomUUID(),
    skills: randomUUID(),
    repair: randomUUID(),
  };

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

  const gitIn = async (dir: string, ...args: string[]) =>
    (await run('git', ['-C', dir, ...args])).stdout;
  const git = (...args: string[]) => gitIn(repo, ...args);
  const put = async (root: string, rel: string, contents: string) => {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), contents);
  };
  const add = async (rel: string, line = 'mine, not for the commit') =>
    writeFile(join(repo, rel), `${await readFile(join(repo, rel), 'utf8')}\n${line}\n`);

  const ctx = (taskStepId: string): StepContext =>
    ({
      taskId: running,
      taskStepId,
      userId,
      repoPath: repo,
      workspacePath: repo,
      cliProviderId: null,
      db: fake.db,
      logger: logger.child({ test: 'onboarding-commit-bytes' }),
      emitProgress: async () => {},
      sandboxWorkdir: '/haive/workdir',
      round: 0,
      signal: new AbortController().signal,
      throwIfCancelled: () => {},
    }) as unknown as StepContext;

  const save = (rowId: string, output: unknown) => fake.patch(schema.taskSteps, rowId, { output });

  const ripgrep = async () => {
    const output = await ripgrepConfigStep.apply(ctx(rows.ripgrep), {
      detected: {
        framework: 'general',
        extensions: [],
        needsConfig: true,
        lines: ['--smart-case'],
      },
      formValues: {},
    } as never);
    save(rows.ripgrep, output);
    return output;
  };

  const info = (description: string | null): ProjectInfo => ({
    name: 'demo',
    framework: null,
    primaryLanguage: null,
    description,
    localUrl: null,
    databaseType: null,
    databaseVersion: null,
    webserver: null,
    docroot: null,
    runtimeVersions: {},
    testFrameworks: [],
    testPaths: [],
    buildTool: null,
    commands: [],
    containerType: null,
  });

  const generate = async (
    description: string | null = null,
    overwrite = false,
    cliTargets?: GenerateFilesDetect['cliTargets'],
  ) => {
    const detected: GenerateFilesDetect = {
      framework: null,
      language: null,
      projectName: 'demo',
      projectInfo: info(description),
      acceptedAgentIds: [],
      customAgentSpecs: [],
      lspLanguages: [],
      mcpSettingsJson: '',
      cliProviders: [],
      agentTargets: [CLAUDE],
      plannedAgents: [],
      existingFiles: [],
      unmanagedAgentFiles: await findUnmanagedAgentFiles(repo, [CLAUDE], [], new Set()),
      rtkEnabled: false,
      enabledCliProviders: [],
      ...(cliTargets ? { cliTargets } : {}),
    };
    const output = await generateFilesStep.apply(ctx(rows.generate), {
      iteration: 0,
      previousIterations: [],
      detected,
      formValues: { quarantineUnmanagedAgents: true, overwrite },
    });
    save(rows.generate, output);
    return output;
  };

  const page = (id: string) => ({
    id,
    title: id,
    sections: [{ heading: 'Overview', body: `About ${id}.` }],
  });

  const acquire = async (
    llmOutput: Record<string, unknown>,
    selected: string[] = [],
    stack: { framework: string; frameworkMajor: string } | null = null,
    rerouteGlobal: string[] = [],
  ) => {
    const output = await knowledgeAcquisitionStep.apply(ctx(rows.knowledge), {
      iteration: 0,
      previousIterations: [],
      detected: {
        framework: null,
        frameworkMajor: null,
        language: null,
        projectName: 'fixture',
        phpMajor: null,
        nodeMajor: null,
        database: null,
        dbMajor: null,
        packages: [],
        customCode: { include: [], exclude: [] },
        ...stack,
      },
      formValues: { selectedTopics: selected, rerouteGlobal },
      llmOutput,
    } as never);
    save(rows.knowledge, output);
    return output;
  };

  /** 08 moving `rel` to the global KB, on a stack its facets can be anchored to. */
  const reroute = (rel: string) =>
    acquire(
      { placements: [{ path: rel, category: 'anti_pattern', tech: 'drupal' }] },
      [],
      { framework: 'drupal', frameworkMajor: '11' },
      [rel],
    );

  const answer = async (relPath: string) => {
    const output = await knowledgeQaReviewStep.apply(ctx(rows.review), {
      detected: {
        reviewable: [],
        unanswered: [],
        passthrough: [{ relPath, section: 'Answer', content: 'Because.' }],
      },
      formValues: {},
      llmOutput: { kbWrites: [] },
    } as never);
    save(rows.review, output);
  };

  /** A 09_3 agent run's dispatch, recorded the way the runner records it. */
  const dispatch = async (invocation: { startedAt: Date; endedAt: Date; exitCode: number }) => {
    const invocationId = randomUUID();
    const detected = {
      reviewable: [],
      unanswered: [{ key: '0', question: 'Why?', reason: 'not found' }],
      passthrough: [],
    };
    await knowledgeQaReviewStep.llm!.prepareWorkspace!({
      ctx: ctx(rows.review),
      detected,
      formValues: {},
      invocationId,
    });
    fake.insert(schema.cliInvocations, {
      id: invocationId,
      taskId: running,
      supersededAt: null,
      durationMs: 1000,
      ...invocation,
    });
    return { invocationId, detected };
  };

  const tick = () => new Promise((r) => setTimeout(r, 30));

  /** A successful 09_3 run that answers the one question by editing pages, then its apply. */
  const answeredBy = async (
    edit: () => Promise<void>,
    relPath: string,
    over: { startedAt?: Date } = {},
  ) => {
    const { detected, invocationId } = await dispatch({ ...liveWindow(), ...over, exitCode: 0 });
    await edit();
    // The run is over before anything else touches the pages.
    fake.patch(schema.cliInvocations, invocationId, { endedAt: new Date() });
    await tick();
    const output = await knowledgeQaReviewStep.apply(ctx(rows.review), {
      detected,
      formValues: { unanswered__0: 'Because.' },
      llmOutput: { kbWrites: [{ relPath, section: 'Why', question: 'Why?' }] },
    } as never);
    save(rows.review, output);
    return invocationId;
  };

  /** A window around now, for a run whose edits happen while the test runs. */
  const liveWindow = () => ({
    startedAt: new Date(Date.now() - 1000),
    endedAt: new Date(Date.now() + 60_000),
    exitCode: 1,
  });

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

  const generateSkills = async (skills: ReturnType<typeof skill>[]) => {
    const output = await skillGenerationStep.apply(ctx(rows.skills), {
      detected: {
        framework: 'general',
        language: 'php',
        kbFiles: [],
        requiredDomains: [],
        skillTargetDirs: SKILL_DIRS,
        bundleSkills: [],
      },
      formValues: { maxSkills: 10 },
      iteration: 0,
      previousIterations: [],
      isFinalLlmAttempt: true,
      llmOutput: { skills },
    } as never);
    save(rows.skills, output);
  };

  const repairSkill = async (id: string, slugs: string[]) => {
    const detected = {
      failingSkills: [
        {
          skillId: id,
          issues: ['broken'],
          skillMdExcerpt: null,
          maxSub: 8,
          bodyLen: '100-250',
          shrunk: false,
        },
      ],
      skillTargetDirs: SKILL_DIRS,
      framework: null,
      language: null,
      kbFiles: [],
    };
    const output = await skillRepairStep.apply(ctx(rows.repair), {
      detected,
      formValues: {},
      iteration: 0,
      previousIterations: [],
      agentMiningResults: [
        {
          agentId: id,
          agentTitle: id,
          status: 'done',
          output: { skills: [skill(id, slugs)] },
          rawOutput: null,
          errorMessage: null,
        },
      ],
    } as never);
    fake.patch(schema.taskSteps, rows.repair, { detect: detected, output });
  };

  /** An earlier Haive write of the skill, older than every other record here: 09_5b rewrites only
   *  what a record covers (T938). */
  const recordAsHaives = (id: string, skillMd: string, subs: Record<string, string> = {}) => {
    const hash = (text: string) => textHashes(text).normalized;
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: SKILL_WRITES_EVENT,
      payload: {
        dirs: SKILL_DIRS,
        id,
        slugs: Object.keys(subs),
        description: id,
        skillHash: hash(skillMd),
        subSkillHashes: Object.fromEntries(
          Object.entries(subs).map(([slug, text]) => [slug, hash(text)]),
        ),
      },
      createdAt: new Date(2025, 11, 1),
    });
  };

  const commit = () =>
    postOnboardingStep.apply(ctx(randomUUID()), {
      detected: { hasGit: true },
      formValues: { commit: true, commitMessage: 'onboard' },
    } as never);

  const headFiles = async (): Promise<string[]> =>
    (await git('ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);
  const headText = (rel: string) => git('show', `HEAD:${rel}`);

  const leftOutWarnings = (warnings: string[]) =>
    warnings.filter((w) => w.startsWith('Left out of the commit'));

  beforeAll(async () => {
    seed = await mkdtemp(join(tmpdir(), 'haive-t933-seed-'));
    await gitIn(seed, 'init', '-q');
    await gitIn(seed, 'config', 'user.email', 't@example.com');
    await gitIn(seed, 'config', 'user.name', 'T');
    await gitIn(seed, 'config', 'gc.auto', '0');
    await put(seed, 'README.md', 'hi\n');
    await put(seed, `${KB}/legacy-notes.md`, '# Legacy notes\n\nKept.\n');
    await put(seed, `${KB}/tech/stack.md`, '# Stack\n\nPHP.\n');
    await put(seed, `${KB}/other.md`, '# Other\n');
    await put(seed, '.claude/knowledge_base/old-guide.md', '# Old guide\n');
    await put(seed, '.claude/agents/old-helper.md', 'old helper\n');
    await gitIn(seed, 'add', '-A');
    await gitIn(seed, 'commit', '-qm', 'seed');
  });

  afterAll(async () => {
    await rm(seed, { recursive: true, force: true });
  });

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'haive-t933-'));
    await cp(seed, repo, { recursive: true });
    fake = newDb();
    running = taskId;
    promote.mockReset();
    promote.mockResolvedValue(null);
    fake.insert(schema.tasks, { id: taskId, userId, repositoryId: null });
    for (const [id, stepId] of [
      [rows.ripgrep, '01_5-ripgrep-config'],
      [rows.generate, '07-generate-files'],
      [rows.knowledge, '08-knowledge-acquisition'],
      [rows.review, '09_3-qa-review'],
      [rows.skills, '09_5-skill-generation'],
      [rows.repair, '09_5b-skill-repair'],
    ] as const) {
      fake.insert(schema.taskSteps, {
        id,
        taskId,
        stepId,
        round: 0,
        status: 'running',
        output: null,
      });
    }
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  describe('a file changed after the step that wrote it', () => {
    it('leaves out a KB page and the index edited after 08, and commits the rest', async () => {
      await acquire({ entries: [page('deploy-notes'), page('testing-notes')] }, [
        'deploy-notes',
        'testing-notes',
      ]);
      await add(`${KB}/deploy-notes.md`);
      await add(`${KB}/INDEX.md`);
      const out = await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/testing-notes.md`);
      expect(files).not.toContain(`${KB}/deploy-notes.md`);
      expect(files).not.toContain(`${KB}/INDEX.md`);
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/deploy-notes.md`);
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/INDEX.md`);
    });

    it('keeps the old page of a move until its new file can be committed', async () => {
      await acquire({ placements: [{ path: 'legacy-notes.md', canonical: 'ARCHITECTURE' }] });
      await add(`${KB}/ARCHITECTURE.md`);
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/ARCHITECTURE.md`);
      expect(files).toContain(`${KB}/legacy-notes.md`);
      expect(out.warnings.join('\n')).toContain(`${KB}/legacy-notes.md`);
    });

    it('commits an untouched move, both sides', async () => {
      await acquire({ placements: [{ path: 'legacy-notes.md', canonical: 'ARCHITECTURE' }] });
      const out = await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/ARCHITECTURE.md`);
      expect(files).not.toContain(`${KB}/legacy-notes.md`);
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });

    it('leaves out a page edited after 09_3 wrote it', async () => {
      await answer('first-answer.md');
      await answer('second-answer.md');
      await add(`${KB}/first-answer.md`);
      const out = await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/second-answer.md`);
      expect(files).not.toContain(`${KB}/first-answer.md`);
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/first-answer.md`);
    });

    it('commits an 08 page a failed 09_3 run changed, as the run left it', async () => {
      await acquire({ entries: [page('deploy-notes')] }, ['deploy-notes']);
      await dispatch(liveWindow());
      await add(`${KB}/deploy-notes.md`, 'the run corrected this');
      await add(`${KB}/INDEX.md`, 'the run listed this');
      await dispatch({ ...liveWindow(), startedAt: new Date(Date.now() + 1000) });
      const out = await commit();
      expect(await headText(`${KB}/deploy-notes.md`)).toContain('the run corrected this');
      expect(await headText(`${KB}/INDEX.md`)).toContain('the run listed this');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });

    const legacy = `${KB}/legacy-notes.md`;
    it.each([
      {
        case: 'renamed and edited',
        to: `${KB}/notes.md`,
        move: async () => {
          await rename(join(repo, legacy), join(repo, KB, 'notes.md'));
          await add(`${KB}/notes.md`, 'answered');
        },
      },
      {
        case: 'merged into another page',
        to: `${KB}/other.md`,
        move: async () => {
          await add(`${KB}/other.md`, await readFile(join(repo, legacy), 'utf8'));
          await rm(join(repo, legacy));
        },
      },
    ])('keeps a page a 09_3 run $case until its new page can be committed', async (c) => {
      await answeredBy(c.move, c.to.slice(KB.length + 1));
      await add(c.to);
      const out = await commit();
      expect(await headText(legacy)).toContain('Kept.');
      expect(out.warnings.some((w) => w.startsWith('Not removed') && w.includes(legacy))).toBe(
        true,
      );
    });

    it('keeps a page a failed run merged away while a later run moved its new page on', async () => {
      const failed = await dispatch(liveWindow());
      await add(`${KB}/other.md`, await readFile(join(repo, legacy), 'utf8'));
      await rm(join(repo, legacy));
      fake.patch(schema.cliInvocations, failed.invocationId, { endedAt: new Date() });
      await tick();
      await answeredBy(
        () => rename(join(repo, KB, 'other.md'), join(repo, KB, 'notes.md')),
        'notes.md',
        { startedAt: new Date(Date.now() - 10) },
      );
      await add(`${KB}/notes.md`);
      await commit();
      expect(await headText(legacy)).toContain('Kept.');
    });

    it('keeps the old page of a move saved while it is being committed', async () => {
      await acquire({ placements: [{ path: 'legacy-notes.md', canonical: 'ARCHITECTURE' }] });
      let saved = false;
      fake.hooks.beforeRead = async (table) => {
        if (table !== schema.users || saved) return;
        saved = true;
        await add(`${KB}/ARCHITECTURE.md`);
      };
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/ARCHITECTURE.md`);
      expect(files).toContain(legacy);
      expect(out.warnings.some((w) => w.startsWith('Not removed') && w.includes(legacy))).toBe(
        true,
      );
    });

    it('moves a legacy file whatever the person did to the page it did not go into', async () => {
      await put(repo, `${KB}/old-guide.md`, '# Ours\n');
      await git('add', '-A');
      await git('commit', '-qm', 'a page at the canonical slot');
      await knowledgeAcquisitionStep.detect!(ctx(rows.knowledge));
      await acquire({
        updates: [
          {
            path: 'old-guide.md',
            title: 'Ours',
            sections: [{ heading: 'Overview', body: 'Updated.' }],
            sourceFiles: [],
          },
        ],
      });
      await add(`${KB}/old-guide.md`);
      await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/legacy/old-guide.md`);
      expect(files).not.toContain('.claude/knowledge_base/old-guide.md');
    });

    it('checks a page of an earlier onboarding against what that onboarding left', async () => {
      const repositoryId = randomUUID();
      const earlier = randomUUID();
      const rel = `${KB}/other.md`;
      fake.patch(schema.tasks, taskId, { repositoryId, createdAt: new Date(2026, 0, 2) });
      fake.insert(schema.tasks, {
        id: earlier,
        userId,
        repositoryId,
        type: 'onboarding',
        createdAt: new Date(2026, 0, 1),
      });
      for (const [eventType, payload] of [
        [KB_WRITES_EVENT, { add: [rel], remove: [] }],
        [COMMIT_BYTES_EVENT, { path: rel, ...commitBytesOf('# Other\n'), writer: '08' }],
      ] as const) {
        fake.insert(schema.taskEvents, {
          taskId: earlier,
          eventType,
          payload,
          createdAt: new Date(2026, 0, 1),
        });
      }
      await add(rel);
      await acquire({});
      const out = await commit();
      expect(await headText(rel)).toBe('# Other\n');
      expect(leftOutWarnings(out.warnings).join()).toContain(rel);
    });

    it('leaves out an .ripgreprc edited after 01_5 wrote it', async () => {
      await ripgrep();
      await add('.ripgreprc', '--type-add=mine:*.mine');
      const out = await commit();
      expect(await headFiles()).not.toContain('.ripgreprc');
      expect(leftOutWarnings(out.warnings).join()).toContain('.ripgreprc');
    });

    it('commits an untouched .ripgreprc', async () => {
      await ripgrep();
      await commit();
      expect(await headText('.ripgreprc')).toBe('--smart-case');
    });

    it('leaves a quarantined file edited after 07 where it was in HEAD', async () => {
      await generate();
      await add('.claude/agents-legacy/old-helper.md');
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain('.claude/agents-legacy/old-helper.md');
      expect(files).toContain('.claude/agents/old-helper.md');
      expect(leftOutWarnings(out.warnings).join()).toContain('.claude/agents-legacy/old-helper.md');
    });

    it('commits an untouched quarantine move, both sides', async () => {
      await generate();
      await commit();
      const files = await headFiles();
      expect(files).toContain('.claude/agents-legacy/old-helper.md');
      expect(files).not.toContain('.claude/agents/old-helper.md');
    });

    it('leaves out a legacy knowledge file edited after the move, and keeps its source', async () => {
      await knowledgeAcquisitionStep.detect!(ctx(rows.knowledge));
      await acquire({});
      await add(`${KB}/old-guide.md`);
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/old-guide.md`);
      expect(files).toContain('.claude/knowledge_base/old-guide.md');
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/old-guide.md`);
    });

    it('commits an untouched legacy knowledge move, both sides', async () => {
      await knowledgeAcquisitionStep.detect!(ctx(rows.knowledge));
      await acquire({});
      await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/old-guide.md`);
      expect(files).not.toContain('.claude/knowledge_base/old-guide.md');
    });

    it('leaves out a skill edited after 09_5 wrote it', async () => {
      await generateSkills([skill('a')]);
      await add('.claude/skills/a/SKILL.md');
      const out = await commit();
      const files = await headFiles();
      expect(files).toContain('.gemini/skills/a/SKILL.md');
      expect(files).toContain('.claude/skills/a/sub-skills/alpha.md');
      expect(files).toContain('.claude/skills/README.md');
      expect(files).not.toContain('.claude/skills/a/SKILL.md');
      expect(leftOutWarnings(out.warnings).join()).toContain('.claude/skills/a/SKILL.md');
    });

    it('checks a skill file against its latest record, not an earlier note of it', async () => {
      const rel = '.claude/skills/broken/SKILL.md';
      fake.insert(schema.taskEvents, {
        taskId,
        eventType: COMMIT_BYTES_EVENT,
        payload: { path: rel, ...commitBytesOf('# Before\n') },
        createdAt: new Date(2026, 0, 1),
      });
      recordAsHaives('broken', '# Before\n');
      await repairSkill('broken', ['new']);
      await commit();
      expect(await headText(rel)).toContain('broken');
    });

    it('commits what a skill step wrote before it failed', async () => {
      await generateSkills([skill('a')]);
      save(rows.skills, null);
      // The Retry writes .claude, then fails on .gemini's sub-skill. An empty directory is nobody's
      // bytes, so the ownership check lets the write start, and the write itself fails.
      const blocked = join(repo, '.gemini/skills/a/sub-skills/alpha.md');
      await rm(blocked);
      await mkdir(blocked);
      await expect(generateSkills([{ ...skill('a'), description: 'rewritten' }])).rejects.toThrow();
      const out = await commit();
      for (const dir of SKILL_DIRS)
        expect(await headText(`${dir}/a/SKILL.md`)).toContain('rewritten');
      expect(leftOutWarnings(out.warnings).join()).not.toContain('SKILL.md');
    });

    it.each([
      ['SKILL.md', 'edited', add],
      ['sub-skills/new.md', 'edited', add],
      ['sub-skills/new.md', 'deleted', (rel: string) => rm(join(repo, rel))],
    ])(
      'keeps what a repair removed while its %s, %s since, cannot be committed',
      async (name, _how, change) => {
        for (const dir of SKILL_DIRS) {
          await put(repo, `${dir}/broken/SKILL.md`, '# Before\n');
          await put(repo, `${dir}/broken/sub-skills/new.md`, '# Stale\n');
          await put(repo, `${dir}/broken/sub-skills/old.md`, '# Old\n');
        }
        await git('add', '-A');
        await git('commit', '-qm', 'broken skill');
        recordAsHaives('broken', '# Before\n', { new: '# Stale\n', old: '# Old\n' });
        await repairSkill('broken', ['new']);
        await change(`.claude/skills/broken/${name}`);
        await commit();
        const files = await headFiles();
        expect(files).toContain('.claude/skills/broken/sub-skills/old.md');
        expect(files).toContain('.claude/skills/broken/sub-skills/new.md');
        // The other target is untouched, so it takes the whole repair.
        expect(await headText('.gemini/skills/broken/sub-skills/new.md')).toContain('broken-new');
        expect(files).not.toContain('.gemini/skills/broken/sub-skills/old.md');
      },
    );

    it('keeps the sub-skills an earlier run wrote when a retried write stops short', async () => {
      await generateSkills([skill('a')]);
      save(rows.skills, null);
      // The Retry writes .claude's SKILL.md, then cannot write its sub-skill.
      await mkdir(join(repo, '.claude/skills/a/sub-skills/beta.md'));
      await expect(generateSkills([skill('a', ['beta'])])).rejects.toThrow();
      await commit();
      expect(await headFiles()).toContain('.claude/skills/a/sub-skills/alpha.md');
    });

    const notRemoved = (warnings: string[], rel: string) =>
      warnings.some((w) => w.startsWith('Not removed') && w.includes(rel));
    const move = { placements: [{ path: 'legacy-notes.md', canonical: 'ARCHITECTURE' }] };

    it('keeps the old page of a move whose new file was deleted', async () => {
      await acquire(move);
      await rm(join(repo, KB, 'ARCHITECTURE.md'));
      const out = await commit();
      expect(await headFiles()).toContain(legacy);
      expect(notRemoved(out.warnings, legacy)).toBe(true);
    });

    it('removes the old page of a move whose deleted new file HEAD holds', async () => {
      await acquire(move);
      await git('add', `${KB}/ARCHITECTURE.md`);
      await git('commit', '-qm', 'mine');
      await rm(join(repo, KB, 'ARCHITECTURE.md'));
      await commit();
      expect(await headFiles()).not.toContain(legacy);
    });

    it('removes a moved page a later 09_3 run deleted on purpose', async () => {
      await acquire(move);
      // It changed nothing else, so its apply fails, after recording the removal.
      await expect(
        answeredBy(() => rm(join(repo, KB, 'ARCHITECTURE.md')), 'gone.md'),
      ).rejects.toThrow('could not be verified');
      await commit();
      expect(await headFiles()).not.toContain(legacy);
    });

    it('removes a page whose deleted copy another committed page still holds', async () => {
      await answeredBy(async () => {
        const text = await readFile(join(repo, legacy), 'utf8');
        await put(repo, `${KB}/one.md`, text);
        await put(repo, `${KB}/two.md`, text);
        await rm(join(repo, legacy));
      }, 'one.md');
      await rm(join(repo, KB, 'one.md'));
      await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/two.md`);
      expect(files).not.toContain(legacy);
    });
  });

  describe('a retried 07 that rewrites AGENTS.md', () => {
    const mine = 'My own conventions, not committed yet.';

    it('leaves AGENTS.md to the person who edited it before the Retry', async () => {
      await generate();
      await add('AGENTS.md', mine);
      await generate('a description the Retry detected', true);
      expect(await readFile(join(repo, 'AGENTS.md'), 'utf8')).toContain(mine);
      const out = await commit();
      expect(await headFiles()).not.toContain('AGENTS.md');
      expect(leftOutWarnings(out.warnings).join()).toContain('AGENTS.md');
    });

    it('leaves a CLAUDE.md the person rewrote to them after two Retries', async () => {
      const stubbed = () => generate(null, false, ['claude-code']);
      await stubbed();
      await put(repo, 'CLAUDE.md', 'my private notes\n');
      await stubbed();
      await stubbed();
      await commit();
      expect(await headFiles()).not.toContain('CLAUDE.md');
    });

    it('commits it when nothing but Haive wrote it between the runs', async () => {
      await generate();
      await generate('a description the Retry detected', true);
      const out = await commit();
      expect(await headText('AGENTS.md')).toContain('a description the Retry detected');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });

    it('commits it when the person committed their edit before the Retry', async () => {
      await generate();
      await add('AGENTS.md', mine);
      await git('add', 'AGENTS.md');
      await git('commit', '-qm', 'mine');
      await generate('a description the Retry detected', true);
      const out = await commit();
      const text = await headText('AGENTS.md');
      expect(text).toContain(mine);
      expect(text).toContain('a description the Retry detected');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });
  });

  describe('a rename a 09_3 run made and never applied', () => {
    const hourAgo = () => new Date(Date.now() - 3_600_000);
    const move = (from: string, to: string) => rename(join(repo, KB, from), join(repo, KB, to));

    /** Back-date a page, which moves its change time to now, and let the clock leave that behind. */
    const age = async (...rels: string[]) => {
      for (const rel of rels) await utimes(join(repo, KB, rel), hourAgo(), hourAgo());
      await tick();
    };
    /** A run live from now, so nothing the test did before it counts as the run's. File times come
     *  from a coarser clock than the window's, so what the run does waits a moment. */
    const runFromNow = async () => {
      const run = await dispatch({ ...liveWindow(), startedAt: new Date(Date.now() - 10) });
      await tick();
      return run;
    };

    it('commits both sides of a page renamed by one failed run and again by the next', async () => {
      await age('legacy-notes.md');
      const { invocationId: first } = await runFromNow();
      await move('legacy-notes.md', 'renamed.md');
      fake.patch(schema.cliInvocations, first, { endedAt: new Date() });
      await tick();
      await runFromNow();
      await move('renamed.md', 'again.md');
      await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/again.md`);
      expect(files).not.toContain(`${KB}/legacy-notes.md`);
      expect(files).not.toContain(`${KB}/renamed.md`);
    });

    it('commits a page renamed onto an existing one', async () => {
      await age('legacy-notes.md', 'other.md');
      await runFromNow();
      await move('legacy-notes.md', 'other.md');
      await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/legacy-notes.md`);
      expect(await headText(`${KB}/other.md`)).toContain('Kept.');
    });

    const swap = async () => {
      await move('legacy-notes.md', 'swap.tmp');
      await move('other.md', 'legacy-notes.md');
      await move('swap.tmp', 'other.md');
    };
    const unswapped = async () => {
      expect(await headText(`${KB}/legacy-notes.md`)).toContain('Kept.');
      expect(await headText(`${KB}/other.md`)).toBe('# Other\n');
    };

    it.each([
      ['legacy-notes.md', 'other.md'],
      ['other.md', 'legacy-notes.md'],
    ])('keeps both pages of a swap while %s, edited since, is left out', async (edited, kept) => {
      await age('legacy-notes.md', 'other.md');
      const { invocationId } = await runFromNow();
      await swap();
      fake.patch(schema.cliInvocations, invocationId, { endedAt: new Date() });
      await tick();
      await add(`${KB}/${edited}`);
      const out = await commit();
      await unswapped();
      expect(out.warnings.join('\n')).toContain(`${KB}/${kept}`);
    });

    it('keeps both pages of an applied swap while the deleted one is left out', async () => {
      await answeredBy(swap, 'other.md');
      await rm(join(repo, KB, 'other.md'));
      await commit();
      await unswapped();
    });

    it.each(['kept.md', 'legacy-notes.md'])(
      'keeps a displaced page and its group out while %s cannot be committed',
      async (edited) => {
        await answeredBy(async () => {
          await move('legacy-notes.md', 'kept.md');
          await move('other.md', 'legacy-notes.md');
        }, 'kept.md');
        await add(`${KB}/${edited}`);
        await commit();
        const files = await headFiles();
        expect(files).not.toContain(`${KB}/kept.md`);
        expect(files).toContain(`${KB}/other.md`);
        expect(await headText(`${KB}/legacy-notes.md`)).toContain('Kept.');
      },
    );

    it('commits the pages of a renamed KB directory', async () => {
      await age('tech/stack.md', 'tech');
      await runFromNow();
      await move('tech', 'stack-docs');
      await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/stack-docs/stack.md`);
      expect(files).not.toContain(`${KB}/tech/stack.md`);
    });
  });

  const commitAll = async (message: string) => {
    await git('add', '-A');
    await git('commit', '-qm', message);
  };
  const source = '.claude/knowledge_base/old-guide.md';
  const moved = `${KB}/legacy/old-guide.md`;
  const slot = `${KB}/old-guide.md`;
  const other = `${KB}/other.md`;
  const notes = `${KB}/legacy-notes.md`;
  const notRemoved = (warnings: string[]) =>
    warnings.filter((w) => w.startsWith('Not removed')).join();

  describe("a person's page at the slot a legacy file of its name wanted (T939)", () => {
    /** The person's page takes the slot, so 08 moves the legacy file to `legacy/`. */
    const taken = async (tracked: boolean) => {
      await put(repo, slot, '# Ours\n');
      if (tracked) {
        await commitAll('a page at the canonical slot');
        await add(slot);
      }
    };

    it.each([true, false])(
      'leaves the page to them (tracked: %s) and commits the moved file',
      async (tracked) => {
        await taken(tracked);
        await knowledgeAcquisitionStep.detect!(ctx(rows.knowledge));
        await acquire({});
        await commit();
        const files = await headFiles();
        if (tracked) expect(await headText(slot)).toBe('# Ours\n');
        else expect(files).not.toContain(slot);
        expect(await headText(moved)).toBe('# Old guide\n');
        expect(files).not.toContain(source);
      },
    );

    it('leaves it to them when no record says where the file went', async () => {
      await taken(true);
      // As a cancelled, earlier onboarding left it: moved, with no record in this task.
      await mkdir(join(repo, KB, 'legacy'), { recursive: true });
      await rename(join(repo, source), join(repo, moved));
      await acquire({});
      await commit();
      expect(await headText(slot)).toBe('# Ours\n');
      expect(await headText(moved)).toBe('# Old guide\n');
      expect(await headFiles()).not.toContain(source);
    });

    it('keeps the legacy file in the repository while neither slot can be told to hold it', async () => {
      await taken(true);
      await mkdir(join(repo, KB, 'legacy'), { recursive: true });
      await rename(join(repo, source), join(repo, moved));
      await add(moved);
      await acquire({});
      const out = await commit();
      const files = await headFiles();
      expect(files).toContain(source);
      expect(files).not.toContain(moved);
      expect(await headText(slot)).toBe('# Ours\n');
      expect(notRemoved(out.warnings)).toContain(source);
    });
  });

  describe("a page holding a person's uncommitted edits before a step wrote it (T939)", () => {
    const update = (path: string, mergedFrom?: string[]) => ({
      updates: [
        {
          path,
          title: 'Notes',
          sections: [{ heading: 'Overview', body: 'Improved.' }],
          sourceFiles: [],
          ...(mergedFrom ? { mergedFrom } : {}),
        },
      ],
    });

    it.each([
      {
        case: 'a tracked page',
        rel: other,
        arrange: () => add(other),
        head: '# Other\n',
      },
      {
        case: 'a page git never tracked',
        rel: `${KB}/mine.md`,
        arrange: () => put(repo, `${KB}/mine.md`, '# Mine\n'),
        head: null,
      },
    ])('09_3 appends to $case and it is left out', async (c) => {
      await c.arrange();
      await answer(c.rel.slice(KB.length + 1));
      const out = await commit();
      if (c.head === null) expect(await headFiles()).not.toContain(c.rel);
      else expect(await headText(c.rel)).toBe(c.head);
      expect(leftOutWarnings(out.warnings).join()).toContain(c.rel);
    });

    it('09_3 appends to a clean page and it is committed', async () => {
      await add(other, 'committed before the step');
      await commitAll('mine');
      await answer('other.md');
      const out = await commit();
      expect(await headText(other)).toContain('Because.');
      expect(await headText(other)).toContain('committed before the step');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });

    it('08 updates the page and it is left out', async () => {
      await add(notes);
      await acquire(update('legacy-notes.md'));
      const out = await commit();
      expect(await headText(notes)).toBe('# Legacy notes\n\nKept.\n');
      expect(leftOutWarnings(out.warnings).join()).toContain(notes);
    });

    it('08 moves the page, leaving the new one out and the old one in the repository', async () => {
      await add(notes);
      await acquire({ placements: [{ path: 'legacy-notes.md', canonical: 'ARCHITECTURE' }] });
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/ARCHITECTURE.md`);
      expect(files).toContain(notes);
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/ARCHITECTURE.md`);
      expect(notRemoved(out.warnings)).toContain(notes);
    });

    it('08 moves a legacy knowledge file holding them, and the move waits', async () => {
      await add(source);
      await knowledgeAcquisitionStep.detect!(ctx(rows.knowledge));
      await acquire({});
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(slot);
      expect(files).toContain(source);
      expect(leftOutWarnings(out.warnings).join()).toContain(slot);
      expect(notRemoved(out.warnings)).toContain(source);
    });

    it('08 folds a legacy file holding them into a page, and the page is left out', async () => {
      await put(repo, slot, '# Ours\n');
      await commitAll('a page at the canonical slot');
      await add(source);
      await knowledgeAcquisitionStep.detect!(ctx(rows.knowledge));
      await acquire(update('old-guide.md', ['legacy/old-guide.md']));
      const out = await commit();
      expect(await headText(slot)).toBe('# Ours\n');
      expect(await headFiles()).toContain(source);
      expect(leftOutWarnings(out.warnings).join()).toContain(slot);
    });

    it('08 moves a clean page to the global KB, and the removal is committed', async () => {
      promote.mockResolvedValue({ id: randomUUID(), deduped: false });
      await reroute('other.md');
      await commit();
      expect(await headFiles()).not.toContain(other);
    });

    it('08 moves the page to the global KB, and it stays in the repository', async () => {
      await add(other);
      promote.mockResolvedValue({ id: randomUUID(), deduped: false });
      await reroute('other.md');
      const out = await commit();
      expect(await headText(other)).toBe('# Other\n');
      expect(notRemoved(out.warnings)).toContain(other);
    });

    it('a 09_3 run edits the page and it is left out', async () => {
      await add(other);
      await answeredBy(() => add(other, 'the run wrote this'), 'other.md');
      const out = await commit();
      expect(await headText(other)).toBe('# Other\n');
      expect(leftOutWarnings(out.warnings).join()).toContain(other);
    });

    it('a 09_3 run edits a page 08 wrote and they changed since, and it is left out', async () => {
      await acquire({ entries: [page('deploy-notes')] }, ['deploy-notes']);
      await add(`${KB}/deploy-notes.md`);
      await answeredBy(() => add(`${KB}/deploy-notes.md`, 'the run wrote this'), 'deploy-notes.md');
      const out = await commit();
      expect(await headFiles()).not.toContain(`${KB}/deploy-notes.md`);
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/deploy-notes.md`);
    });

    it('a 09_3 run renames the page, leaving the new one out and the old one', async () => {
      await add(notes);
      await answeredBy(() => rename(join(repo, notes), join(repo, KB, 'notes.md')), 'notes.md');
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/notes.md`);
      expect(files).toContain(notes);
      expect(notRemoved(out.warnings)).toContain(notes);
    });

    it.each([
      ['the page moved aside', 'other.md'],
      ['the page written over it', 'legacy-notes.md'],
    ])('holds the whole group of a displacement when %s had their edits', async (_case, edited) => {
      await add(`${KB}/${edited}`);
      await answeredBy(async () => {
        await rename(join(repo, other), join(repo, KB, 'kept.md'));
        await rename(join(repo, notes), join(repo, other));
      }, 'kept.md');
      await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/kept.md`);
      expect(await headText(other)).toBe('# Other\n');
      expect(files).toContain(notes);
    });

    it('a failed 09_3 run edits the page and it is left out', async () => {
      await add(other);
      const failed = await dispatch(liveWindow());
      await add(other, 'the run wrote this');
      fake.patch(schema.cliInvocations, failed.invocationId, { endedAt: new Date() });
      await commit();
      expect(await headText(other)).toBe('# Other\n');
    });

    it('a 09_3 run edits the index they changed since 08 rebuilt it, and it is left out', async () => {
      await acquire({});
      const index = `${KB}/INDEX.md`;
      await add(index);
      await answeredBy(async () => {
        await add(index, 'the run listed this');
        await add(other, 'the run wrote this');
      }, 'other.md');
      await commit();
      expect(await headFiles()).not.toContain(index);
      expect(await headText(other)).toContain('the run wrote this');
    });
  });

  describe("a page an earlier, cancelled onboarding found holding a person's edits (T939)", () => {
    const earlier = randomUUID();
    const renamed = `${KB}/notes.md`;
    let repositoryId: string;

    beforeEach(() => {
      repositoryId = randomUUID();
      fake.patch(schema.tasks, taskId, { repositoryId, createdAt: new Date(2026, 0, 2) });
      fake.insert(schema.tasks, {
        id: earlier,
        userId,
        repositoryId,
        type: 'onboarding',
        createdAt: new Date(2026, 0, 1),
      });
    });

    /** A 09_3 run of that onboarding that made `edit` and was cancelled before its apply. */
    const cancelledRun = async (edit: () => Promise<void>) => {
      running = earlier;
      const { invocationId } = await dispatch(liveWindow());
      await edit();
      fake.patch(schema.cliInvocations, invocationId, { endedAt: new Date() });
      await tick();
      running = taskId;
    };

    it('leaves out a page that run wrote into', async () => {
      await add(other);
      await cancelledRun(() => add(other, 'the run wrote this'));
      await acquire({});
      const out = await commit();
      expect(await headText(other)).toBe('# Other\n');
      expect(leftOutWarnings(out.warnings).join()).toContain(other);
    });

    it('leaves out the name that run moved the page to', async () => {
      await add(notes);
      await cancelledRun(() => rename(join(repo, notes), join(repo, renamed)));
      await acquire({});
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(renamed);
      expect(files).toContain(notes);
      expect(leftOutWarnings(out.warnings).join()).toContain(renamed);
    });

    it('leaves out the page this onboarding moves that name into', async () => {
      await add(notes);
      await cancelledRun(() => rename(join(repo, notes), join(repo, renamed)));
      await acquire({ placements: [{ path: 'notes.md', canonical: 'ARCHITECTURE' }] });
      const out = await commit();
      const files = await headFiles();
      expect(files).not.toContain(`${KB}/ARCHITECTURE.md`);
      expect(files).toContain(notes);
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/ARCHITECTURE.md`);
    });

    it('commits the move of a page whose edits they committed', async () => {
      await add(other);
      await cancelledRun(() => add(other, 'the run wrote this'));
      await commitAll('mine');
      await acquire({ placements: [{ path: 'other.md', canonical: 'ARCHITECTURE' }] });
      const out = await commit();
      const files = await headFiles();
      expect(files).toContain(`${KB}/ARCHITECTURE.md`);
      expect(files).not.toContain(other);
      expect(notRemoved(out.warnings)).toBe('');
    });

    it('commits the global re-route of a page whose edits they committed', async () => {
      await add(other);
      await cancelledRun(() => add(other, 'the run wrote this'));
      await commitAll('mine');
      promote.mockResolvedValue({ id: randomUUID(), deduped: false });
      await reroute('other.md');
      const out = await commit();
      expect(await headFiles()).not.toContain(other);
      expect(notRemoved(out.warnings)).toBe('');
    });

    it('commits what a failed run writes into a page whose edits they committed', async () => {
      await add(other);
      await cancelledRun(() => add(other, 'the run wrote this'));
      await commitAll('mine');
      const failed = await dispatch(liveWindow());
      await add(other, 'this run wrote this');
      fake.patch(schema.cliInvocations, failed.invocationId, { endedAt: new Date() });
      const out = await commit();
      expect(await headText(other)).toContain('this run wrote this');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });

    /** That onboarding's applied run folding `page` into `other.md`. */
    const foldedByEarlierRun = async (page: string) => {
      running = earlier;
      await answeredBy(async () => {
        await add(other, await readFile(join(repo, page), 'utf8'));
        await rm(join(repo, page));
      }, 'other.md');
      running = taskId;
      fake.patch(schema.taskSteps, rows.review, { output: null });
    };

    it('lets a later onboarding commit where their committed edits went', async () => {
      await add(notes);
      await foldedByEarlierRun(notes);
      await commitAll('mine');
      const middle = randomUUID();
      fake.insert(schema.tasks, {
        id: middle,
        userId,
        repositoryId,
        type: 'onboarding',
        createdAt: new Date(2026, 0, 1, 12),
      });
      running = middle;
      await acquire({
        updates: [
          {
            path: 'other.md',
            title: 'Other',
            sections: [{ heading: 'Overview', body: 'Improved.' }],
            sourceFiles: [],
          },
        ],
      });
      running = taskId;
      await acquire({});
      const out = await commit();
      expect(await headText(other)).toContain('Improved.');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });

    it('leaves out a page that onboarding recorded folding it into', async () => {
      await add(notes);
      await foldedByEarlierRun(notes);
      await acquire({});
      const out = await commit();
      expect(await headText(other)).toBe('# Other\n');
      expect(leftOutWarnings(out.warnings).join()).toContain(other);
    });

    it('follows an applied run that moved their page aside for another', async () => {
      await add(other);
      running = earlier;
      const invocationId = await answeredBy(async () => {
        await rename(join(repo, other), join(repo, KB, 'kept.md'));
        await rename(join(repo, notes), join(repo, other));
      }, 'kept.md');
      // No window, so only what apply recorded says where their page went.
      fake.patch(schema.cliInvocations, invocationId, { durationMs: null });
      running = taskId;
      fake.patch(schema.taskSteps, rows.review, { output: null });
      await acquire({});
      const out = await commit();
      expect(await headFiles()).not.toContain(`${KB}/kept.md`);
      expect(leftOutWarnings(out.warnings).join()).toContain(`${KB}/kept.md`);
    });

    it('keeps guarding where an untracked page of theirs went', async () => {
      const mine = `${KB}/mine.md`;
      await put(repo, mine, '# Mine\n');
      await foldedByEarlierRun(mine);
      await acquire({});
      const out = await commit();
      expect(await headText(other)).toBe('# Other\n');
      expect(leftOutWarnings(out.warnings).join()).toContain(other);
    });

    it('commits what this onboarding writes once they committed their edits', async () => {
      await add(notes);
      await add(other);
      await cancelledRun(async () => {
        await rename(join(repo, notes), join(repo, renamed));
        await add(other, 'the run wrote this');
      });
      await commitAll('mine');
      const update = (path: string) => ({
        path,
        title: 'Notes',
        sections: [{ heading: 'Overview', body: 'Improved.' }],
        sourceFiles: [],
      });
      await acquire({ updates: [update('notes.md'), update('other.md')] });
      const out = await commit();
      expect(await headText(renamed)).toContain('Improved.');
      expect(await headText(other)).toContain('Improved.');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });
  });

  describe('a mark this onboarding made on a page whose edits they then committed (T939)', () => {
    /** A 09_3 run of this onboarding that fails without writing: it only asked about the pages. */
    const failedRun = async () => {
      const { invocationId } = await dispatch(liveWindow());
      fake.patch(schema.cliInvocations, invocationId, { endedAt: new Date() });
      await tick();
    };

    it('commits its global re-route', async () => {
      await add(other);
      await failedRun();
      await commitAll('mine');
      promote.mockResolvedValue({ id: randomUUID(), deduped: false });
      await reroute('other.md');
      const out = await commit();
      expect(await headFiles()).not.toContain(other);
      expect(notRemoved(out.warnings)).toBe('');
    });

    it('commits what a later failed run writes into it', async () => {
      await add(other);
      await failedRun();
      await commitAll('mine');
      const failed = await dispatch(liveWindow());
      await add(other, 'this run wrote this');
      fake.patch(schema.cliInvocations, failed.invocationId, { endedAt: new Date() });
      const out = await commit();
      expect(await headText(other)).toContain('this run wrote this');
      expect(leftOutWarnings(out.warnings)).toEqual([]);
    });

    it('keeps the mark while the page a step moved the content to is uncommitted', async () => {
      const draft = `${KB}/draft.md`;
      await writeFile(join(repo, draft), '# Draft\n\nmine\n');
      await failedRun();
      await acquire({ placements: [{ path: 'draft.md', canonical: 'ARCHITECTURE' }] });
      await failedRun();
      const ended = fake
        .rows(schema.taskEvents)
        .filter((row) => (row.payload as { raw?: string } | null)?.raw === SETTLED.raw);
      expect(ended).toEqual([]);
    });
  });

  describe('an .ripgreprc already there (T939)', () => {
    const mine = '--type-add=mine:*.mine\n';
    const onDisk = () => readFile(join(repo, '.ripgreprc'), 'utf8');

    it.each([true, false])('keeps their file (tracked: %s) and says so', async (tracked) => {
      await put(repo, '.ripgreprc', mine);
      if (tracked) await commitAll('my ripgrep config');
      const out = await ripgrep();
      expect(await onDisk()).toBe(mine);
      expect(out).toMatchObject({ configWritten: false, path: null });
      expect((out as { summary?: string }).summary).toContain('.ripgreprc');
      await commit();
      if (tracked) expect(await headText('.ripgreprc')).toBe(mine);
      else expect(await headFiles()).not.toContain('.ripgreprc');
    });

    it('commits an uncommitted one that already holds the render', async () => {
      await put(repo, '.ripgreprc', '--smart-case');
      expect(await ripgrep()).toMatchObject({ path: '.ripgreprc' });
      await commit();
      expect(await headText('.ripgreprc')).toBe('--smart-case');
    });

    it('rewrites the file an earlier onboarding wrote and nobody changed', async () => {
      const repositoryId = randomUUID();
      const earlier = randomUUID();
      fake.patch(schema.tasks, taskId, { repositoryId, createdAt: new Date(2026, 0, 2) });
      fake.insert(schema.tasks, {
        id: earlier,
        userId,
        repositoryId,
        type: 'onboarding',
        createdAt: new Date(2026, 0, 1),
      });
      fake.insert(schema.taskEvents, {
        taskId: earlier,
        eventType: COMMIT_BYTES_EVENT,
        payload: { path: '.ripgreprc', ...commitBytesOf(mine), writer: '01_5' },
        createdAt: new Date(2026, 0, 1),
      });
      await put(repo, '.ripgreprc', mine);
      expect(await ripgrep()).toMatchObject({ configWritten: true, path: '.ripgreprc' });
      expect(await onDisk()).toBe('--smart-case');
    });
  });
});
