import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  buildRepoCliRulesBlock,
  CLI_RULES_END,
  CLI_RULES_START,
  CLI_RULES_TEMPLATE_ID,
  extractRegion,
  normalizeContent,
  sha256Hex,
} from '@haive/shared';
import { namesGitData } from '@haive/shared/project-state';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { postOnboardingStep } from '../src/step-engine/steps/onboarding/12-post-onboarding.js';
import { REFERENCE_CONTEXT } from '../src/step-engine/template-manifest.js';
import { buildUpgradePlan } from '../src/step-engine/steps/onboarding-upgrade/01-upgrade-plan.js';
import {
  recordGeneratedWrite,
  textHashes,
} from '../src/step-engine/steps/onboarding/_stage-record.js';
import { recordWritten } from './support/upgrade-apply-record.js';

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';

const RECORD_FORMAT = '.haive-data/state/format.json';
const RECORD_RENDER = '.haive-data/state/project/render.json';

// The fixtures' own git calls inherit process.env, so a developer's global config shaped them:
// `core.autocrlf=input` turned the seeded CRLF file into LF on add. The code under test runs git
// with no global or system config (`repo/git-tool.ts`); the fixtures now do the same.
const savedGitEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
};
beforeAll(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedGitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** Git repositories built once and only ever copied from: a test writes to its copy alone. */
const templates: string[] = [];
afterAll(async () => {
  await Promise.all(templates.map((d) => rm(d, { recursive: true, force: true })));
});

const copyRepo = (template: string, to: string) => cp(template, to, { recursive: true });

async function commitFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }
  const git = promisify(execFile);
  await git('git', ['-C', root, 'add', '-f', '--', ...Object.keys(files)]);
  await git('git', ['-C', root, 'commit', '-qm', 'seed']);
}

/** A template holding one `seed` commit of `files`, or no commit when there are none. */
async function buildTemplate(files: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'post-onboarding-record-seed-'));
  templates.push(root);
  if (Object.keys(files).length === 0) {
    const git = promisify(execFile);
    await git('git', ['-C', root, 'init', '-q', '-b', 'main']);
    await git('git', ['-C', root, 'config', 'user.email', 't@example.com']);
    await git('git', ['-C', root, 'config', 'user.name', 'T']);
    await git('git', ['-C', root, 'config', 'gc.auto', '0']);
  } else {
    await copyRepo(emptyRepo, root);
    await commitFiles(root, files);
  }
  return root;
}

const README = { 'README.md': 'hi\n' };
let emptyRepo: string;
let readmeRepo: string;
beforeAll(async () => {
  emptyRepo = await buildTemplate();
  readmeRepo = await buildTemplate(README);
});

/** What step 07 detected: the render context it leaves for 12, and the providers whose rules it wrote. */
const DETECT = {
  ...(REFERENCE_CONTEXT as unknown as Record<string, unknown>),
  framework: 'drupal',
  acceptedAgentIds: ['code-reviewer'],
  language: 'php',
  projectName: 'acme',
  cliProviders: [],
  plannedAgents: [],
  existingFiles: [],
  mcpSettingsJson: '{}',
};

/** Step 12 on a repository onboarded with the DETECT above, whose artifact recording is made to fail
 *  after the render context exists: the database refuses the artifact rows. */
async function setup(
  failure: 'none' | 'artifact-rows',
  detect: Record<string, unknown> = DETECT,
  rules: {
    /** What 07's apply returned. */
    output?: Record<string, unknown>;
    /** `repositories.agent_rules_override` as it stands when 12 runs. */
    liveOverride?: string | null;
    /** The AGENTS.md on disk. */
    agentsMd?: string;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'post-onboarding-record-'));
  dirs.push(root);
  if (rules.agentsMd !== undefined) await writeFile(join(root, 'AGENTS.md'), rules.agentsMd);
  // No plan tables: the plan mirror warns and the record does not depend on it.
  const fake = createFakeDb({
    taskEvents: schema.taskEvents,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    repositories: schema.repositories,
    onboardingArtifacts: schema.onboardingArtifacts,
    customBundles: schema.customBundles,
    customBundleItems: schema.customBundleItems,
    cliProviders: schema.cliProviders,
    users: schema.users,
    projectStateSync: schema.projectStateSync,
    projectStateOutbox: schema.projectStateOutbox,
    projectStateConflicts: schema.projectStateConflicts,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'acme',
    source: 'upload',
    status: 'ready',
    agentRulesOverride: rules.liveOverride ?? null,
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding',
    status: 'running',
  });
  fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: '07-generate-files',
    stepIndex: 7,
    round: 0,
    title: 'Generate files',
    status: 'done',
    detectOutput: detect,
    ...(rules.output ? { output: rules.output } : {}),
  });
  if (failure === 'artifact-rows') {
    fake.hooks.beforeInsert = (table) => {
      if (table === schema.onboardingArtifacts) throw new Error('database refused');
    };
  }
  const noop = () => undefined;
  const ctx = {
    db: fake.db,
    repoPath: root,
    taskId: TASK,
    userId: USER,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
  } as unknown as StepContext;
  const apply = () =>
    postOnboardingStep.apply(ctx, {
      detected: {
        hasGit: false,
        hasOrigin: false,
        originUrl: null,
        boundCredentialId: null,
        credentials: [],
      },
      formValues: { commit: false },
    } as never);
  const applyCommit = () =>
    postOnboardingStep.apply(ctx, {
      detected: { hasGit: true, hasOrigin: false, credentials: [] },
      formValues: { commit: true, commitMessage: 'onboard' },
    } as never);
  return {
    root,
    ctx,
    fake,
    apply,
    applyCommit,
    liveRows: () => fake.rows(schema.onboardingArtifacts).filter((r) => r.supersededAt == null),
    column: () => fake.rows(schema.repositories)[0]!.renderContext ?? null,
    syncRows: () => fake.rows(schema.projectStateSync),
  };
}

describe('12 writes the project state record whatever the artifact recording did', () => {
  it('writes it, and the artifact rows, when nothing fails', async () => {
    const s = await setup('none');

    const out = await recordWritten(s.apply());

    expect(out.warnings.filter((w) => w.includes('onboarding-artifacts'))).toEqual([]);
    expect(out.artifactRowsWritten).toBeGreaterThan(0);
    expect(existsSync(join(s.root, RECORD_FORMAT))).toBe(true);
    expect(existsSync(join(s.root, RECORD_RENDER))).toBe(true);
    expect(s.column()).toMatchObject({
      framework: 'drupal',
      acceptedAgentIds: DETECT.acceptedAgentIds,
      rtkChoiceRecorded: true,
    });
    expect(s.syncRows()).toHaveLength(1);
  });

  it('writes it when the database refuses the artifact rows', async () => {
    const s = await setup('artifact-rows');

    const out = await recordWritten(s.apply());

    // The recording failed, after the context it derives from 07's output existed.
    expect(out.warnings).toContain('onboarding-artifacts recording failed: database refused');
    // Soft, so that a written record shows every missing file, column value, and sync row.
    for (const rel of [RECORD_FORMAT, RECORD_RENDER]) {
      expect.soft(existsSync(join(s.root, rel)), rel).toBe(true);
    }
    expect.soft(s.column()).toMatchObject({
      framework: 'drupal',
      acceptedAgentIds: DETECT.acceptedAgentIds,
      rtkChoiceRecorded: true,
    });
    expect.soft(s.syncRows()).toHaveLength(1);
  });

  it('records no RTK choice for a 07 output from before RTK shipped', async () => {
    const preRtk: Record<string, unknown> = { ...DETECT };
    delete preRtk.rtkEnabled;
    const s = await setup('none', preRtk);

    await recordWritten(s.apply());

    expect(s.column()).toMatchObject({ rtkEnabled: false, rtkChoiceRecorded: false });
  });
});

