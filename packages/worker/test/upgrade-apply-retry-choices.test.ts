import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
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
import type {
  UpgradePlanEntry,
  UpgradePlanOutput,
} from '../src/step-engine/steps/onboarding-upgrade/01-upgrade-plan.js';
import {
  upgradeApplyStep,
  type UpgradeApplyOutput,
} from '../src/step-engine/steps/onboarding-upgrade/02-upgrade-apply.js';
import { upgradeCommitStep } from '../src/step-engine/steps/onboarding-upgrade/03-upgrade-commit.js';
import {
  buildClaudeSettingsJson,
  buildRtkAwarenessBlock,
} from '../src/step-engine/steps/onboarding/_rtk-templates.js';
import { REFERENCE_CONTEXT } from '../src/step-engine/template-manifest.js';
import { gitTemplate } from './support/git-template.js';
import { RECORD_WRITE_TABLES } from './support/upgrade-apply-record.js';

/** A Retry of step 02 starts with what the earlier attempt applied selected, and unselecting an
 *  applied entry restores it (T900, owner decision 99). */

const run = promisify(execFile);

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const ONBOARDING = '00000000-0000-4000-8000-0000000000c2';

const GONE = '.claude/agents/gone.md';
const RULES = 'AGENTS.md';
const SETTINGS = '.claude/settings.json';
const KEPT = '.claude/agents/keep-me.md';
const BACK = '.claude/agents/back.md';
const EDITED = '.claude/agents/edited.md';
const CLEAN = '.claude/agents/clean.md';
const NEW_FILE = '.claude/agents/new.md';
const ARTIFACT_CLAIMS = '.haive-data/state/artifacts';

const OLD = 'OLD RENDER\n';
const MINE = 'MY OWN EDIT\n';
const NEW = 'NEW RENDER\n';
const OLD_REGION = `${CLI_RULES_START}\nOLD RULES\n${CLI_RULES_END}`;
const NEW_REGION = `${CLI_RULES_START}\nNEW RULES\n${CLI_RULES_END}`;
const AGENTS_TEXT = `# Notes\n\n${OLD_REGION}\n\n## Mine\n`;
const HOOK_TEMPLATE = buildClaudeSettingsJson();
const HOOK_AND_MINE = `${JSON.stringify(
  { ...(JSON.parse(HOOK_TEMPLATE) as object), theme: 'mine' },
  null,
  2,
)}\n`;
const NOTES_NO_BLOCK = '# Notes\n\nMine\n';
const hashOf = (text: string) => sha256Hex(normalizeContent(text));
const e = (path: string) => `e:${path}`;

type World = 'full' | 'rtkRestore' | 'rtkRules' | 'claim';

const seeds: Record<World, ReturnType<typeof gitTemplate<void>>> = {
  full: seed({
    [GONE]: OLD,
    [RULES]: AGENTS_TEXT,
    [SETTINGS]: HOOK_AND_MINE,
    [KEPT]: OLD,
    [EDITED]: OLD,
    [CLEAN]: OLD,
  }),
  rtkRestore: seed({ [RULES]: NOTES_NO_BLOCK }),
  rtkRules: seed({ [RULES]: `# Notes\n\n${OLD_REGION}\n` }),
  claim: seed({ [GONE]: OLD }),
};

function seed(files: Record<string, string>) {
  return gitTemplate(async (dir) => {
    const git = (...args: string[]) => run('git', ['-C', dir, ...args]);
    await git('init', '-q');
    await git('config', 'user.email', 't@example.com');
    await git('config', 'user.name', 'T');
    await git('config', 'gc.auto', '0');
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    await git('add', '-A');
    await git('commit', '-qm', 'seed');
  });
}

type Failure = 'inside-tx' | 'after-tx' | 'none';
type Values = Record<string, unknown>;

