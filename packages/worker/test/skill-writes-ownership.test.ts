import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  SKILL_WRITES_EVENT,
  logger,
  normalizeContent,
  sha256Hex,
  configService,
} from '@haive/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { skillGenerationStep } from '../src/step-engine/steps/onboarding/09_5-skill-generation.js';
import { skillRepairStep } from '../src/step-engine/steps/onboarding/09_5b-skill-repair.js';
import { skillsReadmeMarkdown } from '../src/step-engine/steps/onboarding/09_5-skill-generation.js';
import { collectOnboardingStagePaths } from '../src/step-engine/steps/onboarding/_stage-paths.js';
import { skillSyncStep } from '../src/step-engine/steps/workflow/11d-skill-sync.js';
import { skillVerificationStep } from '../src/step-engine/steps/onboarding/09_6-skill-verification.js';

vi.mock('../src/step-engine/_parallel-cap.js', () => ({ resolveParallelCap: async () => 2 }));

// A person saving while a step takes a file or a tree away: run before it does.
const hooks = vi.hoisted(() => ({
  beforeTake: async (_rel: string): Promise<void> => {},
  beforeLand: async (_from: string, _to: string): Promise<void> => {},
  beforeWrite: async (_rel: string): Promise<void> => {},
  whileJudged: async (_rel: string): Promise<void> => {},
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...actual,
    writeFileNoFollow: async (...args: Parameters<typeof actual.writeFileNoFollow>) => {
      await hooks.beforeWrite(args[1]);
      return actual.writeFileNoFollow(...args);
    },
    rewriteFileIfNoFollow: async (...args: Parameters<typeof actual.rewriteFileIfNoFollow>) => {
      const [anchor, rel, edit, opts] = args;
      await hooks.beforeWrite(rel);
      return actual.rewriteFileIfNoFollow(
        anchor,
        rel,
        async (...judged) => {
          const out = await edit(...judged);
          await hooks.whileJudged(rel);
          return out;
        },
        opts,
      );
    },
    removeNoFollow: async (...args: Parameters<typeof actual.removeNoFollow>) => {
      await hooks.beforeTake(args[1]);
      return actual.removeNoFollow(...args);
    },
    removeFileIfNoFollow: async (...args: Parameters<typeof actual.removeFileIfNoFollow>) => {
      await hooks.beforeTake(args[1]);
      return actual.removeFileIfNoFollow(...args);
    },
    renameNoFollow: async (...args: Parameters<typeof actual.renameNoFollow>) => {
      await hooks.beforeTake(args[1]);
      await hooks.beforeLand(args[1], args[2]);
      return actual.renameNoFollow(...args);
    },
  };
});

// The fake db joins nothing, so the repository's bundle skills come from here.
const bundle = vi.hoisted(() => ({ specs: [] as unknown[], ids: [] as string[] }));
vi.mock('../src/step-engine/steps/onboarding/09_6-skill-verification.js', async (original) => ({
  ...(await original<object>()),
  loadBundleSkillIds: async () => new Set(bundle.ids),
}));
vi.mock('../src/step-engine/steps/onboarding/09_5-skill-generation.js', async (original) => ({
  ...(await original<object>()),
  loadBundleSkills: async () => bundle.specs,
}));

const DIRS = ['.claude/skills', '.gemini/skills'];
const MINE = '# Mine\n\nby hand\n';
const hash = (text: string) => sha256Hex(normalizeContent(text));

const skill = (id: string) => ({
  id,
  title: `${id} Generated`,
  description: `A generated ${id} skill.`,
  overview: 'What this domain covers.',
  subSkills: ['alpha', 'beta', 'gamma'].map((slug) => ({
    slug,
    name: `${id}-${slug}`,
    title: slug,
    description: `description of ${slug}`,
    summary: slug,
    body: `## Purpose\n\nThe ${slug} leaf explains one facet in enough prose to clear the body floor, citing lib/x.ts:1-9.`,
  })),
});

let repo: string;
let fake: ReturnType<typeof newDb>;
let taskId: string;
let userId: string;
let repositoryId: string;

function newDb() {
  return createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    cliProviders: schema.cliProviders,
    repositories: schema.repositories,
    onboardingArtifacts: schema.onboardingArtifacts,
    customBundles: schema.customBundles,
    customBundleItems: schema.customBundleItems,
  });
}

const ctx = (workspacePath = repo): StepContext =>
  ({
    taskId,
    taskStepId: randomUUID(),
    userId,
    repoPath: repo,
    workspacePath,
    cliProviderId: null,
    db: fake.db,
    round: 1,
    logger: logger.child({ test: 'skill-writes-ownership' }),
    emitProgress: async () => {},
  }) as unknown as StepContext;

beforeEach(async () => {
  hooks.beforeTake = async () => {};
  hooks.beforeLand = async () => {};
  hooks.beforeWrite = async () => {};
  hooks.whileJudged = async () => {};
  bundle.specs = [];
  bundle.ids = [];
  repo = await mkdtemp(join(tmpdir(), 'haive-t942-'));
  fake = newDb();
  taskId = randomUUID();
  userId = randomUUID();
  repositoryId = randomUUID();
  fake.insert(schema.tasks, {
    id: taskId,
    userId,
    type: 'onboarding',
    repositoryId,
    createdAt: new Date('2026-02-01'),
  });
  fake.insert(schema.taskSteps, {
    taskId,
    stepId: '07-generate-files',
    round: 0,
    detectOutput: { cliTargets: ['claude-code', 'gemini'] },
  });
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const put = async (rel: string, text: string, root = repo) => {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), text);
};
const read = (rel: string, root = repo) => readFile(join(root, rel), 'utf8');
const exists = (rel: string, root = repo) =>
  read(rel, root).then(
    () => true,
    () => false,
  );

