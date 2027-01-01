import { MuseCodeAdapter } from '../src/cli-adapters/muse-code.js';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import { ZaiAdapter } from '../src/cli-adapters/zai.js';
import { OllamaAdapter } from '../src/cli-adapters/ollama.js';
import { MuseAdapter } from '../src/cli-adapters/muse.js';
import { CodexAdapter, codexExecFallbackSpec } from '../src/cli-adapters/codex.js';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import { GrokAdapter } from '../src/cli-adapters/grok.js';
import { AmpAdapter } from '../src/cli-adapters/amp.js';
import { AntigravityAdapter } from '../src/cli-adapters/antigravity.js';
import { OpenRouterAdapter } from '../src/cli-adapters/openrouter.js';
import { steeringUserMessageLine } from '../src/cli-adapters/steering.js';
import type { CliProviderRecord, InvokeOpts } from '../src/cli-adapters/types.js';

const provider = (over: Partial<CliProviderRecord> = {}): CliProviderRecord =>
  ({
    wrapperPath: null,
    executablePath: null,
    cliArgs: [],
    envVars: {},
    effortLevel: null,
    model: null,
    disableThinking: false,
    ...over,
  }) as unknown as CliProviderRecord;

describe('codex stored model parity', () => {
  const cases: Array<[string, Partial<CliProviderRecord>, InvokeOpts, string | null]> = [
    ['long flag', { cliArgs: ['--model', 'gpt-stored'] }, {}, 'gpt-stored'],
    ['short flag', { cliArgs: ['-m', 'gpt-short'] }, {}, 'gpt-short'],
    ['attached short flag', { cliArgs: ['-mgpt-attached'] }, {}, 'gpt-attached'],
    ['attached short equals', { cliArgs: ['-m=gpt-attached-equals'] }, {}, 'gpt-attached-equals'],
    ['equals flag', { cliArgs: ['--model=gpt-equals'] }, {}, 'gpt-equals'],
    ['textarea line', { cliArgs: ['--model "gpt-line"'] }, {}, 'gpt-line'],
    ['quoted equals', { cliArgs: ['--model="gpt-quoted"'] }, {}, 'gpt-quoted'],
    ['last flag', { cliArgs: ['--model', 'first', '-m', 'second', '--model=last'] }, {}, 'last'],
    ['row wins', { model: 'gpt-row', cliArgs: ['--model', 'gpt-stored'] }, {}, 'gpt-row'],
    [
      'policy wins',
      { model: 'gpt-row', cliArgs: ['--model', 'gpt-stored'] },
      {
        transportPolicy: {
          model: 'gpt-policy',
          effort: null,
          nativeWebDenied: false,
          toolsOff: false,
          mcp: 'inherit',
        },
      },
      'gpt-policy',
    ],
    ['CLI default', {}, {}, null],
  ];
  it.each(cases)('%s', (_name, over, opts, expected) => {
    const adapter = new CodexAdapter();
    const row = provider(over);
    const app = adapter.buildCliInvocation(row, 'prompt', { ...opts, steeringMode: true });
    const exec = adapter.buildCliInvocation(row, 'prompt', opts);
    const fallback = codexExecFallbackSpec(app)!;
    expect(app.codexAppServer?.model).toBe(expected);
    expect([...fallback.args, 'prompt']).toEqual(exec.args);
    if (expected !== null) {
      expect(exec.args.slice(exec.args.lastIndexOf('--model') + 1)[0]).toBe(expected);
    } else {
      expect(exec.args).not.toContain('--model');
    }
  });

  it.each([
    ['short config', ['-c', 'model_reasoning_effort=low']],
    ['long config', ['--config', 'model_reasoning_effort=low']],
    ['long config equals', ['--config=model_reasoning_effort=low']],
    ['attached short config', ['-cmodel_reasoning_effort=low']],
    ['attached short config equals', ['-c=model_reasoning_effort=low']],
    ['trimmed bare effort', ['-c', 'model_reasoning_effort=  low  ']],
  ])('keeps unquoted stored effort on both transports: %s', (_name, cliArgs) => {
    const adapter = new CodexAdapter();
    const row = provider({ cliArgs });
    const opts = { effortLevel: 'stale-level' };
    const app = adapter.buildCliInvocation(row, 'prompt', { ...opts, steeringMode: true });
    const exec = adapter.buildCliInvocation(row, 'prompt', opts);
    expect.soft(app.codexAppServer?.effort).toBe('low');
    expect.soft(exec.args).toContain('model_reasoning_effort="low"');
    expect([...codexExecFallbackSpec(app)!.args, 'prompt']).toEqual(exec.args);
  });

  it.each([
    { cliArgs: ['-c', 'model_reasoning_effort="low"'], expected: 'low' },
    { cliArgs: ["--config=model_reasoning_effort='medium'"], expected: 'medium' },
    {
      cliArgs: ['-c model_reasoning_effort="low"', '-c model_reasoning_effort="high"'],
      expected: 'high',
    },
  ])('keeps stored effort when Haive emits no override: $expected', ({ cliArgs, expected }) => {
    const spec = new CodexAdapter().buildCliInvocation(provider({ cliArgs }), 'prompt', {
      steeringMode: true,
      effortLevel: 'stale-level',
    });
    expect(spec.codexAppServer?.effort).toBe(expected);
  });

  it.each([
    { cliArgs: ['--effort', 'medium'], expected: 'medium' },
    { cliArgs: ['--effort=medium', '-c model_reasoning_effort="low"'], expected: 'low' },
    { cliArgs: ['-c model_reasoning_effort=low', '--effort high'], expected: 'high' },
  ])('delivers one stored effort on both transports: $cliArgs', ({ cliArgs, expected }) => {
    const adapter = new CodexAdapter();
    for (const cliVersion of ['0.180.0', '0.154.0']) {
      const row = provider({ cliVersion, cliArgs });
      for (const effortLevel of ['stale-level', 'xhigh']) {
        const level = effortLevel === 'xhigh' ? effortLevel : expected;
        const app = adapter.buildCliInvocation(row, 'prompt', { steeringMode: true, effortLevel });
        const exec = adapter.buildCliInvocation(row, 'prompt', { effortLevel });
        expect(app.codexAppServer?.effort).toBe(level);
        expect(app.args.join(' ')).not.toMatch(/--effort|model_reasoning_effort/);
        expect([...codexExecFallbackSpec(app)!.args, 'prompt']).toEqual(exec.args);
        const flags = exec.args.filter((arg) => /^(--effort|model_reasoning_effort)/.test(arg));
        if (cliVersion === '0.180.0') {
          expect(flags).toEqual(['--effort']);
          expect(exec.args[exec.args.indexOf('--effort') + 1]).toBe(level);
        } else {
          expect(flags).toEqual([`model_reasoning_effort="${level}"`]);
        }
      }
    }
  });

  it.each([
    { cliArgs: ['--effort', '--search'] },
    { cliArgs: ['--search', '--effort'] },
    { cliArgs: ['--effort=', '--search'] },
    { cliArgs: ['-c', 'model_reasoning_effort="low', '--search'] },
    { cliArgs: ["-c model_reasoning_effort='low", '--search'] },
  ])('drops malformed stored effort and preserves other flags: $cliArgs', ({ cliArgs }) => {
    const adapter = new CodexAdapter();
    const row = provider({ cliVersion: '0.180.0', cliArgs });
    for (const steeringMode of [false, true]) {
      const opts = { steeringMode, effortLevel: 'high' };
      const clean = { ...row, cliArgs: ['--search'] };
      expect(adapter.buildCliInvocation(row, 'prompt', opts)).toEqual(
        adapter.buildCliInvocation(clean, 'prompt', opts),
      );
    }
  });

  it.each(['0.180.0', '0.181.0', '1.0.0'])(
    'uses --effort on %s for exec and fallback',
    (cliVersion) => {
      const adapter = new CodexAdapter();
      const row = provider({
        cliVersion,
        cliArgs: ['-c model_reasoning_effort="low"', '-c', 'other=true'],
      });
      for (const [effortLevel, expected] of [
        ['stale-level', 'low'],
        ['high', 'high'],
      ] as const) {
        const app = adapter.buildCliInvocation(row, 'prompt', { steeringMode: true, effortLevel });
        const exec = adapter.buildCliInvocation(row, 'prompt', { effortLevel });
        expect(app.codexAppServer?.effort).toBe(expected);
        expect(app.args).not.toContain('--effort');
        expect(
          exec.args.slice(exec.args.indexOf('--effort'), exec.args.indexOf('--effort') + 2),
        ).toEqual(['--effort', expected]);
        expect([...codexExecFallbackSpec(app)!.args, 'prompt']).toEqual(exec.args);
        for (const args of [app.args, exec.args]) {
          expect(args.join(' ')).not.toContain('model_reasoning_effort');
          expect(args).toContain('other=true');
        }
      }
    },
  );

  it.each(['0.149.1', '0.179.0', null, 'latest'])(
    'keeps compatible effort for %s',
    (cliVersion) => {
      const spec = new CodexAdapter().buildCliInvocation(provider({ cliVersion }), 'prompt', {
        effortLevel: 'high',
      });
      expect(spec.args).toContain('model_reasoning_effort="high"');
      expect(spec.args).not.toContain('--effort');
    },
  );

  it('Haive effort overrides stored effort on both transports', () => {
    const spec = new CodexAdapter().buildCliInvocation(
      provider({ cliArgs: ['-c', 'model_reasoning_effort="low"'] }),
      'prompt',
      { steeringMode: true, effortLevel: 'high' },
    );
    expect(spec.codexAppServer?.effort).toBe('high');
    expect(spec.codexAppServer?.execArgs).toContain('model_reasoning_effort="high"');
  });
});

