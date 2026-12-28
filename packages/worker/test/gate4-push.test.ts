import { fixtureBase, networkGitArgs, httpOrigin } from './support/git-http.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateFormValues, type FormSchema } from '@haive/shared';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { StepContext } from '../src/step-engine/step-definition.js';

// Avoid the master-KEK / secretsService dependency: the credentialed push path
// only needs a {username,secret,host}. The HTTP fixture ignores the creds,
// so the real `git push` still succeeds while we assert the call happened.
vi.mock('../src/repo/credentials.js', () => ({
  getDecryptedCredentials: vi.fn(async () => ({
    username: 'u',
    secret: 's',
    host: new URL(httpOrigin(fixtureBase)).host,
  })),
}));

import * as branchRevert from '../src/project-state/branch-revert.js';
import { gate4PushStep } from '../src/step-engine/steps/workflow/11a-gate-4-push.js';
import { getDecryptedCredentials } from '../src/repo/credentials.js';

import { failGit } from './support/fake-git.js';

const exec = promisify(execFile);
const BRANCH = 'feature/test';
const tmpDirs: string[] = [];

async function git(cwd: string, args: string[]): Promise<void> {
  args = networkGitArgs(args);
  await exec('git', args, { cwd });
}

async function mkTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(fixtureBase, prefix));
  tmpDirs.push(dir);
  return dir;
}

async function makeRepo(withOrigin: boolean): Promise<{ dir: string; bare: string | null }> {
  const dir = await mkTmp('gate4-repo-');
  await git(dir, ['init', '-b', BRANCH]);
  await git(dir, ['config', 'user.email', 't@e.st']);
  await git(dir, ['config', 'user.name', 'T']);
  await writeFile(path.join(dir, 'a.txt'), 'hi');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'init commit']);
  let bare: string | null = null;
  if (withOrigin) {
    bare = await mkTmp('gate4-bare-');
    await git(bare, ['init', '--bare']);
    await git(dir, ['remote', 'add', 'origin', bare]);
  }
  return { dir, bare };
}

async function bareHasBranch(bare: string): Promise<boolean> {
  try {
    await exec('git', ['--git-dir', bare, 'show-ref', '--verify', `refs/heads/${BRANCH}`]);
    return true;
  } catch {
    return false;
  }
}

function makeCtx(
  workspacePath: string,
  opts: {
    boundCredentialId?: string | null;
    credentials?: Array<{ id: string; label: string; host: string }>;
  } = {},
): { ctx: StepContext; sets: Record<string, unknown>[]; repo: () => Record<string, unknown> } {
  const sets: Record<string, unknown>[] = [];
  const credentials = opts.credentials ?? [
    { id: '00000000-0000-4000-8000-000000000004', label: 'GH', host: 'github.com' },
  ];
  const fake = createFakeDb({
    users: schema.users,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    repositories: schema.repositories,
    repoCredentials: schema.repoCredentials,
    auditEvents: schema.auditEvents,
  });
  fake.insert(schema.users, { id: '00000000-0000-4000-8000-000000000001', role: 'admin' });
  fake.insert(schema.tasks, {
    userId: '00000000-0000-4000-8000-000000000001',
    id: '00000000-0000-4000-8000-000000000002',
    repositoryId: '00000000-0000-4000-8000-000000000003',
  });
  fake.insert(schema.repositories, {
    id: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000001',
    credentialsSecretId: opts.boundCredentialId ?? null,
    remoteUrl: opts.boundCredentialId ? httpOrigin(fixtureBase) : null,
  });
  for (const credential of credentials)
    fake.insert(schema.repoCredentials, {
      ...credential,
      userId: '00000000-0000-4000-8000-000000000001',
    });
  fake.hooks.beforeUpdate = (table) => {
    if (table === schema.repositories) sets.push({});
  };
  const db = fake.db;
  const noop = (): void => undefined;
  const ctx = {
    taskId: '00000000-0000-4000-8000-000000000002',
    taskStepId: 'ts-1',
    userId: '00000000-0000-4000-8000-000000000001',
    repoPath: workspacePath,
    workspacePath,
    sandboxWorkdir: '/workspace',
    cliProviderId: null,
    db,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    signal: new AbortController().signal,
    emitProgress: async () => undefined,
    throwIfCancelled: noop,
  } as unknown as StepContext;
  return { ctx, sets, repo: () => fake.rows(schema.repositories)[0]! };
}

function leafFields(schema: FormSchema): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const field of schema.fields) map.set(field.id, field as Record<string, unknown>);
  return map;
}

function applyArgs(detected: unknown, formValues: Record<string, unknown>) {
  return { detected, formValues, iteration: 0, previousIterations: [] } as never;
}

