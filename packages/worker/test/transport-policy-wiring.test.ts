import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The sandbox is the one boundary faked for the spawner and fallback controls; the kernel, the verifier
// and the spawner's own settings assembly are real. The two protect* seams are replaceable per test.
const stubs = vi.hoisted(() => ({
  runInSandbox: vi.fn(),
  claude: null as null | ((...args: any[]) => Promise<unknown>),
  gemini: null as null | ((...args: any[]) => Promise<unknown>),
}));
vi.mock('../src/sandbox/sandbox-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.runInSandbox,
}));
vi.mock('../src/queues/cli-exec/claude-project-settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/queues/cli-exec/claude-project-settings.js')>();
  return {
    ...actual,
    protectClaudeProjectSettings: (
      ...args: Parameters<typeof actual.protectClaudeProjectSettings>
    ) => (stubs.claude ?? actual.protectClaudeProjectSettings)(...args),
  };
});
vi.mock('../src/queues/cli-exec/gemini-project-settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/queues/cli-exec/gemini-project-settings.js')>();
  return {
    ...actual,
    protectGeminiProjectSettings: (
      ...args: Parameters<typeof actual.protectGeminiProjectSettings>
    ) => (stubs.gemini ?? actual.protectGeminiProjectSettings)(...args),
  };
});

import { executeCliSpec, createSandboxSpawner } from '../src/queues/cli-exec/exec-core.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';
import { resolveDispatch } from '../src/orchestrator/dispatcher.js';
import {
  CLAUDE_NATIVE_WEB_TOOLS,
  TransportPolicyRefusal,
  resolveTransportPolicy,
  type TransportPolicy,
  type TransportPolicyStamp,
} from '../src/cli-adapters/transport-policy.js';
import { CLAUDE_OWNED_SETTINGS_PATH } from '../src/queues/cli-exec/claude-project-settings.js';
import { GEMINI_OWNED_SETTINGS_PATH } from '../src/queues/cli-exec/gemini-project-settings.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';
import { isTransientCliFailure } from '../src/queues/cli-exec/failure-class.js';
import { SANDBOX_WORKDIR } from '../src/sandbox/sandbox-runner.js';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type {
  PreparedInvocation,
  PreparedInvocationSpawner,
} from '../src/queues/cli-exec/invocation-contracts.js';

const SCALE = { values: ['low', 'medium', 'high', 'max'], max: 'max' } as const;
const policyOf = (over: Partial<TransportPolicy> = {}): TransportPolicy => ({
  model: 'pinned-model',
  effort: 'high',
  nativeWebDenied: true,
  toolsOff: false,
  mcp: 'none',
  ...over,
});

const claudeStamp = () =>
  resolveTransportPolicy('claude-code', policyOf(), { effortScale: SCALE, command: 'claude' })
    .stamp;
const claudeSpec = (over: Partial<CliCommandSpec> = {}): CliCommandSpec => ({
  command: 'claude',
  args: [
    '-p',
    'prompt',
    '--model',
    'pinned-model',
    '--disallowedTools',
    ...CLAUDE_NATIVE_WEB_TOOLS,
    '--strict-mcp-config',
  ],
  env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' },
  transportPolicy: claudeStamp(),
  ...over,
});

const codexExecStamp = () =>
  resolveTransportPolicy('codex-exec', policyOf({ mcp: 'inherit', nativeWebDenied: true }), {
    effortScale: SCALE,
    command: 'codex',
  }).stamp;
const codexExecSpec = (over: Partial<CliCommandSpec> = {}): CliCommandSpec => ({
  command: 'codex',
  args: [
    'exec',
    '--model',
    'pinned-model',
    '-c',
    'model_reasoning_effort="high"',
    '-c',
    'web_search="disabled"',
    '--json',
    '-',
  ],
  env: {},
  stdinPrompt: 'prompt',
  outputFormat: 'codex-jsonl',
  transportPolicy: codexExecStamp(),
  ...over,
});

const appServerStamp = () =>
  resolveTransportPolicy(
    'codex-app-server',
    policyOf({ model: 'gpt-5.6-sol', effort: 'high', nativeWebDenied: false, mcp: 'inherit' }),
    { effortScale: SCALE, command: 'codex' },
  ).stamp;
