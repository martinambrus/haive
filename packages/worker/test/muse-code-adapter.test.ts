import { requestedFromSpec } from '../src/queues/cli-exec/model-identity.js';
import { miningRequestFields } from '../src/step-engine/dispatch-request.js';
import type { AgentMiningSpec, AgentMiningDispatch } from '@haive/shared/step';
import { decideComposedLspProviderLock } from '@haive/shared/composed-lsp-provider-lock';
// Command: controls authored before implementation; pnpm --filter @haive/worker test test/muse-code-adapter.test.ts
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { getCliProviderMetadata } from '@haive/shared';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';
import type { CliProviderRecord, InvokeOpts, SubAgentSpec } from '../src/cli-adapters/types.js';
import { splitSubAgentForProvider } from '../src/sub-agent-emulator/splitter.js';
import { runSequentialSubAgent } from '../src/cli-executor/sub-agent-runner.js';
import { interpretCliFailure } from '../src/queues/cli-exec/exec-core.js';
import type { ExecutionOutcome } from '../src/queues/cli-exec/invocation-contracts.js';
const row = (over: Partial<CliProviderRecord> = {}) =>
  ({
    id: 'native',
    name: 'muse-code',
    authMode: 'subscription',
    cliArgs: null,
    envVars: null,
    model: null,
    effortLevel: null,
    ...over,
  }) as CliProviderRecord;
const adapter = () => cliAdapterRegistry.get('muse-code');
const build = (over: Partial<CliProviderRecord> = {}, opts: InvokeOpts = {}, prompt = 'hello') =>
  adapter().buildCliInvocation(row(over), prompt, opts);
