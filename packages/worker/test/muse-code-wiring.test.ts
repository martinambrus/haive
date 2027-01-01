import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { interpretCliFailure } from '../src/queues/cli-exec/exec-core.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import {
  CLI_TIMEOUT_HEADLINE,
  CLI_PREEMPTED_HEADLINE,
} from '../src/queues/cli-exec/failure-class.js';
import { runSequentialSubAgent } from '../src/cli-executor/sub-agent-runner.js';
import type { PreparedInvocation } from '../src/queues/cli-exec/invocation-contracts.js';
import type { CliCommandSpec, SubAgentInvocation } from '../src/cli-adapters/types.js';
const stdout = readFileSync(
  new URL('./fixtures/muse-code/1.5.5-R11585.1/jsonl/echo-plain.jsonl', import.meta.url),
  'utf8',
);
const spec: CliCommandSpec = {
  command: 'muse',
  args: ['exec', '--model', 'requested'],
  env: {},
  outputFormat: 'muse-code-jsonl',
};
const result = (text: string) => ({
  stdout: text,
  stderr: '',
  exitCode: 0,
  durationMs: 1,
  timedOut: false,
});
function prepared(text: string): PreparedInvocation {
  return {
    spec,
    limits: { timeoutMs: 100 },
    sinks: { chunk: async () => {} },
    runtime: {
      image: null,
      workdir: '/haive/workdir',
      mountRoot: '/haive/workdir',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (spec, image) => ({ spec, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: { open: async () => ({ steer: null }), scheduleSoftTimeout: async () => null },
      spawner: async (_spec, options) => {
        options.onStdoutChunk?.(text);
        return result(text);
      },
    },
  };
}
const invocation: SubAgentInvocation = {
  mode: 'sequential',
  steps: [],
  synthesis: { id: 'synthesis', prompt: 'local', expectJsonOutput: false },
};
describe('Muse output wiring without an adapter registration', () => {
  it('uses the same final answer and zero usage in kernel and sequential paths', async () => {
    const out = await executePreparedInvocation(prepared(stdout));
    const seq = await runSequentialSubAgent(
      invocation,
      () => spec,
      async () => result(stdout),
    );
    expect(out.rawOutput).toBe('echo: T1055 local echo only');
    expect(seq.synthesis).toBe(out.rawOutput);
    expect(out.tokenUsage?.inputTokens).toBe(0);
    expect(out.toolUsage?.coverage).toBe('none');
    expect(seq.requestUsage.inputConvention).toBe('unknown');
    expect(out.errorMessage).toBeNull();
  });
  it.each([
    '',
    'plain crash diagnostic',
    stdout
      .split('\n')
      .filter((l) => !l.includes('run.terminal.completed'))
      .join('\n'),
  ])('refuses missing terminals in both paths (%#)', async (text) => {
    const out = await executePreparedInvocation(prepared(text));
    const seq = await runSequentialSubAgent(
      invocation,
      () => spec,
      async () => result(text),
    );
    expect(out.rawOutput).toBe('');
    expect(out.parsedOutput).toBeNull();
    expect(out.errorMessage).toContain('without a terminal');
    expect(seq.exitCode).toBe(1);
    expect(seq.synthesis).toBeNull();
  });
  it('honors a synthetic failure terminal even when the process exits zero', async () => {
    const events = stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const terminal = events.find((e) => e.payload_type === 'run.terminal.completed');
    terminal.payload_type = 'run.terminal.failed';
    terminal.payload.terminal = 'failed';
    const out = await executePreparedInvocation(
      prepared(events.map((e) => JSON.stringify(e)).join('\n')),
    );
    expect(out.rawOutput).toBe('');
    expect(out.errorMessage).toContain('run.terminal.failed');
  });
  it('keeps usage labels in billed evidence and requested in argv, without a served identity', async () => {
    const events = stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    events.find((e) => e.payload_type === 'run.usage').payload.models[0].model = 'usage-label';
    const input = prepared(events.map((e) => JSON.stringify(e)).join('\n'));
    const models: unknown[] = [];
    input.sinks.model = (e) => models.push(e);
    const out = await executePreparedInvocation(input);
    expect(out.modelIdentity).toEqual({
      requested: 'requested',
      served: null,
      billed: ['usage-label'],
      source: 'provider-config',
      match: 'unknown',
    });
    expect(models).toEqual([
      { channel: 'billed', model: 'usage-label', source: 'muse-code-jsonl' },
    ]);
  });
  it('keeps ignored JSONL out of failure display and provider scans on a nonzero exit', async () => {
    const input = prepared(
      JSON.stringify({
        id: 'ignored',
        record_type: 'event',
        payload_type: 'future.tool',
        payload: { text: '401 authentication failed' },
      }),
    );
    const spawn = input.runtime.spawner;
    input.runtime.spawner = async (...args) => ({ ...(await spawn(...args)), exitCode: 1 });
    const out = await executePreparedInvocation(input);
    expect(out.errorMessage).toBe('cli exited with code 1');
    expect(out.errorMessage).not.toContain('authentication');
    expect(out.providerErrorScan).toBe('');
  });
});

// Synthetic process failures; no vendor failure envelope is claimed.
describe('Muse process failure precedence', () => {
  it.each([CLI_TIMEOUT_HEADLINE, CLI_PREEMPTED_HEADLINE, 'spawn failed', 'superseded run'])(
    'preserves exec-core error %s in both paths',
    async (error) => {
      const input = prepared('');
      const spawn = async () => ({ ...result(''), exitCode: null, error });
      input.runtime.spawner = spawn;
      const out = await executePreparedInvocation(input);
      const seq = await runSequentialSubAgent(invocation, () => spec, spawn);
      expect(out.errorMessage).toBe(error);
      expect(seq.trace[0]?.error).toBe(error);
    },
  );
  it.each(['401 authentication failed', '429 rate limit exceeded'])(
    'keeps stderr cause and classifier scan: %s',
    async (stderr) => {
      const text = JSON.stringify({
        record_type: 'event',
        payload_type: 'future.tool',
        payload: { text: 'untrusted model JSONL' },
      });
      const input = prepared(text);
      input.runtime.spawner = async (_spec, options) => {
        options.onStdoutChunk?.(text);
        return { ...result(text), exitCode: 2, stderr };
      };
      const out = await executePreparedInvocation(input);
      expect(out.errorMessage).toBe(stderr);
      expect(out.providerErrorScan).toBe(stderr);
    },
  );
  it('prefers a synthetic failure terminal over stderr noise on a nonzero exit, in both paths', async () => {
    const events = stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const terminal = events.find((e) => e.payload_type === 'run.terminal.completed');
    terminal.payload_type = 'run.terminal.failed';
    terminal.payload.terminal = 'failed';
    const text = events.map((e) => JSON.stringify(e)).join('\n');
    const input = prepared(text);
    const spawn = input.runtime.spawner;
    input.runtime.spawner = async (...args) => ({
      ...(await spawn(...args)),
      exitCode: 1,
      stderr: 'stderr noise',
    });
    const out = await executePreparedInvocation(input);
    const seq = await runSequentialSubAgent(
      invocation,
      () => spec,
      async () => ({ ...result(text), exitCode: 1, stderr: 'stderr noise' }),
    );
    expect(out.errorMessage).toContain('run.terminal.failed');
    expect(seq.trace[0]?.error).toContain('run.terminal.failed');
  });
  it('surfaces a sequential stderr-only nonzero exit', async () => {
    const seq = await runSequentialSubAgent(
      invocation,
      () => spec,
      async () => ({
        ...result(''),
        exitCode: 1,
        stderr: 'local models experiment disabled',
      }),
    );
    expect(seq.trace[0]?.error).toBe('local models experiment disabled');
    expect(seq.synthesis).toBeNull();
  });
});

it('prefixes exit-2 guidance without dropping Muse diagnostics', () => {
  const diagnostic = 'parser diagnostic\nsecond line';
  expect(
    interpretCliFailure(
      { exitCode: 2, rawOutput: null, parsedOutput: null, errorMessage: diagnostic },
      'muse-code',
    ),
  ).toBe('Muse Code rejected an invalid invocation (exit 2).\n' + diagnostic);
});