const appServerSpec = (
  stamp: TransportPolicyStamp | null = appServerStamp(),
  model = 'gpt-5.6-sol',
): CliCommandSpec => ({
  command: 'codex',
  args: ['app-server'],
  env: {},
  outputFormat: 'codex-app-server',
  steerable: true,
  codexAppServer: {
    prompt: 'do the work',
    model,
    effort: 'high',
    execArgs: ['exec', '--json', '--model', 'gpt-5.6-sol', '-'],
  },
  ...(stamp ? { transportPolicy: stamp } : {}),
});

const geminiStamp = () =>
  resolveTransportPolicy(
    'gemini',
    policyOf({ effort: null, nativeWebDenied: false, mcp: 'inherit' }),
    { effortScale: null, command: 'gemini' },
  ).stamp;
const geminiSpec = (): CliCommandSpec => ({
  command: 'gemini',
  args: ['--model', 'pinned-model'],
  env: {},
  transportPolicy: geminiStamp(),
});

const ran = (stdout = 'ok') => ({
  stdout,
  stderr: '',
  exitCode: 0,
  timedOut: false,
  durationMs: 1,
});
const spyOn = () =>
  Object.assign(
    vi.fn(async () => ran()),
    { capturesRawBytes: true },
  ) as unknown as PreparedInvocationSpawner & ReturnType<typeof vi.fn>;

