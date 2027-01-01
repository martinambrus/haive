import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configService, CONFIG_KEYS } from '@haive/shared';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { resolvePreferredCli } from '../src/step-engine/step-runner.js';
import {
  checkSkill,
  resolveGateCliChoice,
  skillVerificationStep,
  type SkillCheck,
  type SkillVerificationDetect,
} from '../src/step-engine/steps/onboarding/09_6-skill-verification.js';

const SKILLS_DIR = '.claude/skills';

const VALID_SKILL_MD = [
  '---',
  'name: example',
  'description: An example skill for verification tests.',
  '---',
  '',
  '# Example',
  '',
  '## Overview',
  '',
  'Body.',
  '',
].join('\n');

// Mirrors what 09_5's subSkillToMarkdown emits: frontmatter name+description, an
// H1 title, a ## Identification block, and a real body past the floor.
const VALID_SUBSKILL_MD = [
  '---',
  'name: example-leaf',
  'description: a leaf facet of the example skill',
  '---',
  '',
  '# Leaf',
  '',
  '## Identification',
  '',
  '- **Function**: `lib/example.ts::leaf`',
  '- **Parent**: [example/SKILL.md](../SKILL.md)',
  '',
  '## Purpose',
  '',
  'This sub-skill explains the leaf facet in enough prose to clear the body floor easily.',
  '',
].join('\n');

async function writeSkill(
  repo: string,
  id: string,
  subSkills: Record<string, string>,
  opts: { dir?: string; skillMd?: string } = {},
): Promise<void> {
  const dir = path.join(repo, ...(opts.dir ?? SKILLS_DIR).split('/'), id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), opts.skillMd ?? VALID_SKILL_MD, 'utf8');
  if (Object.keys(subSkills).length > 0) {
    const subDir = path.join(dir, 'sub-skills');
    await mkdir(subDir, { recursive: true });
    for (const [name, body] of Object.entries(subSkills)) {
      await writeFile(path.join(subDir, name), body, 'utf8');
    }
  }
}

const validSubs = (...slugs: string[]): Record<string, string> =>
  Object.fromEntries(slugs.map((s) => [`${s}.md`, VALID_SUBSKILL_MD]));