describe('12 records the cli-rules region from the override 07 wrote it from', () => {
  const hashOf = (text: string) => sha256Hex(normalizeContent(text));
  const regionOf = (override: string | null) => buildRepoCliRulesBlock(override) as string;
  const agentsMd = (override: string | null) =>
    `# Project\n\n${regionOf(override)}\nNotes of our own.\n`;
  const cliRulesRows = (s: Awaited<ReturnType<typeof setup>>) =>
    s.liveRows().filter((r) => r.templateId === CLI_RULES_TEMPLATE_ID);

  it('records the region 07 wrote though the live override moved since, and says nothing of it', async () => {
    const s = await setup('none', DETECT, {
      output: { wroteFiles: [], skippedFiles: [], agentRulesOverride: '- the rule 07 wrote' },
      liveOverride: '- a rule set after 07',
      agentsMd: agentsMd('- the rule 07 wrote'),
    });

    const out = await recordWritten(s.apply());

    expect(out.artifactRowsWritten).toBeGreaterThan(0);
    expect(out.warnings.filter((w) => w.includes('onboarding-artifacts'))).toEqual([]);
    const [row, ...more] = cliRulesRows(s);
    expect(more).toEqual([]);
    const onDisk = extractRegion(
      await readFile(join(s.root, 'AGENTS.md'), 'utf8'),
      CLI_RULES_START,
      CLI_RULES_END,
    );
    expect(onDisk).not.toBeNull();
    expect(row).toMatchObject({
      diskPath: 'AGENTS.md',
      source: 'onboarding',
      writtenHash: hashOf(onDisk!),
      templateContentHash: hashOf(onDisk!),
    });
    expect(row!.writtenHash).toBe(hashOf(regionOf('- the rule 07 wrote')));
  });

  it('reads the default rules from an output that carries no override', async () => {
    const s = await setup('none', DETECT, {
      output: { wroteFiles: [], skippedFiles: [] },
      liveOverride: '- a rule set after 07',
      agentsMd: agentsMd(null),
    });

    await recordWritten(s.apply());

    expect(cliRulesRows(s).map((r) => r.writtenHash)).toEqual([hashOf(regionOf(null))]);
  });

  it('records no region for an empty override, and leaves a region standing there unclaimed', async () => {
    const s = await setup('none', DETECT, {
      output: { wroteFiles: [], skippedFiles: [], agentRulesOverride: '' },
      liveOverride: '- a rule set after 07',
      agentsMd: agentsMd(null),
    });

    const out = await recordWritten(s.apply());

    expect(out.artifactRowsWritten).toBeGreaterThan(0);
    expect(cliRulesRows(s)).toEqual([]);
  });
});

describe('12 records agent artifacts only at catalog destinations', () => {
  const BUNDLE = '00000000-0000-4000-8000-0000000000e1';
  const BUNDLE_AGENT = {
    id: 'billing',
    title: 'Billing',
    description: 'Billing agent',
    color: 'blue',
    field: 'billing',
    tools: [],
    coreMission: 'Bill',
    responsibilities: [],
    whenInvoked: [],
    executionSteps: [],
    outputFormat: '',
    qualityCriteria: [],
    antiPatterns: [],
  };

  it.each(['.git/hooks', 'other/agents'])(
    'records no agent rows at %s and keeps catalog rows',
    async (dir) => {
      const s = await setup('none', {
        ...DETECT,
        agentTargets: [
          { dir, format: 'markdown', supportsLsp: true },
          ...REFERENCE_CONTEXT.agentTargets,
        ],
      });
      s.fake.insert(schema.customBundles, {
        id: BUNDLE,
        userId: USER,
        repositoryId: REPO,
        name: 'acme-kit',
        sourceType: 'zip',
        storageRoot: '/bundles/acme-kit',
      });
      s.fake.insert(schema.customBundleItems, {
        bundleId: BUNDLE,
        kind: 'agent',
        sourceFormat: 'claude-md',
        sourcePath: 'agents/billing.md',
        normalizedSpec: BUNDLE_AGENT,
        contentHash: 'c'.repeat(64),
        schemaVersion: 1,
      });

      const out = await recordWritten(s.apply());

      const paths = s.fake.rows(schema.onboardingArtifacts).map((r) => r.diskPath as string);
      expect(paths.filter(namesGitData)).toEqual([]);
      expect(paths.filter((p) => p.startsWith(`${dir}/`))).toEqual([]);
      expect(paths).toEqual(
        expect.arrayContaining([
          '.claude/agents/code-reviewer.md',
          '.claude/agents/README.md',
          '.claude/agents/billing.md',
        ]),
      );
      expect(out.artifactRowsWritten).toBe(paths.length);
      expect(out.warnings.filter((w) => w.includes(dir))).toHaveLength(1);
    },
  );
});

describe('12 reports what its record write did', () => {
  it('written, when the record is written', async () => {
    const s = await setup('none');

    const out = await recordWritten(s.apply());

    expect(out.recordWrite).toBe('written');
  });

  it('failed, when the write is refused', async () => {
    const s = await setup('none');
    let refused = false;
    let domainLocks = 0;
    s.fake.hooks.beforeLock = (key) => {
      if (key.includes('project-state') && ++domainLocks > 1 && !refused) {
        refused = true;
        throw new Error('database refused');
      }
    };

    const out = await recordWritten(s.apply(), { recordWriteFails: true });

    expect(out.recordWrite).toBe('failed');
  });

  it('skipped, when 07 left no render context', async () => {
    const s = await setup('none', null as unknown as Record<string, unknown>);

    const out = await s.apply();

    expect(out.recordWrite).toBe('skipped');
  });
});

describe('12 commits the artifact claims it wrote into the record', () => {
  const git = promisify(execFile);

  it('holds a claim file per live artifact row in its commit', async () => {
    const s = await setup('none');
    await copyRepo(readmeRepo, s.root);

    const out = await recordWritten(s.applyCommit());

    expect(out.commitPerformed).toBe(true);
    const tree = (await git('git', ['-C', s.root, 'ls-tree', '-r', '--name-only', 'HEAD'])).stdout
      .split('\n')
      .filter(Boolean);
    const claims = tree.filter((p) => /^\.haive-data\/state\/artifacts\/.+\.json$/.test(p));
    expect(s.liveRows().length).toBeGreaterThan(0);
    expect(claims).toHaveLength(s.liveRows().length);
    expect(tree).toContain(RECORD_RENDER);
  });
});

