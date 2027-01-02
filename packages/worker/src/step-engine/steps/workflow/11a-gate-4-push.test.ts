import { describe, it, expect, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { extractFormDefaults, secretsService, validateFormValues } from '@haive/shared';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { readGitBinding } from '../../../repo/git-binding.js';
import { gitExec } from '../../../repo/git-exec.js';
import type { StepContext } from '../../step-definition.js';
import { gate4PushStep } from './11a-gate-4-push.js';

vi.mock('../../../repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../../../repo/git-push.js')>()),
  pushBranch: vi.fn(),
}));

/** A repo with a worktree and commits but NO origin remote — the exact state that
 *  failed task 153a3437: `repositories.remote_url` null, so form() takes the
 *  "no origin is configured" branch. */
const noOriginDetect = {
  hasGit: true,
  workspacePath: '/haive/workdir',
  branch: 'feature/x',
  hasOrigin: false,
  originUrl: null,
  recentCommits: 'abc1234 feat: something',
  repositoryId: 'repo-1',
  boundCredentialId: null,
  credentials: [],
};

function buildForm(detected: Parameters<NonNullable<typeof gate4PushStep.form>>[1]) {
  // form() is sync and only reads `detected` on this branch.
  return gate4PushStep.form!({} as unknown as StepContext, detected, undefined)!;
}