describe('supportsDisableTools capability', () => {
  // EVERY adapter, false ones included, for the same reason the table above exists. This one
  // is read by the DISPATCHER, which states "no search, no file reading, no shell" in the
  // prompt when a step asks for it — so a value that drifts from what the builder actually
  // does tells an agent it cannot touch a worktree it can. The truth is one grep away:
  // an adapter honours it exactly when its builder reads `opts.disableTools`.
  it('is true only for the builders that translate it into --tools ""', () => {
    expect(new ClaudeCodeAdapter().supportsDisableTools).toBe(true);
    expect(new ZaiAdapter().supportsDisableTools).toBe(true);
    expect(new OllamaAdapter().supportsDisableTools).toBe(true);
    expect(new MuseAdapter().supportsDisableTools).toBe(true);
    expect(new OpenRouterAdapter().supportsDisableTools).toBe(true);
    expect(new GrokAdapter().supportsDisableTools).toBe(true);
    // The four that ignore the flag outright. amp and antigravity additionally keep their
    // blanket permission flags, so the claim would be furthest from true there.
    expect(new CodexAdapter().supportsDisableTools).toBe(false);
    expect(new GeminiAdapter().supportsDisableTools).toBe(false);
    expect(new AmpAdapter().supportsDisableTools).toBe(false);
    expect(new AntigravityAdapter().supportsDisableTools).toBe(false);
  });
});

