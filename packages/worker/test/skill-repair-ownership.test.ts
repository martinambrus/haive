import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { SKILL_WRITES_EVENT, logger, normalizeContent, sha256Hex } from '@haive/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { skillRepairStep } from '../src/step-engine/steps/onboarding/09_5b-skill-repair.js';
import {
  listSkillDirs,
  skillVerificationStep,
} from '../src/step-engine/steps/onboarding/09_6-skill-verification.js';

vi.mock('../src/step-engine/_parallel-cap.js', () => ({ resolveParallelCap: async () => 2 }));
/** Run before each `lstatNoFollow` and `renameNoFollow` the step makes: a person saving a file while
 *  it works, or a write that fails. */
const hooks = vi.hoisted(() => ({
  beforeStat: async (_rel: string): Promise<void> => {},
  beforeRename: (_from: string): void => {},
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...actual,
    lstatNoFollow: async (...args: Parameters<typeof actual.lstatNoFollow>) => {
      await hooks.beforeStat(args[1]);
      return actual.lstatNoFollow(...args);
    },
    renameNoFollow: async (...args: Parameters<typeof actual.renameNoFollow>) => {
      hooks.beforeRename(args[1]);
      return actual.renameNoFollow(...args);
    },
  };
});
// The fake db joins nothing, so there are no bundle skills here.
vi.mock('../src/step-engine/steps/onboarding/09_5-skill-generation.js', async (original) => ({
  ...(await original<object>()),
  loadBundleSkills: async () => [],
}));
vi.mock('../src/step-engine/steps/onboarding/09_6-skill-verification.js', async (original) => ({
  ...(await original<object>()),
  loadBundleSkillIds: async () => new Set(),
}));
const DIRS = ['.claude/skills', '.gemini/skills'];
/** Fails verification: no frontmatter, no overview, no sub-skills. */
const BROKEN = '# Broken\n\n(no overview)\n';
const BROKEN_LEAF = 'a stub\n';
const hash = (text: string) => sha256Hex(normalizeContent(text));

const reply = (id: string) => ({
  skills: [
    {
      id,
      title: `${id} Repaired`,
      description: `A repaired ${id} skill.`,
      overview: 'What this domain covers.',
      subSkills: ['alpha', 'beta', 'gamma'].map((slug) => ({
        slug,
        name: `${id}-${slug}`,
        title: slug,
        description: `description of ${slug}`,
        summary: slug,
        body: `## Purpose\n\nThe ${slug} leaf explains one facet in enough prose to clear the body floor, citing lib/x.ts:1-9.`,
      })),
    },
  ],
});