describe('gate 4 effective push addresses', () => {
  const origin = 'https://fetch.test/team/repo.git';
  const other = 'https://push.test/team/repo.git';
  const template = gitTemplate(async (cwd) => {
    await gitExec(['init', '-b', 'main'], { cwd });
    await gitExec(['config', 'gc.auto', '0'], { cwd });
    await gitExec(
      [
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@example.test',
        'commit',
        '--allow-empty',
        '-m',
        'seed',
      ],
      { cwd },
    );
    await gitExec(['remote', 'add', 'origin', origin], { cwd });
  });

  async function preview(...settings: [string, string][]) {
    const { dir } = await template.copy();
    for (const [key, value] of settings)
      await gitExec(['config', '--add', key, value], { cwd: dir });
    const fake = createFakeDb({
      tasks: schema.tasks,
      repositories: schema.repositories,
      taskSteps: schema.taskSteps,
      repoCredentials: schema.repoCredentials,
    });
    const taskId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const repositoryId = crypto.randomUUID();
    fake.insert(schema.tasks, { id: taskId, repositoryId, userId });
    fake.insert(schema.repositories, { id: repositoryId, userId, remoteUrl: origin });
    const ctx = { db: fake.db, workspacePath: dir, taskId, userId } as unknown as StepContext;
    const detected = await gate4PushStep.detect!(ctx);
    const form = buildForm(detected);
    expect(extractFormDefaults(form)).toEqual({ push: false, credentialId: '', setUpstream: true });
    return { ctx, detected, form };
  }

  it('keeps the plain origin on the original checkbox', async () => {
    const { form } = await preview();
    expect(form.fields.map((field) => field.id)).toEqual(['push', 'credentialId', 'setUpstream']);
    expect(form.fields[0]?.label).toBe(`Push main to origin (${origin})`);
  });

  it.each<{ name: string; settings: [string, string][] }>([
    { name: 'separate pushurl', settings: [['remote.origin.pushurl', other]] },
    {
      name: 'second push address',
      settings: [
        ['remote.origin.pushurl', origin],
        ['remote.origin.pushurl', other],
      ],
    },
    {
      name: 'second fetch address',
      settings: [
        ['remote.origin.url', other],
        ['remote.origin.pushurl', origin],
      ],
    },
    {
      name: 'pushInsteadOf rewrite',
      settings: [['url.https://push.test/.pushInsteadOf', 'https://fetch.test/']],
    },
  ])(
    'shows both addresses and the exact refusal before approval for a $name',
    async ({ settings }) => {
      const { ctx, detected, form } = await preview(...settings);
      const note = form.fields[0];
      expect(note).toMatchObject({
        type: 'note',
        variant: 'warning',
        label: 'Push will be refused',
      });
      if (note?.type !== 'note') throw new Error('Missing refusal');
      expect(note.body).toContain(origin);
      expect(note.body).toContain(other);
      expect(note.body).toMatch(/Every fetch and push address.*push rewrite.*second address/);
      await expect(
        gate4PushStep.apply(ctx, {
          detected,
          formValues: { push: true },
          iteration: 0,
          previousIterations: [],
          llmOutput: null,
        }),
      ).rejects.toThrow(note.body.split('\n\n').at(-1)!);
    },
  );

  it.each([
    {
      name: 'SSH login',
      fetch: 'ssh://alice@host.test/r',
      push: 'ssh://bob@host.test/r',
      display: 'ssh://host.test/r',
    },
    {
      name: 'default port spelling',
      fetch: 'https://host.test:443/r',
      push: 'https://host.test/r',
      display: 'https://host.test/r',
    },
  ])('explains a hidden $name difference before refusal', async ({ fetch, push, display }) => {
    const { form } = await preview(
      [`url.${fetch}.insteadOf`, origin],
      ['remote.origin.pushurl', push],
    );
    const note = form.fields[0];
    expect(note).toMatchObject({ label: 'Push will be refused' });
    if (note?.type !== 'note') throw new Error('Missing refusal');
    expect(note.body).toContain(`Fetch: \`${display}\`\n\nPush: \`${display}\``);
    expect(JSON.stringify(form)).not.toMatch(/alice|bob/);
    expect(note.body).toMatch(/hidden part.*login.*query.*fragment.*spelling.*port.*letter case/i);
  });

  it('lists both addresses without predicting refusal when repositoryId is null', () => {
    const form = buildForm({
      ...noOriginDetect,
      repositoryId: null,
      hasOrigin: true,
      originUrl: origin,
      addresses: { fetch: [origin], push: [other], pushDiffers: true, mismatch: true },
    });
    expect(form.fields[0]).toMatchObject({
      type: 'note',
      label: 'Origin addresses',
      variant: 'info',
      body: `Fetch: \`${origin}\`\n\nPush: \`${other}\`\n\nThe push address differs from the first fetch address.`,
    });
  });

  it('labels fetch and push separately without exposing push userinfo or query values', async () => {
    const { detected, form } = await preview([
      'remote.origin.pushurl',
      'https://fixture-user:fixture-password@push.test/team/repo.git?fixture-query',
    ]);
    expect(JSON.stringify({ detected, form })).not.toMatch(/fixture-(user|password|query)/);
    expect(form.fields[0]).toMatchObject({
      body: expect.stringMatching(/Fetch.*fetch\.test.*Push.*push\.test.*differs/s),
    });
  });

  it('withholds a split credential even when a second push URL repeats its shortened identity', async () => {
    const { detected, form } = await preview(
      ['remote.origin.pushurl', 'https://private-prefix?private-suffix@example.test/team/repo.git'],
      ['remote.origin.pushurl', 'https://private-prefix'],
    );
    expect(JSON.stringify({ detected, form })).not.toMatch(/private-(prefix|suffix)/);
    expect(form.fields[0]).toMatchObject({
      body: expect.stringContaining('address withheld'),
      variant: 'warning',
    });
  });

  it('withholds alternate spellings of a split credential in other push addresses', async () => {
    const { detected, form } = await preview(
      ['remote.origin.pushurl', 'https://private-prefix?private-suffix@example.test/team/repo.git'],
      ['remote.origin.pushurl', 'https://PRIVATE-PREFIX'],
      ['remote.origin.pushurl', 'https://private-prefix/'],
    );
    expect(detected.addresses?.push).toEqual(Array(3).fill('address withheld'));
    expect(JSON.stringify({ detected, form })).not.toMatch(/private-(prefix|suffix)/i);
  });

  it('withholds ssh spellings the URL parser does not normalize', async () => {
    const { detected, form } = await preview(
      ['remote.origin.pushurl', 'ssh://private-prefix?private-suffix@example.test/team/repo.git'],
      ['remote.origin.pushurl', 'ssh://PRIVATE-PREFIX'],
      ['remote.origin.pushurl', 'ssh://private-prefix/'],
      ['remote.origin.pushurl', 'ssh://private-prefix:22'],
      ['remote.origin.pushurl', 'ssh://Private-Prefix:22/'],
    );
    expect(detected.addresses?.push).toEqual(Array(5).fill('address withheld'));
    expect(JSON.stringify({ detected, form })).not.toMatch(/private-(prefix|suffix)/i);
  });

  it('withholds a differently spelled first fetch address but binds its exact identity', async () => {
    const first = 'https://PRIVATE-PREFIX/';
    using key = vi.spyOn(secretsService, 'getMasterKek');
    key.mockResolvedValue('ab'.repeat(32));
    const { detected, form } = await preview(
      [`url.${first}.insteadOf`, origin],
      ['remote.origin.pushurl', 'https://private-prefix?private-suffix@example.test/team/repo.git'],
    );
    expect(detected.originWithheld).toBe(true);
    expect(JSON.stringify({ detected, form })).not.toMatch(/private-(prefix|suffix)/i);
    expect(await readGitBinding(detected.originBinding!)).toBe(first);
  });

  it('does not warn when the push spelling has the same approved identity', async () => {
    const { form } = await preview(['remote.origin.pushurl', `${origin}#private-fragment`]);
    expect(JSON.stringify(form)).not.toMatch(/private-fragment|warning/);
    expect(form.fields[0]).toMatchObject({
      variant: 'info',
      body: expect.stringContaining('differs'),
    });
  });
});