afterEach(() => vi.restoreAllMocks());
it('matches catalog defaults and keeps optional capabilities off', () => {
  const a = adapter(),
    meta = getCliProviderMetadata('muse-code');
  for (const key of [
    'defaultExecutable',
    'supportsSubagents',
    'supportsCliAuth',
    'supportsMcp',
    'supportsPlugins',
    'supportsLsp',
    'defaultAuthMode',
    'apiKeyEnvName',
    'defaultModel',
    'rulesFile',
    'rulesFileMode',
    'effortScale',
  ] as const)
    expect(a[key], key).toEqual(meta[key]);
  expect(a.supportsSteering).toBe(false);
  expect(a.supportsDisableTools).toBe(false);
  expect(a.defaultEgressDomains).toEqual(['auth.meta.com']);
});
it.each([undefined, null, []])('does not inject Contributor mode for args %j', (cliArgs) => {
  const spec = build({ cliArgs });
  expect(spec.args.slice(0, 2)).toEqual(['exec', '--json']);
  expect(spec.args).not.toContain('--contributor-mode');
  expect(spec.outputFormat).toBe('muse-code-jsonl');
  expect(spec.args).not.toContain('--trust-workspace');
  expect(spec.steerable).not.toBe(true);
});
it('splices normalized stored exec args immediately after exec with base precedence', () => {
  const args = build({
    cliArgs: [
      '--contributor-mode="off"',
      '--max-model-steps',
      '4',
      '--json',
      '--model',
      'old',
      '--model',
      'selected',
    ],
    model: 'selected',
  }).args;
  expect(args.slice(0, 5)).toEqual(['exec', '--contributor-mode', 'off', '--max-model-steps', '4']);
  expect(args.filter((x) => x === '--json')).toHaveLength(1);
  expect(args.filter((x) => x === 'selected')).toHaveLength(1);
  expect(args.filter((x) => x === '--model')).toHaveLength(1);
  expect(args).not.toContain('old');
});
it('uses a file for a large UTF-8 prompt', () => {
  const prompt = '界'.repeat(22000);
  const spec = build({}, {}, prompt);
  expect(spec.promptFile?.content).toBe(prompt);
  expect(spec.args.slice(-2)).toEqual(['--prompt-file', spec.promptFile?.containerPath]);
  expect(spec.args).not.toContain(prompt);
});
it('selects model and effort and rejects an out-of-scale effort', () => {
  const spec = build({ model: 'chosen', effortLevel: 'low' }, { effortLevel: 'ultra' });
  expect(spec.args).toContain('chosen');
  expect(spec.args.slice(spec.args.indexOf('--reasoning-effort') + 1)[0]).toBe('ultra');
  expect(() => build({}, { effortLevel: 'invalid' })).toThrow();
});
it('builds a key row before execution resolves its stored secrets', () => {
  expect(build({ authMode: 'api_key' }).env.META_API_KEY).toBeUndefined();
  const secret = 'synthetic-key-do-not-log';
  const spec = build({ authMode: 'api_key' }, { extraEnv: { META_API_KEY: secret } });
  expect(spec.env.META_API_KEY).toBe(secret);
  expect(spec.args.join(' ')).not.toContain(secret);
});
it.each([
  { requireToolsOff: true as const },
  { disallowedTools: ['Agent'] },
  { disallowedTools: ['Read'] },
])('refuses unsupported bounded tools %j', (opts) => expect(() => build({}, opts)).toThrow());
it('refuses transport policies including raw override attempts', () => {
  expect(() =>
    build(
      { cliArgs: ['--model', 'override'] },
      {
        transportPolicy: {
          model: 'pinned',
          effort: null,
          nativeWebDenied: false,
          toolsOff: false,
          mcp: 'inherit',
        },
      },
    ),
  ).toThrow();
});
it('executes sequential synthesis with the native collector and budget usage', async () => {
  const split = splitSubAgentForProvider(
    adapter(),
    row(),
    {
      subAgents: [{ name: 'one', prompt: 'work', outputKey: 'one' }],
      synthesisPrompt: 'combine',
    } as SubAgentSpec,
    {},
  );
  expect(split.mode).toBe('sequential');
  const stdout = readFileSync(
    new URL('./fixtures/muse-code/1.5.5-R11585.1/jsonl/echo-plain.jsonl', import.meta.url),
    'utf8',
  );
  const spawn = vi.fn(async () => ({
    stdout,
    stderr: '',
    exitCode: 0,
    durationMs: 1,
    timedOut: false,
  }));
  const result = await runSequentialSubAgent(
    split.invocation,
    (prompt) => build({}, {}, prompt),
    spawn,
  );
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(result.synthesis).toBe('echo: T1055 local echo only');
  expect(result.tokenUsage?.inputTokens).toBe(0);
});
it.each([2, 1, 137, 143])(
  'does not classify unobserved auth from arbitrary text on exit %s',
  (exitCode) => {
    const outcome = {
      exitCode,
      errorMessage: 'incomplete',
      rawOutput: '401 invalid api key rate limit',
      tokenUsage: { inputTokens: 7 },
    } as ExecutionOutcome;
    const message = interpretCliFailure(outcome, 'muse-code');
    expect(message).not.toMatch(/authentication|quota|rate.limit/i);
    expect(outcome.tokenUsage?.inputTokens).toBe(7);
  },
);

it.each([false, true])(
  'prepared mining requests remain bounded and refused, classifier=%s',
  (classified) => {
    const fields = miningRequestFields(
      { requiredCapabilities: ['tool_use'] } as AgentMiningSpec,
      {} as AgentMiningDispatch,
      {
        classified,
        stepId: '09-qa',
        text: 'mine',
        steeringRequested: true,
        workspacePath: '/w',
        effortLevel: 'high',
      },
    );
    expect(fields.invokeOpts.disallowedTools).toEqual(['Agent']);
    expect(() => build({}, fields.invokeOpts)).toThrow('cannot enforce bounded');
  },
);
it('cannot adopt composed LSP even after adapter registration', () => {
  expect(
    decideComposedLspProviderLock({
      effectiveProviderIds: ['native'],
      providers: [{ id: 'native', name: 'muse-code', enabled: true }],
    }),
  ).toMatchObject({
    ok: false,
    violation: { code: 'unverified_provider' },
  });
});
it('keeps build failures free of supplied credentials', () => {
  const secret = 'synthetic-key-do-not-log';
  try {
    build({}, { extraEnv: { META_API_KEY: secret }, requireToolsOff: true });
  } catch (error) {
    expect(String(error)).not.toContain(secret);
    return;
  }
  throw new Error('Expected refusal');
});
it('labels exit 2 independently of diagnostic wording and preserves incomplete results', () => {
  expect(
    interpretCliFailure(
      { exitCode: 2, errorMessage: 'unrelated' } as ExecutionOutcome,
      'muse-code',
    ),
  ).toContain('invalid invocation');
  expect(
    interpretCliFailure(
      { exitCode: 0, errorMessage: 'missing terminal' } as ExecutionOutcome,
      'muse-code',
    ),
  ).toBe('missing terminal');
});