describe('supportsSteering capability', () => {
  // EVERY adapter is asserted here, including the false ones. amp and antigravity were absent
  // from this table when amp shipped steering, which is how the capability set went stale for
  // three months without a test noticing.
  it('is true for the claude binary, amp and codex, false for the rest', () => {
    expect(new ClaudeCodeAdapter().supportsSteering).toBe(true);
    expect(new ZaiAdapter().supportsSteering).toBe(true);
    expect(new OllamaAdapter().supportsSteering).toBe(true);
    expect(new MuseAdapter().supportsSteering).toBe(true);
    expect(new OpenRouterAdapter().supportsSteering).toBe(true);
    // amp reads NDJSON user-messages from stdin under --stream-json-input and honours a
    // top-level `steer: true` as "apply at the next interruption point while the agent is
    // busy". Verified against the shipped binary's own --help.
    expect(new AmpAdapter().supportsSteering).toBe(true);
    // codex exec is fire-and-forget; turn/steer exists only in its app-server JSON-RPC protocol.
    // codex is steerable through that transport, which steeringTransportReady gates per task.
    expect(new CodexAdapter().supportsSteering).toBe(true);
    expect(new GeminiAdapter().supportsSteering).toBe(false);
    // grok is agentic and Claude-shaped on the wire, but its headless streams are
    // read-only — bidirectional flows need its ACP interface (`grok agent`), not stdin.
    expect(new GrokAdapter().supportsSteering).toBe(false);
    // antigravity already speaks --input-format stream-json, but its docs say to wait for the
    // `result` event before writing the next message: that is a queued follow-up TURN, not a
    // mid-turn steer.
    expect(new AntigravityAdapter().supportsSteering).toBe(false);
  });
});