async function setup(world: World = 'full') {
  const { dir: root } = await seeds[world].copy();
  const git = async (...args: string[]) => (await run('git', ['-C', root, ...args])).stdout;
  // The person's uncommitted edits.
  if (world === 'full') {
    await writeFile(join(root, KEPT), MINE);
    await writeFile(join(root, EDITED), MINE);
  }
  const rtk = world === 'rtkRestore' || world === 'rtkRules';
  const fake = createFakeDb({
    onboardingArtifacts: schema.onboardingArtifacts,
    repositories: schema.repositories,
    customBundles: schema.customBundles,
    customBundleItems: schema.customBundleItems,
    cliProviders: schema.cliProviders,
    users: schema.users,
    taskSteps: schema.taskSteps,
    ...RECORD_WRITE_TABLES,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'acme',
    source: 'blank',
    status: 'ready',
    rtkEnabled: rtk,
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding_upgrade',
    title: 'upgrade',
    status: 'running',
  });

  const live = (diskPath: string, content: string, templateId: string, templateKind: string) =>
    fake.insert(schema.onboardingArtifacts, {
      userId: USER,
      repositoryId: REPO,
      taskId: ONBOARDING,
      diskPath,
      templateId,
      templateKind,
      templateSchemaVersion: 1,
      templateContentHash: hashOf(content),
      writtenHash: hashOf(content),
      writtenContent: content,
      lastObservedDiskHash: hashOf(content),
      userModified: false,
      formValuesSnapshot: { from: 'onboarding' },
      sourceStepId: '12-post-onboarding',
      source: 'onboarding',
      supersededAt: null,
    }).id as string;

  const originals = new Map<string, string>();
  const entry = (
    diskPath: string,
    bucket: UpgradePlanEntry['bucket'],
    opts: {
      /** What the row records; null for no row. */
      baseline: string | null;
      current: string | null;
      next: string | null;
      templateId?: string;
      templateKind?: string;
    },
  ): UpgradePlanEntry => {
    const templateKind = opts.templateKind ?? 'agent';
    const templateId = opts.templateId ?? `agent.${diskPath}`;
    let rowId: string | null = null;
    if (opts.baseline !== null) {
      rowId = live(diskPath, opts.baseline, templateId, templateKind);
      originals.set(diskPath, rowId);
    }
    return {
      entryId: e(diskPath),
      diskPath,
      bucket,
      templateId,
      templateKind,
      liveArtifactId: rowId,
      currentContent: opts.current,
      newContent: opts.next,
      baselineContent: opts.baseline,
      currentHash: opts.current === null ? null : hashOf(opts.current),
      baselineWrittenHash: opts.baseline === null ? null : hashOf(opts.baseline),
      newContentHash: opts.next === null ? null : hashOf(opts.next),
      baselineTemplateContentHash: opts.baseline === null ? null : hashOf(opts.baseline),
      currentTemplateContentHash: opts.next === null ? null : hashOf(opts.next),
      templateSchemaVersion: 2,
      delta: null,
    };
  };

  const entries: UpgradePlanEntry[] =
    world === 'full'
      ? [
          entry(GONE, 'obsolete', { baseline: OLD, current: OLD, next: null }),
          entry(RULES, 'obsolete', {
            baseline: OLD_REGION,
            current: OLD_REGION,
            next: null,
            templateId: 'cli-rules',
            templateKind: CLI_RULES_TEMPLATE_KIND,
          }),
          entry(SETTINGS, 'obsolete', {
            baseline: HOOK_TEMPLATE,
            current: HOOK_AND_MINE,
            next: null,
            templateId: 'rtk.claude-settings',
            templateKind: 'rtk-config',
          }),
          entry(KEPT, 'obsolete', { baseline: OLD, current: MINE, next: null }),
          entry(BACK, 'user_deleted', { baseline: OLD, current: null, next: NEW }),
          entry(EDITED, 'conflict', { baseline: OLD, current: MINE, next: NEW }),
          entry(CLEAN, 'clean_update', { baseline: OLD, current: OLD, next: NEW }),
          entry(NEW_FILE, 'new_artifact', { baseline: null, current: null, next: NEW }),
        ]
      : world === 'claim'
        ? [entry(GONE, 'obsolete', { baseline: OLD, current: OLD, next: null })]
        : world === 'rtkRules'
          ? [
              entry(RULES, 'clean_update', {
                baseline: OLD_REGION,
                current: OLD_REGION,
                next: NEW_REGION,
                templateId: 'cli-rules',
                templateKind: CLI_RULES_TEMPLATE_KIND,
              }),
              entry(NEW_FILE, 'new_artifact', { baseline: null, current: null, next: NEW }),
            ]
          : [];

  const plan = {
    repositoryId: REPO,
    ranBackfill: false,
    entries,
    counts: {},
    installedTemplateSetHash: null,
    currentTemplateSetHash: 'set',
    renderCtxSnapshot: { ...REFERENCE_CONTEXT, rtkEnabled: rtk } as unknown as Record<
      string,
      unknown
    >,
    ...(rtk ? { rtkFollowsLive: true, rtkBlockRestorable: [RULES] } : {}),
    backfilledRows: 0,
  } as unknown as UpgradePlanOutput;

  const planRow = fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: '01-upgrade-plan',
    round: 0,
    output: plan,
  });
  const applyRow = fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: '02-upgrade-apply',
    round: 0,
    output: null,
  });

  const noop = () => undefined;
  const death = { armed: false };
  const logger = {
    info: (...args: unknown[]) => {
      if (death.armed && args.includes('upgrade-apply complete')) {
        death.armed = false;
        throw new Error('died after the record write');
      }
    },
    warn: noop,
    error: noop,
    debug: noop,
  };
  const ctx = {
    db: fake.db,
    repoPath: root,
    taskId: TASK,
    taskStepId: applyRow.id,
    userId: USER,
    throwIfCancelled: noop,
    logger,
  } as unknown as StepContext;

  const paths = [GONE, RULES, SETTINGS, KEPT, BACK, EDITED, CLEAN, NEW_FILE];
  const read = (rel: string): Promise<string | null> =>
    readFile(join(root, rel), 'utf8').catch(() => null);
  const readSync = (rel: string): string | null => {
    try {
      return readFileSync(join(root, rel), 'utf8');
    } catch {
      return null;
    }
  };
  const snapshot = async () => {
    const out: Record<string, string | null> = {};
    for (const rel of paths) out[rel] = await read(rel);
    return out;
  };
  const head = (rel: string): Promise<string | null> =>
    git('show', `HEAD:${rel}`).catch(() => null);
  const rowsAt = (rel: string) =>
    fake.rows(schema.onboardingArtifacts).filter((r) => r.diskPath === rel);
  const liveAt = (rel: string) => rowsAt(rel).filter((r) => r.supersededAt === null);
  const rowCopy = (rel: string) => {
    const { updatedAt: _updatedAt, ...row } = structuredClone(liveAt(rel)[0] ?? {}) as Values;
    return row;
  };

  /** A Retry nulls detect, form and output; detect runs again, then the form. */
  const openForm = async () => {
    fake.patch(schema.taskSteps, applyRow.id as string, { output: null });
    const detected = (await upgradeApplyStep.detect!(ctx)) as UpgradePlanOutput;
    const schemaOfForm = await upgradeApplyStep.form!(ctx, detected);
    const defaults: Values = {};
    const conflictIds = new Map<string, string>();
    for (const field of (schemaOfForm?.fields ?? []) as unknown as Values[]) {
      const id = field.id as string;
      if (field.type === 'multi-select') defaults[id] = [...((field.defaults as string[]) ?? [])];
      else if (field.type === 'radio' || field.type === 'checkbox') defaults[id] = field.default;
      const label = String(field.label);
      if (label.startsWith('Conflict: ')) conflictIds.set(label.slice('Conflict: '.length), id);
    }
    return { detected, defaults, conflictIds };
  };
  const submit = async (detected: UpgradePlanOutput, formValues: Values) => {
    const out = await upgradeApplyStep.apply(ctx, {
      detected,
      formValues,
      iteration: 0,
      previousIterations: [],
    });
    fake.patch(schema.taskSteps, applyRow.id as string, { output: out });
    return out;
  };

  /** Step 01 planned again: the next Retry reads these entries. */
  const replan = (change: (entry: UpgradePlanEntry) => UpgradePlanEntry) =>
    fake.patch(schema.taskSteps, planRow.id as string, {
      output: { ...plan, entries: plan.entries.map(change) },
    });

  /** One attempt that dies where `failure` says. */
  const attempt = async (detected: UpgradePlanOutput, values: Values, failure: Failure) => {
    if (failure === 'none') {
      const out = await submit(detected, values);
      expect(out.recordWrite, out.warnings.join('\n')).toBe('written');
      return;
    }
    if (failure === 'inside-tx') {
      // The first commit after a file changed is the apply's own transaction.
      const before = paths.map(readSync);
      let failed = false;
      fake.hooks.beforeCommit = () => {
        if (!failed && paths.some((rel, i) => readSync(rel) !== before[i])) {
          failed = true;
          throw new Error('commit refused');
        }
      };
      await expect(submit(detected, values)).rejects.toThrow('commit refused');
      fake.hooks.beforeCommit = null;
      return;
    }
    fake.hooks.beforeLock = (key: string) => {
      if (key.includes('project-state')) throw new Error('database refused');
    };
    await expect(submit(detected, values)).rejects.toThrow('database refused');
    fake.hooks.beforeLock = null;
  };

  /** Attempt 0: everything ticked. */
  const tickEverything = async (conflict: 'apply_theirs' | 'keep_ours') => {
    const form = await openForm();
    const values: Values = {
      selectedUpdates: [e(CLEAN)],
      selectedNew: [e(NEW_FILE)],
      selectedReinstate: [e(BACK)],
      selectedObsoleteRemovals: [e(GONE), e(RULES)],
      selectedObsoleteUntracks: [e(KEPT)],
      selectedRtkHookStrips: [e(SETTINGS)],
    };
    values[form.conflictIds.get(EDITED)!] = conflict;
    return { detected: form.detected, values };
  };

  const commit = async () => {
    const out = await upgradeCommitStep.apply(ctx, {
      detected: { hasGit: true },
      formValues: { commit: true, commitMessage: 'upgrade' },
    } as never);
    return out;
  };

  return {
    root,
    git,
    fake,
    ctx,
    death,
    plan,
    planRowId: planRow.id as string,
    originals,
    read,
    snapshot,
    head,
    rowsAt,
    liveAt,
    rowCopy,
    openForm,
    replan,
    submit,
    attempt,
    tickEverything,
    commit,
  };
}

const FAILURES: [string, Failure][] = [
  ['failed inside its transaction', 'inside-tx'],
  ['failed after its transaction', 'after-tx'],
  ['finished', 'none'],
];

const sorted = (v: unknown) => [...((v as string[] | undefined) ?? [])].sort();

/** The entry unselected, everything else as the form offers it. */
function without(values: Values, conflictIds: Map<string, string>, rel: string): Values {
  const out: Values = {};
  for (const [id, v] of Object.entries(values)) {
    out[id] = Array.isArray(v) ? v.filter((x) => x !== e(rel)) : v;
  }
  const conflict = conflictIds.get(rel);
  if (conflict) out[conflict] = 'skip';
  return out;
}

function expectNotListed(
  out: UpgradeApplyOutput,
  s: Awaited<ReturnType<typeof setup>>,
  rel: string,
) {
  for (const list of ['writtenPaths', 'deletedPaths', 'removedPaths'] as const) {
    expect.soft(out[list] ?? [], `${list} names ${rel}`).not.toContain(rel);
  }
  expect
    .soft(
      (out.createdPaths ?? []).map((c) => c.diskPath),
      `createdPaths names ${rel}`,
    )
    .not.toContain(rel);
  const ids = new Set(s.rowsAt(rel).map((r) => r.id as string));
  for (const list of ['retiredRowIds', 'untrackedRowIds'] as const) {
    expect
      .soft(
        (out[list] ?? []).filter((id) => ids.has(id)),
        `${list} holds rows of ${rel}`,
      )
      .toEqual([]);
  }
}