const snapshot = async (rel: string, root = repo) => {
  const base = join(root, rel);
  const entries = await readdir(base, { recursive: true, withFileTypes: true }).catch(() => []);
  const out: [string, string | null][] = [];
  for (const e of entries) {
    const full = join(e.parentPath, e.name);
    out.push([relative(base, full), e.isFile() ? await readFile(full, 'utf8') : null]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
};

/** A skill another task of the repository wrote and recorded, on disk in every mirror. */
const recorded = async (id: string, text: string, root = repo, dirs = DIRS) => {
  const owner = randomUUID();
  fake.insert(schema.tasks, {
    id: owner,
    userId,
    type: 'workflow',
    repositoryId,
    createdAt: new Date('2026-03-01'),
  });
  for (const dir of dirs) await put(`${dir}/${id}/SKILL.md`, text, root);
  fake.insert(schema.taskEvents, {
    taskId: owner,
    eventType: SKILL_WRITES_EVENT,
    payload: { dirs, id, slugs: [], skillHash: hash(text), subSkillHashes: {} },
  });
};

type Gen = {
  summary: string;
  written: { id: string }[];
  notWritten?: { skillId: string; reason: string }[];
  degradedNote?: string;
  keptReadmeDirs?: string[];
  skillReadmeHashes?: Record<string, string>;
  llmSkillCount: number;
  lastBatchCount: number;
};

const genDetected = (bundleSkills: unknown[] = []) => ({
  framework: 'general',
  language: 'php',
  kbFiles: [],
  requiredDomains: [],
  skillTargetDirs: DIRS,
  bundleSkills,
});

const generate = (
  ids: string[],
  previous: unknown[] = [],
  detected: unknown = genDetected(),
): Promise<Gen> =>
  skillGenerationStep.apply(ctx(), {
    detected,
    formValues: {},
    iteration: previous.length,
    previousIterations: previous.map((applyOutput) => ({ applyOutput })),
    llmOutput: { skills: ids.map(skill) },
  } as never) as Promise<Gen>;

const keptIds = (out: { notWritten?: { skillId: string }[] }) =>
  (out.notWritten ?? []).map((n) => n.skillId);

describe('09_5 leaves a skill that is not Haive’s (T942)', () => {
  it('keeps a hand-written skill of the same id, mirrors nothing and lists it', async () => {
    await put('.claude/skills/mine/SKILL.md', MINE);
    await put('.claude/skills/mine/NOTES.md', 'keep me\n');
    const before = await snapshot('.claude/skills/mine');
    const out = await generate(['mine', 'other']);
    expect(await snapshot('.claude/skills/mine')).toEqual(before);
    expect(await snapshot('.gemini/skills/mine')).toEqual([]);
    expect(keptIds(out)).toEqual(['mine']);
    expect(out.written.map((w) => w.id)).toEqual(['other']);
    expect(out.summary).toContain('`mine`');
    expect(out.degradedNote).toContain('`mine` (');
    expect(
      fake.rows(schema.taskEvents).map((e) => (e.payload as { id?: string }).id),
    ).not.toContain('mine');
  });

  it('regenerates an unedited Haive skill another task of the repository recorded', async () => {
    await recorded('gen', '# Old generated\n');
    const out = await generate(['gen']);
    expect(await read('.claude/skills/gen/SKILL.md')).toContain('gen Generated');
    expect(await read('.gemini/skills/gen/SKILL.md')).toContain('gen Generated');
    expect(keptIds(out)).toEqual([]);
  });

  it('keeps a recorded skill that was edited since', async () => {
    await recorded('gen', '# Old generated\n');
    await put('.gemini/skills/gen/SKILL.md', MINE);
    const out = await generate(['gen']);
    expect(await read('.gemini/skills/gen/SKILL.md')).toBe(MINE);
    expect(await read('.claude/skills/gen/SKILL.md')).toBe('# Old generated\n');
    expect(keptIds(out)).toEqual(['gen']);
  });

  it('writes a missing skill and one whose directory is empty', async () => {
    await mkdir(join(repo, '.claude/skills/gone/sub-skills'), { recursive: true });
    const out = await generate(['gone', 'new-one']);
    for (const id of ['gone', 'new-one']) {
      expect(await read(`.claude/skills/${id}/SKILL.md`)).toContain(`${id} Generated`);
    }
    expect(keptIds(out)).toEqual([]);
  });

  it('keeps a hand-written skill a bundle skill names', async () => {
    await put('.claude/skills/shipped/SKILL.md', MINE);
    const out = await generate([], [], genDetected([skill('shipped')]));
    expect(await read('.claude/skills/shipped/SKILL.md')).toBe(MINE);
    expect(await snapshot('.gemini/skills/shipped')).toEqual([]);
    expect(keptIds(out)).toEqual(['shipped']);
    expect(out.written).toEqual([]);
    expect(out.summary).toContain('Wrote 0 skill(s)');
    expect(out.summary).not.toContain('imported');
  });

  it('lists a kept skill in the index where the onboarding commit will hold it', async () => {
    await put(
      '.claude/skills/tracked/SKILL.md',
      `---\nname: tracked\ndescription: ours\n---\n\n# t\n`,
    );
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@haive.local', ...args], {
        cwd: repo,
      });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    await put('.claude/skills/untracked/SKILL.md', MINE);
    const out = await generate(['tracked', 'untracked', 'one']);
    expect(keptIds(out)).toEqual(['tracked', 'untracked']);
    const readme = await read(README);
    expect(readme).toContain('| [tracked](./tracked/SKILL.md) | ours |');
    expect(readme).toContain('./one/SKILL.md');
    expect(readme).not.toContain('./untracked/');
    expect(out.degradedNote).toContain(
      'Not in the skills index, as the onboarding commit does not hold them: `untracked`.',
    );
  });

  it('does not throw when every skill was kept, and counts them as covered', async () => {
    await put('.claude/skills/mine/SKILL.md', MINE);
    const first = await generate(['mine']);
    expect(first.lastBatchCount).toBe(1);
    expect(first.llmSkillCount).toBe(1);
    const prompt = skillGenerationStep.loop!.buildIterationPrompt!({
      detected: genDetected(),
      formValues: {},
      previousIterations: [{ applyOutput: first }],
    } as never);
    expect(prompt).toContain('## Skills ALREADY generated');
    expect(prompt).toContain('\n- mine\n');
    const second = await generate(['mine'], [first]);
    const third = await generate([], [first, second]);
    expect(keptIds(third)).toEqual(['mine']);
    expect(await read('.claude/skills/mine/SKILL.md')).toBe(MINE);
  });
});