describe('codex steering transport', () => {
  const verdicts = (status: 'supported' | 'unsupported', providerCliVersion: string | null) => ({
    'prov-codex': {
      status,
      providerCliVersion,
      binaryVersion: '0.154.0',
      stage: null,
      detail: null,
      source: 'probe' as const,
      at: '2026-09-13T00:00:00.000Z',
    },
  });
  const codexProvider = provider({
    id: 'prov-codex',
    name: 'codex',
    cliVersion: '0.154.0',
    model: 'gpt-5.6-sol',
    effortLevel: 'high',
  });

  it('is ready only with a current, supported verdict for that provider', () => {
    const adapter = new CodexAdapter();
    const ready = (codexAppServer: ReturnType<typeof verdicts> | Record<string, never> | null) =>
      adapter.steeringTransportReady(codexProvider, { codexAppServer });
    expect(ready(null)).toBe(false);
    expect(ready({})).toBe(false);
    expect(ready(verdicts('supported', '0.154.0'))).toBe(true);
    expect(ready(verdicts('unsupported', '0.154.0'))).toBe(false);
    // A verdict about another version of the binary is not a verdict about this one.
    expect(ready(verdicts('supported', '0.153.4'))).toBe(false);
  });

  it('leaves every stdin-NDJSON adapter always ready', () => {
    expect(
      new ClaudeCodeAdapter().steeringTransportReady(provider(), { codexAppServer: null }),
    ).toBe(true);
    expect(new AmpAdapter().steeringTransportReady(provider(), { codexAppServer: null })).toBe(
      true,
    );
  });

  it('builds an app-server spec in steering mode, whose exec fallback is the one-shot argv', () => {
    const adapter = new CodexAdapter();
    const spec = adapter.buildCliInvocation(codexProvider, 'hello world', { steeringMode: true });
    expect(spec.command).toBe('codex');
    expect(spec.args).toEqual([
      'app-server',
      '-c',
      'features.multi_agent_v2=false',
      '-c',
      'skills.bundled.enabled=false',
      '-c',
      'project_doc_max_bytes=131072',
    ]);
    expect(spec.outputFormat).toBe('codex-app-server');
    expect(spec.steerable).toBe(true);
    // The prompt travels in turn/start, never on argv or stdin.
    expect(spec.args).not.toContain('hello world');
    expect(spec.stdinInitial).toBeUndefined();
    expect(spec.stdinPrompt).toBeUndefined();
    expect(spec.codexAppServer).toMatchObject({
      prompt: 'hello world',
      model: 'gpt-5.6-sol',
      effort: 'high',
    });
    const oneShot = adapter.buildCliInvocation(codexProvider, 'hello world', {});
    expect([...spec.codexAppServer!.execArgs, 'hello world']).toEqual(oneShot.args);
    const fallback = codexExecFallbackSpec(spec)!;
    expect(fallback.args).toEqual(spec.codexAppServer!.execArgs);
    expect(fallback.outputFormat).toBe('codex-jsonl');
    expect(fallback.stdinPrompt).toBe('hello world');
    expect(fallback.steerable).toBeUndefined();
  });

  it('builds the one-shot codex exec argv', () => {
    const spec = new CodexAdapter().buildCliInvocation(codexProvider, 'hello world', {});
    expect(spec.args).toEqual([
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'features.multi_agent_v2=false',
      '-c',
      'skills.bundled.enabled=false',
      '-c',
      'project_doc_max_bytes=131072',
      '-c',
      'model_reasoning_effort="high"',
      '--model',
      'gpt-5.6-sol',
      '--skip-git-repo-check',
      'hello world',
    ]);
    expect(spec.outputFormat).toBe('codex-jsonl');
    expect(spec.steerable).toBeUndefined();
    expect(spec.codexAppServer).toBeUndefined();
    expect(codexExecFallbackSpec(spec)).toBeNull();
  });
});

