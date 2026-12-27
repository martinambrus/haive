import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '@haive/database';
import { logger, type FormSchema } from '@haive/shared';
import { listFilesMatching } from '../src/step-engine/steps/onboarding/_helpers.js';
import { detectFromDirectory } from '../src/repo/framework-detect.js';
import { scopeSelectionStep } from '../src/step-engine/steps/onboarding/06_7-scope-selection.js';
import { ragSourceSelectionStep } from '../src/step-engine/steps/onboarding/09_7-rag-source-selection.js';
import { loadMiningScopeExcludeGlobs } from '../src/step-engine/steps/onboarding/_scope.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

// `.haive-data/state` is Haive's committed record of the project and `.haive-data/.state-writes` is
// its private write journal, one folder per write. Neither is project knowledge, so no scope form
// starts them ticked and no mining step reads them.
const STATE = '.haive-data/state';
const JOURNAL = '.haive-data/.state-writes';
const STATE_DIRS = [JOURNAL, STATE];

let repo: string;

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'scope-state-dirs-'));
  const stage = `${JOURNAL}/${randomUUID()}`;
  const files = [
    `${JOURNAL}/.gitignore`,
    `${stage}/0.before`,
    `${stage}/0.after`,
    `${STATE}/format.json`,
    `${STATE}/settings/rtk-enabled.json`,
    '.haive-data/knowledge_base/index.md',
    'src/index.ts',
    // A project's own `state` folder is ordinary code.
    'src/state/store.ts',
  ];
  for (const rel of files) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), 'x\n');
  }
});

afterAll(async () => {
  await rm(repo, { recursive: true, force: true });
});

/** Answers the two query shapes scope detection sends: a step's previous output, and the
 *  repository's saved RAG scope (the only joined one). */
function fakeDb(saved: { repo?: string[]; mining?: string[] } = {}): Database {
  const limit = (rows: unknown[]) => ({ limit: async () => rows });
  const stepRows = saved.mining
    ? [{ detectOutput: null, output: { excludeGlobs: saved.mining }, iterations: [] }]
    : [];
  return {
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => limit(stepRows), ...limit([]) }),
        innerJoin: () => ({ where: () => limit(saved.repo ? [{ globs: saved.repo }] : []) }),
      }),
    }),
  } as unknown as Database;
}

function ctxWith(db: Database): StepContext {
  return {
    taskId: 'task-1',
    taskStepId: 'step-1',
    userId: 'user-1',
    repoPath: repo,
    workspacePath: repo,
    cliProviderId: null,
    db,
    logger: logger.child({ test: 'scope-haive-state-dirs' }),
    emitProgress: async () => {},
    sandboxWorkdir: '/haive/workdir',
    round: 0,
    signal: new AbortController().signal,
    throwIfCancelled: () => {},
  };
}

function defaultsOf(form: FormSchema): string[] {
  return (form.fields[0] as { defaults: string[] }).defaults;
}

function underStateDirs(paths: string[]): string[] {
  return paths.filter((p) => STATE_DIRS.some((d) => p === d || p.startsWith(`${d}/`)));
}

describe('06_7 mining scope form', () => {
  it('starts Haive state folders unticked and saves them as excluded', async () => {
    const ctx = ctxWith(fakeDb());
    const detected = await scopeSelectionStep.detect!(ctx);
    const defaults = defaultsOf(scopeSelectionStep.form!(ctx, detected)!);

    expect(underStateDirs(defaults)).toEqual([]);
    expect(defaults).toEqual(
      expect.arrayContaining(['.haive-data', '.haive-data/knowledge_base', 'src', 'src/state']),
    );
    const out = (await scopeSelectionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected,
      formValues: { selectedDirs: defaults },
    })) as { excludeGlobs: string[] };
    expect(out.excludeGlobs).toEqual(STATE_DIRS);
  });
});

describe('RAG scope form', () => {
  it.each([
    ['a saved scope that lists none of them', { repo: [] as string[] }],
    ['a mining pick made before they were excluded', { mining: ['src'] }],
    ['no earlier choice', {}],
  ])('starts Haive state folders unticked from %s', async (_name, saved) => {
    const ctx = ctxWith(fakeDb(saved));
    const detected = await ragSourceSelectionStep.detect!(ctx);
    const defaults = defaultsOf(ragSourceSelectionStep.form!(ctx, detected)!);

    expect(underStateDirs(defaults)).toEqual([]);
    expect(defaults).toContain('.haive-data/knowledge_base');
  });
});

describe('mining scope at load', () => {
  it('keeps Haive state folders out even when the stored pick named none', async () => {
    const out = await loadMiningScopeExcludeGlobs(fakeDb({ mining: ['src'] }), 'task-1');
    expect(out).toEqual(expect.arrayContaining(['src', ...STATE_DIRS]));
    expect(out).not.toContain('.haive-data');
  });
});

it('keeps journal asides intact and out of project scans', async () => {
  const aside = JOURNAL + '.untrusted-test';
  const before = await detectFromDirectory(repo);
  await mkdir(join(repo, aside));
  await writeFile(join(repo, aside, 'private.ts'), 'private');
  await writeFile(join(repo, aside + '-file'), 'private');
  const files = await listFilesMatching(repo, (rel) => rel.startsWith(JOURNAL));
  expect(files).toEqual([]);
  expect(await detectFromDirectory(repo)).toEqual(before);
  expect(await readFile(join(repo, aside, 'private.ts'), 'utf8')).toBe('private');
});