const README = '.claude/skills/README.md';
const MY_README = '# Our skills\n\nwritten by us\n';

const repair = (ids: string[]) =>
  skillRepairStep.apply(ctx(), {
    detected: {
      failingSkills: ids.map((skillId) => ({ skillId, issues: ['broken'] })),
      skillTargetDirs: DIRS,
    },
    formValues: {},
    iteration: 0,
    previousIterations: [],
    agentMiningResults: ids.map((id) => ({
      agentId: id,
      status: 'done',
      output: { skills: [skill(id)] },
    })),
  } as never) as Promise<{
    repaired: string[];
    keptReadmeDirs?: string[];
    degradedNote?: string;
    repairedReadmeHashes?: Record<string, string>;
  }>;

type Sync = {
  generated: string[];
  removed: string[];
  notWritten?: { skillId: string }[];
  indexRemovedDirs?: string[];
  keptReadmeDirs?: string[];
  degradedNote?: string;
};

const syncDetected = (worktree: string, targets: string[] = [], removals: string[] = []) => ({
  targets: targets.map((skillId) => ({
    kind: 'update',
    skillId,
    capability: '',
    rationale: '',
    skillMdExcerpt: null,
  })),
  removals,
  skillTargetDirs: DIRS,
  worktreePath: worktree,
});

const sync = (detected: ReturnType<typeof syncDetected>) =>
  skillSyncStep.apply(ctx(detected.worktreePath), {
    detected,
    formValues: {},
    iteration: 0,
    previousIterations: [],
    agentMiningResults: detected.targets.map((t) => ({
      agentId: t.skillId,
      status: 'done',
      output: { skills: [skill(t.skillId)] },
    })),
  } as never) as Promise<Sync>;

describe('the skills README a person wrote stays (T942)', () => {
  it('09_5 keeps an edited README, warns and lists its directory', async () => {
    await put(README, MY_README);
    const out = await generate(['one']);
    expect(await read(README)).toBe(MY_README);
    expect(await read('.gemini/skills/README.md')).toContain('one');
    expect(out.keptReadmeDirs).toEqual(['.claude/skills']);
    expect(out.degradedNote).toContain('`.claude/skills/README.md`');
    expect(out.skillReadmeHashes?.['.claude/skills']).toBeUndefined();
  });

  it('09_5 writes an absent README, records it and replaces it later', async () => {
    const first = await generate(['one']);
    const written = await read(README);
    expect(
      fake
        .rows(schema.taskEvents)
        .filter((e) => e.eventType === 'onboarding.skill_index_writes')
        .map((e) => e.payload),
    ).toContainEqual({ dir: '.claude/skills', hash: hash(written) });
    await generate(['two'], [{ ...first, skillReadmeHashes: {} }]);
    expect(await read(README)).toContain('two');
  });

  it.each([
    ['09_5-skill-generation', 'skillReadmeHashes'],
    ['09_5b-skill-repair', 'repairedReadmeHashes'],
  ])('09_5 rewrites a README recorded in a %s output', async (stepId, field) => {
    await put(README, '# Old index\n');
    fake.insert(schema.taskSteps, {
      taskId,
      stepId,
      round: 0,
      output: { [field]: { '.claude/skills': hash('# Old index\n') } },
    });
    const out = await generate(['one']);
    expect(await read(README)).toContain('one');
    expect(out.keptReadmeDirs).toBeUndefined();
  });

  it('09_5b keeps an edited README', async () => {
    await recorded('gen', '# Old generated\n');
    await put(README, MY_README);
    const out = await repair(['gen']);
    expect(out.repaired).toEqual(['gen']);
    expect(await read(README)).toBe(MY_README);
    expect(out.keptReadmeDirs).toEqual(['.claude/skills']);
    expect(out.degradedNote).toContain('`.claude/skills/README.md`');
  });

  it('11d keeps an edited README when it writes', async () => {
    await recorded('gen', '# Old generated\n');
    await put(README, MY_README);
    const out = await sync(syncDetected(repo, ['gen']));
    expect(out.generated).toEqual(['gen']);
    expect(await read(README)).toBe(MY_README);
    expect(out.keptReadmeDirs).toEqual(['.claude/skills']);
    expect(out.degradedNote).toContain('`.claude/skills/README.md`');
  });

  it('11d keeps an edited README when its removals empty the directory', async () => {
    await recorded('gen', '# Old generated\n');
    await put(README, MY_README);
    const out = await sync(syncDetected(repo, [], ['gen']));
    expect(out.removed).toEqual(['gen']);
    expect(await read(README)).toBe(MY_README);
    expect(out.keptReadmeDirs).toEqual(['.claude/skills']);
    expect(out.indexRemovedDirs).toEqual(['.gemini/skills']);
  });

  it('the commit plan leaves a kept README out', async () => {
    await put(README, MY_README);
    const out = await generate(['one']);
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '09_5-skill-generation',
      round: 0,
      output: out,
    });
    const plan = await collectOnboardingStagePaths(repo, fake.db as never, taskId);
    expect(plan.add).not.toContain(README);
    expect(plan.add).toContain('.gemini/skills/README.md');
    expect(plan.add).toContain('.claude/skills/one/SKILL.md');
  });
});