describe('steeringUserMessageLine', () => {
  // The claude binary has no `steer` field. The flag is opt-in precisely so the line every
  // claude-family adapter emits is byte-identical to what shipped before amp needed one.
  it('omits the steer marker by default', () => {
    expect(steeringUserMessageLine('hello')).toBe(
      '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hello"}]}}\n',
    );
    expect(steeringUserMessageLine('hello', {})).toBe(steeringUserMessageLine('hello'));
    expect(steeringUserMessageLine('hello', { steer: false })).toBe(
      steeringUserMessageLine('hello'),
    );
  });

  it('adds amp"s top-level steer marker when asked', () => {
    const parsed = JSON.parse(steeringUserMessageLine('hello', { steer: true }).trim());
    expect(parsed.steer).toBe(true);
    expect(parsed.message.content[0].text).toBe('hello');
  });
});

describe('amp buildCliInvocation', () => {
  it('one-shot (default): prompt on -x, no input stream, not steerable', () => {
    const spec = new AmpAdapter().buildCliInvocation(provider(), 'hello world', {});
    expect(spec.args).toContain('hello world');
    expect(spec.args).not.toContain('--stream-json-input');
    expect(spec.steerable).toBeUndefined();
    expect(spec.stdinInitial).toBeUndefined();
    expect(spec.steerFlag).toBeUndefined();
  });

  it('steering: bare -x plus --stream-json-input, prompt off argv, NDJSON stdinInitial', () => {
    const spec = new AmpAdapter().buildCliInvocation(provider(), 'hello world', {
      steeringMode: true,
    });
    // amp"s --help: --stream-json-input "Requires both --execute and --stream-json".
    expect(spec.args).toContain('-x');
    expect(spec.args).toContain('--stream-json');
    expect(spec.args).toContain('--stream-json-input');
    // `-x` carries no value: the message arrives on stdin.
    expect(spec.args[spec.args.indexOf('-x') + 1]).toBe('--stream-json');
    expect(spec.args).not.toContain('hello world');
    expect(spec.steerable).toBe(true);
    expect(spec.steerFlag).toBe(true);
    expect(spec.stdinPrompt).toBeUndefined(); // mutually exclusive with stdinInitial
    const parsed = JSON.parse(spec.stdinInitial!.trim());
    expect(parsed.message.content[0].text).toBe('hello world');
    // The INITIAL message is never flagged: there is no turn in progress to interrupt.
    expect(parsed.steer).toBeUndefined();
  });
});

describe('grok buildCliInvocation', () => {
  it('declares subscription auth so BOTH login modes stay legal', () => {
    // Mirrors the catalog, where this value is a capability flag rather than a
    // default: 'api_key' there would make `grok login --device-auth` unreachable.
    const adapter = new GrokAdapter();
    expect(adapter.defaultAuthMode).toBe('subscription');
    expect(adapter.apiKeyEnvName).toBe('XAI_API_KEY');
    // The device-code authorization server, not just the inference host.
    expect(adapter.defaultEgressDomains).toContain('accounts.x.ai');
    expect(adapter.defaultEgressDomains).toContain('api.x.ai');
  });

  it('emits an Anthropic-wire stream and parses as claude-stream-json', () => {
    const spec = new GrokAdapter().buildCliInvocation(provider(), 'hello world', {});
    expect(spec.command).toBe('grok');
    expect(spec.outputFormat).toBe('claude-stream-json');
    expect(spec.args).toContain('--output-format');
    expect(spec.args).toContain('streaming-messages-json');
    expect(spec.args).toContain('--always-approve');
    // Prompt rides -p, and every flag stays ahead of it.
    expect(spec.args.slice(-2)).toEqual(['-p', 'hello world']);
    expect(spec.steerable).toBeUndefined();
  });

  it('falls back to the catalog default model rather than letting grok pick its own', () => {
    // grok's built-in default is a different family (grok-4.20-*-non-reasoning), so omitting
    // -m would silently contradict the model the catalog and the provider form advertise.
    const spec = new GrokAdapter().buildCliInvocation(provider(), 'p', {});
    expect(spec.args).toContain('-m');
    expect(spec.args[spec.args.indexOf('-m') + 1]).toBe('grok-build-0.1');
  });

  it('passes the provider model when set', () => {
    const spec = new GrokAdapter().buildCliInvocation(provider({ model: 'grok-4.6' }), 'p', {});
    expect(spec.args[spec.args.indexOf('-m') + 1]).toBe('grok-4.6');
  });

  it('maps disallowedTools onto the comma-separated deny-list (mining blocks Agent)', () => {
    const spec = new GrokAdapter().buildCliInvocation(provider(), 'p', {
      disallowedTools: ['Agent'],
    });
    expect(spec.args[spec.args.indexOf('--disallowed-tools') + 1]).toBe('Agent');
  });

  it('maps disableTools onto an emptied allow-list', () => {
    const spec = new GrokAdapter().buildCliInvocation(provider(), 'p', { disableTools: true });
    expect(spec.args[spec.args.indexOf('--tools') + 1]).toBe('');
  });

  it('omits both tool flags when neither option is set', () => {
    const spec = new GrokAdapter().buildCliInvocation(provider(), 'p', {});
    expect(spec.args).not.toContain('--disallowed-tools');
    expect(spec.args).not.toContain('--tools');
  });

  it("never requests grok's own sandbox (the task container is the boundary)", () => {
    const spec = new GrokAdapter().buildCliInvocation(provider(), 'p', {});
    expect(spec.args).not.toContain('--sandbox');
  });
});

