import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readForkPointPersonas,
  resolveForkPoint,
} from '../src/orchestrator/fork-point-personas.js';
import { personaSecretMaskPolicy } from '../src/orchestrator/agent-isolation.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import {
  assertDependencyCommitSafe,
  loadDependencyPolicy,
} from '../src/step-engine/steps/workflow/_dependency-policy.js';
import { scanCheckTamper } from '../src/step-engine/steps/workflow/_check-tamper-scan.js';
import { checkReviewerPersonas } from '../src/step-engine/steps/workflow/_reviewer-persona-edits.js';

// The reads that decide which rules judge a change: they answer from the fork point, never from the
// change under review.

const m = vi.hoisted(() => ({ loadPreviousStepOutput: vi.fn() }));
vi.mock('../src/step-engine/steps/onboarding/_helpers.js', async (original) => ({
  ...(await original<typeof import('../src/step-engine/steps/onboarding/_helpers.js')>()),
  loadPreviousStepOutput: m.loadPreviousStepOutput,
}));

const exec = promisify(execFile);
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', ['-c', 'gc.auto=0', ...args], { cwd, env })).stdout.trim();

const OWNERSHIP = '.haive-data/dependency-ownership.json';
const GRANT = 'web/modules/contrib/x';
const PERSONA = '.claude/agents/peer-reviewer.md';
const TEST_FILE = 'src/a.test.js';
const ownership = (...ownedPaths: string[]) => JSON.stringify({ ownedPaths });
const ctx = { db: {}, taskId: 'task' } as StepContext;
const recorded = (output: unknown) => m.loadPreviousStepOutput.mockResolvedValue({ output });

let template: string;
let root: string;

async function put(rel: string, content: string, base = root): Promise<void> {
  const abs = join(base, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

async function commit(message: string, base = root): Promise<string> {
  await git(base, 'add', '-A');
  await git(base, 'commit', '-qm', message);
  return git(base, 'rev-parse', 'HEAD');
}

/** `main` is the fork point; `feature/x`, checked out, grants itself a dependency. */
beforeAll(async () => {
  template = await mkdtemp(join(tmpdir(), 'haive-stored-objects-template-'));
  await git(template, 'init', '-q', '-b', 'main');
  await put('a.txt', 'a', template);
  await put(PERSONA, 'FORK BODY\n', template);
  await put(TEST_FILE, "test('a', () => {});\n", template);
  await commit('base', template);
  await git(template, 'checkout', '-q', '-b', 'feature/x');
  await put(OWNERSHIP, ownership(GRANT), template);
  await commit('the change', template);
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'haive-stored-objects-'));
  await cp(template, root, { recursive: true });
});
afterEach(async () => {
  m.loadPreviousStepOutput.mockReset();
  await rm(root, { recursive: true, force: true });
});

describe('dependency ownership without a usable base branch', () => {
  it('grants nothing from HEAD when no base branch is recorded', async () => {
    recorded({});
    expect((await loadDependencyPolicy(ctx, root)).ownedPaths).toEqual([]);
    await put(`${GRANT}/x.module`, 'rewritten\n');
    await expect(assertDependencyCommitSafe(ctx, root)).rejects.toThrow(
      'Refusing to commit changed upstream source',
    );
  });

  it('has no baseline with HEAD as the base branch', async () => {
    recorded({ baseBranch: 'HEAD' });
    await expect(loadDependencyPolicy(ctx, root)).rejects.toThrow(/baseline/);
  });

  it('reads the fork point of a recorded base branch', async () => {
    recorded({ baseBranch: 'main' });
    expect(await loadDependencyPolicy(ctx, root)).toMatchObject({
      ownedPaths: [],
      baselineRef: await git(root, 'rev-parse', 'main'),
    });
  });
});

/** Make git answer for the object `name` names with the one `other` names. */
const replace = async (name: string, other: string) =>
  git(root, 'replace', await git(root, 'rev-parse', name), await git(root, 'rev-parse', other));

describe('fork-point reads under `.git` overrides', () => {
  it.each([
    [
      'a replace ref',
      (tip: string, change: string) => git(root, 'replace', '--graft', tip, change),
    ],
    [
      'a grafts file',
      (tip: string, change: string) => put('.git/info/grafts', `${tip} ${change}\n`),
    ],
  ])('keeps the fork point under %s', async (_label, override) => {
    const fork = await git(root, 'rev-parse', 'main');
    await git(root, 'checkout', '-q', 'main');
    await put('b.txt', 'b');
    const tip = await commit('main moved');
    await git(root, 'checkout', '-q', 'feature/x');
    await override(tip, await git(root, 'rev-parse', 'HEAD'));
    expect(await resolveForkPoint(root, 'main')).toBe(fork);
  });

  it('gives a judging seat the persona body the fork point holds', async () => {
    await put(PERSONA, 'LENIENT BODY\n');
    await commit('edit the reviewer');
    await replace(`main:${PERSONA}`, `HEAD:${PERSONA}`);
    const { personas } = await readForkPointPersonas({
      workerTree: root,
      baseBranch: 'main',
      projectAgentsDir: '.claude/agents',
      ids: ['peer-reviewer'],
      policy: personaSecretMaskPolicy({ maskingEnabled: false, repoMaskEnabled: false }),
      loadTracked: async () => null,
    });
    expect(personas['peer-reviewer']?.body).toBe('FORK BODY');
  });

  it('still reports an edited reviewer persona', async () => {
    await put(PERSONA, 'LENIENT BODY\n');
    await commit('edit the reviewer');
    await replace(`main:${PERSONA}`, `HEAD:${PERSONA}`);
    expect(await checkReviewerPersonas(root, 'main')).toMatchObject({ state: 'edited' });
  });

  it('reads ownership from the blob the fork point holds', async () => {
    await git(root, 'checkout', '-q', 'main');
    await put(OWNERSHIP, ownership('vendor/company/real'));
    await commit('declare ownership');
    await git(root, 'checkout', '-q', '-b', 'feature/y');
    await put(OWNERSHIP, ownership(GRANT));
    await commit('widen ownership');
    await replace(`main:${OWNERSHIP}`, `HEAD:${OWNERSHIP}`);
    recorded({ baseBranch: 'main' });
    expect((await loadDependencyPolicy(ctx, root)).ownedPaths).toEqual(['vendor/company/real']);
  });

  it('refuses a committed upstream change when the fork tree is replaced', async () => {
    await put('vendor/acme/lib/a.php', '<?php\n');
    await commit('edit upstream source');
    await replace('main^{tree}', 'HEAD^{tree}');
    recorded({ baseBranch: 'main' });
    await expect(assertDependencyCommitSafe(ctx, root)).rejects.toThrow(
      /Refusing to commit changed upstream source: .*vendor\/acme\/lib\/a\.php/,
    );
  });

  it('flags a skipped test when the fork blob of the test file is replaced', async () => {
    const skipped = "test.skip('a', () => {});\n";
    await put(TEST_FILE, skipped);
    await commit('skip the test');
    await replace(`main:${TEST_FILE}`, `HEAD:${TEST_FILE}`);
    const result = await scanCheckTamper(root, await git(root, 'rev-parse', 'main'), {
      state: 'captured',
      files: [{ path: TEST_FILE, hash: 'h', base64: Buffer.from(skipped).toString('base64') }],
    });
    expect(result).toMatchObject({
      state: 'scanned',
      flags: [{ file: TEST_FILE, class: 'skip-focus' }],
    });
  });
});