describe('the onboarding commit plan leaves a person’s bytes out (T942)', () => {
  const planAfter = async (out: unknown, warnings: string[] = []) => {
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '09_5-skill-generation',
      round: 0,
      output: out,
    });
    return (await collectOnboardingStagePaths(repo, fake.db as never, taskId, warnings)).add;
  };

  it('drops a skill file edited after it was written, keeps unedited and unrecorded ones', async () => {
    const out = await generate(['one']);
    await put('.claude/skills/one/sub-skills/alpha.md', MINE);
    await put('.claude/skills/unrecorded/SKILL.md', MINE);
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: 'onboarding.generated_writes',
      payload: {},
    });
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '07-generate-files',
      round: 1,
      output: { wroteFiles: ['.claude/skills/unrecorded/SKILL.md'] },
    });
    const warnings: string[] = [];
    const add = await planAfter(out, warnings);
    expect(add).not.toContain('.claude/skills/one/sub-skills/alpha.md');
    expect(add).toContain('.claude/skills/one/SKILL.md');
    expect(add).toContain('.gemini/skills/one/sub-skills/alpha.md');
    expect(add).toContain('.claude/skills/unrecorded/SKILL.md');
    expect(warnings).toEqual([expect.stringContaining('.claude/skills/one/sub-skills/alpha.md')]);
  });

  it('leaves a README Haive never wrote out when the latest round wrote nothing', async () => {
    await put(README, MY_README);
    const first = await generate(['one']);
    const out = await generate([], [first]);
    const add = await planAfter({ ...out, keptReadmeDirs: undefined });
    expect(add).not.toContain(README);
    expect(add).toContain('.gemini/skills/README.md');
  });
});

describe('a skills README that lists the disk as it is stays Haive’s to update (T942)', () => {
  const disk = async (id: string) => {
    await recorded(id, `---\nname: ${id}\ndescription: the ${id} skill\n---\n\n# ${id}\n`);
    return skillsReadmeMarkdown(
      [{ id, title: id, description: `the ${id} skill` }],
      '.claude/skills',
    );
  };

  it.each([
    ['11d', () => sync(syncDetected(repo, ['fresh']))],
    ['09_5', () => generate(['fresh'])],
  ])('%s updates it, and keeps a hand-edited one', async (_step, run) => {
    const index = await disk('old');
    await put(README, index);
    await put('.gemini/skills/README.md', `${index}mine\n`);
    const out = await run();
    expect(await read(README)).toContain('fresh');
    expect(await read('.gemini/skills/README.md')).toBe(`${index}mine\n`);
    expect(out.keptReadmeDirs).toEqual(['.gemini/skills']);
  });

  it('11d removes it when its removals empty the directory', async () => {
    await put(README, await disk('old'));
    const out = await sync(syncDetected(repo, [], ['old']));
    expect(out.removed).toEqual(['old']);
    expect(await exists(README)).toBe(false);
  });
});

// The write is failed with chmod, which root ignores, and the worker image runs as root.
describe.skipIf(process.getuid?.() === 0)(
  'a write that fails half way leaves Haive’s own skill writable (T942)',
  () => {
    const failSecondDir = async (run: () => Promise<unknown>, dir: string) => {
      await mkdir(join(repo, dir), { recursive: true });
      await chmod(join(repo, dir), 0o555);
      try {
        await expect(run()).rejects.toThrow();
      } finally {
        await chmod(join(repo, dir), 0o755);
      }
    };

    it('09_5 writes it again with other bytes', async () => {
      await failSecondDir(() => generate(['one']), '.gemini/skills');
      expect(await read('.claude/skills/one/SKILL.md')).toContain('one Generated');
      bundle.specs = [];
      const out = await generate([], [], genDetected([{ ...skill('one'), title: 'Second try' }]));
      expect(keptIds(out)).toEqual([]);
      for (const dir of DIRS) expect(await read(`${dir}/one/SKILL.md`)).toContain('Second try');
    });

    it('09_5b repairs it again with other bytes', async () => {
      await recorded('gen', '# Old generated\n', repo, ['.claude/skills']);
      await failSecondDir(() => repair(['gen']), '.gemini/skills');
      bundle.ids = ['gen'];
      bundle.specs = [{ ...skill('gen'), title: 'Second try' }];
      const out = await repair(['gen']);
      expect(out.repaired).toEqual(['gen']);
      for (const dir of DIRS) expect(await read(`${dir}/gen/SKILL.md`)).toContain('Second try');
    });
  },
);

describe('a skill the onboarding upgrade wrote is Haive’s (T942)', () => {
  // Trailing blanks: the upgrade records the raw hash, which is not the normalised one.
  const TEXT = '# Upgraded   \n\n';
  const applied = (path: string) => {
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: 'upgrade.apply_paths',
      payload: { path, hash: sha256Hex(TEXT) },
    });
  };

  it('writes over an unedited one', async () => {
    for (const dir of DIRS) {
      for (const rel of [`${dir}/shipped/SKILL.md`, `${dir}/shipped/sub-skills/alpha.md`]) {
        await put(rel, TEXT);
        applied(rel);
      }
    }
    const out = await generate(['shipped']);
    expect(keptIds(out)).toEqual([]);
    expect(await read('.claude/skills/shipped/SKILL.md')).toContain('shipped Generated');
  });

  it('takes no record of any other file in a skill directory', async () => {
    await put('.claude/skills/shipped/SKILL.md', TEXT);
    applied('.claude/skills/shipped/SKILL.md');
    await put('.claude/skills/shipped/NOTES.md', TEXT);
    applied('.claude/skills/shipped/NOTES.md');
    const out = await generate(['shipped']);
    expect(keptIds(out)).toEqual(['shipped']);
    expect(await read('.claude/skills/shipped/NOTES.md')).toBe(TEXT);
  });
});