describe('claude-code buildCliInvocation', () => {
  it('one-shot (default): prompt is a -p positional, not steerable', () => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(provider(), 'hello world', {});
    expect(spec.args).toContain('hello world');
    expect(spec.args).not.toContain('--input-format');
    expect(spec.steerable).toBeUndefined();
    expect(spec.stdinInitial).toBeUndefined();
  });

  it('steering: --input-format stream-json, prompt off argv, NDJSON stdinInitial', () => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(provider(), 'hello world', {
      steeringMode: true,
    });
    const i = spec.args.indexOf('--input-format');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(spec.args[i + 1]).toBe('stream-json');
    // prompt must NOT be a positional arg in steering mode
    expect(spec.args).not.toContain('hello world');
    expect(spec.steerable).toBe(true);
    expect(spec.stdinInitial!.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(spec.stdinInitial!.trim());
    expect(parsed.type).toBe('user');
    expect(parsed.message.role).toBe('user');
    expect(parsed.message.content[0].text).toBe('hello world');
    // amp's marker must never reach the claude binary, which has no such field.
    expect(parsed.steer).toBeUndefined();
    expect(spec.steerFlag).toBeUndefined();
  });

  it('steering NDJSON is injection-safe for quotes/newlines (JSON.stringify, not concat)', () => {
    const nasty = 'stop; do "X"\nand {y}';
    const spec = new ClaudeCodeAdapter().buildCliInvocation(provider(), nasty, {
      steeringMode: true,
    });
    // exactly one NDJSON line (the embedded newline must be escaped, not literal)
    expect(spec.stdinInitial!.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(spec.stdinInitial!.trim()).message.content[0].text).toBe(nasty);
  });
});

