import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { logger } from '@haive/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';
import {
  stubCustomAgent,
  type AgentRenderTarget,
} from '../src/step-engine/steps/onboarding/_agent-templates.js';
import {
  findUnmanagedAgentFiles,
  generateFilesStep,
  type GenerateFilesDetect,
} from '../src/step-engine/steps/onboarding/07-generate-files.js';
import { postOnboardingStep } from '../src/step-engine/steps/onboarding/12-post-onboarding.js';

const run = promisify(execFile);
const CLAUDE: AgentRenderTarget = { dir: '.claude/agents', format: 'markdown', supportsLsp: true };

/** A Retry of 07 before the onboarding commit (T911): the reset nulls the row's output, and the
 *  second run records only what it did itself. 12 must still commit what the first run did. */
describe('a Retry of 07 before the onboarding commit', () => {
  let seed: string;
  let repo: string;
  let fake: ReturnType<typeof newDb>;
  const taskId = randomUUID();
  const userId = randomUUID();
  const rowId = randomUUID();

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

  const ctx = (): StepContext =>
    ({
      taskId,
      taskStepId: rowId,
      userId,
      repoPath: repo,
      workspacePath: repo,
      cliProviderId: null,
      db: fake.db,
      logger: logger.child({ test: 'onboarding-generate-retry-stage' }),
      emitProgress: async () => {},
      sandboxWorkdir: '/haive/workdir',
      round: 0,
      signal: new AbortController().signal,
      throwIfCancelled: () => {},
    }) as unknown as StepContext;

  const generate = async (over: Partial<GenerateFilesDetect> = {}) => {
    const detected: GenerateFilesDetect = {
      framework: null,
      language: null,
      projectName: 'demo',
      projectInfo: {
        name: 'demo',
        framework: null,
        primaryLanguage: null,
        description: null,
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
      },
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
      ...over,
    };
    const output = await generateFilesStep.apply(ctx(), {
      iteration: 0,
      previousIterations: [],
      detected,
      formValues: { quarantineUnmanagedAgents: true },
    });
    fake.patch(schema.taskSteps, rowId, { output });
    return output;
  };

  /** What a Retry does to the row: the output of the run being discarded goes. */
  const retry = () => fake.patch(schema.taskSteps, rowId, { output: null });

  const commit = () =>
    postOnboardingStep.apply(ctx(), {
      detected: { hasGit: true },
      formValues: { commit: true, commitMessage: 'onboard' },
    } as never);

  const headFiles = async (): Promise<string[]> =>
    (await git('ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);

  beforeAll(async () => {
    seed = await mkdtemp(join(tmpdir(), 'haive-t911-seed-'));
    await gitIn(seed, 'init', '-q');
    await gitIn(seed, 'config', 'user.email', 't@example.com');
    await gitIn(seed, 'config', 'user.name', 'T');
    await gitIn(seed, 'config', 'gc.auto', '0');
    await put(seed, 'README.md', 'hi\n');
    await put(seed, '.claude/agents/old-helper.md', 'old helper\n');
    await gitIn(seed, 'add', '-A');
    await gitIn(seed, 'commit', '-qm', 'seed');
    // The person's own definition, never tracked: its move is theirs to commit.
    await put(seed, '.claude/agents/mine.md', 'mine\n');
  });

  afterAll(async () => {
    await rm(seed, { recursive: true, force: true });
  });

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'haive-t911-'));
    await cp(seed, repo, { recursive: true });
    fake = newDb();
    fake.insert(schema.tasks, { id: taskId, userId, repositoryId: null });
    fake.insert(schema.taskSteps, {
      id: rowId,
      taskId,
      stepId: '07-generate-files',
      round: 0,
      output: null,
    });
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  const expectMoveCommitted = async () => {
    const files = await headFiles();
    expect(files).toContain('.claude/agents-legacy/old-helper.md');
    expect(files).toContain('.claude/agents-legacy/README.md');
    expect(files).not.toContain('.claude/agents/old-helper.md');
    expect(files).not.toContain('.claude/agents/mine.md');
    expect(files).not.toContain('.claude/agents-legacy/mine.md');
  };

  it('commits the quarantine moves of a completed first run', async () => {
    expect((await generate()).quarantinedAgentFiles).toHaveLength(2);
    retry();
    expect((await generate()).quarantinedAgentFiles).toBeUndefined();
    expect((await commit()).commitPerformed).toBe(true);
    await expectMoveCommitted();
  });

  it('commits the quarantine moves of a first run that failed after moving', async () => {
    await mkdir(join(repo, 'AGENTS.md'));
    await expect(generate()).rejects.toThrow();
    await rm(join(repo, 'AGENTS.md'), { recursive: true });
    retry();
    await generate();
    expect((await commit()).commitPerformed).toBe(true);
    await expectMoveCommitted();
  });

  const custom = () =>
    generate({
      acceptedAgentIds: ['billing-dev'],
      customAgentSpecs: [stubCustomAgent('billing-dev')],
      unmanagedAgentFiles: [],
    });

  it('commits a custom agent an earlier run wrote', async () => {
    await custom();
    retry();
    await custom();
    expect((await commit()).commitPerformed).toBe(true);
    expect(await headFiles()).toContain('.claude/agents/billing-dev.md');
  });

  it('leaves a custom agent the person edited before the Retry to them', async () => {
    await custom();
    await put(repo, '.claude/agents/billing-dev.md', 'my own words\n');
    retry();
    await custom();
    await commit();
    expect(await headFiles()).not.toContain('.claude/agents/billing-dev.md');
  });

  it('does not stage a move the person reversed before the commit', async () => {
    await generate();
    retry();
    await generate();
    await rename(
      join(repo, '.claude/agents-legacy/old-helper.md'),
      join(repo, '.claude/agents/old-helper.md'),
    );
    await commit();
    const files = await headFiles();
    expect(files).toContain('.claude/agents/old-helper.md');
    expect(files).not.toContain('.claude/agents-legacy/old-helper.md');
  });

  describe('when the retry renders differently (T920)', () => {
    const agentsOf = (ids: string[], description?: string) =>
      generate({
        acceptedAgentIds: ids,
        customAgentSpecs: ids.map((id) => ({
          ...stubCustomAgent(id),
          ...(description ? { description } : {}),
        })),
        unmanagedAgentFiles: [],
      });

    it('commits the first-run files it kept, but not one the person edited', async () => {
      await agentsOf(['billing-dev', 'qa-dev']);
      await put(repo, '.claude/agents/qa-dev.md', 'my own words\n');
      retry();
      await agentsOf(['billing-dev', 'qa-dev'], 'a newer description');
      await commit();
      const files = await headFiles();
      expect(files).toContain('.claude/agents/billing-dev.md');
      expect(files).not.toContain('.claude/agents/qa-dev.md');
    });

    it('lists the kept first-run files that hold an older render', async () => {
      const rel = '.claude/agents/billing-dev.md';
      await agentsOf(['billing-dev']);
      retry();
      const output = await agentsOf(['billing-dev'], 'a newer description');
      expect(output.alreadyCurrent).toContain(rel);
      // The README lists the agents' descriptions, so it renders differently too.
      expect(output.olderWrites).toEqual([rel, '.claude/agents/README.md']);
    });

    it('leaves a first-run file the person changed only in whitespace to them', async () => {
      const rel = '.claude/agents/billing-dev.md';
      await agentsOf(['billing-dev']);
      await put(repo, rel, `${await readFile(join(repo, rel), 'utf8')}  \n`);
      retry();
      await agentsOf(['billing-dev'], 'a newer description');
      await commit();
      expect(await headFiles()).not.toContain(rel);
    });

    const stubbed = () => generate({ cliTargets: ['claude-code'], unmanagedAgentFiles: [] });

    it('commits the rules stub the first run appended to the person file', async () => {
      await put(repo, 'CLAUDE.md', '# Mine\n');
      await stubbed();
      retry();
      await stubbed();
      await commit();
      expect(await git('show', 'HEAD:CLAUDE.md')).toContain('@AGENTS.md');
    });

    it('leaves an appended rules file the person edited since to them', async () => {
      await put(repo, 'CLAUDE.md', '# Mine\n');
      await stubbed();
      await put(repo, 'CLAUDE.md', '# Mine, more\n@AGENTS.md\n');
      retry();
      await stubbed();
      await commit();
      expect(await headFiles()).not.toContain('CLAUDE.md');
    });
  });

  /** 12 commits a file only while it holds the bytes 07 left there (T927). */
  describe('a file changed between 07 and the commit (T927)', () => {
    const CONFIG = '.claude/workflow-config.json';
    const AGENT = '.claude/agents/billing-dev.md';
    const EDITED = [CONFIG, AGENT, 'AGENTS.md'];

    const run07 = () =>
      generate({
        acceptedAgentIds: ['billing-dev'],
        customAgentSpecs: [stubCustomAgent('billing-dev')],
        cliTargets: ['claude-code'],
        unmanagedAgentFiles: [],
      });

    const edit = async (rel: string) =>
      writeFile(join(repo, rel), `${await readFile(join(repo, rel), 'utf8')} `);

    const expectLeftOut = async (rels: string[]) => {
      const output = await commit();
      expect(output.commitPerformed).toBe(true);
      const files = await headFiles();
      for (const rel of rels) {
        expect.soft(files, rel).not.toContain(rel);
        expect
          .soft(
            output.warnings.some((w) => w.startsWith('Left out of the commit') && w.includes(rel)),
            `warning for ${rel}`,
          )
          .toBe(true);
      }
      for (const rel of ['.claude/agents/README.md', 'CLAUDE.md']) {
        if (!rels.includes(rel)) expect.soft(files, rel).toContain(rel);
      }
    };

    it('leaves out what the person edited after 07', async () => {
      await run07();
      for (const rel of EDITED) await edit(rel);
      await expectLeftOut(EDITED);
    });

    it('leaves out a save made after the check and before the files are staged', async () => {
      await run07();
      // The git identity is looked up between the check and `git add`.
      let saved = false;
      fake.hooks.beforeRead = async (table) => {
        if (table !== schema.users || saved) return;
        saved = true;
        for (const rel of EDITED) await edit(rel);
      };
      await expectLeftOut(EDITED);
    });

    it('leaves out an edit to a file a retried 07 found current', async () => {
      await run07();
      retry();
      expect((await run07()).alreadyCurrent).toEqual(expect.arrayContaining([CONFIG, AGENT]));
      for (const rel of EDITED) await edit(rel);
      await expectLeftOut(EDITED);
    });

    it('leaves out a whitespace-only edit made before a Retry with the same render', async () => {
      await run07();
      const rels = [...EDITED, 'CLAUDE.md'];
      // Same length: 07 reads no further than its render, so a longer file is left as is instead.
      for (const rel of rels) {
        const text = await readFile(join(repo, rel), 'utf8');
        expect(text.endsWith('\n'), rel).toBe(true);
        await writeFile(join(repo, rel), `${text.slice(0, -1)} `);
      }
      retry();
      expect((await run07()).alreadyCurrent).toEqual(expect.arrayContaining([CONFIG, AGENT]));
      await expectLeftOut(rels);
    });

    it('leaves out a rules file 07 never considered', async () => {
      await put(repo, 'CLAUDE.md', '# Mine, not yet committed\n');
      await generate({ cliTargets: ['codex'], unmanagedAgentFiles: [] });
      const output = await commit();
      expect(output.commitPerformed).toBe(true);
      expect(await headFiles()).not.toContain('CLAUDE.md');
      expect(output.warnings.filter((w) => w.startsWith('Left out of the commit'))).toEqual([]);
    });

    it.each([false, true])('commits an untouched run (retried: %s)', async (retried) => {
      await run07();
      if (retried) {
        retry();
        await run07();
      }
      const output = await commit();
      expect(await headFiles()).toEqual(
        expect.arrayContaining([...EDITED, '.claude/agents/README.md', 'CLAUDE.md']),
      );
      expect(output.warnings.filter((w) => w.startsWith('Left out of the commit'))).toEqual([]);
    });
  });
});