/** The other entries of attempt 0, still applied on disk, in the rows and in HEAD. */
async function expectStillApplied(
  s: Awaited<ReturnType<typeof setup>>,
  applied: Record<string, string | null>,
  opts: { skip: string; conflict: 'apply_theirs' | 'keep_ours'; failure: Failure },
) {
  const others = [GONE, RULES, SETTINGS, KEPT, BACK, EDITED, CLEAN, NEW_FILE].filter(
    (rel) =>
      rel !== opts.skip &&
      // Neither writes a file, so a transaction that failed applied nothing there.
      !(
        opts.failure === 'inside-tx' &&
        (rel === KEPT || (rel === EDITED && opts.conflict === 'keep_ours'))
      ),
  );
  for (const rel of others) {
    expect.soft(await s.read(rel), `disk of ${rel}`).toBe(applied[rel]);
    if (rel === KEPT) {
      expect.soft(s.liveAt(rel), `${rel} stays untracked`).toEqual([]);
      expect.soft(await s.head(rel), `HEAD of ${rel}`).toBe(OLD);
    } else if (rel === EDITED && opts.conflict === 'keep_ours') {
      expect.soft(await s.head(rel), `HEAD of ${rel}`).toBe(OLD);
    } else {
      expect.soft(await s.head(rel), `HEAD of ${rel}`).toBe(applied[rel]);
    }
  }
}