describe('disallowedTools threads through every claude-family adapter', () => {
  const denyAt = (args: string[]): string[] => {
    const i = args.indexOf('--disallowedTools');
    return i < 0 ? [] : args.slice(i + 1, i + 2);
  };

  it('claude-code one-shot: --disallowedTools Agent present', () => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(provider(), 'do x', {
      disallowedTools: ['Agent'],
    });
    expect(denyAt(spec.args)).toEqual(['Agent']);
  });

  it('claude-code steering: --disallowedTools Agent present', () => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(provider(), 'do x', {
      steeringMode: true,
      disallowedTools: ['Agent'],
    });
    expect(denyAt(spec.args)).toEqual(['Agent']);
  });

  it('zai: --disallowedTools Agent present', () => {
    const spec = new ZaiAdapter().buildCliInvocation(provider(), 'do x', {
      disallowedTools: ['Agent'],
    });
    expect(denyAt(spec.args)).toEqual(['Agent']);
  });

  it('ollama: --disallowedTools Agent present and ordered before --model', () => {
    const spec = new OllamaAdapter().buildCliInvocation(provider({ model: 'llama3' }), 'do x', {
      disallowedTools: ['Agent'],
    });
    expect(denyAt(spec.args)).toEqual(['Agent']);
    expect(spec.args.indexOf('--disallowedTools')).toBeLessThan(spec.args.indexOf('--model'));
  });

  it('omitted → no --disallowedTools flag (unchanged default)', () => {
    for (const spec of [
      new ClaudeCodeAdapter().buildCliInvocation(provider(), 'do x', {}),
      new ZaiAdapter().buildCliInvocation(provider(), 'do x', {}),
      new OllamaAdapter().buildCliInvocation(provider({ model: 'llama3' }), 'do x', {}),
    ]) {
      expect(spec.args).not.toContain('--disallowedTools');
    }
  });
});

describe('disableTools threads --tools "" through every claude-family adapter', () => {
  // claude's documented "disable all built-in tools" is `--tools ""` (empty value).
  const toolsValueAt = (args: string[]): string[] => {
    const i = args.indexOf('--tools');
    return i < 0 ? [] : [args[i + 1]!];
  };

  it('claude-code one-shot: --tools "" present (empty-string value)', () => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(provider(), 'do x', {
      disableTools: true,
    });
    expect(spec.args).toContain('--tools');
    expect(toolsValueAt(spec.args)).toEqual(['']);
  });

  it('claude-code steering: --tools "" present', () => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(provider(), 'do x', {
      steeringMode: true,
      disableTools: true,
    });
    expect(toolsValueAt(spec.args)).toEqual(['']);
  });

  it('zai: --tools "" present', () => {
    const spec = new ZaiAdapter().buildCliInvocation(provider(), 'do x', {
      disableTools: true,
    });
    expect(toolsValueAt(spec.args)).toEqual(['']);
  });

  it('ollama: --tools "" present, empty value ordered right before --model', () => {
    const spec = new OllamaAdapter().buildCliInvocation(provider({ model: 'llama3' }), 'do x', {
      disableTools: true,
    });
    const i = spec.args.indexOf('--tools');
    expect(i).toBeGreaterThanOrEqual(0);
    // the empty value must survive between --tools and --model, not be dropped —
    // otherwise --tools would greedily swallow --model.
    expect(spec.args[i + 1]).toBe('');
    expect(spec.args[i + 2]).toBe('--model');
  });

  it('omitted → no --tools flag (unchanged default: all tools available)', () => {
    for (const spec of [
      new ClaudeCodeAdapter().buildCliInvocation(provider(), 'do x', {}),
      new ZaiAdapter().buildCliInvocation(provider(), 'do x', {}),
      new OllamaAdapter().buildCliInvocation(provider({ model: 'llama3' }), 'do x', {}),
    ]) {
      expect(spec.args).not.toContain('--tools');
    }
  });

  it('empty-string value survives mergedArgs even with provider cliArgs present', () => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(
      provider({ cliArgs: ['--model', 'sonnet'] }),
      'do x',
      { disableTools: true },
    );
    const i = spec.args.indexOf('--tools');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(spec.args[i + 1]).toBe('');
  });
});

describe('ollama steering variant keeps --model', () => {
  it('steering args include --input-format and --model <model>', () => {
    const spec = new OllamaAdapter().buildCliInvocation(provider({ model: 'llama3' }), 'do x', {
      steeringMode: true,
    });
    expect(spec.args).toContain('--input-format');
    expect(spec.args).toContain('--model');
    expect(spec.args[spec.args.indexOf('--model') + 1]).toBe('llama3');
    expect(spec.args).not.toContain('do x');
    expect(spec.steerable).toBe(true);
  });
});

it('native Muse exec has no steering transport', () => {
  const adapter = new MuseCodeAdapter();
  expect(adapter.supportsSteering).toBe(false);
  const spec = adapter.buildCliInvocation(provider(), 'hello', { steeringMode: true });
  expect(spec.steerable).not.toBe(true);
  expect(spec.stdinInitial).toBeUndefined();
});
