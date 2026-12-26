import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const browser = vi.hoisted(() => ({
  template: vi.fn(),
  setup: vi.fn(),
  classify: vi.fn(),
  probe: vi.fn(),
  ensure: vi.fn(),
  startRunner: vi.fn(),
  ddev: vi.fn(),
  app: vi.fn(),
}));
vi.mock('../env-replicate/_shared.js', async (original) => ({
  ...(await original<typeof import('../env-replicate/_shared.js')>()),
  getTaskEnvTemplate: browser.template,
}));
vi.mock('./_app-runtime.js', async (original) => ({
  ...(await original<typeof import('./_app-runtime.js')>()),
  classifyRuntime: browser.classify,
  ensureAppServing: browser.ensure,
}));
vi.mock('../../../sandbox/runner-probe.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/runner-probe.js')>()),
  probeRunner: browser.probe,
}));
vi.mock('../../../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/ddev-runner.js')>()),
  ensureDdevStarted: browser.startRunner,
  startDdevRunner: browser.startRunner,
  startBrowserDesktop: browser.ddev,
}));
vi.mock('../../../sandbox/app-runner.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/app-runner.js')>()),
  ensureAppRunnerStarted: browser.startRunner,
  startAppRunner: browser.startRunner,
  startBrowserDesktop: browser.app,
}));

vi.mock('../onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: vi.fn(async (_db, _task, id) => {
    if (id === '01-worktree-setup') return { output: { worktreePath: '/wt' } };
    if (id === '08a-browser-setup')
      return (await browser.setup()) ?? { output: { mode: 'interactive' } };
    return null;
  }),
}));
vi.mock('./_spec-artifact.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_spec-artifact.js')>()),
  resolveSpecView: vi.fn(async () => ({ text: 'spec', spec: 'spec', condensed: false })),
}));
vi.mock('./_impl-changes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_impl-changes.js')>()),
  collectImplementationFiles: vi.fn(async () => ({
    files: ['a.php'],
    total: 1,
    truncated: false,
    scanError: null,
  })),
}));
vi.mock('./_task-meta.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_task-meta.js')>()),
  loadAppBootOutput: vi.fn(async () => null),
  resolveDdevWorkspace: vi.fn(async () => null),
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/fs-safe')>()),
  readTextNoFollow: vi.fn(async () => 'name: app'),
}));
vi.mock('../../guidance-context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../guidance-context.js')>()),
  isStepGuidanceEnabled: vi.fn(async () => false),
}));

import {
  appRunnerName,
  ddevRunnerName,
  ConfigUnavailableError,
  CONFIG_KEYS,
  configService,
} from '@haive/shared';
import { loadAppBootOutput, resolveDdevWorkspace } from './_task-meta.js';
import { MiningWaveError, TaskCancelledError } from '../../step-definition.js';
import type { AgentMiningResult, StepContext } from '../../step-definition.js';
import {
  ADVERSARIES,
  adversarialQaStep,
  buildAdversaryPrompt,
  buildVerifyPrompt,
} from './08d-adversarial-qa.js';

const ctx = {
  logger: { info: () => {}, warn: () => {}, debug: () => {} },
  db: {
    query: {
      taskDagPlans: { findFirst: async () => null },
      tasks: { findFirst: async () => ({ adversarialQaLevel: 'poc' }) },
    },
    insert: () => ({ values: () => ({ onConflictDoNothing: () => Promise.resolve() }) }),
  },
  throwIfCancelled: vi.fn(),
  taskId: 't',
  taskStepId: 's',
  round: 0,
} as unknown as StepContext;

const BASE_DETECT = {
  level: 'poc' as const,
  spec: 's',
  implementationFiles: { files: ['a.php'], total: 1, truncated: false, scanError: null },
  appUrl: 'https://x.ddev.site',
};
const BLOCKER = { severity: 'critical', location: 'admin.php:10', impact: 'rce', poc: 'GET /x' };
const adversary = (): AgentMiningResult => ({
  agentId: 'auth-bandit',
  agentTitle: 'auth-bandit',
  invocationId: 'inv-auth-bandit',
  status: 'done',
  output: null,
  rawOutput:
    '```json\n' + JSON.stringify({ verdict: 'NEEDS_FIXES', findings: [BLOCKER] }) + '\n```',
  errorMessage: null,
});
const apply = (detected: Record<string, unknown>, results: AgentMiningResult[]) =>
  adversarialQaStep.apply(ctx, {
    detected,
    agentMiningResults: results,
    isFinalMiningAttempt: true,
  } as unknown as Parameters<typeof adversarialQaStep.apply>[1]);