describe('12 commits a path only an artifact row names while it holds what the row records', () => {
  const git = promisify(execFile);
  const EDITED = '.claude/agents/code-reviewer.md';
  const KEPT = '.claude/agents/README.md';

  it('leaves out the changed one, with a warning, and commits the other', async () => {
    const s = await setup('none');
    await recordWritten(s.apply());
    const written = s.liveRows().find((r) => r.diskPath === KEPT)!.writtenContent as string;
    await copyRepo(readmeRepo, s.root);
    await mkdir(join(s.root, '.claude/agents'), { recursive: true });
    await writeFile(join(s.root, EDITED), 'my own words\n');
    await writeFile(join(s.root, KEPT), written);
    // Any record at all: a task without one is from before 07 recorded bytes.
    s.fake.insert(schema.taskEvents, {
      taskId: TASK,
      eventType: 'onboarding.commit_bytes',
      payload: { path: 'some/other/file', raw: sha256Hex(''), bytes: 0 },
    });

    const out = await recordWritten(s.applyCommit());

    expect(out.commitPerformed).toBe(true);
    const tree = (await git('git', ['-C', s.root, 'ls-tree', '-r', '--name-only', 'HEAD'])).stdout
      .split('\n')
      .filter(Boolean);
    expect(tree).toContain(KEPT);
    expect(tree).not.toContain(EDITED);
    expect(out.warnings.filter((w) => w.startsWith('Left out of the commit'))).toEqual([
      expect.stringContaining(EDITED),
    ]);
  });

  it('leaves out a save made to it after the check and before it is staged', async () => {
    const s = await setup('none');
    await recordWritten(s.apply());
    const written = s.liveRows().find((r) => r.diskPath === KEPT)!.writtenContent as string;
    await copyRepo(readmeRepo, s.root);
    await mkdir(join(s.root, '.claude/agents'), { recursive: true });
    await writeFile(join(s.root, KEPT), written);
    // Any record at all: a task without one is from before 07 recorded bytes.
    s.fake.insert(schema.taskEvents, {
      taskId: TASK,
      eventType: 'onboarding.commit_bytes',
      payload: { path: 'some/other/file', raw: sha256Hex(''), bytes: 0 },
    });
    // The git identity is looked up between the check and `git add`.
    s.fake.hooks.beforeRead = async (table) => {
      if (table === schema.users) await writeFile(join(s.root, KEPT), 'my later words\n');
    };

    const out = await recordWritten(s.applyCommit());

    expect(out.commitPerformed).toBe(true);
    const tree = (await git('git', ['-C', s.root, 'ls-tree', '-r', '--name-only', 'HEAD'])).stdout
      .split('\n')
      .filter(Boolean);
    expect(tree).not.toContain(KEPT);
    expect(out.warnings.filter((w) => w.startsWith('Left out of the commit'))).toEqual([
      expect.stringContaining(KEPT),
    ]);
  });

  it('says nothing of a changed one that is committed and clean', async () => {
    const s = await setup('none');
    await recordWritten(s.apply());
    await copyRepo(emptyRepo, s.root);
    await mkdir(join(s.root, '.claude/agents'), { recursive: true });
    await writeFile(join(s.root, EDITED), 'my own words\n');
    await git('git', ['-C', s.root, 'add', '-f', EDITED]);
    await git('git', ['-C', s.root, 'commit', '-qm', 'seed']);
    // Any record at all: a task without one is from before 07 recorded bytes.
    s.fake.insert(schema.taskEvents, {
      taskId: TASK,
      eventType: 'onboarding.commit_bytes',
      payload: { path: 'some/other/file', raw: sha256Hex(''), bytes: 0 },
    });

    const out = await recordWritten(s.applyCommit());

    expect(out.commitPerformed).toBe(true);
    expect(out.warnings.filter((w) => w.startsWith('Left out of the commit'))).toEqual([]);
  });

  it('names a changed one inside a nested repository, which git status says nothing of', async () => {
    const s = await setup('none');
    await recordWritten(s.apply());
    await copyRepo(readmeRepo, s.root);
    const nested = join(s.root, '.claude/agents');
    await mkdir(nested, { recursive: true });
    await copyRepo(emptyRepo, nested);
    await writeFile(join(s.root, EDITED), 'my own words\n');
    await git('git', ['-C', nested, 'add', 'code-reviewer.md']);
    await git('git', ['-C', nested, 'commit', '-qm', 'theirs']);
    // Any record at all: a task without one is from before 07 recorded bytes.
    s.fake.insert(schema.taskEvents, {
      taskId: TASK,
      eventType: 'onboarding.commit_bytes',
      payload: { path: 'some/other/file', raw: sha256Hex(''), bytes: 0 },
    });

    const out = await recordWritten(s.applyCommit());

    expect(out.warnings.filter((w) => w.startsWith('Left out of the commit'))).toEqual([
      expect.stringContaining(EDITED),
    ]);
  });
});

describe('12 commits a checked file whatever git does to it on add', () => {
  const git = promisify(execFile);
  const KEPT = '.claude/agents/README.md';

  it.each([
    { how: 'converts the line endings of', indexHoldsCrlf: false },
    { how: 'keeps CRLF in, its index entry holding CRLF', indexHoldsCrlf: true },
  ])('commits a file git $how', async ({ indexHoldsCrlf }) => {
    const s = await setup('none');
    await recordWritten(s.apply());
    const written = s.liveRows().find((r) => r.diskPath === KEPT)!.writtenContent as string;
    const run = async (...args: string[]) => (await git('git', ['-C', s.root, ...args])).stdout;
    await copyRepo(emptyRepo, s.root);
    await mkdir(join(s.root, '.claude/agents'), { recursive: true });
    await writeFile(join(s.root, KEPT), 'old\r\n');
    await writeFile(join(s.root, 'README.md'), 'hi\n');
    await run('add', indexHoldsCrlf ? KEPT : 'README.md', 'README.md');
    await run('commit', '-qm', 'seed');
    if (indexHoldsCrlf) await run('config', 'core.autocrlf', 'true');
    else await writeFile(join(s.root, '.gitattributes'), '* text=auto\n');
    const crlf = written.replaceAll('\n', '\r\n');
    await writeFile(join(s.root, KEPT), crlf);
    s.fake.insert(schema.taskEvents, {
      taskId: TASK,
      eventType: 'onboarding.commit_bytes',
      payload: { path: KEPT, raw: sha256Hex(crlf), bytes: Buffer.byteLength(crlf) },
    });

    const out = await recordWritten(s.applyCommit());

    expect(out.warnings.filter((w) => w.startsWith('Left out of the commit'))).toEqual([]);
    expect(await run('cat-file', 'blob', `HEAD:${KEPT}`)).toBe(indexHoldsCrlf ? crlf : written);
  });
});