describe('11d changes only skills Haive wrote (T942)', () => {
  let worktree: string;

  beforeEach(async () => {
    worktree = join(repo, '.haive/worktrees/x');
    await mkdir(worktree, { recursive: true });
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '01-worktree-setup',
      round: 0,
      output: { worktreePath: worktree },
    });
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '11-phase-8-learning',
      round: 0,
      output: {
        skillSync: {
          newUpdate: [
            { op: 'feature_update', skillId: 'mine' },
            { op: 'feature_update', skillId: 'gen' },
          ],
          remove: [{ skillId: 'theirs' }],
        },
      },
    });
  });

  const hand = async (id: string) => {
    for (const dir of DIRS) await put(`${dir}/${id}/SKILL.md`, MINE, worktree);
  };

  it('keeps a hand-written update target and removal target, and updates a Haive one', async () => {
    await hand('mine');
    await hand('theirs');
    await recorded('gen', '# Old generated\n', worktree);
    const detected = await skillSyncStep.detect!(ctx(worktree));
    expect(detected.targets.map((t) => t.skillId)).toEqual(['gen']);
    expect(detected.removals).toEqual([]);
    const agents = await skillSyncStep.agentMining!.selectAgents({
      ctx: ctx(worktree),
      detected,
      formValues: {},
    } as never);
    expect(agents.map((a) => a.agentId)).toEqual(['gen']);
    const out = (await skillSyncStep.apply(ctx(worktree), {
      detected,
      formValues: {},
      iteration: 0,
      previousIterations: [],
      agentMiningResults: ['mine', 'gen'].map((id) => ({
        agentId: id,
        status: 'done',
        output: { skills: [skill(id)] },
      })),
    } as never)) as Sync;
    expect(await read('.claude/skills/mine/SKILL.md', worktree)).toBe(MINE);
    expect(await read('.claude/skills/theirs/SKILL.md', worktree)).toBe(MINE);
    expect(await read('.gemini/skills/gen/SKILL.md', worktree)).toContain('gen Generated');
    expect(out.generated).toEqual(['gen']);
    expect(out.removed).toEqual([]);
    expect(keptIds(out)).toEqual(['mine', 'theirs']);
    expect(out.degradedNote).toContain('left as they are, not written by Haive: `mine` (');
    const records = fake
      .rows(schema.taskEvents)
      .filter((e) => e.eventType === 'skill.ownership')
      .map((e) => e.payload as { id: string; skillHash: string });
    expect(records.map((r) => r.id)).toEqual(['gen']);
    expect(records[0]!.skillHash).toBe(hash(await read('.claude/skills/gen/SKILL.md', worktree)));
  });

  it('checks again at apply time', async () => {
    await recorded('gen', '# Old generated\n', worktree);
    await recorded('theirs', '# Old theirs\n', worktree);
    const detected = await skillSyncStep.detect!(ctx(worktree));
    await put('.claude/skills/gen/SKILL.md', MINE, worktree);
    await put('.claude/skills/theirs/SKILL.md', MINE, worktree);
    const out = await sync(detected as never);
    expect(await read('.claude/skills/gen/SKILL.md', worktree)).toBe(MINE);
    expect(await read('.claude/skills/theirs/SKILL.md', worktree)).toBe(MINE);
    expect(out.generated).toEqual([]);
    expect(out.removed).toEqual([]);
    expect(keptIds(out)).toEqual(['gen', 'theirs']);
  });

  /** Runs `save` once, when the step first takes away something ending in `suffix`. */
  const onTake = (suffix: string, save: (rel: string) => Promise<void>) => {
    hooks.beforeTake = async (rel) => {
      if (!rel.endsWith(suffix)) return;
      hooks.beforeTake = async () => {};
      await save(rel);
    };
  };

  it.each([
    ['removes', () => syncDetected(worktree, [], ['gen'])],
    ['updates', () => syncDetected(worktree, ['gen'])],
  ])('keeps a file saved while it %s a skill', async (_how, detected) => {
    await recorded('gen', '# Old generated\n', worktree);
    onTake('x/.claude/skills/gen', (rel) => writeFile(join(repo, rel, 'notes.md'), MINE));
    const out = await sync(detected());
    expect(await read('.claude/skills/gen/notes.md', worktree)).toBe(MINE);
    expect(await read('.gemini/skills/gen/SKILL.md', worktree)).toBe('# Old generated\n');
    expect([out.generated, out.removed]).toEqual([[], []]);
    expect(keptIds(out)).toEqual(['gen']);
  });

  it('keeps a README saved while its removals empty the directory', async () => {
    const md = '---\nname: gen\ndescription: the gen skill\n---\n\n# gen\n';
    await recorded('gen', md, worktree);
    const index = skillsReadmeMarkdown(
      [{ id: 'gen', title: 'gen', description: 'the gen skill' }],
      '.claude/skills',
    );
    await put(README, index, worktree);
    onTake('x/.claude/skills/README.md', (rel) => writeFile(join(repo, rel), MY_README));
    const out = await sync(syncDetected(worktree, [], ['gen']));
    expect(out.removed).toEqual(['gen']);
    expect(await read(README, worktree)).toBe(MY_README);
    expect(out.keptReadmeDirs).toEqual(['.claude/skills']);
    expect(out.indexRemovedDirs).toEqual(['.gemini/skills']);
  });

  it('commits only the directory it wrote when a save landed in another', async () => {
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-C', worktree, '-c', 'user.name=T', '-c', 'user.email=t@haive.local', ...args],
        { encoding: 'utf8' },
      );
    git('init', '-q');
    // The commit reads the user's git identity.
    Object.assign(fake.db, {
      query: {
        users: { findFirst: async () => null },
        tasks: { findFirst: async () => ({ repositoryId }) },
        repositories: { findFirst: async () => null },
      },
    });
    await recorded('gen', '# Old generated\n', worktree);
    git('add', '-A');
    git('commit', '-qm', 'base');
    hooks.beforeLand = async (from, to) => {
      if (!from.includes('.haive-new-') || !to.endsWith('.gemini/skills/gen')) return;
      await put('.gemini/skills/gen/SKILL.md', MINE, worktree);
    };
    const out = (await sync(syncDetected(worktree, ['gen']))) as Sync & { committed: boolean };
    expect(out.generated).toEqual(['gen']);
    expect(out.committed).toBe(true);
    expect(await read('.gemini/skills/gen/SKILL.md', worktree)).toBe(MINE);
    expect(git('show', '--name-only', '--format=', 'HEAD')).not.toContain('.gemini/skills/gen');
    expect(out.degradedNote).toContain('saved while skill sync ran');
  });

  it('writes a skill a later repair accepts', async () => {
    await sync(syncDetected(worktree, ['fresh']));
    for (const dir of DIRS) {
      await put(`${dir}/fresh/SKILL.md`, await read(`${dir}/fresh/SKILL.md`, worktree));
      for (const slug of ['alpha', 'beta', 'gamma']) {
        const rel = `${dir}/fresh/sub-skills/${slug}.md`;
        await put(rel, await read(rel, worktree));
      }
    }
    const out = await repair(['fresh']);
    expect(out.repaired).toEqual(['fresh']);
  });
});