describe('checkSkill', () => {
  let repo: string;
  beforeEach(async () => {
    repo = await mkdtemp(path.join(os.tmpdir(), 'skill-verify-'));
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('passes a structurally valid skill with valid sub-skills', async () => {
    await writeSkill(repo, 'good', validSubs('a', 'b', 'c'));
    const check = await checkSkill(repo, SKILLS_DIR, 'good');
    expect(check.passed).toBe(true);
    expect(check.subSkillCount).toBe(3);
    expect(check.issues).toEqual([]);
    expect(check.skillsDir).toBe(SKILLS_DIR);
  });

  it('fails when a sub-skill file is present but garbage (gap 1)', async () => {
    await writeSkill(repo, 'good', {
      'a.md': VALID_SUBSKILL_MD,
      'broken.md': 'not a real sub-skill',
    });
    const check = await checkSkill(repo, SKILLS_DIR, 'good');
    expect(check.passed).toBe(false);
    // the leaf file still counts, but its content is rejected
    expect(check.subSkillCount).toBe(2);
    expect(check.issues.some((i) => i.includes('broken.md'))).toBe(true);
    expect(check.issues.some((i) => i.includes('frontmatter missing name'))).toBe(true);
  });

  it('fails a sub-skill missing its ## Identification block (gap 1)', async () => {
    const noIdent = VALID_SUBSKILL_MD.replace('## Identification', '## Notes');
    await writeSkill(repo, 'good', { 'a.md': noIdent });
    const check = await checkSkill(repo, SKILLS_DIR, 'good');
    expect(check.passed).toBe(false);
    expect(check.issues.some((i) => i.includes('missing ## Identification'))).toBe(true);
  });

  it('fails a valid SKILL.md that has zero sub-skills (truncated generation)', async () => {
    await writeSkill(repo, 'truncated', {});
    const check = await checkSkill(repo, SKILLS_DIR, 'truncated');
    expect(check.passed).toBe(false);
    expect(check.subSkillCount).toBe(0);
    expect(check.issues).toContain('no sub-skills (likely truncated generation — re-run 09_5)');
  });

  it('reports a missing SKILL.md with subSkillCount 0 and the missing issue (gap 2)', async () => {
    const check = await checkSkill(repo, '.agents/skills', 'absent');
    expect(check.passed).toBe(false);
    expect(check.subSkillCount).toBe(0);
    expect(check.issues).toContain('SKILL.md missing');
    expect(check.skillsDir).toBe('.agents/skills');
  });

  it('does not flag a bundle skill (isBundle=true) that has zero sub-skills', async () => {
    await writeSkill(repo, 'flat-bundle', {});
    const check = await checkSkill(repo, SKILLS_DIR, 'flat-bundle', true);
    expect(check.subSkillCount).toBe(0);
    expect(check.passed).toBe(true);
    expect(check.issues).toEqual([]);
  });
});

function detectStub(
  checks: SkillCheck[],
  cliOptions: { id: string; label: string }[] = [],
  currentCliId: string | null = null,
): SkillVerificationDetect {
  return {
    checks,
    missingFileIds: checks
      .filter((c) => c.issues.includes('SKILL.md missing'))
      .map((c) => c.skillId),
    brokenStructureIds: checks
      .filter((c) => !c.passed && !c.issues.includes('SKILL.md missing'))
      .map((c) => c.skillId),
    deficientSubSkillIds: [],
    skillTargetDirs: [SKILLS_DIR],
    cliOptions,
    currentCliId,
  };
}

function makeCheck(partial: Partial<SkillCheck>): SkillCheck {
  return {
    skillId: 'x',
    skillsDir: SKILLS_DIR,
    skillPath: '/x/SKILL.md',
    passed: true,
    issues: [],
    subSkillCount: 3,
    ...partial,
  };
}

const ctxStub = { logger: { info: () => {} } } as unknown as StepContext;

describe('skillVerificationStep gate (gap 3)', () => {
  it('form returns null when every check passes', () => {
    expect(skillVerificationStep.form!(ctxStub, detectStub([makeCheck({})]))).toBeNull();
  });

  it('form renders an accept-default review gate when a check fails', () => {
    const detected = detectStub([
      makeCheck({ skillId: 'bad', passed: false, issues: ['missing ## Overview section'] }),
    ]);
    const form = skillVerificationStep.form!(ctxStub, detected);
    expect(form).not.toBeNull();
    const radio = form!.fields.find((f) => f.id === 'decision');
    expect(radio?.type).toBe('radio');
    // 'accept' default => an auto-continue task never auto-selects the uncapped
    // repair/regenerate routes.
    expect((radio as { default?: string }).default).toBe('accept');
    // Repair is offered between accept and regenerate.
    const opts = (radio as { options: { value: string }[] }).options.map((o) => o.value);
    expect(opts).toEqual(['accept', 'repair', 'regenerate']);
  });

  it('reviseLoop routes repair→09_5b and regenerate→09_5', () => {
    const evaluate = skillVerificationStep.reviseLoop!.evaluate;
    expect(evaluate({ checks: [], passed: false, decision: 'repair' })).toEqual({
      targetStepId: '09_5b-skill-repair',
    });
    expect(evaluate({ checks: [], passed: false, decision: 'regenerate' })).toEqual({
      targetStepId: '09_5-skill-generation',
    });
    expect(evaluate({ checks: [], passed: false, decision: 'accept' })).toBeNull();
    expect(evaluate({ checks: [], passed: true, decision: 'none' })).toBeNull();
  });

  it('apply reports none when clean and the chosen decision when broken', async () => {
    const cleanOut = await skillVerificationStep.apply(ctxStub, {
      detected: detectStub([makeCheck({})]),
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
    expect(cleanOut.passed).toBe(true);
    expect(cleanOut.decision).toBe('none');

    const broken = detectStub([
      makeCheck({ skillId: 'bad', passed: false, issues: ['SKILL.md empty'] }),
    ]);
    const regen = await skillVerificationStep.apply(ctxStub, {
      detected: broken,
      formValues: { decision: 'regenerate' },
      iteration: 0,
      previousIterations: [],
    });
    expect(regen.passed).toBe(false);
    expect(regen.decision).toBe('regenerate');

    const accept = await skillVerificationStep.apply(ctxStub, {
      detected: broken,
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
    expect(accept.decision).toBe('accept');

    const repair = await skillVerificationStep.apply(ctxStub, {
      detected: broken,
      formValues: { decision: 'repair' },
      iteration: 0,
      previousIterations: [],
    });
    expect(repair.passed).toBe(false);
    expect(repair.decision).toBe('repair');
  });
});

describe('resolveGateCliChoice', () => {
  const enabled = ['p1', 'p2'];
  it('returns null for accept / none', () => {
    expect(
      resolveGateCliChoice({
        decision: 'accept',
        repairCli: 'p2',
        enabledIds: enabled,
      }),
    ).toBeNull();
    expect(
      resolveGateCliChoice({
        decision: 'none',
        repairCli: 'p2',
        enabledIds: enabled,
      }),
    ).toBeNull();
  });

  it('routes repair to 09_5b and regenerate to 09_5 with the chosen provider', () => {
    expect(
      resolveGateCliChoice({
        decision: 'repair',
        repairCli: 'p2',
        enabledIds: enabled,
      }),
    ).toEqual({ targetStepId: '09_5b-skill-repair', cliProviderId: 'p2' });
    expect(
      resolveGateCliChoice({
        decision: 'regenerate',
        repairCli: 'p2',
        enabledIds: enabled,
      }),
    ).toEqual({ targetStepId: '09_5-skill-generation', cliProviderId: 'p2' });
  });

  it('records the pick even when it equals the current model, so the fix runs on what was shown', () => {
    expect(
      resolveGateCliChoice({
        decision: 'repair',
        repairCli: 'p1',
        enabledIds: enabled,
      }),
    ).toEqual({ targetStepId: '09_5b-skill-repair', cliProviderId: 'p1' });
  });

  it('returns null when the pick is unknown/disabled, or absent', () => {
    expect(
      resolveGateCliChoice({
        decision: 'repair',
        repairCli: 'pX',
        enabledIds: enabled,
      }),
    ).toBeNull();
    expect(
      resolveGateCliChoice({
        decision: 'repair',
        repairCli: undefined,
        enabledIds: enabled,
      }),
    ).toBeNull();
  });
});

describe('skillVerificationStep CLI-for-the-fix field', () => {
  const broken = [makeCheck({ skillId: 'bad', passed: false, issues: ['SKILL.md empty'] })];

  it('adds a repairCli select (visibleWhen != accept) when the user has >1 enabled provider', () => {
    const detected = detectStub(
      broken,
      [
        { id: 'p1', label: 'Claude' },
        { id: 'p2', label: 'Codex' },
      ],
      'p1',
    );
    const form = skillVerificationStep.form!(ctxStub, detected)!;
    const sel = form.fields.find((f) => f.id === 'repairCli');
    expect(sel?.type).toBe('select');
    expect((sel as { visibleWhen?: unknown }).visibleWhen).toEqual({
      field: 'decision',
      notEquals: 'accept',
    });
    expect((sel as { default?: string }).default).toBe('p1');
    expect((sel as { options: { value: string }[] }).options.map((o) => o.value)).toEqual([
      'p1',
      'p2',
    ]);
  });

  it('omits the picker when the user has <=1 enabled provider', () => {
    const one = detectStub(broken, [{ id: 'p1', label: 'Claude' }], 'p1');
    expect(
      skillVerificationStep.form!(ctxStub, one)!.fields.find((f) => f.id === 'repairCli'),
    ).toBeUndefined();
    const none = detectStub(broken, [], null);
    expect(
      skillVerificationStep.form!(ctxStub, none)!.fields.find((f) => f.id === 'repairCli'),
    ).toBeUndefined();
  });
});

describe('skillVerificationStep.apply CLI write', () => {
  const USER = '00000000-0000-4000-8000-0000000000a1';
  const TASK = '00000000-0000-4000-8000-0000000000c1';
  const LATER_TASK = '00000000-0000-4000-8000-0000000000c2';
  const CURRENT = '00000000-0000-4000-8000-0000000000d1';
  const GATE_PICK = '00000000-0000-4000-8000-0000000000d2';
  const CLIS_TAB_PICK = '00000000-0000-4000-8000-0000000000d3';

  it("runs the fix on the gate's pick in this task, over the task's earlier pick, and no later", async () => {
    const fake = createFakeDb({
      tasks: schema.tasks,
      cliProviders: schema.cliProviders,
      envTemplates: schema.envTemplates,
      taskStepCliChoices: schema.taskStepCliChoices,
      userStepCliPreferences: schema.userStepCliPreferences,
      userStepCliRolePreferences: schema.userStepCliRolePreferences,
    });
    fake.insert(schema.tasks, { id: TASK, userId: USER, cliProviderId: CURRENT });
    fake.insert(schema.cliProviders, { id: GATE_PICK, userId: USER, name: 'codex', enabled: true });
    fake.insert(schema.taskStepCliChoices, {
      taskId: TASK,
      stepId: '09_5b-skill-repair',
      role: 'default',
      cliProviderId: CLIS_TAB_PICK,
      effortLevel: 'high',
    });
    const db = fake.db as unknown as StepContext['db'];
    const ctx = {
      userId: USER,
      taskId: TASK,
      db,
      logger: { info: () => {} },
    } as unknown as StepContext;
    const options = [CURRENT, GATE_PICK, CLIS_TAB_PICK].map((id) => ({ id, label: id }));
    const out = await skillVerificationStep.apply(ctx, {
      detected: detectStub(
        [makeCheck({ skillId: 'bad', passed: false, issues: ['SKILL.md empty'] })],
        options,
        CURRENT,
      ),
      formValues: { decision: 'repair', repairCli: GATE_PICK },
      iteration: 0,
      previousIterations: [],
    });
    expect(out.decision).toBe('repair');
    const providers = options.map((o) => ({ id: o.id, enabled: true }));
    const resolve = (taskId: string) =>
      resolvePreferredCli(db, USER, '09_5b-skill-repair', CURRENT, providers, 'default', taskId);
    expect(await resolve(TASK)).toEqual({ cliProviderId: GATE_PICK, effortLevel: null });
    expect(await resolve(LATER_TASK)).toEqual({ cliProviderId: CURRENT, effortLevel: null });
  });

  it('records the pick even when it equals the current model, so the fix runs on what was shown', async () => {
    const fake = createFakeDb({
      tasks: schema.tasks,
      cliProviders: schema.cliProviders,
      envTemplates: schema.envTemplates,
      taskStepCliChoices: schema.taskStepCliChoices,
    });
    fake.insert(schema.tasks, { id: TASK, userId: USER, cliProviderId: CURRENT });
    fake.insert(schema.cliProviders, {
      id: CURRENT,
      userId: USER,
      name: 'claude-code',
      enabled: true,
    });
    const ctx = {
      userId: USER,
      taskId: TASK,
      db: fake.db,
      logger: { info: () => {} },
    } as unknown as StepContext;
    await skillVerificationStep.apply(ctx, {
      detected: detectStub(
        [makeCheck({ skillId: 'bad', passed: false, issues: ['empty'] })],
        [{ id: CURRENT, label: 'Claude' }],
        CURRENT,
      ),
      formValues: { decision: 'repair', repairCli: CURRENT },
      iteration: 0,
      previousIterations: [],
    });
    expect(fake.rows(schema.taskStepCliChoices)).toEqual([
      expect.objectContaining({ stepId: '09_5b-skill-repair', cliProviderId: CURRENT }),
    ]);
  });
});

it('skill-verification refuses a stale option after the task becomes composed', async () => {
  const fake = createFakeDb(
    {
      tasks: schema.tasks,
      cliProviders: schema.cliProviders,
      envTemplates: schema.envTemplates,
      taskStepCliChoices: schema.taskStepCliChoices,
    },
    { rowLocks: true },
  );
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  fake.insert(schema.tasks, {
    id: id(1),
    userId: id(2),
    cliProviderId: id(3),
    envTemplateId: id(4),
  });
  fake.insert(schema.envTemplates, { id: id(4), declaredDeps: { lspInstallContractVersion: 2 } });
  fake.insert(schema.cliProviders, {
    id: id(3),
    userId: id(2),
    name: 'claude-code',
    enabled: true,
  });
  fake.insert(schema.cliProviders, { id: id(5), userId: id(2), name: 'codex', enabled: true });
  const reads: boolean[] = [];
  fake.hooks.beforeRead = (table) => {
    if (table === schema.envTemplates) reads.push(fake.rowLocked(schema.tasks, id(1)));
  };
  const ctx = {
    userId: id(2),
    taskId: id(1),
    db: fake.db,
    logger: { info: () => {} },
  } as unknown as StepContext;
  await expect(
    skillVerificationStep.apply(ctx, {
      detected: detectStub(
        [makeCheck({ skillId: 'bad', passed: false, issues: ['empty'] })],
        [{ id: id(5), label: 'Codex' }],
        id(3),
      ),
      formValues: { decision: 'repair', repairCli: id(5) },
      iteration: 0,
      previousIterations: [],
    }),
  ).rejects.toMatchObject({ code: 'composed_lsp_provider_locked' });
  expect(reads).toEqual([true]);
  expect(fake.rows(schema.taskStepCliChoices)).toEqual([]);
});

it('re-parks verification when a once-offered provider is persistently disabled', async () => {
  const TASK = '00000000-0000-4000-8000-000000000001';
  const USER = '00000000-0000-4000-8000-000000000002';
  const OFF = '00000000-0000-4000-8000-000000000003';
  const fake = createFakeDb({
    tasks: schema.tasks,
    cliProviders: schema.cliProviders,
    envTemplates: schema.envTemplates,
    taskStepCliChoices: schema.taskStepCliChoices,
  });
  fake.insert(schema.tasks, { id: TASK, userId: USER });
  fake.insert(schema.cliProviders, { id: OFF, userId: USER, name: 'codex', enabled: false });
  const ctx = {
    db: fake.db,
    userId: USER,
    taskId: TASK,
    logger: { info: () => {} },
  } as unknown as StepContext;
  await expect(
    skillVerificationStep.apply(ctx, {
      detected: detectStub(
        [makeCheck({ skillId: 'bad', passed: false, issues: ['empty'] })],
        [{ id: OFF, label: 'Codex' }],
        OFF,
      ),
      formValues: { decision: 'repair', repairCli: OFF },
      iteration: 0,
      previousIterations: [],
    }),
  ).rejects.toMatchObject({ name: 'ReopenStepFormError', notice: true });
  expect(fake.rows(schema.taskStepCliChoices)).toEqual([]);
});

it('refuses a stale Muse Code repair choice before writing it when the gate closes', async () => {
  const userId = '00000000-0000-4000-8000-0000000000a1';
  const taskId = '00000000-0000-4000-8000-0000000000c1';
  const id = '00000000-0000-4000-8000-0000000000d1';
  const fake = createFakeDb({
    tasks: schema.tasks,
    cliProviders: schema.cliProviders,
    taskStepCliChoices: schema.taskStepCliChoices,
  });
  fake.insert(schema.tasks, { id: taskId, userId });
  fake.insert(schema.cliProviders, { id, userId, name: 'muse-code', enabled: true });
  const read = vi
    .spyOn(configService, 'getFresh')
    .mockImplementation(async (key) => (key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : '[]'));
  try {
    await expect(
      skillVerificationStep.apply(
        { db: fake.db, taskId, userId, logger: { info: () => {} } } as unknown as StepContext,
        {
          detected: detectStub(
            [makeCheck({ passed: false, issues: ['SKILL.md empty'] })],
            [{ id, label: 'Muse Code' }],
          ),
          formValues: { decision: 'repair', repairCli: id },
          iteration: 0,
          previousIterations: [],
        },
      ),
    ).rejects.toThrow('Muse Code');
    expect(fake.rows(schema.taskStepCliChoices)).toEqual([]);
  } finally {
    read.mockRestore();
  }
});

it('filters Muse Code repair options by the authenticated owner cohort', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'muse-skill-options-'));
  const userId = '00000000-0000-4000-8000-0000000000a1';
  const taskId = '00000000-0000-4000-8000-0000000000c1';
  const id = '00000000-0000-4000-8000-0000000000d1';
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    cliProviders: schema.cliProviders,
  });
  fake.insert(schema.tasks, { id: taskId, userId });
  fake.insert(schema.cliProviders, {
    id,
    userId,
    name: 'muse-code',
    enabled: true,
    label: 'Muse Code',
  });
  const read = vi
    .spyOn(configService, 'getFresh')
    .mockImplementation(async (key) => (key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : '[]'));
  const ctx = {
    db: fake.db,
    taskId,
    userId,
    repoPath: repo,
    logger: { info: () => {} },
  } as unknown as StepContext;
  try {
    expect((await skillVerificationStep.detect!(ctx)).cliOptions).toEqual([]);
    read.mockImplementation(async (key) =>
      key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : JSON.stringify([userId]),
    );
    expect((await skillVerificationStep.detect!(ctx)).cliOptions).toEqual([
      { id, label: 'Muse Code' },
    ]);
  } finally {
    read.mockRestore();
    await rm(repo, { recursive: true, force: true });
  }
});