describe('11a-gate-4-push — declining the push on a repo with no origin', () => {
  it('gates remoteUrl behind the push checkbox', () => {
    const schema = buildForm(noOriginDetect);
    const remoteUrl = schema.fields.find((f) => f.id === 'remoteUrl');
    expect(remoteUrl).toBeDefined();
    expect(remoteUrl!.visibleWhen).toEqual({ field: 'push', equals: true });
  });

  it('accepts a submission that declines the push', () => {
    // The regression: apply() handles `push: false` ("push skipped"), but the form
    // marked remoteUrl required with no gate, so validation rejected it and the step
    // — and the whole task — went to `failed`.
    const schema = buildForm(noOriginDetect);
    const res = validateFormValues(schema, { push: false });
    expect(res.success).toBe(true);
  });

  it('still demands a remote once the user opts in to pushing', () => {
    const schema = buildForm(noOriginDetect);
    const res = validateFormValues(schema, { push: true });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.issues).toContain('remoteUrl: required');
  });

  it('puts the push checkbox before the fields it reveals', () => {
    const ids = buildForm(noOriginDetect).fields.map((f) => f.id);
    expect(ids.indexOf('push')).toBeLessThan(ids.indexOf('remoteUrl'));
  });

  it('apply() reports a skip rather than pushing when the box is unticked', async () => {
    const out = await gate4PushStep.apply!(
      {} as unknown as StepContext,
      {
        detected: noOriginDetect,
        formValues: { push: false },
        llmOutput: null,
        iteration: 0,
        previousIterations: [],
      } as never,
    );
    expect(out).toMatchObject({ pushed: false, message: 'push skipped' });
  });
});

describe('gate 4 shows saved settings without replacement controls', () => {
  const savedRemoteUrl = 'https://saved.example/repo.git';
  const savedCredential = { id: 'saved-credential', label: 'Saved token', host: 'saved.example' };

  it('shows a saved remote read-only while leaving an empty credential slot selectable', () => {
    const form = buildForm({ ...noOriginDetect, savedRemoteUrl });
    expect(form.fields.find((f) => f.id === 'remoteUrl')).toMatchObject({
      type: 'note',
      body: expect.stringContaining(savedRemoteUrl),
      visibleWhen: { field: 'push', equals: true },
    });
    expect(form.fields.find((f) => f.id === 'remoteUrl')).toMatchObject({
      body: expect.stringContaining('Change remote on the [Repositories page](/repos)'),
    });
    expect(form.fields.find((f) => f.id === 'credentialId')?.type).toBe('select');
    expect(validateFormValues(form, { push: true }).success).toBe(true);
  });

  it('shows a saved credential read-only while leaving an empty remote slot editable', () => {
    const form = buildForm({
      ...noOriginDetect,
      boundCredentialId: savedCredential.id,
      credentials: [savedCredential],
    });
    expect(form.fields.find((f) => f.id === 'credentialId')).toMatchObject({
      type: 'note',
      body: expect.stringContaining(savedCredential.label),
      visibleWhen: { field: 'push', equals: true },
    });
    expect(form.fields.find((f) => f.id === 'credentialId')).toMatchObject({
      body: expect.stringContaining('Change remote on the [Repositories page](/repos)'),
    });
    expect(form.fields.find((f) => f.id === 'remoteUrl')?.type).toBe('text');
    expect(validateFormValues(form, { push: false }).success).toBe(true);
  });
});

it('keeps a saved credential read-only when repairing a missing saved remote with an existing origin', () => {
  const form = buildForm({
    ...noOriginDetect,
    hasOrigin: true,
    originUrl: 'https://example.com/repo.git',
    savedRemoteUrl: null,
    boundCredentialId: 'saved-credential',
  });
  expect(form.fields.find((f) => f.id === 'credentialId')).toMatchObject({
    type: 'note',
    body: expect.stringContaining('Change remote on the [Repositories page](/repos)'),
  });
});