describe('09_5b restores a bundle skill from its spec (T942)', () => {
  const run = async () => {
    const detected = await skillRepairStep.detect!(ctx());
    const agents = await skillRepairStep.agentMining!.selectAgents({
      ctx: ctx(),
      detected,
      formValues: {},
    } as never);
    const out = (await skillRepairStep.apply(ctx(), {
      detected,
      formValues: {},
      iteration: 0,
      previousIterations: [],
      agentMiningResults: [
        {
          agentId: 'shipped',
          status: 'done',
          output: { skills: [{ ...skill('shipped'), title: 'From the reply' }] },
        },
      ],
    } as never)) as {
      summary: string;
      repaired: string[];
      stillFailing: string[];
      degradedNote?: string;
    };
    return { agents, out };
  };

  it('restores it without an agent and ignores a reply', async () => {
    await recorded('shipped', '# Broken\n');
    bundle.ids = ['shipped'];
    bundle.specs = [{ ...skill('shipped'), title: 'Older duplicate' }, skill('shipped')];
    const { agents, out } = await run();
    expect(agents).toEqual([]);
    for (const dir of DIRS) {
      const text = await read(`${dir}/shipped/SKILL.md`);
      expect(text).toContain('shipped Generated');
      expect(text).not.toContain('From the reply');
      expect(await exists(`${dir}/shipped/sub-skills/alpha.md`)).toBe(true);
    }
    expect(out.repaired).toEqual(['shipped']);
    expect(out.summary).toContain('1 restored from their bundle source.');
  });

  it('leaves a skill whose spec cannot be read', async () => {
    await recorded('shipped', '# Broken\n');
    bundle.ids = ['shipped'];
    const { agents, out } = await run();
    expect(agents).toEqual([]);
    for (const dir of DIRS) expect(await read(`${dir}/shipped/SKILL.md`)).toBe('# Broken\n');
    expect(out.repaired).toEqual([]);
    expect(out.stillFailing).toEqual(['shipped']);
    expect(out.degradedNote).toContain('`shipped` (its bundle source cannot be read)');
  });

  it('leaves a skill whose bundle source fails the check itself, and says so', async () => {
    await recorded('shipped', '# Broken\n');
    bundle.ids = ['shipped'];
    bundle.specs = [{ ...skill('shipped'), description: '' }];
    const { out } = await run();
    for (const dir of DIRS) expect(await read(`${dir}/shipped/SKILL.md`)).toBe('# Broken\n');
    expect(out.repaired).toEqual([]);
    expect(out.stillFailing).toEqual(['shipped']);
    expect(out.degradedNote).toContain('`shipped` (bundle source fails verification: left as is)');
    expect(out.summary).not.toContain('restored');
  });

  it('keeps a hand-written skill of a bundle id', async () => {
    await put('.claude/skills/shipped/SKILL.md', MINE);
    bundle.ids = ['shipped'];
    bundle.specs = [skill('shipped')];
    const { out } = await run();
    expect(await read('.claude/skills/shipped/SKILL.md')).toBe(MINE);
    expect(out.repaired).toEqual([]);
  });
});

describe('09_6 shows names from the repository as text (T942)', () => {
  it('wraps a sub-skill file name and a skill directory in code spans', async () => {
    fake.patch(schema.tasks, taskId, { repositoryId: null });
    const id = 'odd**id**';
    await put(`.claude/skills/${id}/SKILL.md`, '# x\n');
    await put(`.claude/skills/${id}/sub-skills/[link](http:__x).md`, '');
    const readGate = vi.spyOn(configService, 'getFresh');
    const detected = await skillVerificationStep.detect!(ctx()).finally(() => {
      const reads = readGate.mock.calls.length;
      readGate.mockRestore();
      expect(reads).toBe(0);
    });
    const form = skillVerificationStep.form!(ctx(), detected)!;
    const body = form.infoSections![0]!.body;
    expect(body).toContain('- `.claude/skills/odd**id**` — ');
    expect(body).toContain('`sub-skills/[link](http:__x).md`: empty');
  });
});