beforeEach(() => {
  for (const mock of Object.values(browser)) mock.mockReset();
  vi.mocked(ctx.throwIfCancelled).mockReset();
  browser.classify.mockResolvedValue({ mode: 'ddev', repoSubpath: 'wt' });
  browser.probe.mockResolvedValue({ state: 'present', running: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('08d shared browser', () => {
  const prepare = async () => {
    vi.spyOn(configService, 'getNumber').mockResolvedValue(1);
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    const detected = await adversarialQaStep.detect!(ctx);
    return adversarialQaStep.agentMining!.selectAgents({ ctx, detected } as never);
  };
  const expectNoDesktop = async (browserTesting: boolean) => {
    await prepare();
    const detected = {
      ...BASE_DETECT,
      browserTesting,
      verifyLensCount: 1,
      verifyEnabled: true,
    };
    await expect(apply(detected, [adversary()])).rejects.toBeInstanceOf(MiningWaveError);
    expect(browser.ensure).not.toHaveBeenCalled();
    expect(browser.startRunner).not.toHaveBeenCalled();
    expect(browser.ddev).not.toHaveBeenCalled();
    expect(browser.app).not.toHaveBeenCalled();
  };
  const enabled = { status: 'ready', declaredDeps: { browserTesting: true } };
  it('does not request runtime admission on any pass', () => {
    expect(adversarialQaStep.needsRuntime).toBeUndefined();
  });

  it.each([
    ['ddev', ddevRunnerName, browser.ddev],
    ['app-runner', appRunnerName, browser.app],
  ] as const)('restores the desktop on a running %s before dispatch', async (mode, name, start) => {
    browser.template.mockResolvedValueOnce(enabled);
    browser.classify.mockResolvedValue({ mode, repoSubpath: 'wt' });
    await prepare();
    const container = name(ctx.taskId);
    expect(browser.probe).toHaveBeenCalledExactlyOnceWith(container);
    expect(start).toHaveBeenCalledExactlyOnceWith({
      container,
      projectDir: '/repos/wt',
      taskId: ctx.taskId,
    });
    expect(browser.ensure).not.toHaveBeenCalled();
    expect(browser.startRunner).not.toHaveBeenCalled();
  });

  it.each([
    ['ddev', { state: 'absent' }],
    ['app-runner', { state: 'present', running: false }],
    ['ddev', { state: 'unknown', error: new Error('probe failed') }],
  ] as const)('boots nothing when the %s probe returns %o', async (mode, presence) => {
    const debug = vi.spyOn(ctx.logger, 'debug');
    browser.template.mockResolvedValueOnce(enabled);
    browser.classify.mockResolvedValue({ mode, repoSubpath: 'wt' });
    browser.probe.mockResolvedValue(presence);
    await expectNoDesktop(true);
    expect(browser.probe).toHaveBeenCalledTimes(2);
    expect(debug).toHaveBeenCalled();
  });

  it.each([
    ['disabled', false, undefined],
    ['skipped', true, { output: { mode: 'skip' } }],
  ] as const)(
    'leaves the browser alone for adversaries and verifiers when %s',
    async (_, browserTesting, setup) => {
      browser.template.mockResolvedValueOnce({ status: 'ready', declaredDeps: { browserTesting } });
      browser.setup.mockResolvedValue(setup);
      await expectNoDesktop(browserTesting);
      // Only detect's runtime check classifies.
      expect(browser.classify).toHaveBeenCalledTimes(1);
      expect(browser.probe).not.toHaveBeenCalled();
    },
  );

  it('can continue without a browser when startup fails', async () => {
    browser.template.mockResolvedValueOnce(enabled);
    browser.ddev.mockRejectedValueOnce(new Error('desktop unavailable'));
    await expect(prepare()).resolves.toBeDefined();
    expect(browser.ddev).toHaveBeenCalledOnce();
  });

  it('keeps cancellation distinct from a missing browser', async () => {
    const cancel = new TaskCancelledError();
    browser.template.mockResolvedValueOnce(enabled);
    vi.mocked(ctx.throwIfCancelled).mockImplementationOnce(() => {
      throw cancel;
    });
    await expect(prepare()).rejects.toBe(cancel);
    expect(browser.ddev).not.toHaveBeenCalled();
  });
});

function sessionPrompts(detected: Parameters<typeof buildAdversaryPrompt>[1]) {
  const group = { key: 'admin', findings: [{ ...BLOCKER, severity: 'critical' as const }] };
  return [
    buildAdversaryPrompt(ADVERSARIES[0]!, detected),
    buildVerifyPrompt(detected, group, null),
  ];
}

it('tells both QA waves about the logged-out session on interactive DDEV', async () => {
  // Interactive DDEV skips the MCP tester and has no 01a app boot URL.
  vi.mocked(loadAppBootOutput).mockClear();
  vi.mocked(resolveDdevWorkspace).mockResolvedValueOnce({ workspace: '/wt', repoSubpath: 'u/r' });
  vi.spyOn(configService, 'getNumber').mockResolvedValue(1);
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  const detected = await adversarialQaStep.detect!(ctx);
  expect(detected).not.toHaveProperty('appUrl');
  expect(loadAppBootOutput).not.toHaveBeenCalled();
  expect(detected.hasRuntime).toBe(true);
  expect(detected.appLogin).toBeNull();
  for (const prompt of sessionPrompts(detected)) {
    expect(prompt).toContain('UNAUTHENTICATED SESSION');
    expect(prompt).toContain('LIMIT ON YOUR COVERAGE');
  }
});

it('omits both session variants from both QA waves without a runtime', async () => {
  browser.classify.mockResolvedValue({ mode: 'none' });
  vi.spyOn(configService, 'getNumber').mockResolvedValue(1);
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  const detected = await adversarialQaStep.detect!(ctx);
  expect(detected.hasRuntime).toBe(false);
  for (const appLogin of [null, { attempted: true, ok: true, reason: '' }]) {
    for (const prompt of sessionPrompts({ ...detected, appLogin })) {
      expect(prompt).not.toContain('AUTHENTICATED SESSION');
      expect(prompt).not.toContain('LIMIT ON YOUR COVERAGE');
    }
  }
});

it('keeps the authenticated session on replay of an older detect', () => {
  const detected = {
    ...BASE_DETECT,
    appLogin: { attempted: true, ok: true, reason: '' },
    debtBlock: '',
    promptDefectCapture: false,
  };
  for (const prompt of sessionPrompts(detected)) {
    expect(prompt).toContain('AUTHENTICATED SESSION: the browser has already been logged');
  }
});

describe('08d resolves its verification settings in detect', () => {
  it('carries the lens count and the enabled flag on the detect output', async () => {
    vi.spyOn(configService, 'getNumber').mockResolvedValue(2);
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    const d = await adversarialQaStep.detect!(ctx);
    expect(d.verifyLensCount).toBe(2);
    expect(d.verifyEnabled).toBe(false);
  });

  it('rejects with the outage error before anything is dispatched', async () => {
    const unavailable = new ConfigUnavailableError('get');
    vi.spyOn(configService, 'getNumber').mockRejectedValue(unavailable);
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    await expect(adversarialQaStep.detect!(ctx)).rejects.toBe(unavailable);
  });

  it('rejects with the outage error when only the enabled read is down', async () => {
    const unavailable = new ConfigUnavailableError('get');
    vi.spyOn(configService, 'getNumber').mockResolvedValue(3);
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(unavailable);
    await expect(adversarialQaStep.detect!(ctx)).rejects.toBe(unavailable);
  });

  it('leaves the fields unset on any other error, so apply reads live as before', async () => {
    vi.spyOn(configService, 'getNumber').mockRejectedValue(
      new Error('ConfigService not initialized'),
    );
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(
      new Error('ConfigService not initialized'),
    );
    const d = await adversarialQaStep.detect!(ctx);
    expect(d.verifyLensCount).toBeUndefined();
    expect(d.verifyEnabled).toBeUndefined();
    expect(d.spec).toBe('spec');
  });
});

describe('08d apply uses the settings carried on the detect output', () => {
  const carried = { ...BASE_DETECT, verifyLensCount: 1, verifyEnabled: true };

  it('restores the desktop before both verifier dispatch and retry', async () => {
    const detected = { ...carried, browserTesting: true };
    const handle = {
      container: ddevRunnerName(ctx.taskId),
      projectDir: '/repos/wt',
      taskId: ctx.taskId,
    };
    const first = await apply(detected, [adversary()]).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(MiningWaveError);
    expect(browser.ddev).toHaveBeenCalledExactlyOnceWith(handle);

    browser.ddev.mockClear();
    const [verifier] = (first as MiningWaveError).dispatches;
    const dead: AgentMiningResult = {
      ...adversary(),
      agentId: verifier!.agentId,
      status: 'failed',
      rawOutput: null,
      errorMessage:
        'LLM run reported a failure (terminal_reason "api_error"): API Error: Connection lost mid-response.',
    };
    await expect(apply(detected, [adversary(), dead])).rejects.toBeInstanceOf(MiningWaveError);
    expect(browser.ddev).toHaveBeenCalledExactlyOnceWith(handle);
    expect(browser.probe).toHaveBeenCalledTimes(2);
    expect(browser.ensure).not.toHaveBeenCalled();
    expect(browser.startRunner).not.toHaveBeenCalled();
  });

  it('does not read the config on the pass that dispatches the wave', async () => {
    const num = vi.spyOn(configService, 'getNumber').mockResolvedValue(3);
    const bool = vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    const err = await apply(carried, [adversary()]).catch((e: unknown) => e);
    // The live values (disabled) would have produced no wave at all.
    expect(err).toBeInstanceOf(MiningWaveError);
    expect((err as MiningWaveError).dispatches).toHaveLength(1);
    expect(num).not.toHaveBeenCalled();
    expect(bool).not.toHaveBeenCalled();
  });

  it('does not read the config on the pass that reads the wave back', async () => {
    const num = vi.spyOn(configService, 'getNumber').mockResolvedValue(3);
    const bool = vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    const first = await apply(carried, [adversary()]).catch((e: unknown) => e);
    const verifiers: AgentMiningResult[] = (first as MiningWaveError).dispatches.map((d) => ({
      agentId: d.agentId,
      agentTitle: d.agentTitle,
      invocationId: 'inv-v',
      status: 'done',
      output: null,
      rawOutput:
        '```json\n' +
        JSON.stringify({
          verdicts: [
            {
              finding: 1,
              reproduced: false,
              observation:
                'Issued GET https://x.ddev.site/x and got 404 with an empty body, no shell',
            },
          ],
        }) +
        '\n```',
      errorMessage: null,
    }));
    const out = await apply(carried, [adversary(), ...verifiers]);
    expect(out.findings[0]!.verification).toBe('not_reproduced');
    expect(num).not.toHaveBeenCalled();
    expect(bool).not.toHaveBeenCalled();
  });
});

describe('08d apply with a detect stored before the settings were carried', () => {
  it('falls back to the live read', async () => {
    const num = vi.spyOn(configService, 'getNumber').mockResolvedValue(3);
    const bool = vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    const err = await apply(BASE_DETECT, [adversary()]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MiningWaveError);
    expect((err as MiningWaveError).dispatches).toHaveLength(3);
    expect(num).toHaveBeenCalledWith(CONFIG_KEYS.QA_VERIFY_LENSES, expect.any(Number));
    expect(bool).toHaveBeenCalledWith(CONFIG_KEYS.QA_VERIFY_ENABLED, true);
  });

  it('rejects with the outage error when the live read is down', async () => {
    const unavailable = new ConfigUnavailableError('get');
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(unavailable);
    vi.spyOn(configService, 'getNumber').mockRejectedValue(unavailable);
    await expect(apply(BASE_DETECT, [adversary()])).rejects.toBe(unavailable);
  });
});
