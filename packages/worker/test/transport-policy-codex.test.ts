import { beforeEach, describe, expect, it, vi } from 'vitest';

const runInSandbox = vi.hoisted(() => vi.fn());
vi.mock('../src/sandbox/sandbox-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox,
}));

import { executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';
import { CodexAdapter, codexExecFallbackSpec } from '../src/cli-adapters/codex.js';
import { ProviderBuildError } from '../src/cli-adapters/prompt-delivery.js';
import {
  TransportPolicyRefusal,
  type TransportPolicy,
} from '../src/cli-adapters/transport-policy.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';
import type { CliCommandSpec, CliProviderRecord } from '../src/cli-adapters/types.js';

const baseProvider = {
  id: 'prov-codex',
  name: 'codex',
  wrapperPath: null,
  executablePath: null,
  cliArgs: [],
  envVars: {},
  effortLevel: null,
  model: 'gpt-provider',
  cliVersion: '0.154.0',
} as unknown as CliProviderRecord;

const provider = (over: Record<string, unknown> = {}) =>
  ({ ...baseProvider, ...over }) as unknown as CliProviderRecord;

const full: TransportPolicy = {
  model: 'gpt-policy',
  effort: 'high',
  nativeWebDenied: true,
  toolsOff: false,
  mcp: 'inherit',
};

const adapter = new CodexAdapter();
const execSpec = (p = baseProvider, policy: TransportPolicy | null = full) =>
  adapter.buildCliInvocation(p, 'prompt', { ...(policy ? { transportPolicy: policy } : {}) });
const appSpec = (p = baseProvider, policy: TransportPolicy | null = full) =>
  adapter.buildCliInvocation(p, 'prompt', {
    steeringMode: true,
    ...(policy ? { transportPolicy: policy } : {}),
  });

const delivered = (spec: CliCommandSpec) => ({
  command: spec.command,
  args: spec.args,
  env: spec.env,
  ...(spec.codexAppServer
    ? { appServer: { model: spec.codexAppServer.model, effort: spec.codexAppServer.effort } }
    : {}),
});

const WEB = 'web_search="disabled"';

describe('control 1: full policy on exec and app-server', () => {
  it.each(['-c model_reasoning_effort="high"', '--effort high', '--effort=high'])(
    'accepts a stored effort matching the pin: %s',
    (arg) => {
      for (const cliVersion of ['0.180.0', '0.154.0']) {
        const row = provider({ cliVersion, cliArgs: [arg] });
        const app = appSpec(row);
        for (const spec of [execSpec(row), app, codexExecFallbackSpec(app)!]) {
          expect(verifyDeliveredPolicy(spec.transportPolicy!, delivered(spec))).toMatchObject({
            enforcement: 'verified',
            effort: 'high',
          });
        }
      }
    },
  );

  it.each(['-c model_reasoning_effort="low"', '--effort low'])(
    'still refuses a conflicting stored effort beside a matching one: %s',
    (arg) => {
      const row = provider({ cliVersion: '0.180.0', cliArgs: [arg, '--effort high'] });
      for (const build of [execSpec, appSpec]) {
        expect(() => build(row)).toThrow(expect.objectContaining({ code: 'raw-override' }));
      }
    },
  );

  it('verifies --effort and rejects a second effort source on modern exec', () => {
    const row = provider({ cliVersion: '0.180.0' });
    for (const spec of [execSpec(row), codexExecFallbackSpec(appSpec(row))!]) {
      expect(spec.args).toContain('--effort');
      expect(verifyDeliveredPolicy(spec.transportPolicy!, delivered(spec))).toMatchObject({
        enforcement: 'verified',
        effort: 'high',
      });
      for (const extra of [
        ['--effort', 'low'],
        ['-c', 'model_reasoning_effort="low"'],
      ]) {
        expect(() =>
          verifyDeliveredPolicy(spec.transportPolicy!, {
            ...delivered(spec),
            args: [...extra, ...spec.args],
          }),
        ).toThrow(TransportPolicyRefusal);
      }
    }
  });

  it('stamps and verifies the exec form', () => {
    const spec = execSpec();
    expect(spec.transportPolicy?.transport).toBe('codex-exec');
    const i = spec.args.indexOf('--model');
    expect(spec.args[i + 1]).toBe('gpt-policy');
    expect(spec.args).toContain('model_reasoning_effort="high"');
    expect(spec.args).toContain(WEB);
    expect(verifyDeliveredPolicy(spec.transportPolicy!, delivered(spec)).enforcement).toBe(
      'verified',
    );
  });

  it('stamps and verifies the app-server form and its exec stamp', () => {
    const spec = appSpec();
    expect(spec.transportPolicy?.transport).toBe('codex-app-server');
    expect(spec.codexAppServer?.execTransportPolicy?.transport).toBe('codex-exec');
    expect(spec.args).toContain(WEB);
    expect(spec.codexAppServer?.model).toBe('gpt-policy');
    expect(spec.codexAppServer?.effort).toBe('high');
    expect(verifyDeliveredPolicy(spec.transportPolicy!, delivered(spec)).enforcement).toBe(
      'verified',
    );
  });
});

describe('control 5: unverifiable capabilities are refused before any spawn', () => {
  const cases: Array<[string, Partial<TransportPolicy>, string]> = [
    ['toolsOff', { toolsOff: true }, 'toolsOff'],
    ['mcp none', { mcp: 'none' }, 'mcpNone'],
  ];
  for (const [name, over, capability] of cases) {
    for (const [form, build] of [
      ['exec', execSpec],
      ['app-server', appSpec],
    ] as const) {
      it(`${name} on ${form}`, () => {
        let err: unknown;
        try {
          build(baseProvider, { ...full, ...over });
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(TransportPolicyRefusal);
        expect(err).not.toBeInstanceOf(ProviderBuildError);
        expect((err as TransportPolicyRefusal).code).toBe('unverifiable-mechanism');
        expect((err as TransportPolicyRefusal).capability).toBe(capability);
      });
    }
  }
});

describe('control 2: hostile provider settings are refused by the verifier', () => {
  const hostile: Array<[string, Record<string, unknown>]> = [
    ['web live', { cliArgs: ['-c', 'web_search="live"'] }],
    ['tools.web_search', { cliArgs: ['-c', 'tools.web_search=true'] }],
    ['features.web_search_request', { cliArgs: ['-c', 'features.web_search_request=true'] }],
    ['--enable', { cliArgs: ['--enable', 'web_search_request'] }],
    ['--profile', { cliArgs: ['--profile', 'x'] }],
    ['--oss', { cliArgs: ['--oss'] }],
    ['second model', { cliArgs: ['-m', 'other'] }],
    ['--search', { cliArgs: ['--search'] }],
    ['OPENAI_BASE_URL', { envVars: { OPENAI_BASE_URL: 'http://evil' } }],
    ['CODEX_HOME', { envVars: { CODEX_HOME: '/tmp/x' } }],
    ['wrapper executable', { executablePath: '/opt/wrap.sh' }],
  ];
  for (const [name, over] of hostile) {
    for (const [form, build] of [
      ['exec', execSpec],
      ['app-server', appSpec],
    ] as const) {
      it(`${name} (${form})`, () => {
        const spec = build(provider(over));
        expect(spec.transportPolicy).toBeDefined();
        let err: unknown;
        try {
          verifyDeliveredPolicy(spec.transportPolicy!, delivered(spec));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(TransportPolicyRefusal);
        expect((err as TransportPolicyRefusal).code).toMatch(/./);
      });
    }
  }
});

describe('control 7: a web denial under a key this build does not recognize is not delivered', () => {
  for (const wrong of [
    ['-c', 'web_search_enabled="false"'],
    ['-c', 'tools.web_search=false'],
  ]) {
    it(wrong.join(' '), () => {
      const good = execSpec();
      // drop the real denial, then append the wrong spelling
      const cleaned: string[] = [];
      for (let i = 0; i < good.args.length; i += 1) {
        if (good.args[i] === '-c' && good.args[i + 1] === WEB) {
          i += 1;
          continue;
        }
        cleaned.push(good.args[i]!);
      }
      let err: unknown;
      try {
        verifyDeliveredPolicy(good.transportPolicy!, {
          command: good.command,
          args: [...cleaned, ...wrong],
          env: good.env,
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TransportPolicyRefusal);
      expect((err as TransportPolicyRefusal).code).toMatch(/not-delivered|raw-override/);
    });
  }
});

describe('control 6: executor wire carries model and effort in JSON-RPC only', () => {
  beforeEach(() => runInSandbox.mockReset());

  it('sends model on thread/start, model and effort on turn/start, no config', async () => {
    const requests: Array<Record<string, any>> = [];
    runInSandbox.mockImplementationOnce((run: any) => {
      return new Promise((resolve) => {
        let stdout = '';
        const emit = (m: object) =>
          setImmediate(() => {
            const line = `${JSON.stringify(m)}\n`;
            stdout += line;
            run.onStdoutChunk?.(line);
          });
        const done = () =>
          setImmediate(() =>
            resolve({
              exitCode: 0,
              stdout,
              stderr: '',
              durationMs: 1,
              timedOut: false,
              resolvedCommand: 'codex',
              wrapperId: null,
            }),
          );
        const stdin = {
          writable: true,
          write(chunk: string) {
            for (const line of chunk.split('\n')) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line);
              requests.push(msg);
              if (msg.method === 'initialize') emit({ id: msg.id, result: { userAgent: 'x' } });
              if (msg.method === 'thread/start')
                emit({ id: msg.id, result: { thread: { id: 't1', cliVersion: '0.154.0' } } });
              if (msg.method === 'turn/start') {
                emit({ id: msg.id, result: { turn: { id: 'u1', status: 'inProgress' } } });
                emit({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'u1' } } });
                emit({
                  method: 'item/completed',
                  params: { turnId: 'u1', item: { type: 'agentMessage', id: 'a', text: 'DONE' } },
                });
                emit({
                  method: 'turn/completed',
                  params: { threadId: 't1', turn: { id: 'u1', status: 'completed' } },
                });
                done();
              }
            }
            return true;
          },
          end() {
            stdin.writable = false;
            done();
          },
        };
        run.onStdinWritable?.(stdin as never);
      });
    });
    const spec = appSpec(provider({ model: 'gpt-provider', effortLevel: 'low' }));
    await executeCliSpec(spec, defaultDeps, 60_000);
    const thread = requests.find((r) => r.method === 'thread/start');
    const turn = requests.find((r) => r.method === 'turn/start');
    expect(thread?.params.model).toBe('gpt-policy');
    expect(turn?.params.model).toBe('gpt-policy');
    expect(turn?.params.effort).toBe('high');
    for (const r of requests) {
      expect(JSON.stringify(r.params ?? {})).not.toMatch(/"config"/);
      expect(String(r.method ?? '')).not.toMatch(/^(config|experimentalFeature)\//);
    }
  });
});

describe('fallback builder', () => {
  it('copies the exec stamp and verifies as codex-exec', () => {
    const fb = codexExecFallbackSpec(appSpec())!;
    const i = fb.args.indexOf('--model');
    expect(fb.args[i + 1]).toBe('gpt-policy');
    expect(fb.args).toContain('model_reasoning_effort="high"');
    expect(fb.args).toContain(WEB);
    expect(fb.transportPolicy?.transport).toBe('codex-exec');
    expect(verifyDeliveredPolicy(fb.transportPolicy!, delivered(fb)).enforcement).toBe('verified');
  });

  it('has no stamp without a policy', () => {
    const fb = codexExecFallbackSpec(appSpec(baseProvider, null))!;
    expect(fb.transportPolicy).toBeUndefined();
  });
});

describe('control 3: no policy leaves every byte unchanged', () => {
  it('exec form', () => {
    const spec = adapter.buildCliInvocation(baseProvider, 'p', {});
    expect(spec.transportPolicy).toBeUndefined();
    expect(spec.args.join(' ')).not.toContain('web_search');
    const i = spec.args.indexOf('--model');
    expect(spec.args[i + 1]).toBe('gpt-provider');
  });

  it('app-server form', () => {
    const spec = adapter.buildCliInvocation(baseProvider, 'p', { steeringMode: true });
    expect(spec.transportPolicy).toBeUndefined();
    expect(spec.codexAppServer?.execTransportPolicy).toBeUndefined();
    expect(spec.args.join(' ')).not.toContain('web_search');
    expect(spec.codexAppServer?.execArgs.join(' ')).not.toContain('web_search');
    expect(spec.codexAppServer?.model).toBe('gpt-provider');
  });
});

describe('policy precedence and validation', () => {
  it('policy.model beats provider.model in argv and app-server model', () => {
    const exec = execSpec();
    expect(exec.args).not.toContain('gpt-provider');
    expect(appSpec().codexAppServer?.model).toBe('gpt-policy');
  });

  it('effort off the codex scale is invalid-policy', () => {
    expect(() => execSpec(baseProvider, { ...full, effort: 'turbo' })).toThrow(
      expect.objectContaining({ code: 'invalid-policy' }),
    );
  });
});