describe('skill repair rewrites only skills Haive wrote (T938)', () => {
  let repo: string;
  let fake: ReturnType<typeof newDb>;
  let taskId: string;
  let userId: string;

  function newDb() {
    return createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
      cliProviders: schema.cliProviders,
      repositories: schema.repositories,
      onboardingArtifacts: schema.onboardingArtifacts,
    });
  }

  const ctx = (): StepContext =>
    ({
      taskId,
      taskStepId: randomUUID(),
      userId,
      repoPath: repo,
      workspacePath: repo,
      cliProviderId: null,
      db: fake.db,
      round: 1,
      logger: logger.child({ test: 'skill-repair-ownership' }),
    }) as unknown as StepContext;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'haive-t938-'));
    fake = newDb();
    taskId = randomUUID();
    userId = randomUUID();
    fake.insert(schema.tasks, { id: taskId, userId, type: 'onboarding', repositoryId: null });
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '07-generate-files',
      round: 0,
      detectOutput: { cliTargets: ['claude-code', 'gemini'] },
    });
  });

  afterEach(async () => {
    hooks.beforeStat = async () => {};
    hooks.beforeRename = () => {};
    await rm(repo, { recursive: true, force: true });
  });

  const put = async (rel: string, text: string) => {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), text);
  };

  const snapshot = async (rel: string) => {
    const root = join(repo, rel);
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const out: [string, string | null][] = [];
    for (const e of entries) {
      const full = join(e.parentPath, e.name);
      out.push([relative(root, full), e.isFile() ? await readFile(full, 'utf8') : null]);
    }
    return out.sort(([a], [b]) => a.localeCompare(b));
  };

  /** A skill Haive wrote broken: on disk in every mirror, its hashes recorded. */
  const haiveSkill = async (id: string, owner = taskId, dirs = DIRS) => {
    for (const dir of dirs) {
      await put(`${dir}/${id}/SKILL.md`, BROKEN);
      await put(`${dir}/${id}/sub-skills/old.md`, BROKEN_LEAF);
    }
    fake.insert(schema.taskEvents, {
      taskId: owner,
      eventType: SKILL_WRITES_EVENT,
      payload: {
        dirs,
        id,
        slugs: ['old'],
        skillHash: hash(BROKEN),
        subSkillHashes: { old: hash(BROKEN_LEAF) },
      },
    });
  };

  const handWritten = async (id: string, dirs = DIRS) => {
    for (const dir of dirs) {
      await put(`${dir}/${id}/SKILL.md`, '# Mine\n\nby hand\n');
      await put(`${dir}/${id}/NOTES.md`, 'keep me\n');
    }
  };

  const agents = async (detected: unknown) =>
    (
      await skillRepairStep.agentMining!.selectAgents({
        ctx: ctx(),
        detected,
        formValues: {},
      } as never)
    ).map((a) => a.agentId);

  const apply = (detected: unknown, ids: string[]) =>
    skillRepairStep.apply(ctx(), {
      detected,
      formValues: {},
      iteration: 0,
      previousIterations: [],
      agentMiningResults: ids.map((id) => ({
        agentId: id,
        agentTitle: id,
        status: 'done',
        output: reply(id),
        rawOutput: null,
        errorMessage: null,
      })),
    } as never);

  /** detect, then apply with a usable reply for every failing id, dispatched or not. */
  const run = async (ids: string[]) => {
    const detected = await skillRepairStep.detect!(ctx());
    const dispatched = await agents(detected);
    const out = await apply(detected, ids);
    return { detected, dispatched, out };
  };

  const notRepairedIds = (out: unknown) =>
    ((out as { notRepaired?: { skillId: string }[] }).notRepaired ?? []).map((n) => n.skillId);

  const expectRepaired = async (id: string) => {
    for (const dir of DIRS) {
      expect(await readFile(join(repo, dir, id, 'SKILL.md'), 'utf8')).toContain(`${id} Repaired`);
      // No staging directory left behind.
      expect((await readdir(join(repo, dir))).filter((n) => n.startsWith('.'))).toEqual([]);
    }
  };

  it('a) leaves a hand-written failing skill byte-identical and lists it', async () => {
    await handWritten('mine');
    const before = await snapshot('.claude/skills/mine');
    const { dispatched, out } = await run(['mine']);
    expect(dispatched).toEqual([]);
    for (const dir of DIRS) expect(await snapshot(`${dir}/mine`)).toEqual(before);
    expect(notRepairedIds(out)).toEqual(['mine']);
    expect(out.repaired).toEqual([]);
    expect(out.summary).toContain('Repaired 0 of 1 failing skill(s).');
    expect(out.summary).toContain('1 not written by Haive: not repaired.');
    expect(out.degradedNote).toContain('Not written by Haive: not repaired: `mine` (');
  });

  it('b) repairs a recorded, unedited Haive skill', async () => {
    await haiveSkill('gen');
    const { dispatched, out } = await run(['gen']);
    expect(dispatched).toEqual(['gen']);
    expect(out.repaired).toEqual(['gen']);
    expect(notRepairedIds(out)).toEqual([]);
    await expectRepaired('gen');
  });

  it.each([
    ['an edited SKILL.md', '.claude/skills/gen/SKILL.md'],
    ['an added file', '.claude/skills/gen/NOTES.md'],
  ])('c) leaves a recorded skill with %s untouched', async (_, rel) => {
    await haiveSkill('gen');
    await put(rel, '# Mine now\n');
    const before = await snapshot('.claude/skills/gen');
    const { dispatched, out } = await run(['gen']);
    expect(dispatched).toEqual([]);
    expect(await snapshot('.claude/skills/gen')).toEqual(before);
    expect(notRepairedIds(out)).toEqual(['gen']);
  });

  it('d) touches neither mirror when one holds a hand-written skill of the same id', async () => {
    await haiveSkill('gen', taskId, [DIRS[0]!]);
    await handWritten('gen', [DIRS[1]!]);
    const before = [await snapshot(`${DIRS[0]}/gen`), await snapshot(`${DIRS[1]}/gen`)];
    const { dispatched, out } = await run(['gen']);
    expect(dispatched).toEqual([]);
    expect([await snapshot(`${DIRS[0]}/gen`), await snapshot(`${DIRS[1]}/gen`)]).toEqual(before);
    expect(notRepairedIds(out)).toEqual(['gen']);
  });

  it('e) takes the proof from a 09_5 step output alone', async () => {
    for (const dir of DIRS) await put(`${dir}/gen/SKILL.md`, BROKEN);
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '09_5-skill-generation',
      round: 0,
      output: { skillHashes: { gen: hash(BROKEN) }, skillSubSkillHashes: {} },
    });
    const { dispatched, out } = await run(['gen']);
    expect(dispatched).toEqual(['gen']);
    expect(out.repaired).toEqual(['gen']);
    await expectRepaired('gen');
  });

  it('e) takes the proof from an earlier onboarding task of the repository', async () => {
    const repositoryId = randomUUID();
    const earlier = randomUUID();
    fake.patch(schema.tasks, taskId, { repositoryId, createdAt: new Date('2026-02-01') });
    fake.insert(schema.tasks, {
      id: earlier,
      userId,
      type: 'onboarding',
      repositoryId,
      createdAt: new Date('2026-01-01'),
    });
    await haiveSkill('gen', earlier);
    const out = await apply(
      {
        failingSkills: [{ skillId: 'gen', issues: ['broken'] }],
        skillTargetDirs: DIRS,
      },
      ['gen'],
    );
    expect(out.repaired).toEqual(['gen']);
    await expectRepaired('gen');
  });

  it('f) leaves a skill edited between detect and apply untouched', async () => {
    await haiveSkill('gen');
    const detected = await skillRepairStep.detect!(ctx());
    expect(await agents(detected)).toEqual(['gen']);
    await put('.gemini/skills/gen/SKILL.md', '# Edited while the agent ran\n');
    const before = [await snapshot(`${DIRS[0]}/gen`), await snapshot(`${DIRS[1]}/gen`)];
    const out = await apply(detected, ['gen']);
    expect([await snapshot(`${DIRS[0]}/gen`), await snapshot(`${DIRS[1]}/gen`)]).toEqual(before);
    expect(out.repaired).toEqual([]);
    expect(notRepairedIds(out)).toEqual(['gen']);
  });

  /** Runs `save` once, the first time the step stats a path `when` accepts. */
  const saveWhen = (when: (rel: string) => boolean, save: () => Promise<void>) => {
    let done = false;
    hooks.beforeStat = async (rel) => {
      if (done || !when(rel)) return;
      done = true;
      await save();
    };
  };

  it('keeps a file saved while the check was still reading the other mirror', async () => {
    await haiveSkill('gen');
    const detected = await skillRepairStep.detect!(ctx());
    // The first mirror has been read by now, and nothing has been removed yet.
    saveWhen(
      (rel) => rel === '.gemini/skills/gen',
      () => put('.claude/skills/gen/SKILL.md', 'my save\n'),
    );
    const out = await apply(detected, ['gen']);
    expect(await readFile(join(repo, '.claude/skills/gen/SKILL.md'), 'utf8')).toBe('my save\n');
    expect(out.repaired).toEqual([]);
    expect(notRepairedIds(out)).toEqual(['gen']);
    expect(await readdir(join(repo, '.claude/skills'))).toEqual(['gen']);
    expect(await readdir(join(repo, '.gemini/skills'))).toEqual(['gen']);
    expect(await readFile(join(repo, '.gemini/skills/gen/SKILL.md'), 'utf8')).toBe(BROKEN);
  });

  it('overwrites nothing saved at the old name while the skill is moved aside', async () => {
    await haiveSkill('gen');
    const detected = await skillRepairStep.detect!(ctx());
    saveWhen(
      (rel) => rel.startsWith('.claude/skills/.gen.haive-old-'),
      () => put('.claude/skills/gen/SKILL.md', 'saved again\n'),
    );
    const out = await apply(detected, ['gen']);
    expect(await readFile(join(repo, '.claude/skills/gen/SKILL.md'), 'utf8')).toBe('saved again\n');
    expect(out.repaired).toEqual([]);
    expect(notRepairedIds(out)).toEqual(['gen']);
    const [kept, ...rest] = (await readdir(join(repo, '.claude/skills'))).filter(
      (n) => n !== 'gen',
    );
    expect(rest).toEqual([]);
    expect(kept).toMatch(/^gen-kept-/);
    expect(await readFile(join(repo, '.claude/skills', kept!, 'SKILL.md'), 'utf8')).toBe(BROKEN);
    expect(await readdir(join(repo, '.gemini/skills'))).toEqual(['gen']);
  });

  it('deletes nothing written into the moved tree after it was checked', async () => {
    await haiveSkill('gen');
    const detected = await skillRepairStep.detect!(ctx());
    // The second mirror's moved tree is checked after the first one's.
    saveWhen(
      (rel) => rel.startsWith('.gemini/skills/.gen.haive-old-'),
      async () => {
        const aside = (await readdir(join(repo, '.claude/skills'))).find((n) =>
          n.startsWith('.gen.haive-old-'),
        );
        await put(`.claude/skills/${aside}/SKILL.md`, 'late write\n');
      },
    );
    const out = await apply(detected, ['gen']);
    expect(out.repaired).toEqual(['gen']);
    const [kept] = (await readdir(join(repo, '.claude/skills'))).filter((n) =>
      n.startsWith('gen-kept-'),
    );
    expect(await readFile(join(repo, '.claude/skills', kept!, 'SKILL.md'), 'utf8')).toBe(
      'late write\n',
    );
    expect(await readFile(join(repo, '.claude/skills/gen/SKILL.md'), 'utf8')).toContain(
      'gen Repaired',
    );
    expect((out as { degradedNote?: string }).degradedNote).toContain('saved while Repair ran');
  });

  it('records each mirror as it lands, so a later failure leaves none unrecorded', async () => {
    await haiveSkill('gen');
    const detected = await skillRepairStep.detect!(ctx());
    hooks.beforeRename = (from) => {
      if (from.startsWith('.gemini/skills/.gen.haive-new-')) throw new Error('disk full');
    };
    await expect(apply(detected, ['gen'])).rejects.toThrow('disk full');
    const recorded = fake
      .rows(schema.taskEvents)
      .map((row) => row.payload as { dirs: string[]; repaired?: boolean })
      .filter((payload) => payload.repaired);
    expect(recorded.map((payload) => payload.dirs)).toEqual([['.claude/skills']]);
    expect(await readdir(join(repo, '.claude/skills'))).toEqual(['gen']);
    expect(await readdir(join(repo, '.gemini/skills'))).toEqual(['gen']);
    expect(await readFile(join(repo, '.gemini/skills/gen/SKILL.md'), 'utf8')).toBe(BROKEN);
  });

  it('completes an apply re-run over the bytes its first run wrote', async () => {
    await haiveSkill('gen');
    const [recorded] = fake.rows(schema.taskEvents);
    const detected = await skillRepairStep.detect!(ctx());
    await apply(detected, ['gen']);
    // The crash came before the record: only the earlier write is known.
    await fake.db.delete(schema.taskEvents).where(eq(schema.taskEvents.taskId, taskId));
    fake.insert(schema.taskEvents, { ...recorded!, id: randomUUID() });
    expect(fake.rows(schema.taskEvents)).toHaveLength(1);
    const out = await apply(detected, ['gen']);
    expect(out.repaired).toEqual(['gen']);
    expect(notRepairedIds(out)).toEqual([]);
  });

  it('keeps a skill name from the repository on its line and out of the markdown', async () => {
    await handWritten('odd`\n# name');
    const { form } = await gate();
    const section = form.infoSections!.find((s) => s.title.includes('Repair will not touch'));
    expect(section?.body).toContain('- `odd??# name`: not written by Haive: not repaired (');
    const { out } = await run(['odd`\n# name']);
    expect(out.degradedNote).toContain('not repaired: `odd??# name` (');
  });

  const gate = async () => {
    const detected = await skillVerificationStep.detect!(ctx());
    const form = skillVerificationStep.form!(ctx(), detected)!;
    const decision = form.fields.find((f) => f.id === 'decision') as {
      options: { value: string }[];
    };
    return { form, options: decision.options.map((o) => o.value) };
  };

  it('takes a staging directory a dead run left for no skill', async () => {
    await put('.claude/skills/.gen.haive-old-1/SKILL.md', BROKEN);
    await put('.claude/skills/.gen.haive-new-1/SKILL.md', BROKEN);
    expect(await listSkillDirs(repo, '.claude/skills')).toEqual([]);
  });

  it('g) 09_6 offers no Repair for only hand-written failures, and lists them', async () => {
    await handWritten('mine');
    const { form, options } = await gate();
    expect(options).toEqual(['accept', 'regenerate']);
    const section = form.infoSections!.find((s) => s.title.includes('Repair will not touch'));
    expect(section?.title).toBe('1 failing skill(s) Repair will not touch');
    expect(section?.body).toContain('- `mine`: not written by Haive: not repaired (');
  });

  it('g) 09_6 offers Repair when a Haive skill fails beside a hand-written one', async () => {
    await handWritten('mine');
    await haiveSkill('gen');
    const { form, options } = await gate();
    expect(options).toEqual(['accept', 'repair', 'regenerate']);
    const section = form.infoSections!.find((s) => s.title.includes('Repair will not touch'));
    expect(section?.body).toContain('`mine`');
    expect(section?.body).not.toContain('`gen`');
  });
});