describe('a Retry of upgrade step 02', () => {
  describe('1. opens the form on what the earlier attempt applied', () => {
    it.each(
      FAILURES.flatMap(([label, failure]) =>
        (['apply_theirs', 'keep_ours'] as const).map((c) => [label, c, failure] as const),
      ),
    )('after an attempt that %s, conflict %s', async (_label, conflict, failure) => {
      const s = await setup();
      const first = await s.tickEverything(conflict);
      await s.attempt(first.detected, first.values, failure);
      const { defaults, conflictIds } = await s.openForm();

      expect.soft(sorted(defaults.selectedUpdates)).toEqual([e(CLEAN)]);
      expect.soft(sorted(defaults.selectedNew)).toEqual([e(NEW_FILE)]);
      expect.soft(sorted(defaults.selectedReinstate)).toEqual([e(BACK)]);
      expect.soft(sorted(defaults.selectedObsoleteRemovals)).toEqual(sorted([e(GONE), e(RULES)]));
      expect.soft(sorted(defaults.selectedRtkHookStrips)).toEqual([e(SETTINGS)]);
      // An untrack and a Keep write no file: a failed transaction applied neither.
      if (failure !== 'inside-tx') {
        expect.soft(sorted(defaults.selectedObsoleteUntracks)).toEqual([e(KEPT)]);
      }
      if (failure !== 'inside-tx' || conflict === 'apply_theirs') {
        expect.soft(defaults[conflictIds.get(EDITED)!]).toBe(conflict);
      }
    });
  });

  describe('2. restores an entry the Retry unselects', () => {
    const cases = [
      ['the removed file', GONE, 'apply_theirs'],
      ['the removed rules region', RULES, 'apply_theirs'],
      ['the stripped RTK hook', SETTINGS, 'apply_theirs'],
      ['the untracked file', KEPT, 'apply_theirs'],
      ['the reinstated file', BACK, 'apply_theirs'],
      ['the clean update', CLEAN, 'apply_theirs'],
      ['the new file', NEW_FILE, 'apply_theirs'],
      ['the overwritten conflict', EDITED, 'apply_theirs'],
      ['the kept conflict', EDITED, 'keep_ours'],
    ] as const;

    describe.each(FAILURES)('after an attempt that %s', (_label, failure) => {
      it.each(cases)('%s', async (_name, rel, conflict) => {
        const s = await setup();
        const before = await s.snapshot();
        const originalRow = s.rowCopy(rel);
        const seedHead = await s.head(rel);
        const first = await s.tickEverything(conflict);
        await s.attempt(first.detected, first.values, failure);
        const applied = await s.snapshot();

        const form = await s.openForm();
        const out = await s.submit(form.detected, without(form.defaults, form.conflictIds, rel));
        await s.commit();

        expect.soft(await s.read(rel), `disk of ${rel}`).toBe(before[rel]);
        const live = s.liveAt(rel);
        if (rel === NEW_FILE) {
          expect.soft(live, 'no row for the new file').toEqual([]);
        } else {
          expect.soft(live.map((r) => r.id)).toEqual([s.originals.get(rel)]);
          expect.soft(s.rowCopy(rel)).toEqual(originalRow);
        }
        expectNotListed(out, s, rel);
        expect.soft(await s.head(rel), `HEAD of ${rel}`).toBe(seedHead);
        await expectStillApplied(s, applied, { skip: rel, conflict, failure });
      });
    });
  });

  it('3. puts a removed rules region back when a Retry unticks it, and commits no removal', async () => {
    const s = await setup();
    const rowBefore = s.rowCopy(RULES);
    const first = await s.openForm();
    await s.attempt(
      first.detected,
      { ...first.defaults, selectedObsoleteRemovals: [e(RULES)] },
      'inside-tx',
    );
    expect(await s.read(RULES)).not.toContain('OLD RULES');

    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, RULES));
    await s.commit();

    expect.soft(await s.read(RULES)).toBe(AGENTS_TEXT);
    expect.soft(await s.head(RULES)).toBe(AGENTS_TEXT);
    expect.soft(s.rowCopy(RULES)).toEqual(rowBefore);
    expect.soft(await s.git('status', '--porcelain', '--', RULES)).toBe('');
  });

  describe('4. keeps everything applied and listed when the defaults are submitted untouched', () => {
    it.each(FAILURES)('after an attempt that %s', async (_label, failure) => {
      const s = await setup();
      const before = await s.snapshot();
      const first = await s.tickEverything('apply_theirs');
      await s.attempt(first.detected, first.values, failure);
      const applied = await s.snapshot();

      const form = await s.openForm();
      const out = await s.submit(form.detected, form.defaults);
      await s.commit();

      await expectStillApplied(s, applied, { skip: '', conflict: 'apply_theirs', failure });
      // For commit.
      expect
        .soft(out.writtenPaths ?? [])
        .toEqual(expect.arrayContaining([CLEAN, NEW_FILE, BACK, EDITED, SETTINGS, RULES]));
      expect.soft(out.deletedPaths ?? []).toContain(GONE);
      // For rollback: what was created, removed, untracked, and what stood before each write.
      expect
        .soft((out.createdPaths ?? []).map((c) => c.diskPath))
        .toEqual(expect.arrayContaining([NEW_FILE, BACK]));
      expect.soft(out.removedPaths ?? []).toEqual(expect.arrayContaining([GONE, RULES]));
      if (failure !== 'inside-tx') {
        expect.soft(out.untrackedRowIds ?? []).toContain(s.originals.get(KEPT));
      }
      for (const rel of [CLEAN, EDITED, SETTINGS, GONE, RULES]) {
        const newest = s
          .rowsAt(rel)
          .map((row, i) => ({ row, i }))
          .filter(({ row }) => (out.retiredRowIds ?? []).includes(row.id as string))
          .sort(
            (a, b) =>
              (b.row.supersededAt as Date).getTime() - (a.row.supersededAt as Date).getTime() ||
              b.i - a.i,
          )[0]?.row;
        const stood = rel === RULES ? OLD_REGION : before[rel]!;
        expect
          .soft(normalizeContent(String(newest?.writtenContent)), `rollback baseline of ${rel}`)
          .toBe(normalizeContent(stood));
      }
    });
  });

  it('5. ticks an applied RTK block restore, and unticking it gives the exact bytes back', async () => {
    const s = await setup('rtkRestore');
    const first = await s.openForm();
    expect(first.defaults.restoreRtkBlock).toBe(false);
    await s.attempt(first.detected, { restoreRtkBlock: true }, 'after-tx');
    expect(await s.read(RULES)).not.toBe(NOTES_NO_BLOCK);

    const form = await s.openForm();
    expect.soft(form.defaults.restoreRtkBlock).toBe(true);
    const out = await s.submit(form.detected, { ...form.defaults, restoreRtkBlock: false });
    await s.commit();

    expect.soft(await s.read(RULES)).toBe(NOTES_NO_BLOCK);
    expect.soft(await s.head(RULES)).toBe(NOTES_NO_BLOCK);
    expect.soft(out.writtenPaths ?? []).not.toContain(RULES);
    expect.soft(out.rtkBlockRestores ?? []).toEqual([]);
  });

  describe('6. lists a claim file removed by an attempt that died after its record write', () => {
    it.each([
      ['with the defaults', false],
      ['with the removal ticked by hand', true],
    ])('%s', async (_label, byHand) => {
      const s = await setup('claim');
      const nothing = await s.openForm();
      await s.submit(nothing.detected, nothing.defaults);
      await s.commit();
      const claims = async () =>
        (await s.git('ls-tree', '-r', '--name-only', 'HEAD', '--', ARTIFACT_CLAIMS))
          .split('\n')
          .filter(Boolean);
      const committed = await claims();
      expect(committed).toHaveLength(1);

      const ticked = await s.openForm();
      // The record write lands, then the attempt dies.
      s.death.armed = true;
      await expect(
        s.submit(ticked.detected, { ...ticked.defaults, selectedObsoleteRemovals: [e(GONE)] }),
      ).rejects.toThrow('died after');
      expect(await readdir(join(s.root, ARTIFACT_CLAIMS)).catch(() => [])).toEqual([]);

      const form = await s.openForm();
      const values = byHand
        ? { ...form.defaults, selectedObsoleteRemovals: [e(GONE)] }
        : form.defaults;
      const out = await s.submit(form.detected, values);
      await s.commit();

      expect.soft(out.deletedPaths ?? []).toContain(committed[0]);
      expect.soft(await claims()).toEqual([]);
      expect.soft(await s.git('status', '--porcelain', '--', ARTIFACT_CLAIMS)).toBe('');
    });
  });

  it('6b. lists the claim file when the attempt was killed before recording its removal', async () => {
    const s = await setup('claim');
    const nothing = await s.openForm();
    await s.submit(nothing.detected, nothing.defaults);
    await s.commit();
    const claims = async () =>
      (await s.git('ls-tree', '-r', '--name-only', 'HEAD', '--', ARTIFACT_CLAIMS))
        .split('\n')
        .filter(Boolean);
    const [claim] = await claims();
    const ticked = await s.openForm();
    s.death.armed = true;
    await expect(
      s.submit(ticked.detected, { ...ticked.defaults, selectedObsoleteRemovals: [e(GONE)] }),
    ).rejects.toThrow('died after');
    // A worker killed between the removal and its record leaves no record of the path.
    for (const event of s.fake.rows(schema.taskEvents)) {
      if ((event.payload as { path?: string } | null)?.path !== claim) continue;
      await s.fake.db.delete(schema.taskEvents).where(eq(schema.taskEvents.id, event.id as string));
    }

    const form = await s.openForm();
    await s.submit(form.detected, form.defaults);
    await s.commit();

    expect.soft(await claims()).toEqual([]);
    expect.soft(await s.git('status', '--porcelain', '--', ARTIFACT_CLAIMS)).toBe('');
  });

  it.each([
    ['apply_theirs', 'keep_ours'],
    ['keep_ours', 'apply_theirs'],
  ])('7. a Skip after %s and then %s puts the row and file back', async (one, two) => {
    const s = await setup();
    const rowBefore = s.rowCopy(EDITED);
    const first = await s.tickEverything(one as 'apply_theirs' | 'keep_ours');
    await s.attempt(first.detected, first.values, 'none');
    const second = await s.openForm();
    await s.submit(second.detected, {
      ...second.defaults,
      [second.conflictIds.get(EDITED)!]: two,
    });
    expect(await s.read(EDITED)).toBe(two === 'keep_ours' ? MINE : NEW);

    const third = await s.openForm();
    expect.soft(third.defaults[third.conflictIds.get(EDITED)!]).toBe(two);
    const out = await s.submit(third.detected, without(third.defaults, third.conflictIds, EDITED));
    await s.commit();

    expect.soft(await s.read(EDITED)).toBe(MINE);
    expect.soft(await s.head(EDITED)).toBe(OLD);
    expect.soft(s.liveAt(EDITED).map((r) => r.id)).toEqual([s.originals.get(EDITED)]);
    expect.soft(s.rowCopy(EDITED)).toEqual(rowBefore);
    expectNotListed(out, s, EDITED);
  });

  it('8. keeps a save made since the attempt in a file the Retry unticks, and says so', async () => {
    const s = await setup();
    const rowBefore = s.rowCopy(CLEAN);
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    await writeFile(join(s.root, CLEAN), 'SAVED SINCE\n');

    const form = await s.openForm();
    const out = await s.submit(form.detected, without(form.defaults, form.conflictIds, CLEAN));
    await s.commit();

    expect.soft(await s.read(CLEAN)).toBe('SAVED SINCE\n');
    expect.soft(await s.head(CLEAN)).toBe(OLD);
    expect.soft(out.warnings.join('\n')).toContain(CLEAN);
    expect.soft(s.rowCopy(CLEAN)).toEqual(rowBefore);
    expectNotListed(out, s, CLEAN);
  });

  it('9. leaves a removal the person makes after an untick to them', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    const second = await s.openForm();
    await s.submit(second.detected, without(second.defaults, second.conflictIds, GONE));
    await rm(join(s.root, GONE));
    const third = await s.openForm();
    expect.soft(third.defaults.selectedObsoleteRemovals).not.toContain(e(GONE));
    await s.submit(third.detected, third.defaults);
    await s.commit();

    expect(await s.head(GONE)).toBe(OLD);
  });

  it('10. does not preselect a removal that failed', async () => {
    const s = await setup();
    const first = await s.openForm();
    const dir = dirname(join(s.root, GONE));
    await chmod(dir, 0o555);
    try {
      // Nothing else writes into that directory, so only the removal fails.
      const out = await s.submit(first.detected, {
        ...first.defaults,
        selectedUpdates: [],
        selectedNew: [],
        selectedObsoleteRemovals: [e(GONE)],
      });
      expect(out.warnings.join('\n')).toContain(`failed to delete ${GONE}`);
    } finally {
      await chmod(dir, 0o755);
    }
    expect(await s.read(GONE)).toBe(OLD);

    const { defaults } = await s.openForm();

    expect(defaults.selectedObsoleteRemovals).not.toContain(e(GONE));
  });

  /** The entry as a re-plan sees it once `current` stands there and the template renders `next`. */
  const replanned =
    (rel: string, current: string, next: string | null = NEW) =>
    (entry: UpgradePlanEntry): UpgradePlanEntry =>
      entry.diskPath === rel
        ? {
            ...entry,
            currentContent: current,
            currentHash: hashOf(current),
            newContent: next,
            newContentHash: next === null ? null : hashOf(next),
          }
        : entry;
  const NEWER = 'NEWER RENDER\n';

  it('11. leaves a stripped hook out when a re-plan no longer offers the strip', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    const stripped = (await s.read(SETTINGS))!;
    expect(stripped).not.toContain('rtk');
    s.replan(replanned(SETTINGS, stripped, null));

    const form = await s.openForm();
    expect(form.defaults.selectedRtkHookStrips ?? []).toEqual([]);
    await s.submit(form.detected, form.defaults);
    await s.commit();

    expect(await s.read(SETTINGS)).toBe(stripped);
    expect(await s.head(SETTINGS)).toBe(stripped);
  });

  it.each([
    ['unticked straight after the re-plan', false],
    ['applied again after the re-plan, then unticked', true],
  ])('12. puts back a clean update %s', async (_label, again) => {
    const s = await setup();
    const rowBefore = s.rowCopy(CLEAN);
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    s.replan(replanned(CLEAN, NEW, NEWER));
    if (again) {
      const second = await s.openForm();
      await s.submit(second.detected, second.defaults);
      expect(await s.read(CLEAN)).toBe(NEWER);
    }

    const form = await s.openForm();
    const out = await s.submit(form.detected, without(form.defaults, form.conflictIds, CLEAN));
    await s.commit();

    expect.soft(out.warnings.join('\n')).not.toContain(CLEAN);
    expect.soft(await s.read(CLEAN)).toBe(OLD);
    expect.soft(await s.head(CLEAN)).toBe(OLD);
    expect.soft(s.rowCopy(CLEAN)).toEqual(rowBefore);
  });

  it('12b. keeps the edits of a conflict overwritten twice across a template change', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    s.replan(replanned(EDITED, NEW, NEWER));
    const second = await s.openForm();
    await s.submit(second.detected, second.defaults);
    expect(await s.read(EDITED)).toBe(NEWER);

    const form = await s.openForm();
    await s.submit(form.detected, {
      ...form.defaults,
      [form.conflictIds.get(EDITED)!]: 'keep_ours',
    });

    expect(await s.read(EDITED)).toBe(MINE);
  });

  it('13. keeps the only copy of overwritten edits when a save since blocks the restore', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    await writeFile(join(s.root, EDITED), 'SAVED SINCE\n');

    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, EDITED));

    expect(await s.read(EDITED)).toBe('SAVED SINCE\n');
    expect(s.rowsAt(EDITED).map((r) => r.writtenContent)).toContain(MINE);
  });

  it('14. takes a restored RTK block out again after a later attempt wrote the rules', async () => {
    const s = await setup('rtkRules');
    const first = await s.openForm();
    await s.submit(first.detected, { selectedUpdates: [], restoreRtkBlock: true });
    const second = await s.openForm();
    await s.submit(second.detected, { ...second.defaults, selectedUpdates: [e(RULES)] });
    const withBlock = (await s.read(RULES))!;
    expect(withBlock).toContain('NEW RULES');
    expect(withBlock).toContain(buildRtkAwarenessBlock().trim());

    const form = await s.openForm();
    const out = await s.submit(form.detected, { ...form.defaults, restoreRtkBlock: false });

    expect.soft(out.warnings.join('\n')).not.toContain('RTK block');
    expect.soft(await s.read(RULES)).not.toContain(buildRtkAwarenessBlock().trim());
    expect.soft(await s.read(RULES)).toContain('NEW RULES');
  });

  it('15. keeps the choices when a re-plan renumbers the entries', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'inside-tx');
    s.replan((entry) => ({ ...entry, entryId: `x:${entry.diskPath}` }));

    const { defaults } = await s.openForm();

    expect(sorted(defaults.selectedObsoleteRemovals)).toEqual(sorted([`x:${GONE}`, `x:${RULES}`]));
  });

  it('16. keeps the claim file of a removal it puts back when the record write fails', async () => {
    const s = await setup('claim');
    const nothing = await s.openForm();
    await s.submit(nothing.detected, nothing.defaults);
    await s.commit();
    const claims = async () =>
      (await s.git('ls-tree', '-r', '--name-only', 'HEAD', '--', ARTIFACT_CLAIMS))
        .split('\n')
        .filter(Boolean);
    const committed = await claims();
    const ticked = await s.openForm();
    await s.submit(ticked.detected, { ...ticked.defaults, selectedObsoleteRemovals: [e(GONE)] });

    const form = await s.openForm();
    await mkdir(join(s.root, ARTIFACT_CLAIMS), { recursive: true });
    await chmod(join(s.root, ARTIFACT_CLAIMS), 0o555);
    try {
      const out = await s.submit(form.detected, without(form.defaults, form.conflictIds, GONE));
      expect(out.recordWrite).toBe('failed');
    } finally {
      await chmod(join(s.root, ARTIFACT_CLAIMS), 0o755);
    }
    await s.commit();

    expect(await claims()).toEqual(committed);
  });

  it('17. says nothing about a file the person had deleted before the upgrade removed it', async () => {
    const s = await setup();
    await rm(join(s.root, GONE));
    const first = await s.openForm();
    await s.submit(first.detected, { ...first.defaults, selectedObsoleteRemovals: [e(GONE)] });

    const form = await s.openForm();
    const out = await s.submit(form.detected, without(form.defaults, form.conflictIds, GONE));

    expect(out.warnings.join('\n')).not.toContain('did not put back');
    expect(s.liveAt(GONE).map((r) => r.id)).toEqual([s.originals.get(GONE)]);
  });

  it('18. a Keep still gets the edits back from an attempt that recorded no choices', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'inside-tx');
    // An attempt made before this change records its pre-images but no choices.
    await s.fake.db
      .delete(schema.taskEvents)
      .where(eq(schema.taskEvents.eventType, 'upgrade.apply_choice'));

    const form = await s.openForm();
    await s.submit(form.detected, {
      ...form.defaults,
      [form.conflictIds.get(EDITED)!]: 'keep_ours',
    });

    expect(await s.read(EDITED)).toBe(MINE);
  });

  it('19. takes a restored RTK block out again after an attempt that failed past the rules', async () => {
    const s = await setup('rtkRules');
    const first = await s.openForm();
    await s.submit(first.detected, { selectedUpdates: [], selectedNew: [], restoreRtkBlock: true });
    const second = await s.openForm();
    const dir = dirname(join(s.root, NEW_FILE));
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o555);
    try {
      await expect(s.submit(second.detected, second.defaults)).rejects.toThrow('EACCES');
    } finally {
      await chmod(dir, 0o755);
    }
    expect(await s.read(RULES)).toContain('NEW RULES');

    const form = await s.openForm();
    const out = await s.submit(form.detected, {
      ...form.defaults,
      selectedNew: [],
      restoreRtkBlock: false,
    });

    expect.soft(out.warnings.join('\n')).not.toContain('RTK block');
    expect.soft(await s.read(RULES)).not.toContain(buildRtkAwarenessBlock().trim());
  });

  it('20. puts back the edits of an overwritten conflict after a re-plan changes its bucket', async () => {
    const s = await setup();
    const rowBefore = s.rowCopy(EDITED);
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    s.replan((entry) =>
      entry.diskPath === EDITED
        ? { ...replanned(EDITED, NEW, NEWER)(entry), bucket: 'clean_update' as const }
        : entry,
    );
    const second = await s.openForm();
    await s.submit(second.detected, second.defaults);
    expect(await s.read(EDITED)).toBe(NEWER);

    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, EDITED));

    expect.soft(await s.read(EDITED)).toBe(MINE);
    expect.soft(s.rowCopy(EDITED)).toEqual(rowBefore);
  });

  it('21. makes the original row live again when the first apply recorded nothing', async () => {
    const s = await setup();
    const first = await s.openForm();
    await s.attempt(first.detected, first.defaults, 'none');
    // An attempt made before this change records neither choices nor retired rows.
    for (const eventType of ['upgrade.apply_choice', 'upgrade.apply_retired']) {
      await s.fake.db.delete(schema.taskEvents).where(eq(schema.taskEvents.eventType, eventType));
    }
    const second = await s.openForm();
    await s.submit(second.detected, second.defaults);

    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, CLEAN));

    expect.soft(await s.read(CLEAN)).toBe(OLD);
    expect.soft(s.liveAt(CLEAN).map((r) => r.id)).toEqual([s.originals.get(CLEAN)]);
  });

  it('22. leaves a restored RTK block in place once the person edited inside it', async () => {
    const s = await setup('rtkRules');
    const first = await s.openForm();
    await s.submit(first.detected, { selectedUpdates: [], selectedNew: [], restoreRtkBlock: true });
    const mine = 'my own line inside the block';
    const edited = (await s.read(RULES))!.replace(
      '<!-- haive:rtk-ref -->\n',
      `<!-- haive:rtk-ref -->\n${mine}\n`,
    );
    expect(edited).toContain(mine);
    await writeFile(join(s.root, RULES), edited);
    const second = await s.openForm();
    await s.submit(second.detected, second.defaults);

    const form = await s.openForm();
    const out = await s.submit(form.detected, { ...form.defaults, restoreRtkBlock: false });

    expect.soft(await s.read(RULES)).toContain(mine);
    expect.soft(out.warnings.join('\n')).toContain('did not take the RTK block out');
  });

  it('23. keeps the record of overwritten edits when an untrack after a re-plan is unticked', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'none');
    const live = s.liveAt(EDITED)[0]!.id as string;
    s.replan((entry) =>
      entry.diskPath === EDITED
        ? {
            ...replanned(EDITED, NEW, null)(entry),
            bucket: 'obsolete' as const,
            liveArtifactId: live,
          }
        : entry,
    );
    const second = await s.openForm();
    const untrack = (second.detected.entries.find((x) => x.diskPath === EDITED) as UpgradePlanEntry)
      .entryId;
    await s.submit(second.detected, {
      ...second.defaults,
      selectedObsoleteUntracks: [
        ...((second.defaults.selectedObsoleteUntracks as string[]) ?? []),
        untrack,
      ],
    });
    expect(s.liveAt(EDITED)).toEqual([]);

    const form = await s.openForm();
    await s.submit(form.detected, {
      ...form.defaults,
      selectedObsoleteUntracks: (form.defaults.selectedObsoleteUntracks as string[]).filter(
        (id) => id !== untrack,
      ),
    });

    expect.soft(s.liveAt(EDITED).map((r) => r.id)).toEqual([live]);
    expect.soft(s.rowsAt(EDITED).map((r) => r.writtenContent)).toContain(MINE);
  });

  it('24. leaves no row live for a file the upgrade created, unticked after a re-plan', async () => {
    const s = await setup();
    const first = await s.openForm();
    await s.attempt(first.detected, first.defaults, 'none');
    const created = s.liveAt(NEW_FILE)[0]!.id as string;
    s.replan((entry) =>
      entry.diskPath === NEW_FILE
        ? {
            ...replanned(NEW_FILE, NEW, NEWER)(entry),
            bucket: 'clean_update' as const,
            liveArtifactId: created,
            baselineWrittenHash: hashOf(NEW),
            baselineTemplateContentHash: hashOf(NEW),
          }
        : entry,
    );
    const second = await s.openForm();
    await s.submit(second.detected, second.defaults);
    expect(await s.read(NEW_FILE)).toBe(NEWER);

    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, NEW_FILE));

    expect.soft(await s.read(NEW_FILE)).toBeNull();
    expect.soft(s.liveAt(NEW_FILE)).toEqual([]);
  });

  it.each([
    ['CRLF line endings', NEW.replace(/\n/g, '\r\n')],
    ['an extra blank line', `${NEW}\n`],
  ])('25. keeps a save of a created file that differs only in %s', async (_name, saved) => {
    const s = await setup();
    const first = await s.openForm();
    await s.attempt(first.detected, first.defaults, 'none');
    await writeFile(join(s.root, NEW_FILE), saved);

    const form = await s.openForm();
    const out = await s.submit(form.detected, without(form.defaults, form.conflictIds, NEW_FILE));

    expect.soft(await s.read(NEW_FILE)).toBe(saved);
    expect.soft(out.warnings.join('\n')).toContain(NEW_FILE);
  });

  it('25b. keeps a blank line saved outside a rules region the upgrade created', async () => {
    const s = await setup('rtkRules');
    const rules = 'CLAUDE.md';
    s.replan((entry) =>
      entry.diskPath === NEW_FILE
        ? {
            ...entry,
            diskPath: rules,
            templateId: 'cli-rules',
            templateKind: CLI_RULES_TEMPLATE_KIND,
            newContent: `${NEW_REGION}\n`,
            newContentHash: hashOf(NEW_REGION),
          }
        : entry,
    );
    const first = await s.openForm();
    await s.attempt(first.detected, first.defaults, 'none');
    expect(await s.read(rules)).toBe(`${NEW_REGION}\n`);
    await writeFile(join(s.root, rules), `${NEW_REGION}\n\n`);

    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, NEW_FILE));

    expect(await s.read(rules)).toBe('\n\n');
  });

  it('26. keeps what a removal took when a Retry finds something else at the path', async () => {
    const s = await setup();
    const first = await s.openForm();
    await s.attempt(
      first.detected,
      { ...first.defaults, selectedObsoleteRemovals: [e(GONE)] },
      'none',
    );
    expect(await s.read(GONE)).toBeNull();
    await writeFile(join(s.root, GONE), MINE);
    const second = await s.openForm();
    await s.submit(second.detected, second.defaults);

    expect(await s.read(GONE)).toBe(MINE);
    expect
      .soft(s.rowsAt(GONE).filter((r) => r.taskId === TASK && r.writtenContent === OLD))
      .toHaveLength(1);
    const form = await s.openForm();
    expect.soft(form.defaults.selectedObsoleteRemovals).toContain(e(GONE));
  });

  const MY_REGION = `${CLI_RULES_START}\nMY RULES\n${CLI_RULES_END}`;
  const COMMITTED_RULES = `# Notes\n\n${OLD_REGION}\n`;
  const MY_RULES = `# Notes\n\n${MY_REGION}\n`;

  const PUT_BACK = `${RULES} was put back on a Retry`;
  const asConflict = (entry: UpgradePlanEntry): UpgradePlanEntry =>
    entry.diskPath === RULES
      ? {
          ...entry,
          bucket: 'conflict' as const,
          currentContent: MY_REGION,
          currentHash: hashOf(MY_REGION),
        }
      : entry;

  /** A rules conflict whose edit is not committed, answered Overwrite. */
  const overwrittenRules = async (extra: Values = {}) => {
    const s = await setup('rtkRules');
    await writeFile(join(s.root, RULES), MY_RULES);
    s.replan(asConflict);
    const first = await s.openForm();
    await s.attempt(
      first.detected,
      { ...first.defaults, ...extra, [first.conflictIds.get(RULES)!]: 'apply_theirs' },
      'none',
    );
    expect(await s.read(RULES)).toContain('NEW RULES');
    return s;
  };

  it.each(['skip', 'keep_ours'])(
    '27. leaves uncommitted rules out of the commit once a Retry answers %s',
    async (answer) => {
      const s = await overwrittenRules();
      const form = await s.openForm();
      await s.submit(form.detected, { ...form.defaults, [form.conflictIds.get(RULES)!]: answer });
      const { warnings } = await s.commit();

      expect(warnings.join('\n')).not.toContain(PUT_BACK);
      expect(await s.read(RULES)).toBe(MY_RULES);
      expect(await s.head(RULES)).toBe(COMMITTED_RULES);
    },
  );

  it('28. leaves a rules region put back by unticking its removal out of the commit', async () => {
    const s = await setup();
    const noRegion = '# Notes\n\n## Mine\n';
    await writeFile(join(s.root, RULES), noRegion);
    await s.git('commit', '-qm', 'the region was never committed', '--', RULES);
    await writeFile(join(s.root, RULES), AGENTS_TEXT);
    const first = await s.openForm();
    await s.attempt(
      first.detected,
      { ...first.defaults, selectedObsoleteRemovals: [e(RULES)] },
      'none',
    );

    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, RULES));
    await s.commit();

    expect(await s.read(RULES)).toBe(AGENTS_TEXT);
    expect(await s.head(RULES)).toBe(noRegion);
  });

  it('29. leaves AGENTS.md out of the commit once the RTK block box is unticked', async () => {
    const s = await setup('rtkRestore');
    const mine = `${NOTES_NO_BLOCK}\n${MY_REGION}\n`;
    await writeFile(join(s.root, RULES), mine);
    const first = await s.openForm();
    await s.submit(first.detected, { selectedUpdates: [], restoreRtkBlock: true });

    const form = await s.openForm();
    await s.submit(form.detected, { ...form.defaults, restoreRtkBlock: false });
    const { warnings } = await s.commit();

    expect(warnings.join('\n')).not.toContain(PUT_BACK);
    expect(await s.read(RULES)).toBe(mine);
    expect(await s.head(RULES)).toBe(NOTES_NO_BLOCK);
  });

  it('30. leaves AGENTS.md out of the commit when a withdrawn update cannot be put back', async () => {
    const s = await overwrittenRules();
    const edited = (await s.read(RULES))!.replace('NEW RULES', 'NEW RULES, EDITED');
    await writeFile(join(s.root, RULES), edited);

    const form = await s.openForm();
    const out = await s.submit(form.detected, {
      ...form.defaults,
      [form.conflictIds.get(RULES)!]: 'skip',
    });
    await s.commit();

    expect(out.warnings.join('\n')).toContain('did not put back AGENTS.md');
    expect(await s.head(RULES)).toBe(COMMITTED_RULES);
  });

  it('31. keeps a put-back path out of the commit after the attempt that put it back failed', async () => {
    const s = await overwrittenRules();
    const second = await s.openForm();
    await s.attempt(
      second.detected,
      { ...second.defaults, [second.conflictIds.get(RULES)!]: 'skip' },
      'after-tx',
    );

    const form = await s.openForm();
    await s.submit(form.detected, form.defaults);
    await s.commit();

    expect(await s.read(RULES)).toBe(MY_RULES);
    expect(await s.head(RULES)).toBe(COMMITTED_RULES);
  });

  it('32. commits a path put back earlier once an attempt writes it again', async () => {
    const s = await overwrittenRules();
    const second = await s.openForm();
    await s.submit(second.detected, {
      ...second.defaults,
      [second.conflictIds.get(RULES)!]: 'skip',
    });

    const form = await s.openForm();
    await s.submit(form.detected, {
      ...form.defaults,
      [form.conflictIds.get(RULES)!]: 'apply_theirs',
    });
    await s.commit();

    expect(await s.head(RULES)).toContain('NEW RULES');
  });

  it.each(['skip', 'keep_ours'])(
    '33. leaves uncommitted rules out when the %s Retry finds its RTK block standing',
    async (answer) => {
      const s = await overwrittenRules({ restoreRtkBlock: true });

      const form = await s.openForm();
      expect(form.defaults.restoreRtkBlock).toBe(true);
      const out = await s.submit(form.detected, {
        ...form.defaults,
        [form.conflictIds.get(RULES)!]: answer,
      });
      const { warnings } = await s.commit();

      expect.soft(out.writtenPaths ?? []).not.toContain(RULES);
      expect.soft(warnings.join('\n')).toContain(PUT_BACK);
      expect(await s.read(RULES)).toContain('MY RULES');
      expect(await s.read(RULES)).toContain(buildRtkAwarenessBlock().trim());
      expect(await s.head(RULES)).toBe(COMMITTED_RULES);
    },
  );

  const BLOCK = buildRtkAwarenessBlock();
  const COMMITTED_WITH_BLOCK = `${COMMITTED_RULES}\n${BLOCK}`;

  /** A rules conflict overwritten by the attempt that also took the RTK block out, RTK off. */
  const strippedRules = async () => {
    const s = await setup('rtkRules');
    await writeFile(join(s.root, RULES), COMMITTED_WITH_BLOCK);
    await s.git('commit', '-qm', 'with the block', '--', RULES);
    await writeFile(join(s.root, RULES), `${MY_RULES}\n${BLOCK}`);
    s.fake.patch(schema.repositories, REPO, { rtkEnabled: false });
    s.fake.patch(schema.taskSteps, s.planRowId, {
      output: {
        ...s.plan,
        renderCtxSnapshot: { ...s.plan.renderCtxSnapshot, rtkEnabled: false },
        rtkBlockRestorable: [],
        entries: s.plan.entries.map(asConflict),
      },
    });
    const first = await s.openForm();
    await s.submit(first.detected, {
      ...first.defaults,
      [first.conflictIds.get(RULES)!]: 'apply_theirs',
    });
    expect(await s.read(RULES)).not.toContain(BLOCK.trim());
    return s;
  };

  it.each(['skip', 'keep_ours'])(
    '34. leaves uncommitted rules out when the %s Retry finds its RTK block gone',
    async (answer) => {
      const s = await strippedRules();

      const form = await s.openForm();
      const out = await s.submit(form.detected, {
        ...form.defaults,
        [form.conflictIds.get(RULES)!]: answer,
      });
      const { warnings } = await s.commit();

      expect.soft(out.writtenPaths ?? []).not.toContain(RULES);
      expect.soft(warnings.join('\n')).toContain(PUT_BACK);
      expect(await s.read(RULES)).toContain('MY RULES');
      expect(await s.head(RULES)).toBe(COMMITTED_WITH_BLOCK);
    },
  );

  it('35. leaves AGENTS.md out when a Retry keeps the region removal but unticks the RTK box', async () => {
    const s = await setup('rtkRules');
    s.replan((entry) =>
      entry.diskPath === RULES
        ? {
            ...entry,
            bucket: 'obsolete' as const,
            newContent: null,
            newContentHash: null,
            currentTemplateContentHash: null,
          }
        : entry,
    );
    const committed = `# Notes\n\n${OLD_REGION}\n`;
    await writeFile(join(s.root, RULES), `${committed}\n## Mine\n`);
    const first = await s.openForm();
    await s.submit(first.detected, {
      ...first.defaults,
      selectedObsoleteRemovals: [e(RULES)],
      restoreRtkBlock: true,
    });

    const form = await s.openForm();
    expect(form.defaults.selectedObsoleteRemovals).toContain(e(RULES));
    const out = await s.submit(form.detected, { ...form.defaults, restoreRtkBlock: false });
    const { warnings } = await s.commit();

    expect.soft(out.writtenPaths ?? []).not.toContain(RULES);
    expect.soft(warnings.join('\n')).toContain(PUT_BACK);
    expect(await s.read(RULES)).toContain('## Mine');
    expect(await s.read(RULES)).not.toContain(BLOCK.trim());
    expect(await s.head(RULES)).toBe(committed);
  });

  it('36. still lists and commits an earlier strip on a Retry that puts nothing back', async () => {
    const s = await strippedRules();

    const form = await s.openForm();
    const out = await s.submit(form.detected, form.defaults);
    const { warnings } = await s.commit();

    expect(warnings.join('\n')).not.toContain(PUT_BACK);
    expect(out.writtenPaths).toContain(RULES);
    expect(await s.head(RULES)).not.toContain(BLOCK.trim());
    expect(await s.head(RULES)).toContain('NEW RULES');
  });

  it('37. says nothing when the commit is the first of a new repository', async () => {
    const s = await strippedRules();
    const form = await s.openForm();
    await s.submit(form.detected, { ...form.defaults, [form.conflictIds.get(RULES)!]: 'skip' });
    await rm(join(s.root, '.git'), { recursive: true });
    const { warnings } = await s.commit();

    expect(warnings.join('\n')).not.toContain(PUT_BACK);
    expect(await s.head(RULES)).toContain('MY RULES');
  });

  /** The next task event `when` accepts is refused, once. */
  const refuseTaskEvent = (s: Awaited<ReturnType<typeof setup>>, when = () => true) => {
    let refused = false;
    s.fake.hooks.beforeInsert = (table) => {
      if (refused || table !== schema.taskEvents || !when()) return;
      refused = true;
      throw new Error('insert refused');
    };
  };

  it('38. gives the old version back to a later Skip when taking a Keep back failed', async () => {
    const s = await setup();
    const rowBefore = s.rowCopy(EDITED);
    const first = await s.tickEverything('keep_ours');
    await s.attempt(first.detected, first.values, 'none');

    const undo = await s.openForm();
    refuseTaskEvent(s);
    await expect(
      s.submit(undo.detected, without(undo.defaults, undo.conflictIds, EDITED)),
    ).rejects.toThrow('insert refused');
    const again = await s.openForm();
    expect(again.defaults[again.conflictIds.get(EDITED)!]).toBe('keep_ours');
    await s.submit(again.detected, again.defaults);
    const skip = await s.openForm();
    await s.submit(skip.detected, without(skip.defaults, skip.conflictIds, EDITED));

    expect(s.rowCopy(EDITED)).toEqual(rowBefore);
  });

  it('39. puts back a file whose removal attempt failed after removing it', async () => {
    const s = await setup('claim');
    // Differs only in blank lines, so the removal takes it and rewrites its record afterwards.
    await writeFile(join(s.root, GONE), `${OLD}\n`);
    const first = await s.openForm();
    let refused = false;
    s.fake.hooks.beforeUpdate = (table) => {
      if (refused || table !== schema.onboardingArtifacts || existsSync(join(s.root, GONE))) return;
      refused = true;
      throw new Error('update refused');
    };
    const out = await s.submit(first.detected, {
      ...first.defaults,
      selectedObsoleteRemovals: [e(GONE)],
    });
    expect(out.warnings.join('\n')).toContain('failed to delete');
    s.fake.hooks.beforeUpdate = null;
    const form = await s.openForm();
    await s.submit(form.detected, without(form.defaults, form.conflictIds, GONE));

    expect(await s.read(GONE)).toBe(OLD);
  });

  it('40. still takes a strip back after a Retry refused to strip again', async () => {
    const s = await setup();
    const first = await s.openForm();
    await s.attempt(
      first.detected,
      { ...first.defaults, selectedRtkHookStrips: [e(SETTINGS)] },
      'none',
    );
    const stripped = (await s.read(SETTINGS))!;
    await writeFile(join(s.root, SETTINGS), Buffer.from([0xff]));
    const again = await s.openForm();
    const out = await s.submit(again.detected, again.defaults);
    expect(out.warnings.join('\n')).toContain('not valid UTF-8');
    await writeFile(join(s.root, SETTINGS), stripped);
    const skip = await s.openForm();
    await s.submit(skip.detected, without(skip.defaults, skip.conflictIds, SETTINGS));

    expect(await s.read(SETTINGS)).toBe(HOOK_AND_MINE);
  });

  it('41. still gives the old version back after a Retry refused to keep again', async () => {
    const s = await setup();
    const rowBefore = s.rowCopy(EDITED);
    const first = await s.tickEverything('keep_ours');
    await s.attempt(first.detected, first.values, 'none');
    await rm(join(s.root, EDITED));
    const again = await s.openForm();
    await s.submit(again.detected, again.defaults);
    await writeFile(join(s.root, EDITED), MINE);
    const skip = await s.openForm();
    await s.submit(skip.detected, without(skip.defaults, skip.conflictIds, EDITED));

    expect(s.rowCopy(EDITED)).toEqual(rowBefore);
  });

  it('42. still puts a removal back after a Retry failed to remove again', async () => {
    const s = await setup('claim');
    const first = await s.openForm();
    await s.attempt(
      first.detected,
      { ...first.defaults, selectedObsoleteRemovals: [e(GONE)] },
      'none',
    );
    const again = await s.openForm();
    refuseTaskEvent(s);
    const out = await s.submit(again.detected, again.defaults);
    expect(out.warnings.join('\n')).toContain('failed to delete');
    const skip = await s.openForm();
    await s.submit(skip.detected, without(skip.defaults, skip.conflictIds, GONE));

    expect(await s.read(GONE)).toBe(OLD);
  });

  describe('controls', () => {
    it('opens a first attempt with the opt-ins empty and the conflict skipped', async () => {
      const s = await setup();
      const { defaults, conflictIds } = await s.openForm();
      expect(sorted(defaults.selectedUpdates)).toEqual([e(CLEAN)]);
      expect(sorted(defaults.selectedNew)).toEqual([e(NEW_FILE)]);
      expect(defaults.selectedReinstate).toEqual([]);
      expect(defaults.selectedObsoleteRemovals).toEqual([]);
      expect(defaults.selectedObsoleteUntracks).toEqual([]);
      expect(defaults.selectedRtkHookStrips).toEqual([]);
      expect(defaults[conflictIds.get(EDITED)!]).toBe('skip');
      const restore = await (await setup('rtkRestore')).openForm();
      expect(restore.defaults.restoreRtkBlock).toBe(false);
    });

    it.each(FAILURES)(
      'does not preselect a removal that was refused, after an attempt that %s',
      async (_label, failure) => {
        const s = await setup();
        const first = await s.openForm();
        await writeFile(join(s.root, GONE), MINE);
        await s.attempt(
          first.detected,
          { ...first.defaults, selectedObsoleteRemovals: [e(GONE)] },
          failure,
        );
        expect(await s.read(GONE)).toBe(MINE);

        const { defaults } = await s.openForm();

        expect(defaults.selectedObsoleteRemovals).not.toContain(e(GONE));
      },
    );

    it('does not undo an entry that a new plan finds unchanged', async () => {
      const s = await setup();
      const first = await s.tickEverything('apply_theirs');
      await s.attempt(first.detected, first.values, 'none');
      s.fake.patch(schema.taskSteps, s.planRowId, {
        output: {
          ...s.plan,
          entries: s.plan.entries.map((entry) =>
            entry.diskPath === CLEAN ? { ...entry, bucket: 'unchanged' as const } : entry,
          ),
        },
      });

      const form = await s.openForm();
      const out = await s.submit(form.detected, form.defaults);
      await s.commit();

      expect(await s.read(CLEAN)).toBe(NEW);
      expect(await s.head(CLEAN)).toBe(NEW);
      expect(out.removedPaths ?? []).not.toContain(CLEAN);
    });
  });
});