type KernelOver = {
  secrets?: Record<string, string>;
  mcpExtraArgs?: string[];
  fallbackPolicy?: 'allow' | 'forbid';
};
function prepared(
  spec: CliCommandSpec,
  spawner: PreparedInvocationSpawner,
  supervised: boolean,
  over: KernelOver = {},
): PreparedInvocation {
  return {
    spec,
    limits: { timeoutMs: 100 },
    fallbackPolicy: over.fallbackPolicy ?? 'allow',
    ...(supervised ? { supervision: { installId: 'bench_wiring', maxRawBytes: 1024 } } : {}),
    runtime: {
      image: 'pinned',
      workdir: '/fixture',
      mountRoot: '/fixture',
      secrets: over.secrets ?? {},
      mcpExtraArgs: over.mcpExtraArgs ?? [],
      validate: async (s, image) => ({ spec: s, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: {},
      spawner,
    },
    sinks: { chunk: async () => {} },
  };
}

/** The kernel throws a refusal unsupervised; the supervisor turns any throw into a failed outcome. */
async function expectRefused(
  spec: CliCommandSpec,
  supervised: boolean,
  code: string,
  over: KernelOver = {},
) {
  const spawner = spyOn();
  const run = executePreparedInvocation(prepared(spec, spawner, supervised, over));
  if (supervised) {
    const outcome = await run;
    expect(outcome.exitCode).toBeNull();
    expect(outcome.errorMessage).toContain(`(${code})`);
  } else {
    await expect(run).rejects.toBeInstanceOf(TransportPolicyRefusal);
    await expect(
      executePreparedInvocation(prepared(spec, spyOn(), supervised, over)),
    ).rejects.toMatchObject({ code });
  }
  expect(spawner).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  stubs.runInSandbox.mockReset();
  stubs.claude = null;
  stubs.gemini = null;
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each([false, true])(
  'control 1: the final delivered spec, kernel (supervised %s)',
  (supervised) => {
    it('lets a claude spec delivered as built through and records a verified inventory', async () => {
      const spawner = spyOn();
      const outcome = await executePreparedInvocation(prepared(claudeSpec(), spawner, supervised));
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(outcome.transportPolicy).toMatchObject({
        transport: 'claude-code',
        model: 'pinned-model',
        effort: 'high',
        mcpInventory: [],
        enforcement: 'verified',
      });
    });

    it('lets a codex exec spec delivered as built through', async () => {
      const spawner = spyOn();
      const outcome = await executePreparedInvocation(
        prepared(codexExecSpec(), spawner, supervised),
      );
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(outcome.transportPolicy).toMatchObject({
        transport: 'codex-exec',
        model: 'pinned-model',
        effort: 'high',
        nativeWebDenials: ['web_search'],
        enforcement: 'verified',
      });
    });

    it('records a claude spec with an mcp-config file path as unverifiable at the kernel', async () => {
      const spawner = spyOn();
      const spec = claudeSpec({
        args: [...claudeSpec().args, '--mcp-config', '/haive/mcp.json'],
      });
      const outcome = await executePreparedInvocation(prepared(spec, spawner, supervised));
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(outcome.transportPolicy?.enforcement).toBe('unverifiable');
    });

    it('prefers the spawner-level record over the kernel one', async () => {
      const final = {
        ...verifyDeliveredPolicy(claudeStamp(), {
          command: 'claude',
          args: claudeSpec().args,
          env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' },
          files: [],
        }),
      };
      const spawner = Object.assign(
        vi.fn(async () => ({ ...ran(), transportPolicy: final })),
        { capturesRawBytes: true },
      ) as unknown as PreparedInvocationSpawner;
      const spec = claudeSpec({ args: [...claudeSpec().args, '--mcp-config', '/haive/mcp.json'] });
      const outcome = await executePreparedInvocation(prepared(spec, spawner, supervised));
      expect(outcome.transportPolicy?.enforcement).toBe('verified');
    });
  },
);

describe.each([false, true])(
  'control 2: override channels at the kernel seam (supervised %s)',
  (supervised) => {
    it('refuses a secret named ANTHROPIC_MODEL before the spawner', async () => {
      await expectRefused(claudeSpec(), supervised, 'raw-override', {
        secrets: { ANTHROPIC_MODEL: 'other' },
      });
    });
    it('refuses a --model in mcpExtraArgs before the spawner', async () => {
      await expectRefused(claudeSpec(), supervised, 'raw-override', {
        mcpExtraArgs: ['--model', 'other'],
      });
    });
    it('refuses an --allowedTools WebSearch in mcpExtraArgs before the spawner', async () => {
      await expectRefused(claudeSpec(), supervised, 'raw-override', {
        mcpExtraArgs: ['--allowedTools', 'WebSearch'],
      });
    });
    it('refuses a secret named OPENAI_BASE_URL on codex before the spawner', async () => {
      await expectRefused(codexExecSpec(), supervised, 'raw-override', {
        secrets: { OPENAI_BASE_URL: 'http://127.0.0.1:1' },
      });
    });
  },
);

describe('control 2: override channels at the spawner seam', () => {
  const ctx = { image: null, onPreparedSpec: async () => {} };
  const settingsFlags = [
    '--setting-sources',
    'user,project',
    '--settings',
    CLAUDE_OWNED_SETTINGS_PATH,
  ];
  const claudeProtect =
    (content: string) =>
    async (...a: unknown[]) => ({
      args: [...(a[5] as string[]), ...settingsFlags],
      files: [{ containerPath: CLAUDE_OWNED_SETTINGS_PATH, content }],
    });
  const spawn = (
    spec: CliCommandSpec,
    opts: {
      wrapper?: string;
      files?: { containerPath: string; content: string }[];
      mcpArgs?: string[];
    } = {},
  ) =>
    createSandboxSpawner(
      opts.wrapper ?? null,
      null,
      null,
      SANDBOX_WORKDIR,
      null,
      [],
      opts.files ?? [],
      [],
      null,
      null,
      opts.mcpArgs ?? ['--mcp-config', '/haive/mcp.json'],
    )(spec, {}, ctx);
  const mcp = (servers: Record<string, unknown>) => ({
    containerPath: '/haive/mcp.json',
    content: JSON.stringify({ mcpServers: servers }),
  });
  beforeEach(() => {
    stubs.runInSandbox.mockResolvedValue({ ...ran(), resolvedCommand: 'x', wrapperId: null });
  });

  it('runs a clean claude delivery once and returns the verified record', async () => {
    stubs.claude = claudeProtect('{}');
    const result = await spawn(claudeSpec(), { files: [mcp({})] });
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    expect(result.transportPolicy).toMatchObject({ mcpInventory: [], enforcement: 'verified' });
  });
  it('hands the context image to both project settings guards', async () => {
    const image = 'haive-test:context';
    let claudeImage: unknown;
    let geminiImage: unknown;
    stubs.claude = async (...a: unknown[]) => {
      claudeImage = a[6];
      return { args: a[5] as string[], files: [] };
    };
    stubs.gemini = async (...a: unknown[]) => {
      geminiImage = a[5];
      return { env: {}, files: [] };
    };
    await createSandboxSpawner(null)(
      { command: 'cli', args: [], env: {} },
      {},
      { image, onPreparedSpec: async () => {} },
    );
    expect(claudeImage).toBe(image);
    expect(geminiImage).toBe(image);
  });
  it('refuses a delivered claude settings file that sets a model', async () => {
    stubs.claude = claudeProtect('{"model":"other"}');
    await expect(spawn(claudeSpec(), { files: [mcp({})] })).rejects.toMatchObject({
      code: 'raw-override',
    });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
  it('refuses a wrapper script', async () => {
    stubs.claude = claudeProtect('{}');
    await expect(
      spawn(claudeSpec(), { wrapper: '#!/bin/sh\nexec "$@"\n', files: [mcp({})] }),
    ).rejects.toMatchObject({ code: 'executable-override' });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
  it('refuses a non-empty /haive/mcp.json where the policy asked for none', async () => {
    stubs.claude = claudeProtect('{}');
    await expect(spawn(claudeSpec(), { files: [mcp({ docs: {} })] })).rejects.toMatchObject({
      code: 'mcp-not-empty',
    });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
  it('runs a gemini delivery that points at the owned settings path, refuses any other', async () => {
    stubs.gemini = async () => ({
      env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: GEMINI_OWNED_SETTINGS_PATH },
      files: [],
    });
    await spawn(geminiSpec(), { mcpArgs: [] });
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    stubs.runInSandbox.mockClear();
    stubs.gemini = async () => ({
      env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/tmp/other-settings.json' },
      files: [],
    });
    await expect(spawn(geminiSpec(), { mcpArgs: [] })).rejects.toMatchObject({
      code: 'raw-override',
    });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
});

describe('control 3: an unstamped spec behaves as before', () => {
  it('runs through the kernel with no policy key on the outcome', async () => {
    for (const supervised of [false, true]) {
      const spawner = spyOn();
      const spec = claudeSpec({
        transportPolicy: undefined,
        args: ['-p', 'prompt', '--model', 'anything'],
      });
      const outcome = await executePreparedInvocation(
        prepared(spec, spawner, supervised, { secrets: { ANTHROPIC_MODEL: 'other' } }),
      );
      expect(spawner).toHaveBeenCalledTimes(1);
      expect('transportPolicy' in outcome).toBe(false);
    }
  });
  it('runs through the spawner with no policy key on the result', async () => {
    stubs.runInSandbox.mockResolvedValue({ ...ran(), resolvedCommand: 'x', wrapperId: null });
    const spec: CliCommandSpec = {
      command: 'cli',
      args: ['x'],
      env: { OPENAI_BASE_URL: 'http://x' },
    };
    const result = await createSandboxSpawner(null)(
      spec,
      {},
      { image: null, onPreparedSpec: async () => {} },
    );
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    expect('transportPolicy' in result).toBe(false);
  });
});

describe('control 6: no automatic fallback from codex app-server to exec under a policy', () => {
  type Msg = Record<string, any>;
  const sandboxResult = (exitCode: number | null, stdout: string, stderr = '') => ({
    exitCode,
    stdout,
    stderr,
    durationMs: 1,
    timedOut: false,
    resolvedCommand: 'codex',
    wrapperId: null,
  });
  /** An app-server that dies before it answers `initialize`: a pre-turn failure. */
  const spawnFailure = (spec: { onStdinWritable?: (w: NodeJS.WritableStream) => void }) =>
    new Promise((resolve) => {
      const stdin = {
        writable: true,
        write(chunk: string) {
          for (const line of chunk.split('\n')) if (line.trim()) JSON.parse(line) as Msg;
          setImmediate(() =>
            resolve(sandboxResult(2, '', "error: unexpected argument '--json'\n")),
          );
          return true;
        },
        end() {
          stdin.writable = false;
        },
      };
      spec.onStdinWritable?.(stdin as never);
    });
  const execRun = (spec: { onStdoutChunk?: (c: string) => void }) => {
    const stdout =
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'EXEC' } }) +
      '\n' +
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) +
      '\n';
    spec.onStdoutChunk?.(stdout);
    return Promise.resolve(sandboxResult(0, stdout));
  };

  it('refuses a turn whose model differs from the policy before the session exists', async () => {
    const spawner = spyOn();
    await expect(
      executePreparedInvocation(prepared(appServerSpec(appServerStamp(), 'other'), spawner, false)),
    ).rejects.toMatchObject({ code: 'not-delivered' });
    expect(spawner).not.toHaveBeenCalled();
  });

  it('runs a correct stamped app-server spec once and returns the failure outcome', async () => {
    stubs.runInSandbox.mockImplementationOnce(spawnFailure);
    stubs.runInSandbox.mockImplementationOnce(execRun);
    const outcome = await executeCliSpec(appServerSpec(), defaultDeps, 60_000);
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    expect(outcome.codexAppServer?.failure).toMatchObject({ stage: 'spawn' });
    expect(outcome.rawOutput).not.toBe('EXEC');
    expect(outcome.transportPolicy).toMatchObject({ transport: 'codex-app-server' });
  });

  it('still falls back for the same scenario unstamped', async () => {
    stubs.runInSandbox.mockImplementationOnce(spawnFailure);
    stubs.runInSandbox.mockImplementationOnce(execRun);
    const outcome = await executeCliSpec(appServerSpec(null), defaultDeps, 60_000);
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(2);
    expect(outcome.rawOutput).toBe('EXEC');
    expect('transportPolicy' in outcome).toBe(false);
  });
});

describe('dispatcher guard', () => {
  const providers = [{ id: 'p1', name: 'claude-code', enabled: true }] as never;
  const unstamped = {
    supportsCliAuth: true,
    supportsSubagents: true,
    supportsSteering: false,
    steeringTransportReady: () => false,
    effortDecision: () => ({ level: null, source: 'none' }),
    buildCliInvocation: (): CliCommandSpec => ({ command: 'claude', args: [], env: {} }),
  };
  const stampedBy = (stamp: TransportPolicyStamp) => ({
    ...unstamped,
    buildCliInvocation: (): CliCommandSpec => ({
      command: 'claude',
      args: [],
      env: {},
      transportPolicy: stamp,
    }),
  });
  const reg = (a: unknown) => ({ has: () => true, get: () => a }) as never;
  const prompt = { kind: 'prompt' as const, prompt: 'hi', capabilities: [] };
  const catchRefusal = (fn: () => unknown): TransportPolicyRefusal => {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(TransportPolicyRefusal);
      return err as TransportPolicyRefusal;
    }
    throw new Error('expected a TransportPolicyRefusal');
  };

  it('refuses a requested policy the adapter did not stamp', () => {
    const err = catchRefusal(() =>
      resolveDispatch({
        providers,
        registry: reg(unstamped),
        input: prompt,
        invokeOpts: { transportPolicy: policyOf() },
      }),
    );
    expect(err.code).toBe('unsupported-transport');
  });
  it('does not skip to the next candidate when the first one is unstamped', () => {
    const second = stampedBy(claudeStamp());
    const err = catchRefusal(() =>
      resolveDispatch({
        providers: [
          { id: 'p1', name: 'claude-code', enabled: true, createdAt: new Date(1) },
          { id: 'p2', name: 'codex', enabled: true, createdAt: new Date(2) },
        ] as never,
        registry: {
          has: () => true,
          get: (name: string) => (name === 'claude-code' ? unstamped : second),
        } as never,
        input: prompt,
        invokeOpts: { transportPolicy: policyOf() },
      }),
    );
    expect(err.code).toBe('unsupported-transport');
  });
  it('refuses a stamp of a different policy as not delivered', () => {
    const err = catchRefusal(() =>
      resolveDispatch({
        providers,
        registry: reg(stampedBy(claudeStamp())),
        input: prompt,
        invokeOpts: { transportPolicy: policyOf({ model: 'someone-else' }) },
      }),
    );
    expect(err.code).toBe('not-delivered');
  });
  it('refuses a policy on a sub-agent dispatch', () => {
    const err = catchRefusal(() =>
      resolveDispatch({
        providers,
        registry: reg(stampedBy(claudeStamp())),
        input: {
          kind: 'subagent',
          spec: { subAgents: [], synthesisPrompt: 's' },
          capabilities: ['subagents'],
        } as never,
        invokeOpts: { transportPolicy: policyOf() },
      }),
    );
    expect(err.code).toBe('unsupported-transport');
  });
  it('accepts the matching stamp and leaves a policy-less dispatch unchanged', () => {
    const plan = resolveDispatch({
      providers,
      registry: reg(stampedBy(claudeStamp())),
      input: prompt,
      invokeOpts: { transportPolicy: policyOf() },
    });
    expect(plan.mode).toBe('cli');
    const plain = resolveDispatch({
      providers,
      registry: reg(unstamped),
      input: prompt,
      invokeOpts: {},
    });
    expect(plain.mode).toBe('cli');
  });
});

describe('the stamp travels in a BullMQ payload', () => {
  it('verifies a JSON round-tripped spec identically', () => {
    const spec = claudeSpec();
    const copy = JSON.parse(JSON.stringify(spec)) as CliCommandSpec;
    const delivered = (s: CliCommandSpec) =>
      verifyDeliveredPolicy(s.transportPolicy!, { command: s.command, args: s.args, env: s.env });
    expect(delivered(copy)).toEqual(delivered(spec));
  });
});

describe('classification of a refusal', () => {
  it('is not a transient failure for the retry classifier', () => {
    const refusal = new TransportPolicyRefusal(
      'raw-override',
      'claude-code',
      'env X is not delivered',
    );
    expect(isTransientCliFailure({ exitCode: -1, errorMessage: refusal.message })).toBe(false);
  });
  it('rejects out of the spawner, which cli-exec records as a failed invocation (exit -1)', async () => {
    stubs.claude = async (...a: unknown[]) => ({
      args: [
        ...(a[5] as string[]),
        '--setting-sources',
        'user,project',
        '--settings',
        CLAUDE_OWNED_SETTINGS_PATH,
      ],
      files: [{ containerPath: CLAUDE_OWNED_SETTINGS_PATH, content: '{"model":"x"}' }],
    });
    await expect(
      executeCliSpec(claudeSpec({ args: claudeSpec().args }), defaultDeps, 1000),
    ).rejects.toBeInstanceOf(TransportPolicyRefusal);
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
});

describe('a supervised refusal keeps its type', () => {
  const refusedOver = { secrets: { ANTHROPIC_MODEL: 'other' } };

  it('carries code, capability and the observed record, and never spawns', async () => {
    const thrown = await executePreparedInvocation(
      prepared(claudeSpec(), spyOn(), false, refusedOver),
    ).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(TransportPolicyRefusal);
    const refusal = thrown as TransportPolicyRefusal;

    const spawner = spyOn();
    const outcome = await executePreparedInvocation(
      prepared(claudeSpec(), spawner, true, refusedOver),
    );
    expect(outcome.exitCode).toBeNull();
    expect(outcome.transportPolicyRefusal).toEqual({
      code: refusal.code,
      capability: refusal.capability ?? null,
    });
    expect(outcome.transportPolicy?.enforcement).toBe('unverifiable');
    expect(spawner).not.toHaveBeenCalled();
  });

  it('a plain throw gains neither key', async () => {
    const spawner = Object.assign(
      vi.fn(async () => {
        throw new Error('spawn exploded');
      }),
      { capturesRawBytes: true },
    ) as unknown as PreparedInvocationSpawner;
    const outcome = await executePreparedInvocation(prepared(claudeSpec(), spawner, true));
    expect(outcome.exitCode).toBeNull();
    expect(outcome).not.toHaveProperty('transportPolicyRefusal');
    expect(outcome).not.toHaveProperty('transportPolicy');
  });

  it('an unsupervised refusal still throws the typed error', async () => {
    await expect(
      executePreparedInvocation(prepared(claudeSpec(), spyOn(), false, refusedOver)),
    ).rejects.toBeInstanceOf(TransportPolicyRefusal);
  });
});