afterEach(async () => {
  vi.clearAllMocks();
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('gate-4 push: detect', () => {
  it('reports origin + branch + commits when a remote exists', async () => {
    const { dir, bare } = await makeRepo(true);
    const { ctx } = makeCtx(dir);
    const detected = await gate4PushStep.detect!(ctx);
    expect(detected.hasGit).toBe(true);
    expect(detected.hasOrigin).toBe(true);
    expect(detected.originUrl).toBe(httpOrigin(bare!));
    expect(detected.branch).toBe(BRANCH);
    expect(detected.recentCommits).toContain('init commit');
    expect(detected.credentials).toHaveLength(1);
  });

  it('reports no origin for a freshly initialised repo', async () => {
    const { dir } = await makeRepo(false);
    const { ctx } = makeCtx(dir);
    const detected = await gate4PushStep.detect!(ctx);
    expect(detected.hasOrigin).toBe(false);
    expect(detected.originUrl).toBeNull();
  });

  it('rejects when git cannot read the origin, instead of reporting none', async () => {
    const { dir } = await makeRepo(true);
    // A bad fetch refspec makes `git remote get-url origin` exit 128 while rev-parse and log still work.
    await git(dir, ['config', 'gc.auto', '0']);
    await git(dir, ['config', '--add', 'remote.origin.fetch', ':::bad']);
    const { ctx } = makeCtx(dir);
    await expect(gate4PushStep.detect!(ctx)).rejects.toThrow(
      /git remote get-url origin failed in /,
    );
  });
});

describe('gate-4 push: form', () => {
  const baseDetected = {
    hasGit: true,
    workspacePath: '/tmp/x',
    branch: BRANCH,
    recentCommits: 'abc init commit',
    repositoryId: '00000000-0000-4000-8000-000000000003',
    credentials: [{ id: '00000000-0000-4000-8000-000000000004', label: 'GH', host: 'github.com' }],
  };

  it('gates the push (checkbox default false) and offers a manual credential option', () => {
    const { ctx } = makeCtx('/tmp/x');
    const schema = gate4PushStep.form!(ctx, {
      ...baseDetected,
      hasOrigin: true,
      originUrl: 'https://github.com/o/r.git',
      boundCredentialId: null,
    }) as FormSchema;
    const fields = leafFields(schema);
    expect((fields.get('push') as { default: boolean }).default).toBe(false);
    const cred = fields.get('credentialId') as { options: { value: string }[]; default: string };
    expect(cred.options.map((o) => o.value)).toContain('00000000-0000-4000-8000-000000000004');
    expect(cred.options.map((o) => o.value)).toContain(''); // manual
    expect(cred.default).toBe(''); // no bound credential -> manual
    expect(fields.has('setUpstream')).toBe(true);
    expect(fields.has('remoteUrl')).toBe(false);
  });

  it('defaults the credential to the repo-bound one when present', () => {
    const { ctx } = makeCtx('/tmp/x');
    const schema = gate4PushStep.form!(ctx, {
      ...baseDetected,
      hasOrigin: true,
      originUrl: 'https://github.com/o/r.git',
      boundCredentialId: '00000000-0000-4000-8000-000000000004',
    }) as FormSchema;
    expect((leafFields(schema).get('credentialId') as { default: string }).default).toBe(
      '00000000-0000-4000-8000-000000000004',
    );
  });

  it('asks for a remote URL when there is no origin', () => {
    const { ctx } = makeCtx('/tmp/x');
    const schema = gate4PushStep.form!(ctx, {
      ...baseDetected,
      hasOrigin: false,
      originUrl: null,
      boundCredentialId: null,
    }) as FormSchema;
    const fields = leafFields(schema);
    const url = fields.get('remoteUrl') as { required: boolean };
    expect(url).toBeDefined();
    expect(url.required).toBe(true);
    expect((fields.get('push') as { default: boolean }).default).toBe(false);
  });
});

describe('gate-4 push: smoke canned value satisfies the form', () => {
  // The workflow smokes submit this for 11a-gate-4-push. The step runner
  // validates form values against the form schema before apply, so the canned
  // value must pass whichever variant detect produces. Guards the smokes
  // against future form changes.
  const SMOKE_VALUE = {
    push: false,
    remoteUrl: 'https://smoke.invalid/repo.git',
    credentialId: '',
  };
  const detectedBase = {
    hasGit: true,
    workspacePath: '/tmp/x',
    branch: BRANCH,
    recentCommits: 'abc init',
    repositoryId: '00000000-0000-4000-8000-000000000003',
    boundCredentialId: null,
    credentials: [],
  };

  it('validates against the no-origin form', () => {
    const { ctx } = makeCtx('/tmp/x');
    const schema = gate4PushStep.form!(ctx, {
      ...detectedBase,
      hasOrigin: false,
      originUrl: null,
    }) as FormSchema;
    expect(validateFormValues(schema, SMOKE_VALUE).success).toBe(true);
  });

  it('validates against the has-origin form', () => {
    const { ctx } = makeCtx('/tmp/x');
    const schema = gate4PushStep.form!(ctx, {
      ...detectedBase,
      hasOrigin: true,
      originUrl: 'https://github.com/o/r.git',
    }) as FormSchema;
    expect(validateFormValues(schema, SMOKE_VALUE).success).toBe(true);
  });
});

describe('gate-4 push: apply', () => {
  it('pushes nothing when the gate is not confirmed', async () => {
    const { dir, bare } = await makeRepo(true);
    const { ctx, sets } = makeCtx(dir);
    const detected = await gate4PushStep.detect!(ctx);
    const out = await gate4PushStep.apply(ctx, applyArgs(detected, { push: false }));
    expect(out.pushed).toBe(false);
    expect(await bareHasBranch(bare!)).toBe(false);
    expect(sets).toHaveLength(0);
  });

  it('adds origin, persists it, and pushes when none existed', async () => {
    const { dir } = await makeRepo(false);
    const bare = await mkTmp('gate4-bare-');
    await git(bare, ['init', '--bare']);
    const { ctx, sets, repo } = makeCtx(dir);
    const detected = await gate4PushStep.detect!(ctx);
    const out = await gate4PushStep.apply(
      ctx,
      applyArgs(detected, { push: true, remoteUrl: httpOrigin(bare), credentialId: '' }),
    );
    expect(out.pushed).toBe(true);
    expect(out.branch).toBe(BRANCH);
    expect(await bareHasBranch(bare)).toBe(true);
    expect(sets).toHaveLength(1);
    expect(repo().remoteUrl).toBe(httpOrigin(bare));
  });

  it('pushes to an existing origin using the chosen credential', async () => {
    const { dir, bare } = await makeRepo(true);
    const { ctx, sets } = makeCtx(dir, {
      boundCredentialId: '00000000-0000-4000-8000-000000000004',
    });
    const detected = await gate4PushStep.detect!(ctx);
    const out = await gate4PushStep.apply(
      ctx,
      applyArgs(detected, {
        push: true,
        credentialId: '00000000-0000-4000-8000-000000000004',
        setUpstream: true,
      }),
    );
    expect(out.pushed).toBe(true);
    expect(vi.mocked(getDecryptedCredentials)).toHaveBeenCalledWith(
      expect.anything(),
      '00000000-0000-4000-8000-000000000004',
      '00000000-0000-4000-8000-000000000001',
    );
    expect(await bareHasBranch(bare!)).toBe(true);
    expect(sets).toHaveLength(0); // existing origin -> no repo-row write
  });
});

it('pushes the feature tip and sets upstream when a tag has the same name', async () => {
  const { dir, bare } = await makeRepo(true);
  await git(dir, ['tag', BRANCH]);
  await git(dir, ['commit', '--allow-empty', '-m', 'feature tip']);
  const { ctx } = makeCtx(dir);
  const detected = await gate4PushStep.detect!(ctx);
  const out = await gate4PushStep.apply(
    ctx,
    applyArgs(detected, { push: true, setUpstream: true }),
  );
  expect(out).toMatchObject({ pushed: true, branch: BRANCH });
  const read = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd })).stdout.trim();
  expect(await read(bare!, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(
    await read(dir, 'rev-parse', 'HEAD'),
  );
  expect(await read(dir, 'rev-parse', '--symbolic-full-name', '@{upstream}')).toBe(
    `refs/remotes/origin/${BRANCH}`,
  );
  expect(await read(bare!, 'tag', '--list')).toBe('');
});

it('pushes a recorded heads/ branch and restores projections from the recorded base', async () => {
  const { dir, bare } = await makeRepo(true);
  await git(dir, ['branch', 'main']);
  const { ctx } = makeCtx(dir);
  const detected = await gate4PushStep.detect!(ctx);
  const putBack = vi.spyOn(branchRevert, 'putBackProjections').mockResolvedValue([]);
  try {
    const out = await gate4PushStep.apply(
      ctx,
      applyArgs(
        { ...detected, branch: `heads/${BRANCH}`, baseBranch: 'heads/main' },
        { push: true },
      ),
    );
    expect(putBack).toHaveBeenCalledWith(
      expect.objectContaining({ branch: BRANCH, target: 'main' }),
    );
    expect(out).toMatchObject({ pushed: true, branch: BRANCH });
    expect(await bareHasBranch(bare!)).toBe(true);
  } finally {
    putBack.mockRestore();
  }
});

it('a failed branch read fails the push gate', async () => {
  const { dir } = await makeRepo(false);
  const shim = await failGit(['symbolic-ref', '-q', 'HEAD']);
  try {
    await expect(gate4PushStep.detect!(makeCtx(dir).ctx)).rejects.toThrow(/current branch/);
  } finally {
    await shim.restore();
  }
});

it('a failed commit log cannot report that no commits were found', async () => {
  const { dir } = await makeRepo(false);
  const shim = await failGit(['log']);
  try {
    await expect(gate4PushStep.detect!(makeCtx(dir).ctx)).rejects.toThrow(/git log failed/);
  } finally {
    await shim.restore();
  }
});

it('an unborn push gate has no branch and skips the log read', async () => {
  const dir = await mkTmp('gate4-unborn-');
  await git(dir, ['init', '-b', 'main']);
  const shim = await failGit(['log']);
  try {
    const { ctx } = makeCtx(dir);
    const detected = await gate4PushStep.detect!(ctx);
    expect(detected.hasGit).toBe(true);
    expect(detected.branch).toBeNull();
    expect(detected.recentCommits).toBe('No commits found on this branch.');
  } finally {
    await shim.restore();
  }
});