describe('the copy a Keep on a Retry could not put back', () => {
  const LINE = 'The earlier version is kept until the upgrade finishes';
  type Setup = Awaited<ReturnType<typeof setup>>;

  const copiesOfMine = (s: Setup) =>
    s.rowsAt(EDITED).filter((r) => r.taskId === TASK && r.writtenContent === MINE);

  /** The conflict's description on a fresh Retry form. */
  const conflictText = async (s: Setup) => {
    const { detected, conflictIds } = await s.openForm();
    const form = await upgradeApplyStep.form!(s.ctx, detected);
    const field = form!.fields.find((f) => f.id === conflictIds.get(EDITED));
    return (field as { description: string }).description;
  };

  const retryKeeping = async (s: Setup) => {
    const form = await s.openForm();
    return s.submit(form.detected, {
      ...form.defaults,
      [form.conflictIds.get(EDITED)!]: 'keep_ours',
    });
  };

  /** Attempt 0 overwrites MINE and fails after its transaction, then the person saves. */
  const refused = async (s: Setup) => {
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'after-tx');
    await writeFile(join(s.root, EDITED), 'SAVED SINCE\n');
  };

  it.each([true, false])(
    'is said on the conflict and kept until 03 ends (commit: %s)',
    async (commit) => {
      const s = await setup();
      expect(await conflictText(s)).not.toContain(LINE);
      await refused(s);
      expect(await conflictText(s)).toContain(LINE);

      await retryKeeping(s);
      expect(await s.read(EDITED)).toBe('SAVED SINCE\n');
      expect(copiesOfMine(s)).toHaveLength(1);
      expect(await conflictText(s)).toContain(LINE);
      await retryKeeping(s);

      await upgradeCommitStep.apply(s.ctx, {
        detected: { hasGit: true },
        formValues: { commit, commitMessage: 'upgrade' },
      } as never);

      expect(copiesOfMine(s)).toEqual([]);
      expect(await conflictText(s)).not.toContain(LINE);
    },
  );

  it('stays while the upgrade commit fails', async () => {
    const s = await setup();
    await refused(s);
    await retryKeeping(s);
    await writeFile(join(s.root, '.git', 'HEAD'), 'not a ref\n');

    await expect(s.commit()).rejects.toThrow();

    expect(copiesOfMine(s)).toHaveLength(1);
  });

  it('is not taken for the record of a later removal of that path', async () => {
    const s = await setup();
    await refused(s);
    await retryKeeping(s);
    // Planned again as obsolete, with the file back to what Haive wrote there.
    await writeFile(join(s.root, EDITED), OLD);
    s.replan((entry) =>
      entry.diskPath === EDITED
        ? {
            ...entry,
            bucket: 'obsolete',
            currentContent: OLD,
            currentHash: hashOf(OLD),
            newContent: null,
            newContentHash: null,
            currentTemplateContentHash: null,
          }
        : entry,
    );

    const form = await s.openForm();
    const out = await s.submit(form.detected, {
      ...form.defaults,
      selectedObsoleteRemovals: [e(EDITED)],
    });

    expect(await s.read(EDITED)).toBeNull();
    const forRollback = s
      .rowsAt(EDITED)
      .filter((r) => r.taskId === TASK && out.retiredRowIds!.includes(r.id as string));
    expect(forRollback.map((r) => r.writtenContent)).toEqual([OLD]);
  });

  it('is not said once a Keep has put it back', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    await s.attempt(first.detected, first.values, 'after-tx');

    await retryKeeping(s);

    expect(await s.read(EDITED)).toBe(MINE);
    expect(await conflictText(s)).not.toContain(LINE);
  });

  it('leaves what a rollback reads when 03 ends', async () => {
    const s = await setup();
    const first = await s.tickEverything('apply_theirs');
    const out = await s.submit(first.detected, first.values);

    await s.commit();

    const ids = s.fake.rows(schema.onboardingArtifacts).map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining(out.retiredRowIds!));
  });
});
