import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi, beforeEach } from 'vitest';
const h = vi.hoisted(() => ({
  getOriginIdentities: vi.fn(),
  ensureOrigin: vi.fn(),
  pushBranch: vi.fn(),
}));
vi.mock('../../../repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../../../repo/git-push.js')>()),
  ...h,
}));
import { gitRemoteUrlSchema } from '@haive/shared/schemas';
import { gate4PushStep } from './11a-gate-4-push.js';
import type { StepContext } from '../../step-definition.js';
const detected = {
  hasGit: true,
  workspacePath: '/workspace',
  branch: 'main',
  hasOrigin: false,
  originUrl: null,
  repositoryId: null,
  boundCredentialId: null,
  credentials: [],
  recentCommits: '',
};
const ctx = { db: {}, userId: 'u', logger: { info: vi.fn() } } as unknown as StepContext;
const apply = (d: typeof detected & { savedRemoteUrl?: string }, values: Record<string, unknown>) =>
  gate4PushStep.apply!(ctx, {
    detected: d,
    formValues: values,
    llmOutput: null,
    iteration: 0,
    previousIterations: [],
  } as never);
beforeEach(() => {
  vi.resetAllMocks();
  h.getOriginIdentities.mockResolvedValue(null);
});
describe('11a apply reads the current origin and validates a typed URL', () => {
  it.each([
    path.join(tmpdir(), 'other'),
    pathToFileURL(path.join(tmpdir(), 'other')).href,
    'ext::sh',
  ])('rejects %s before writing the remote', async (remoteUrl) => {
    const parsed = gitRemoteUrlSchema.safeParse(remoteUrl);
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error('expected a refused URL');
    await expect(apply(detected, { push: true, remoteUrl })).rejects.toMatchObject({
      name: 'Error',
      message: parsed.error.issues[0]!.message,
    });
    expect(h.ensureOrigin).not.toHaveBeenCalled();
    expect(h.pushBranch).not.toHaveBeenCalled();
  });
  it('uses an origin added since detect without demanding another URL', async () => {
    const url = `https://x${randomBytes(8).toString('hex')}.test/${randomBytes(8).toString('hex')}`;
    h.getOriginIdentities.mockResolvedValue({ identities: [url], withheld: false });
    await apply(detected, { push: true });
    expect(h.getOriginIdentities).toHaveBeenCalledWith('/workspace', expect.any(AbortSignal));
    expect(h.ensureOrigin).not.toHaveBeenCalled();
    expect(h.pushBranch).toHaveBeenCalled();
  });
  it('requires a URL if the origin disappeared since detect', async () => {
    await expect(apply({ ...detected, hasOrigin: true }, { push: true })).rejects.toThrow(
      /URL is required/,
    );
    expect(h.pushBranch).not.toHaveBeenCalled();
  });
});

it('keeps the saved fallback usable when a typed copy requires encoding', async () => {
  const savedRemoteUrl = `https://x${randomBytes(8).toString('hex')}?${randomBytes(8).toString('hex')}@example.test/r`;
  await apply({ ...detected, savedRemoteUrl }, { push: true });
  expect(h.ensureOrigin.mock.calls[0]?.[1] === savedRemoteUrl).toBe(true);
  await expect(apply(detected, { push: true, remoteUrl: savedRemoteUrl })).rejects.toThrow(
    /percent-encode/i,
  );
});

it('explains that a withheld checkout origin cannot be saved', () => {
  const form = gate4PushStep.form!(
    ctx,
    { ...detected, hasOrigin: true, originWithheld: true, savedRemoteUrl: null },
    undefined,
  );
  const text = JSON.stringify(form);
  expect(text).toMatch(/will not save.*address.*credential/i);
  expect(text).not.toContain('this push also saves');
});