/** Runs `save` once, right before the `nth` write call for a path ending in `suffix`. */
const onWrite = (suffix: string, save: (rel: string) => Promise<void>, nth = 1) => {
  let seen = 0;
  hooks.beforeWrite = async (rel) => {
    if (!rel.endsWith(suffix) || ++seen !== nth) return;
    await save(rel);
  };
};

describe('a save made between a writer’s check and its write stays (T942)', () => {
  it.each([
    ['an existing skill file', '.claude/skills/one/SKILL.md'],
    ['a missing sub-skill file', '.claude/skills/one/sub-skills/alpha.md'],
  ])('09_5 keeps %s saved just before it writes it', async (_what, rel) => {
    await recorded('one', '# Old\n');
    onWrite(rel, () => put(rel, MINE));
    const out = await generate(['one']);
    expect(await read(rel)).toBe(MINE);
    expect(keptIds(out)).toEqual(['one']);
    expect(out.degradedNote).toContain(`\`${rel}\``);
    expect(await read('.gemini/skills/one/SKILL.md')).toContain('one Generated');
  });

  it('09_5 keeps a file created between finding none and creating it', async () => {
    await recorded('one', '# Old\n');
    const rel = '.claude/skills/one/sub-skills/alpha.md';
    // The first call finds no file there; the second creates it.
    onWrite(rel, () => put(rel, MINE), 2);
    const out = await generate(['one']);
    expect(await read(rel)).toBe(MINE);
    expect(out.degradedNote).toContain(`\`${rel}\``);
  });

  it('09_5 keeps a save that lands while the file it replaces is judged', async () => {
    await recorded('one', '# Old\n');
    const rel = '.claude/skills/one/SKILL.md';
    hooks.whileJudged = async (judged) => {
      if (judged === rel) await put(rel, MINE);
    };
    const out = await generate(['one']);
    expect(await read(rel)).toBe(MINE);
    expect(out.degradedNote).toContain(`\`${rel}\``);
  });

  it('09_5 fails, saying where it is, when a file that is not its own cannot be put back', async () => {
    await recorded('one', '# Old\n');
    const rel = '.claude/skills/one/SKILL.md';
    onWrite(rel, () => put(rel, '# First save\n'));
    hooks.whileJudged = async (judged) => {
      if (judged === rel) await put(rel, MINE);
    };
    await expect(generate(['one'])).rejects.toThrow(/could not be put back .*; it is at /);
    expect(await read(rel)).toBe(MINE);
  });

  it.each([
    ['09_5', () => generate(['one'])],
    ['09_5b', () => repair(['one'])],
    ['11d', () => sync(syncDetected(repo, ['one']))],
  ])('%s keeps a README saved just before it writes it', async (_step, run) => {
    await recorded('one', '# Old\n');
    onWrite(README, () => put(README, MY_README));
    const out = (await run()) as { keptReadmeDirs?: string[] };
    expect(await read(README)).toBe(MY_README);
    expect(out.keptReadmeDirs).toEqual(['.claude/skills']);
  });
});

