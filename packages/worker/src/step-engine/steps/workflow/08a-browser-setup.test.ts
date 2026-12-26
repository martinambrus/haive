import { extractFormDefaults } from '@haive/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../../step-definition.js';
import { browserSetupStep, rememberedAppUrl } from './08a-browser-setup.js';

const mocks = vi.hoisted(() => ({ runtime: vi.fn(), previous: vi.fn() }));
vi.mock('./_browser-runtime.js', () => ({ resolveBrowserRuntime: mocks.runtime }));
vi.mock('../onboarding/_helpers.js', () => ({ loadPreviousStepOutput: mocks.previous }));

const base = 'https://app.ddev.site:51000';
const moved = 'https://app.ddev.site:52000';
const page = '/admin/foo?x=1#h';
const runtime = { available: true, ddevMode: true, appRunnerMode: false, appUrl: base };
const previous = {
  status: 'done',
  round: 0,
  detect: { appUrl: base },
  output: { appUrl: base + page, mode: 'interactive' },
};
const warn = vi.fn();
const db = {};

async function defaults(round = 1) {
  const ctx = { db, taskId: 'task', round, logger: { warn } } as unknown as StepContext;
  const detected = await browserSetupStep.detect!(ctx);
  return extractFormDefaults(browserSetupStep.form!(ctx, detected)!);
}

describe('08a browser setup defaults', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runtime.mockResolvedValue(runtime);
    mocks.previous.mockResolvedValue(previous);
  });

  it('starts on the page submitted in round zero', async () => {
    expect((await defaults()).appUrl).toBe(base + page);
    expect(mocks.previous).toHaveBeenCalledWith(db, 'task', '08a-browser-setup', 0);
  });

  it('moves the page with the runner while keeping the detected runtime address', async () => {
    const current = { ...runtime, appUrl: moved };
    mocks.runtime.mockResolvedValue(current);
    mocks.previous.mockResolvedValue({ ...previous, round: 2 });
    const ctx = { db, taskId: 'task', round: 3 } as StepContext;
    const detected = await browserSetupStep.detect!(ctx);
    expect(detected).toMatchObject(current);
    expect(extractFormDefaults(browserSetupStep.form!(ctx, detected)!).appUrl).toBe(moved + page);
    expect(mocks.previous).toHaveBeenCalledWith(db, 'task', '08a-browser-setup', 2);
  });

  it('keeps a deliberately chosen service on another port', async () => {
    const appUrl = 'https://app.ddev.site:5173/admin';
    mocks.previous.mockResolvedValue({ ...previous, output: { appUrl } });
    expect((await defaults()).appUrl).toBe(appUrl);
  });

  it('does not read history in round zero', async () => {
    expect(await defaults(0)).toEqual({ appUrl: base, mode: 'mcp' });
    expect(mocks.previous).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...previous, status: 'skipped' },
    { ...previous, status: 'failed' },
    { ...previous, output: { appUrl: 42, mode: 'interactive' } },
  ])('uses fresh defaults for absent or unusable history %#', async (row) => {
    mocks.previous.mockResolvedValue(row);
    expect(await defaults()).toEqual({ appUrl: base, mode: 'mcp' });
  });

  it('remembers a mode still offered', async () => {
    expect((await defaults()).mode).toBe('interactive');
  });

  it('ignores a legacy mode the current options do not offer', async () => {
    mocks.previous.mockResolvedValue({ ...previous, output: { appUrl: page, mode: 'direct' } });
    expect(await defaults()).toEqual({ appUrl: page, mode: 'mcp' });
  });

  it('falls back to skip when the runner is no longer available', async () => {
    mocks.runtime.mockResolvedValue({ ...runtime, ddevMode: false });
    expect((await defaults()).mode).toBe('skip');
  });

  it('warns and uses fresh defaults when the history read fails', async () => {
    mocks.previous.mockRejectedValue(new Error('read failed'));
    expect(await defaults()).toEqual({ appUrl: base, mode: 'mcp' });
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('rememberedAppUrl', () => {
  it('moves only the path, query and fragment to the new origin', () => {
    expect(rememberedAppUrl(base + page, base + '/home', moved + '/start?old#top')).toBe(
      moved + page,
    );
  });

  it('keeps a path starting with two slashes on the new runner', () => {
    expect(rememberedAppUrl(base + '//other.test/x', base, moved)).toBe(moved + '//other.test/x');
  });

  it.each(['https://Other.test:443/foo', page, 'not a URL'])('preserves %s as typed', (typed) => {
    expect(rememberedAppUrl(typed, base, moved)).toBe(typed);
  });

  it('preserves the submission when either runner address is unknown', () => {
    expect(rememberedAppUrl(base + page, null, moved)).toBe(base + page);
    expect(rememberedAppUrl(base + page, base, null)).toBe(base + page);
  });

  it('ignores blank text', () => {
    expect(rememberedAppUrl('  ', base, moved)).toBeNull();
  });

  it('forgets the untouched placeholder offered when no runtime address was known', () => {
    expect(rememberedAppUrl('http://localhost', null, moved)).toBeNull();
    expect(rememberedAppUrl('http://localhost', base, moved)).toBe('http://localhost');
  });
});
