import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { SKILL_WRITES_EVENT, logger, normalizeContent, sha256Hex } from '@haive/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { skillGenerationStep } from '../src/step-engine/steps/onboarding/09_5-skill-generation.js';

vi.mock('../src/step-engine/_parallel-cap.js', () => ({ resolveParallelCap: async () => 2 }));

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