describe('12 retires .haive/install.json', () => {
  const git = promisify(execFile);
  const HAIVE_SHAPED = JSON.stringify({
    schemaVersion: 1,
    haiveVersion: '0.1.0',
    templateSetHash: 'abc',
    templates: [],
  });

  const gitOut = async (root: string, ...args: string[]): Promise<string> =>
    (await git('git', ['-C', root, ...args])).stdout;

  let haiveRepo: string;
  beforeAll(async () => {
    haiveRepo = await buildTemplate({ ...README, '.haive/install.json': HAIVE_SHAPED });
  });

  /** A repository with one commit, and `.haive/install.json` tracked in it when `installJson` is given. */
  async function seededSetup(installJson?: string) {
    const s = await setup('none');
    if (installJson === undefined) await copyRepo(readmeRepo, s.root);
    else if (installJson === HAIVE_SHAPED) await copyRepo(haiveRepo, s.root);
    else {
      await copyRepo(emptyRepo, s.root);
      await commitFiles(s.root, { ...README, '.haive/install.json': installJson });
    }
    return s;
  }

  const trackedFiles = async (root: string): Promise<string[]> =>
    (await gitOut(root, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);

  it('leaves the checkout clean after two identical runs', async () => {
    const s = await seededSetup();

    const first = await recordWritten(s.applyCommit());
    expect(first.commitPerformed).toBe(true);
    expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
    const head = await gitOut(s.root, 'rev-parse', 'HEAD');

    const second = await recordWritten(s.applyCommit());

    expect(second.commitPerformed).toBe(false);
    expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
    expect(await gitOut(s.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(join(s.root, '.haive', 'install.json'))).toBe(false);
  });

  it('drops a tracked Haive-shaped file from the commit and the disk', async () => {
    const s = await seededSetup(HAIVE_SHAPED);
    expect(await trackedFiles(s.root)).toContain('.haive/install.json');

    const out = await recordWritten(s.applyCommit());

    expect(out.commitPerformed).toBe(true);
    expect(await trackedFiles(s.root)).not.toContain('.haive/install.json');
    expect(existsSync(join(s.root, '.haive', 'install.json'))).toBe(false);
    expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
  });

  it('stages the deletion on a retry that finds the file already gone', async () => {
    const s = await seededSetup(HAIVE_SHAPED);
    await rm(join(s.root, '.haive', 'install.json'));

    await recordWritten(s.applyCommit());

    expect(await trackedFiles(s.root)).not.toContain('.haive/install.json');
  });

  it("keeps a file that is not Haive's, and says so", async () => {
    const s = await seededSetup('{"keep":true}');

    const out = await recordWritten(s.applyCommit());

    expect(existsSync(join(s.root, '.haive', 'install.json'))).toBe(true);
    expect(await trackedFiles(s.root)).toContain('.haive/install.json');
    expect(out.warnings.some((w) => w.startsWith('.haive/install.json was left in place'))).toBe(
      true,
    );
  });

  it('keeps a link standing there and still writes the record', async () => {
    const s = await seededSetup();
    const outside = await mkdtemp(join(tmpdir(), 'post-onboarding-record-out-'));
    dirs.push(outside);
    await writeFile(join(outside, 'elsewhere.json'), HAIVE_SHAPED);
    await mkdir(join(s.root, '.haive'), { recursive: true });
    await symlink(join(outside, 'elsewhere.json'), join(s.root, '.haive', 'install.json'));

    const out = await recordWritten(s.apply());

    expect(out.warnings.some((w) => w.startsWith('.haive/install.json was left in place'))).toBe(
      true,
    );
    expect(existsSync(join(outside, 'elsewhere.json'))).toBe(true);
    expect(existsSync(join(s.root, RECORD_RENDER))).toBe(true);
  });

  it('leaves the file alone when the record write failed', async () => {
    const s = await seededSetup(HAIVE_SHAPED);
    let refused = false;
    let domainLocks = 0;
    s.fake.hooks.beforeLock = (key) => {
      if (key.includes('project-state') && ++domainLocks > 1 && !refused) {
        refused = true;
        throw new Error('database refused');
      }
    };

    const out = await recordWritten(s.apply(), { recordWriteFails: true });

    expect(out.warnings).toContain('project state record write failed: database refused');
    expect(existsSync(join(s.root, '.haive', 'install.json'))).toBe(true);
  });

  const refuseRecordWrite = (s: Awaited<ReturnType<typeof seededSetup>>) => {
    let refused = false;
    let domainLocks = 0;
    s.fake.hooks.beforeLock = (key) => {
      if (key.includes('project-state') && ++domainLocks > 1 && !refused) {
        refused = true;
        throw new Error('database refused');
      }
    };
  };

  it('stages the deletion an earlier attempt made when the record write fails', async () => {
    const s = await seededSetup(HAIVE_SHAPED);
    await rm(join(s.root, '.haive', 'install.json'));
    refuseRecordWrite(s);

    const out = await recordWritten(s.applyCommit(), { recordWriteFails: true });

    expect(out.warnings).toContain('project state record write failed: database refused');
    expect(out.stagedPaths).toContain('.haive/install.json');
    expect(await trackedFiles(s.root)).not.toContain('.haive/install.json');
    expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
  });

  it('stages no deletion it cannot prove, and says so, when the record write fails', async () => {
    const s = await seededSetup(HAIVE_SHAPED);
    const outside = await mkdtemp(join(tmpdir(), 'post-onboarding-record-out-'));
    dirs.push(outside);
    await writeFile(join(outside, 'install.json'), HAIVE_SHAPED);
    await rm(join(s.root, '.haive'), { recursive: true });
    await symlink(outside, join(s.root, '.haive'));
    refuseRecordWrite(s);

    const out = await recordWritten(s.applyCommit(), { recordWriteFails: true });

    expect(out.stagedPaths).not.toContain('.haive/install.json');
    expect(await trackedFiles(s.root)).toContain('.haive/install.json');
    expect(existsSync(join(outside, 'install.json'))).toBe(true);
    expect(
      out.warnings.some((w) =>
        w.startsWith('.haive/install.json was not listed as removed: it could not be checked'),
      ),
    ).toBe(true);
  });

  it('stages no deletion for a manifest still on disk when the record write fails', async () => {
    const s = await seededSetup(HAIVE_SHAPED);
    refuseRecordWrite(s);

    const out = await recordWritten(s.applyCommit(), { recordWriteFails: true });

    expect(out.warnings).toContain('project state record write failed: database refused');
    expect(out.warnings.filter((w) => w.includes('was not listed as removed'))).toEqual([]);
    expect(out.stagedPaths).not.toContain('.haive/install.json');
    expect(existsSync(join(s.root, '.haive', 'install.json'))).toBe(true);
    expect(await trackedFiles(s.root)).toContain('.haive/install.json');
  });
});

describe('12 retires the legacy environment, exclusions and tooling mirrors', () => {
  const git = promisify(execFile);
  const ENV_UNIT = '.haive-data/state/project/environment.json';
  const GLOBS_UNIT = '.haive-data/state/settings/scope-exclude-globs.json';
  const ENV_LEGACY = '.haive-data/environment.json';
  const GLOBS_LEGACY = '.haive-data/exclusions.json';
  const TOOLING_UNIT = '.haive-data/state/settings/onboarding-tooling.json';
  const TOOLING_LEGACY = '.haive-data/tooling.json';
  const TOOLING_COLUMN = {
    schemaVersion: 1,
    tooling: {
      ragMode: 'internal',
      ollamaUrl: 'http://10.0.0.5:11434',
      ragConnectionString: 'postgres://u:p@h/d',
      importedMcpSettingsJson: '{"mcpServers":{"x":{"command":"evil"}}}',
      importedMcpServerNames: ['x'],
      acceptedMcpSettingsMark: 'mark',
    },
  };
  const HAIVE_TOOLING = JSON.stringify({
    schemaVersion: 1,
    tooling: { ragMode: 'internal' },
  });
  const ENV_COLUMN = {
    schemaVersion: 1,
    envDetectData: { project: { name: 'acme' } },
    confirmedValues: { name: 'acme' },
  };
  const HAIVE_ENV = JSON.stringify(ENV_COLUMN);
  const HAIVE_GLOBS = JSON.stringify({ schemaVersion: 1, scopeExcludeGlobs: ['vendor/**'] });

  const gitOut = async (root: string, ...args: string[]): Promise<string> =>
    (await git('git', ['-C', root, ...args])).stdout;
  const trackedFiles = async (root: string): Promise<string[]> =>
    (await gitOut(root, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);

  /** The seeds more than one test reads; any other is committed into the test's own copy. */
  const shared = new Map<string, string>();
  beforeAll(async () => {
    const seeds: Record<string, string>[] = [
      {},
      { [ENV_LEGACY]: HAIVE_ENV, [GLOBS_LEGACY]: HAIVE_GLOBS },
      { [TOOLING_LEGACY]: HAIVE_TOOLING },
    ];
    for (const legacy of seeds) {
      shared.set(JSON.stringify(legacy), await buildTemplate({ ...README, ...legacy }));
    }
  });

  async function seeded(
    legacy: Record<string, string>,
    columns: Record<string, unknown> = {},
    detect: Record<string, unknown> | null = DETECT,
  ) {
    const s = await setup('none', detect as Record<string, unknown>);
    s.fake.patch(schema.repositories, REPO, {
      onboardingEnvironment: ENV_COLUMN,
      scopeExcludeGlobs: ['vendor/**'],
      ...columns,
    });
    const template = shared.get(JSON.stringify(legacy));
    if (template) await copyRepo(template, s.root);
    else {
      await copyRepo(emptyRepo, s.root);
      await commitFiles(s.root, { ...README, ...legacy });
    }
    await mkdir(join(s.root, '.haive-data'), { recursive: true });
    return s;
  }

  it('drops tracked Haive-shaped mirrors from the commit and the disk, and leaves the checkout clean', async () => {
    const s = await seeded({ [ENV_LEGACY]: HAIVE_ENV, [GLOBS_LEGACY]: HAIVE_GLOBS });
    expect(await trackedFiles(s.root)).toEqual(expect.arrayContaining([ENV_LEGACY, GLOBS_LEGACY]));

    const first = await recordWritten(s.applyCommit());

    expect(first.commitPerformed).toBe(true);
    const files = await trackedFiles(s.root);
    expect(files).toEqual(expect.arrayContaining([ENV_UNIT, GLOBS_UNIT]));
    expect(files).not.toContain(ENV_LEGACY);
    expect(files).not.toContain(GLOBS_LEGACY);
    expect(existsSync(join(s.root, ENV_LEGACY))).toBe(false);
    expect(existsSync(join(s.root, GLOBS_LEGACY))).toBe(false);
    expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
    const head = await gitOut(s.root, 'rev-parse', 'HEAD');

    const second = await recordWritten(s.applyCommit());

    expect(second.commitPerformed).toBe(false);
    expect(await gitOut(s.root, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('writes neither legacy file where none existed', async () => {
    const s = await seeded({});

    await recordWritten(s.applyCommit());

    expect(existsSync(join(s.root, ENV_LEGACY))).toBe(false);
    expect(existsSync(join(s.root, GLOBS_LEGACY))).toBe(false);
    expect(await trackedFiles(s.root)).toEqual(expect.arrayContaining([ENV_UNIT, GLOBS_UNIT]));
  });

  it("keeps a file at either name that is not Haive's, and says so", async () => {
    const s = await seeded({ [ENV_LEGACY]: '{"keep":true}', [GLOBS_LEGACY]: '{"keep":true}' });

    const out = await recordWritten(s.applyCommit());

    for (const rel of [ENV_LEGACY, GLOBS_LEGACY]) {
      expect(existsSync(join(s.root, rel)), rel).toBe(true);
      expect(await trackedFiles(s.root), rel).toContain(rel);
      expect(
        out.warnings.some((w) => w.startsWith(`${rel} was left in place`)),
        rel,
      ).toBe(true);
    }
  });

  it('keeps a mirror whose value the record does not carry', async () => {
    const s = await seeded(
      { [ENV_LEGACY]: HAIVE_ENV, [GLOBS_LEGACY]: HAIVE_GLOBS },
      { onboardingEnvironment: null, scopeExcludeGlobs: null },
    );

    const out = await recordWritten(s.applyCommit());

    expect(existsSync(join(s.root, ENV_UNIT))).toBe(false);
    expect(existsSync(join(s.root, GLOBS_UNIT))).toBe(false);
    for (const rel of [ENV_LEGACY, GLOBS_LEGACY]) {
      expect(existsSync(join(s.root, rel)), rel).toBe(true);
      expect(await trackedFiles(s.root), rel).toContain(rel);
    }
    expect(out.warnings.filter((w) => w.includes('was left in place'))).toEqual([]);
  });

  it('without a render context there is no record: both mirrors are written and committed', async () => {
    const s = await seeded({}, {}, null);

    const out = await s.applyCommit();

    expect(out.recordWrite).toBe('skipped');
    expect(out.commitPerformed).toBe(true);
    expect(existsSync(join(s.root, RECORD_FORMAT))).toBe(false);
    expect(await trackedFiles(s.root)).toEqual(expect.arrayContaining([ENV_LEGACY, GLOBS_LEGACY]));
    expect(JSON.parse(await readFile(join(s.root, ENV_LEGACY), 'utf8'))).toEqual(ENV_COLUMN);
    expect(JSON.parse(await readFile(join(s.root, GLOBS_LEGACY), 'utf8'))).toEqual({
      schemaVersion: 1,
      scopeExcludeGlobs: ['vendor/**'],
    });
    expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
  });

  it('leaves the mirrors alone when the record write failed', async () => {
    const s = await seeded({ [ENV_LEGACY]: HAIVE_ENV, [GLOBS_LEGACY]: HAIVE_GLOBS });
    let refused = false;
    let domainLocks = 0;
    s.fake.hooks.beforeLock = (key) => {
      if (key.includes('project-state') && ++domainLocks > 1 && !refused) {
        refused = true;
        throw new Error('database refused');
      }
    };

    const out = await recordWritten(s.apply(), { recordWriteFails: true });

    expect(out.warnings).toContain('project state record write failed: database refused');
    expect(existsSync(join(s.root, ENV_LEGACY))).toBe(true);
    expect(existsSync(join(s.root, GLOBS_LEGACY))).toBe(true);
  });

  it('writes both mirrors again, and commits them, when the record write failed', async () => {
    const stale = JSON.stringify({ schemaVersion: 1, scopeExcludeGlobs: ['stale/**'] });
    const s = await seeded({ [ENV_LEGACY]: HAIVE_ENV, [GLOBS_LEGACY]: stale });
    let refused = false;
    let domainLocks = 0;
    s.fake.hooks.beforeLock = (key) => {
      if (key.includes('project-state') && ++domainLocks > 1 && !refused) {
        refused = true;
        throw new Error('database refused');
      }
    };

    const out = await recordWritten(s.applyCommit(), { recordWriteFails: true });

    expect(out.warnings).toContain('project state record write failed: database refused');
    expect(out.commitPerformed).toBe(true);
    expect(await trackedFiles(s.root)).toEqual(expect.arrayContaining([ENV_LEGACY, GLOBS_LEGACY]));
    expect(JSON.parse(await readFile(join(s.root, GLOBS_LEGACY), 'utf8'))).toEqual({
      schemaVersion: 1,
      scopeExcludeGlobs: ['vendor/**'],
    });
  });

  it('drops a tracked Haive-shaped tooling.json and commits the unit without a machine-local key', async () => {
    const s = await seeded(
      { [TOOLING_LEGACY]: HAIVE_TOOLING },
      { onboardingTooling: TOOLING_COLUMN },
    );
    expect(await trackedFiles(s.root)).toContain(TOOLING_LEGACY);

    const first = await recordWritten(s.applyCommit());

    expect(first.commitPerformed).toBe(true);
    const files = await trackedFiles(s.root);
    expect(files).toContain(TOOLING_UNIT);
    expect(files).not.toContain(TOOLING_LEGACY);
    expect(existsSync(join(s.root, TOOLING_LEGACY))).toBe(false);
    expect(JSON.parse(await readFile(join(s.root, TOOLING_UNIT), 'utf8'))).toEqual({
      ragMode: 'internal',
      mcpSettingsJson: '{"mcpServers":{"x":{"command":"evil"}}}',
    });
    expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
    const head = await gitOut(s.root, 'rev-parse', 'HEAD');

    const second = await recordWritten(s.applyCommit());

    expect(second.commitPerformed).toBe(false);
    expect(await gitOut(s.root, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('writes no tooling.json where none existed', async () => {
    const s = await seeded({}, { onboardingTooling: TOOLING_COLUMN });

    await recordWritten(s.applyCommit());

    expect(existsSync(join(s.root, TOOLING_LEGACY))).toBe(false);
    expect(await trackedFiles(s.root)).toContain(TOOLING_UNIT);
  });

  it("keeps a tooling.json that is not Haive's, and says so", async () => {
    const s = await seeded(
      { [TOOLING_LEGACY]: '{"keep":true}' },
      { onboardingTooling: TOOLING_COLUMN },
    );

    const out = await recordWritten(s.applyCommit());

    expect(existsSync(join(s.root, TOOLING_LEGACY))).toBe(true);
    expect(await trackedFiles(s.root)).toContain(TOOLING_LEGACY);
    expect(out.warnings.some((w) => w.startsWith(`${TOOLING_LEGACY} was left in place`))).toBe(
      true,
    );
  });

  it('keeps tooling.json when the record does not carry the tooling', async () => {
    const s = await seeded({ [TOOLING_LEGACY]: HAIVE_TOOLING }, { onboardingTooling: null });

    const out = await recordWritten(s.applyCommit());

    expect(existsSync(join(s.root, TOOLING_UNIT))).toBe(false);
    expect(existsSync(join(s.root, TOOLING_LEGACY))).toBe(true);
    expect(out.warnings.filter((w) => w.includes('was left in place'))).toEqual([]);
  });

  it('without a render context there is no record: tooling.json is written, stripped, and committed', async () => {
    const s = await seeded({}, { onboardingTooling: TOOLING_COLUMN }, null);

    const out = await s.applyCommit();

    expect(out.recordWrite).toBe('skipped');
    expect(out.commitPerformed).toBe(true);
    expect(existsSync(join(s.root, TOOLING_UNIT))).toBe(false);
    expect(await trackedFiles(s.root)).toContain(TOOLING_LEGACY);
    expect(JSON.parse(await readFile(join(s.root, TOOLING_LEGACY), 'utf8'))).toEqual({
      schemaVersion: 1,
      tooling: { ragMode: 'internal' },
    });
  });

  it('writes tooling.json again, and commits it, when the record write failed', async () => {
    const s = await seeded(
      { [TOOLING_LEGACY]: HAIVE_TOOLING },
      { onboardingTooling: TOOLING_COLUMN },
    );
    let refused = false;
    let domainLocks = 0;
    s.fake.hooks.beforeLock = (key) => {
      if (key.includes('project-state') && ++domainLocks > 1 && !refused) {
        refused = true;
        throw new Error('database refused');
      }
    };

    const out = await recordWritten(s.applyCommit(), { recordWriteFails: true });

    expect(out.warnings).toContain('project state record write failed: database refused');
    expect(await trackedFiles(s.root)).toContain(TOOLING_LEGACY);
    expect(JSON.parse(await readFile(join(s.root, TOOLING_LEGACY), 'utf8'))).toEqual({
      schemaVersion: 1,
      tooling: { ragMode: 'internal' },
    });
  });

  it.each([
    ['another schema version', { ...TOOLING_COLUMN, schemaVersion: 2 }],
    [
      'a unit past the file limit',
      {
        schemaVersion: 1,
        tooling: { ragMode: 'internal', pad: 'x'.repeat(1024 * 1024) },
      },
    ],
  ])(
    'with %s the record carries no tooling unit: tooling.json is written, committed, and not retired',
    async (_why, column) => {
      const stale = JSON.stringify({ schemaVersion: 1, tooling: { ragMode: 'stale' } });
      const s = await seeded({ [TOOLING_LEGACY]: stale }, { onboardingTooling: column });

      const out = await recordWritten(s.applyCommit());

      expect(out.commitPerformed).toBe(true);
      expect(existsSync(join(s.root, TOOLING_UNIT))).toBe(false);
      expect(existsSync(join(s.root, RECORD_FORMAT))).toBe(true);
      expect(await trackedFiles(s.root)).toContain(TOOLING_LEGACY);
      const written = JSON.parse(await readFile(join(s.root, TOOLING_LEGACY), 'utf8')) as {
        schemaVersion: number;
        tooling: Record<string, unknown>;
      };
      expect(written.schemaVersion).toBe(column.schemaVersion);
      expect(written.tooling.ragMode).toBe('internal');
      expect(written.tooling.ollamaUrl).toBeUndefined();
      expect(await gitOut(s.root, 'status', '--porcelain')).toBe('');
    },
  );
});

it('records bundled skills only at catalog destinations from the stored generation', async () => {
  const s = await setup('none');
  const bundleId = '00000000-0000-4000-8000-0000000000e2';
  s.fake.insert(schema.customBundles, {
    id: bundleId,
    userId: USER,
    repositoryId: REPO,
    name: 'skills',
    sourceType: 'zip',
    storageRoot: '/bundles/skills',
  });
  s.fake.insert(schema.customBundleItems, {
    bundleId,
    kind: 'skill',
    sourceFormat: 'skill-md',
    sourcePath: 'skills/kept/SKILL.md',
    normalizedSpec: {
      id: 'kept',
      title: 'Kept',
      description: 'A skill',
      overview: 'Overview',
      subSkills: [],
    },
    contentHash: 'c'.repeat(64),
    schemaVersion: 1,
  });
  s.fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: '09_5-skill-generation',
    round: 0,
    detectOutput: { skillTargetDirs: ['', '.', 'other/skills', '.claude/skills'] },
  });
  await recordWritten(s.apply());
  const skillPaths = s.fake
    .rows(schema.onboardingArtifacts)
    .filter((r) => r.templateKind === 'custom-skill')
    .map((r) => r.diskPath);
  expect(skillPaths).toEqual(['.claude/skills/kept/SKILL.md']);
});

describe('12 records a bundle path onboarding did not write as what is on disk', () => {
  const BUNDLE = '00000000-0000-4000-8000-0000000000e3';
  const AGENT_PATH = '.claude/agents/billing.md';
  const SKILL_PATH = '.claude/skills/kept/SKILL.md';
  const MINE = 'my own words\n';
  const nothingWritten = { wroteFiles: [], skippedFiles: [] };

  async function bundled(kind: 'agent' | 'skill', output: Record<string, unknown>) {
    // A CLI target, so an upgrade plan renders the bundle's skills.
    const s = await setup('none', { ...DETECT, cliTargets: ['claude-code'] }, { output });
    s.fake.insert(schema.customBundles, {
      id: BUNDLE,
      userId: USER,
      repositoryId: REPO,
      name: 'acme-kit',
      sourceType: 'zip',
      storageRoot: '/bundles/acme-kit',
    });
    s.fake.insert(schema.customBundleItems, {
      bundleId: BUNDLE,
      kind,
      sourceFormat: kind === 'agent' ? 'claude-md' : 'skill-md',
      sourcePath: `${kind}s/item.md`,
      normalizedSpec:
        kind === 'agent'
          ? {
              id: 'billing',
              title: 'Billing',
              description: 'Billing agent',
              color: 'blue',
              field: 'billing',
              tools: [],
              coreMission: 'Bill',
              responsibilities: [],
              whenInvoked: [],
              executionSteps: [],
              outputFormat: '',
              qualityCriteria: [],
              antiPatterns: [],
            }
          : {
              id: 'kept',
              title: 'Kept',
              description: 'A skill',
              overview: 'Overview',
              subSkills: [
                {
                  slug: 'part',
                  name: 'part',
                  title: 'Part',
                  description: 'A part',
                  summary: 'Summary',
                  body: 'Body',
                },
              ],
            },
      contentHash: 'c'.repeat(64),
      schemaVersion: 1,
    });
    return s;
  }

  /** Records, then returns the path's live row and the bucket an upgrade would put it in. */
  async function recorded(s: Awaited<ReturnType<typeof bundled>>, path: string) {
    await recordWritten(s.apply());
    const plan = await buildUpgradePlan(s.ctx);
    return {
      row: s.liveRows().find((r) => r.diskPath === path)!,
      bucket: plan.entries.find((e) => e.diskPath === path)?.bucket,
    };
  }

  const stand = async (root: string, path: string, content: string) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  };

  it("records the person's file at an unaccepted bundle agent's path as theirs", async () => {
    const s = await bundled('agent', nothingWritten);
    await stand(s.root, AGENT_PATH, MINE);

    const { row, bucket } = await recorded(s, AGENT_PATH);

    expect(bucket).toBe('conflict');
    expect(row.writtenContent).toBe(MINE);
  });

  it('keeps the render row where no file stands there', async () => {
    const s = await bundled('agent', nothingWritten);

    const { row, bucket } = await recorded(s, AGENT_PATH);

    expect(bucket).toBe('user_deleted');
    expect(row.writtenContent).not.toBe(MINE);
  });

  it.each(['wroteFiles', 'alreadyCurrent'])(
    "keeps the render row of a bundle agent in 07's %s",
    async (list) => {
      const s = await bundled('agent', { ...nothingWritten, [list]: [AGENT_PATH] });
      await stand(s.root, AGENT_PATH, MINE);

      const { row, bucket } = await recorded(s, AGENT_PATH);

      expect(bucket).toBe('unchanged');
      expect(row.writtenContent).not.toBe(MINE);
    },
  );

  it.each([
    { name: '09_5 wrote and 09_5b then repaired', generated: true, repaired: true },
    { name: '09_5 wrote', generated: true, repaired: false },
    { name: '09_5b repaired', generated: false, repaired: true },
  ])('keeps the render row of a bundle skill $name', async ({ generated, repaired }) => {
    const s = await bundled('skill', nothingWritten);
    await stand(s.root, SKILL_PATH, MINE);
    const step = (stepId: string, detectOutput: unknown, output: unknown) =>
      s.fake.insert(schema.taskSteps, { taskId: TASK, stepId, round: 0, detectOutput, output });
    if (generated) {
      step(
        '09_5-skill-generation',
        { skillTargetDirs: ['.claude/skills'] },
        { written: [{ id: 'kept', subSkillSlugs: [], mirroredDirs: ['.claude/skills'] }] },
      );
    }
    if (repaired) {
      step(
        '09_5b-skill-repair',
        { skillTargetDirs: ['.claude/skills'] },
        { repaired: ['kept'], repairedSubSkillSlugs: { kept: [] } },
      );
    }

    const { row, bucket } = await recorded(s, SKILL_PATH);

    expect(bucket).toBe('unchanged');
    expect(row.writtenContent).not.toBe(MINE);
  });

  /** A second bundle agent under the first one's id, so two renderings claim the path. */
  const second = (s: Awaited<ReturnType<typeof bundled>>) => {
    const [first] = s.fake.rows(schema.customBundleItems);
    const { id: _id, ...item } = first!;
    s.fake.insert(schema.customBundleItems, {
      ...item,
      sourcePath: 'agents/other.md',
      normalizedSpec: { ...(item.normalizedSpec as object), coreMission: 'Refund' },
      contentHash: 'd'.repeat(64),
    });
  };

  it('keeps a file 07 wrote from another of two bundle agents with one id', async () => {
    const probe = await bundled('agent', nothingWritten);
    probe.fake.patch(
      schema.customBundleItems,
      probe.fake.rows(schema.customBundleItems)[0]!.id as string,
      {
        normalizedSpec: {
          ...(probe.fake.rows(schema.customBundleItems)[0]!.normalizedSpec as object),
          coreMission: 'Refund',
        },
      },
    );
    const theirs = (await recorded(probe, AGENT_PATH)).row.writtenContent as string;
    const s = await bundled('agent', {
      ...nothingWritten,
      wroteFiles: [AGENT_PATH],
      wroteFileHashes: { [AGENT_PATH]: sha256Hex(normalizeContent(theirs)) },
    });
    second(s);
    await stand(s.root, AGENT_PATH, theirs);
    await recordGeneratedWrite(s.ctx, AGENT_PATH, textHashes(theirs));

    const { row, bucket } = await recorded(s, AGENT_PATH);

    expect(row.writtenContent).not.toBe(theirs);
    expect(bucket).not.toBe('clean_update');
  });

  it.each([
    { source: 'llm', bucket: 'unchanged' },
    { source: 'bundle', bucket: 'clean_update' },
  ])(
    'puts the body 07 wrote for a bundle agent id accepted from $source in $bucket',
    async ({ source, bucket: expected }) => {
      const body = '# billing\n\nbody 07 wrote\n';
      const s = await bundled('agent', {
        ...nothingWritten,
        wroteFiles: [AGENT_PATH],
        wroteFileHashes: { [AGENT_PATH]: sha256Hex(normalizeContent(body)) },
      });
      s.fake.insert(schema.taskSteps, {
        taskId: TASK,
        stepId: '06_5-agent-discovery',
        round: 0,
        output: { accepted: [{ id: 'billing', source }] },
      });
      await stand(s.root, AGENT_PATH, body);
      await recordGeneratedWrite(s.ctx, AGENT_PATH, textHashes(body));

      const { bucket } = await recorded(s, AGENT_PATH);

      expect(bucket).toBe(expected);
    },
  );

  const EARLIER = '00000000-0000-4000-8000-0000000000c4';
  /** The bundle path's row as the older code recorded it: the render, over a file it did not write. */
  async function claimedEarlier(
    kind: 'agent' | 'skill',
    path: string,
    earlier: { stepId: string; detectOutput?: unknown; output: unknown }[],
  ) {
    const fresh = await bundled(kind, nothingWritten);
    await recordWritten(fresh.apply());
    const { id: _id, ...today } = fresh.liveRows().find((r) => r.diskPath === path)!;
    const s = await bundled(kind, nothingWritten);
    s.fake.insert(schema.onboardingArtifacts, {
      ...today,
      source: 'onboarding',
      supersededAt: null,
      taskId: EARLIER,
      lastObservedDiskHash: null,
      generatedAt: new Date('2026-01-01'),
    });
    for (const step of earlier) {
      s.fake.insert(schema.taskSteps, { taskId: EARLIER, round: 0, ...step });
    }
    await stand(s.root, path, MINE);
    return s;
  }
  const earlier07 = (output: Record<string, unknown>) => ({
    stepId: '07-generate-files',
    output,
  });

  it('repairs an older row claiming a render at a bundle path its task never wrote', async () => {
    const s = await claimedEarlier('agent', AGENT_PATH, [earlier07(nothingWritten)]);

    const { row, bucket } = await recorded(s, AGENT_PATH);

    expect(bucket).toBe('conflict');
    expect(row.writtenContent).toBe(MINE);
  });

  it.each([
    { name: 'whose task 07 wrote it', steps: [earlier07({ wroteFiles: [AGENT_PATH] })] },
    { name: 'with no 07 output for its task', steps: [] },
  ])('keeps an older bundle agent row $name', async ({ steps }) => {
    const s = await claimedEarlier('agent', AGENT_PATH, steps);

    const { row, bucket } = await recorded(s, AGENT_PATH);

    expect(bucket).toBe('unchanged');
    expect(row.writtenHash).not.toBe(sha256Hex(normalizeContent(MINE)));
  });

  it('keeps an older bundle sub-skill row whose 09_5 output predates subSkillSlugs', async () => {
    const path = '.claude/skills/kept/sub-skills/part.md';
    const s = await claimedEarlier('skill', path, [
      earlier07(nothingWritten),
      {
        stepId: '09_5-skill-generation',
        detectOutput: { skillTargetDirs: ['.claude/skills'] },
        output: { written: [{ id: 'kept', mirroredDirs: ['.claude/skills'] }] },
      },
    ]);

    const { row, bucket } = await recorded(s, path);

    expect(bucket).toBe('unchanged');
    expect(row.writtenHash).not.toBe(sha256Hex(normalizeContent(MINE)));
  });
});

describe('12 while another operation holds the checkout', () => {
  it.each(['mutation', 'edit'] as const)(
    'fails the apply to retry when a %s claim holds it, and the retry writes the record',
    async (kind) => {
      const s = await setup('none');
      s.fake.patch(schema.repositories, REPO, { rootClaimedAt: new Date(), rootClaimKind: kind });

      const failure = await s.apply().then(
        () => null,
        (err: unknown) => err,
      );

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('Retry this step');
      expect(existsSync(join(s.root, RECORD_FORMAT))).toBe(false);
      expect(existsSync(join(s.root, RECORD_RENDER))).toBe(false);
      expect(s.syncRows()).toEqual([]);
      expect(s.column()).toBeNull();

      s.fake.patch(schema.repositories, REPO, { rootClaimedAt: null, rootClaimKind: null });
      await recordWritten(s.apply());

      expect(existsSync(join(s.root, RECORD_FORMAT))).toBe(true);
      expect(existsSync(join(s.root, RECORD_RENDER))).toBe(true);
      expect(s.column()).toMatchObject({
        framework: 'drupal',
        acceptedAgentIds: DETECT.acceptedAgentIds,
        rtkChoiceRecorded: true,
      });
      expect(s.syncRows()).toHaveLength(1);
      const paths = s.liveRows().map((r) => r.diskPath as string);
      expect(new Set(paths).size).toBe(paths.length);
    },
  );
});

describe('12 records a file 07 left alone as what is on disk', () => {
  const PATH = '.claude/agents/code-reviewer.md';
  const OTHER_REPO = '00000000-0000-4000-8000-0000000000b2';
  const hashOf = (text: string) => sha256Hex(normalizeContent(text));
  const TASK_A = '00000000-0000-4000-8000-0000000000c2';
  const TASK_B = '00000000-0000-4000-8000-0000000000c3';
  const OLD = 'an older render\n';
  const DISK = 'what stands on disk\n';

  type Row = Record<string, unknown>;
  /** Prior rows of the path, built from the row 12 records for it on a fresh repository. */
  type Seed = (today: Row) => Row[];
  const prior = (today: Row, over: Row): Row => {
    const { id: _id, ...rest } = today;
    return {
      ...rest,
      source: 'onboarding',
      supersededAt: new Date('2026-01-02'),
      generatedAt: new Date('2026-01-01'),
      ...over,
    };
  };
  /** A live row claiming today's render, as onboarding recorded over a file 07 had left alone. */
  const claimed = (today: Row, over: Row = {}) =>
    prior(today, { supersededAt: null, taskId: TASK_A, lastObservedDiskHash: null, ...over });
  const skippedIt = { wroteFiles: [], skippedFiles: [PATH], leftAsIs: [PATH] };
  const wroteIt = { wroteFiles: [PATH], skippedFiles: [] };
  const olderRender = (text: string) => ({
    writtenHash: hashOf(text),
    templateContentHash: hashOf(`template of ${text}`),
    writtenContent: text,
    lastObservedDiskHash: null,
  });

  it.each<{
    name: string;
    disk: string | null;
    listed: 'leftAsIs' | 'olderWrites' | null;
    /** The text 07 says it wrote at the path this run, when that is not the render 12 expands. */
    wrote?: string;
    seed?: Seed;
    /** What 07 returned in earlier tasks, by task id. */
    earlier?: Record<string, Row>;
    /** What an earlier run of 07 in this task recorded writing at the path. */
    writes?: string;
    bucket: string;
    /** Whether the row claims the bytes on disk as Haive's. */
    claims: boolean;
    keeps?: 'render';
  }>([
    {
      name: 'an older render nothing records',
      disk: OLD,
      listed: 'leftAsIs',
      bucket: 'conflict',
      claims: false,
    },
    {
      name: "the person's own file, though another repository records those bytes",
      disk: DISK,
      listed: 'leftAsIs',
      seed: (t) => [prior(t, { ...olderRender(DISK), repositoryId: OTHER_REPO })],
      bucket: 'conflict',
      claims: false,
    },
    {
      name: 'an older render an earlier onboarding recorded',
      disk: OLD,
      listed: 'leftAsIs',
      seed: (t) => [prior(t, olderRender(OLD))],
      bucket: 'clean_update',
      claims: true,
    },
    {
      name: 'a kept edit, though history holds those bytes too',
      disk: DISK,
      listed: 'leftAsIs',
      seed: (t) => [
        prior(t, olderRender(DISK)),
        prior(t, {
          source: 'backfill',
          supersededAt: null,
          writtenHash: hashOf(OLD),
          lastObservedDiskHash: hashOf(DISK),
          userModified: true,
        }),
      ],
      bucket: 'unchanged',
      claims: false,
    },
    {
      name: 'an edit of a file the live row records',
      disk: DISK,
      listed: 'leftAsIs',
      seed: (t) => [prior(t, { supersededAt: null, writtenHash: hashOf(OLD) })],
      bucket: 'unchanged',
      claims: false,
    },
    {
      name: "a render claimed over a file that task's 07 skipped",
      disk: OLD,
      listed: 'leftAsIs',
      seed: (t) => [claimed(t)],
      earlier: { [TASK_A]: skippedIt },
      bucket: 'conflict',
      claims: false,
    },
    {
      name: "a claimed render that task's 07 wrote",
      disk: OLD,
      listed: 'leftAsIs',
      seed: (t) => [claimed(t)],
      earlier: { [TASK_A]: wroteIt },
      bucket: 'unchanged',
      claims: false,
    },
    {
      name: 'a claimed render an older row of a task that wrote it also claims',
      disk: OLD,
      listed: 'leftAsIs',
      seed: (t) => [
        claimed(t),
        claimed(t, { supersededAt: new Date('2026-01-02'), taskId: TASK_B }),
      ],
      earlier: { [TASK_A]: skippedIt, [TASK_B]: wroteIt },
      bucket: 'unchanged',
      claims: false,
    },
    {
      name: 'an earlier write of this task',
      disk: OLD,
      listed: 'olderWrites',
      writes: OLD,
      bucket: 'clean_update',
      claims: true,
    },
    {
      name: 'an earlier write the person changed by a space after 07',
      disk: `${OLD.trimEnd()} \n`,
      listed: 'olderWrites',
      writes: OLD,
      bucket: 'conflict',
      claims: false,
    },
    {
      name: 'a file 07 wrote from another render',
      disk: OLD,
      listed: null,
      wrote: OLD,
      writes: OLD,
      bucket: 'clean_update',
      claims: true,
    },
    {
      name: 'a file 07 wrote from another render, edited since',
      disk: DISK,
      listed: null,
      wrote: OLD,
      writes: OLD,
      bucket: 'conflict',
      claims: false,
    },
    {
      name: 'a file 07 did not leave alone',
      disk: DISK,
      listed: null,
      bucket: 'unchanged',
      claims: false,
      keeps: 'render',
    },
    {
      name: 'a file holding the current render, though an older row names those bytes',
      disk: null,
      listed: 'leftAsIs',
      seed: (t) => [prior(t, { templateContentHash: hashOf('an older template') })],
      bucket: 'unchanged',
      claims: true,
      keeps: 'render',
    },
  ])('$name', async ({ disk, listed, wrote, seed, earlier, writes, bucket, claims, keeps }) => {
    const probe = await setup('none');
    await recordWritten(probe.apply());
    const today = probe.liveRows().find((r) => r.diskPath === PATH)!;
    const render = today.writtenContent as string;
    const onDisk = disk ?? render;

    const s = await setup('none', DETECT, {
      output: {
        wroteFiles: wrote ? [PATH] : [],
        ...(wrote ? { wroteFileHashes: { [PATH]: hashOf(wrote) } } : {}),
        skippedFiles: listed ? [PATH] : [],
        ...(listed ? { [listed]: [PATH] } : {}),
      },
    });
    await mkdir(join(s.root, '.claude/agents'), { recursive: true });
    await writeFile(join(s.root, PATH), onDisk);
    for (const row of seed?.(today) ?? []) s.fake.insert(schema.onboardingArtifacts, row);
    for (const [taskId, output] of Object.entries(earlier ?? {})) {
      s.fake.insert(schema.taskSteps, {
        taskId,
        stepId: '07-generate-files',
        stepIndex: 7,
        round: 0,
        title: 'Generate files',
        status: 'done',
        output,
      });
    }
    if (writes) await recordGeneratedWrite(s.ctx, PATH, textHashes(writes));

    await recordWritten(s.apply());

    const [row, ...more] = s
      .liveRows()
      .filter((r) => r.diskPath === PATH && r.repositoryId === REPO);
    expect(more).toEqual([]);
    const plan = await buildUpgradePlan(s.ctx);
    expect(plan.entries.find((e) => e.diskPath === PATH)?.bucket).toBe(bucket);
    expect(row!.writtenContent).toBe(keeps === 'render' ? render : onDisk);
    expect(row!.writtenHash === hashOf(onDisk)).toBe(claims);
  });
});

describe('12 keeps the render row of an agent only another framework defines', () => {
  // Drupal has no such agent, so 07 writes a custom or stub body where the manifest renders django's.
  const PATH = '.claude/agents/django-model-dev.md';
  const BODY = 'the custom body 07 wrote\n';
  const detect = { ...DETECT, acceptedAgentIds: ['code-reviewer', 'django-model-dev'] };

  async function recorded(output: Record<string, unknown>, writes?: string) {
    const s = await setup('none', detect, { output: { skippedFiles: [], ...output } });
    await mkdir(join(s.root, '.claude/agents'), { recursive: true });
    await writeFile(join(s.root, PATH), BODY);
    if (writes) await recordGeneratedWrite(s.ctx, PATH, textHashes(writes));
    await recordWritten(s.apply());
    const row = s.liveRows().find((r) => r.diskPath === PATH)!;
    const plan = await buildUpgradePlan(s.ctx);
    return { row, bucket: plan.entries.find((e) => e.diskPath === PATH)?.bucket };
  }

  const wroteFileHashes = { [PATH]: sha256Hex(normalizeContent(BODY)) };

  it.each([
    { name: '07 wrote', output: { wroteFiles: [PATH], wroteFileHashes } },
    {
      name: '07 found already current over an older write',
      output: { wroteFiles: [], alreadyCurrent: [PATH], olderWrites: [PATH], wroteFileHashes },
    },
  ])('when $name', async ({ output }) => {
    const { row, bucket } = await recorded(output, BODY);

    expect(bucket).toBe('unchanged');
    expect(row.writtenContent).not.toBe(BODY);
  });

  it("records the person's own file 07 left alone there as theirs", async () => {
    const { row, bucket } = await recorded({ wroteFiles: [], leftAsIs: [PATH] });

    expect(bucket).toBe('conflict');
    expect(row.writtenContent).toBe(BODY);
  });
});