it('ignores a plain tools-off preference without advertising or emitting tools-off', () => {
  expect(build({}, { disableTools: true })).toEqual(build());
  expect(adapter().supportsDisableTools).toBe(false);
});
it.each(['claude-code', 'gemini'] as const)(
  'leaves %s builds identical with the tools-off requirement',
  (name) => {
    const a = cliAdapterRegistry.get(name);
    const provider = row({ name });
    const opts = { disableTools: true };
    expect(a.buildCliInvocation(provider, 'hello', { ...opts, requireToolsOff: true })).toEqual(
      a.buildCliInvocation(provider, 'hello', opts),
    );
  },
);
it.each([false, true])('marks only classified mining as requiring tools off (%s)', (classified) => {
  const fields = miningRequestFields(
    { requiredCapabilities: [], selectAgents: async () => [] } as AgentMiningSpec,
    {} as AgentMiningDispatch,
    {
      classified,
      stepId: 'triage',
      text: 'classify',
      steeringRequested: false,
      workspacePath: '/w',
      effortLevel: null,
    },
  );
  expect(fields.invokeOpts.requireToolsOff).toBe(classified ? true : undefined);
  if (classified) expect(() => build({}, fields.invokeOpts)).toThrow('cannot enforce bounded');
  else expect(() => build({}, fields.invokeOpts)).not.toThrow();
});

it.each(['-x', 'hello'])('delimits the inline prompt %j', (prompt) => {
  const spec = build({}, {}, prompt);
  expect(spec.args.slice(-2)).toEqual(['--', prompt]);
});
it.each(['short prompt', '界'.repeat(22000)])(
  'deduplicates stored/base flags for inline and file prompts (%#)',
  (prompt) => {
    const spec = build(
      {
        model: 'selected',
        effortLevel: 'high',
        cliArgs: [
          '--model',
          'old',
          '--model=older',
          '--reasoning-effort',
          'low',
          '--effort=medium',
          '--approval-mode',
          'on-request',
          '--approval-mode',
          'untrusted',
          '--approval-judge',
          'on',
          '--contributor-mode',
          'on',
          '--contributor-mode',
          'off',
          '--disable-reminders',
          '--disable-reminders',
        ],
      },
      {},
      prompt,
    );
    for (const [flag, expected] of [
      ['--model', 'selected'],
      ['--reasoning-effort', 'high'],
      ['--approval-mode', 'never'],
      ['--approval-judge', 'off'],
      ['--contributor-mode', 'off'],
    ]) {
      expect(spec.args.filter((x) => x === flag)).toHaveLength(1);
      expect(spec.args[spec.args.indexOf(flag!) + 1]).toBe(expected);
    }
    expect(spec.args.filter((x) => x === '--disable-reminders')).toHaveLength(1);
    expect(spec.args).not.toContain('--effort=medium');
    expect(spec.args).not.toContain('--model=older');
    expect(spec.args.includes('--')).toBe(!spec.promptFile);
  },
);

it('replaces a stored prompt-file option with Haive file delivery', () => {
  const spec = build({ cliArgs: ['--prompt-file', '/other'] }, {}, '界'.repeat(22000));
  expect(spec.args.filter((x) => x === '--prompt-file')).toHaveLength(1);
  expect(spec.args.slice(-2)).toEqual(['--prompt-file', spec.promptFile?.containerPath]);
  expect(spec.args).not.toContain('--');
});

it.each(['--model=quoted-prompt', '--model'])(
  'does not read the inline prompt %j as the requested model',
  (prompt) => {
    const spec = build({ model: 'selected' }, {}, prompt);
    expect(spec.args.slice(-2)).toEqual(['--', prompt]);
    expect(requestedFromSpec(spec)).toBe('selected');
  },
);

it('preserves requested-model capture for other transports with a literal -- option value', () => {
  expect(
    requestedFromSpec({
      args: ['--append-system-prompt', '--', '--model', 'selected'],
      env: {},
      outputFormat: 'claude-stream-json',
    }),
  ).toBe('selected');
});