describe('11d commits only the files it wrote, as it wrote them (T942)', () => {
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@haive.local', ...args],
      { encoding: 'utf8' },
    );
  const commitBase = () => {
    git('add', '-A');
    git('commit', '-qm', 'base', '--allow-empty');
  };
  type Committed = Sync & { committed: boolean };

  beforeEach(() => {
    // The commit reads the user's git identity.
    Object.assign(fake.db, {
      query: {
        users: { findFirst: async () => null },
        tasks: { findFirst: async () => ({ repositoryId }) },
        repositories: { findFirst: async () => null },
      },
    });
    git('init', '-q');
  });

  it('leaves out a file edited after it was written, and a note added beside it', async () => {
    await recorded('one', '# Old\n');
    commitBase();
    onWrite(README, async () => {
      await put('.claude/skills/one/SKILL.md', MINE);
      await put('.claude/skills/one/NOTES.md', 'mine\n');
    });
    const out = (await sync(syncDetected(repo, ['one']))) as Committed;
    expect(out.committed).toBe(true);
    const names = git('show', '--name-only', '--format=', 'HEAD');
    expect(names).toContain('.gemini/skills/one/SKILL.md');
    // The skill with the edited file is left out whole, its sub-skills too.
    expect(names).not.toContain('.claude/skills/one/');
    expect(git('show', 'HEAD:.claude/skills/one/SKILL.md')).toBe('# Old\n');
    expect(out.degradedNote).toContain('`.claude/skills/one/SKILL.md`');
  });

  it('keeps what an update removed while its SKILL.md, edited since, cannot be committed', async () => {
    for (const dir of DIRS) {
      await put(`${dir}/one/SKILL.md`, '# Old\n');
      await put(`${dir}/one/sub-skills/old.md`, '# Stale\n');
    }
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: SKILL_WRITES_EVENT,
      payload: {
        dirs: DIRS,
        id: 'one',
        slugs: ['old'],
        skillHash: hash('# Old\n'),
        subSkillHashes: { old: hash('# Stale\n') },
      },
    });
    commitBase();
    onWrite(README, () => put('.claude/skills/one/SKILL.md', MINE));
    const out = (await sync(syncDetected(repo, ['one']))) as Committed;
    expect(out.committed).toBe(true);
    const tree = git('ls-tree', '-r', '--name-only', 'HEAD');
    expect(tree).toContain('.claude/skills/one/sub-skills/old.md');
    expect(tree).not.toContain('.gemini/skills/one/sub-skills/old.md');
  });

  it('leaves a new skill out whole, with its README, when its SKILL.md is deleted', async () => {
    commitBase();
    onWrite(README, () => rm(join(repo, '.claude/skills/one/SKILL.md')));
    const out = (await sync(syncDetected(repo, ['one']))) as Committed;
    expect(out.committed).toBe(true);
    const names = git('show', '--name-only', '--format=', 'HEAD');
    expect(names).toContain('.gemini/skills/one/SKILL.md');
    expect(names).not.toContain('.claude/skills/');
    expect(out.degradedNote).toContain('`.claude/skills/one/SKILL.md`');
  });

  it('names a deleted file even when there is nothing to commit', async () => {
    await put('.gitignore', '.claude/\n.gemini/\n');
    commitBase();
    onWrite(README, () => rm(join(repo, '.claude/skills/one/SKILL.md')));
    const out = (await sync(syncDetected(repo, ['one']))) as Committed;
    expect(out.committed).toBe(false);
    expect(out.degradedNote).toContain('`.claude/skills/one/SKILL.md`');
  });

  it('keeps a removed skill whole in HEAD when one of its files is back', async () => {
    for (const dir of DIRS) {
      await put(`${dir}/one/SKILL.md`, '# Old\n');
      await put(`${dir}/one/sub-skills/old.md`, '# Stale\n');
    }
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: SKILL_WRITES_EVENT,
      payload: {
        dirs: DIRS,
        id: 'one',
        slugs: ['old'],
        skillHash: hash('# Old\n'),
        subSkillHashes: { old: hash('# Stale\n') },
      },
    });
    commitBase();
    onWrite(README, () => put('.claude/skills/one/SKILL.md', MINE));
    const out = (await sync(syncDetected(repo, ['two'], ['one']))) as Committed;
    const tree = git('ls-tree', '-r', '--name-only', 'HEAD');
    expect(tree).toContain('.claude/skills/one/sub-skills/old.md');
    expect(tree).not.toContain('.gemini/skills/one/');
    expect(out.degradedNote).toContain('`.claude/skills/one/`');
  });

  it('refuses to commit during an open merge', async () => {
    await recorded('one', '# Old\n');
    commitBase();
    git('checkout', '-q', '-b', 'side');
    git('commit', '-qm', 'side', '--allow-empty');
    git('checkout', '-q', '-');
    git('commit', '-qm', 'main', '--allow-empty');
    git('merge', '-q', '--no-commit', '--no-ff', 'side');
    await expect(sync(syncDetected(repo, ['one']))).rejects.toThrow(
      'git scoped commit refused during an open merge',
    );
  });
});

const iterationPrompt = () =>
  skillGenerationStep.loop!.buildIterationPrompt!({
    detected: genDetected(),
    formValues: {},
    previousIterations: [],
  } as never);

/** The second dry pass, the one that decides, with `reply` as the CLI's answer. */
const lastDryPass = async (reply: unknown): Promise<Gen> => {
  const first = await generate([]);
  return skillGenerationStep.apply(ctx(), {
    detected: genDetected(),
    formValues: {},
    iteration: 1,
    previousIterations: [{ applyOutput: first }],
    llmOutput: reply,
  } as never) as Promise<Gen>;
};

describe('09_5 on a repository that already has skills (T971)', () => {
  it.each([
    ['a parsed', { skills: [] }],
    ['a fenced', 'All covered.\n\n```json\n{ "skills": [] }\n```\n'],
  ])('finishes on %s empty reply, naming the skills kept', async (_label, reply) => {
    await put('.claude/skills/mine/SKILL.md', MINE);
    await put(README, MY_README);
    const out = await lastDryPass(reply);
    expect(out.written).toEqual([]);
    expect(out.degradedNote).toContain('`mine`');
    expect(await read(README)).toBe(MY_README);
    expect(await exists('.gemini/skills/README.md')).toBe(false);
  });

  it.each([
    ['prose', 'I could not do this.'],
    ['a cut-off reply', '{ "skills": ['],
    ['an empty object before a cut-off one', '{ "skills": [] }\n{ "skills": ['],
    ['a skill with no sub-skills', { skills: [{ ...skill('thin'), subSkills: [] }] }],
  ])('still fails on %s', async (_label, reply) => {
    await put('.claude/skills/mine/SKILL.md', MINE);
    await expect(lastDryPass(reply)).rejects.toThrow('produced no skills after repeated empty');
  });

  it('still fails on empty replies where no skill is on disk', async () => {
    await expect(lastDryPass({ skills: [] })).rejects.toThrow(
      'produced no skills after repeated empty',
    );
  });

  it('tells the model that listed repository skills do not count', () => {
    expect(iterationPrompt()).toContain('neither cover a capability nor count toward the limit');
  });
});

describe('09_5 indexes every skill on disk (T971)', () => {
  it('lists a person’s skill and an earlier onboarding’s beside this run’s', async () => {
    await put('.claude/skills/mine/SKILL.md', '---\nname: mine\ndescription: ours\n---\n\n# m\n');
    await recorded('gen', '# Old generated\n');
    await generate(['one']);
    const readme = await read(README);
    expect(readme).toContain('| [mine](./mine/SKILL.md) | ours |');
    expect(readme).toContain('./gen/SKILL.md');
    expect(readme).toContain('| [one](./one/SKILL.md) | A generated one skill. |');
    expect(await read('.gemini/skills/README.md')).not.toContain('./mine/');
  });

  it('leaves an edited README alone beside those skills', async () => {
    await put('.claude/skills/mine/SKILL.md', MINE);
    await put(README, MY_README);
    const out = await generate(['one']);
    expect(await read(README)).toBe(MY_README);
    expect(out.keptReadmeDirs).toEqual(['.claude/skills']);
  });
});
