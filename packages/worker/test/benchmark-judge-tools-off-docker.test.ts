import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { INSTALL_LABEL } from '@haive/shared';
import {
  JUDGE_EXEC_LIMITS,
  buildJudgeSpec,
  type JudgeProfile,
} from '../src/benchmark/judge-exec.js';
import { createToolUsageTally } from '../src/cli-executor/tool-usage.js';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const enabled = process.env.BENCHMARK_JUDGE_TOOLS_OFF_DOCKER_TEST === '1';
const IMAGE = process.env.BENCHMARK_JUDGE_TOOLS_OFF_IMAGE;
const OWNER = 's5c3-test';
const OWNER_LABEL = 'haive.benchmark.owner';
const FULL_ID = /^[a-f0-9]{64}$/;

const PROFILE: JudgeProfile = {
  transport: 'claude-code',
  cli: 'claude',
  adapter: 'claude-code',
  requestedModel: 'claude-opus-5-5',
  servedModel: 'claude-opus-5-5',
  effort: 'high',
  effortSource: 'step',
  cliVersion: '2.1.348',
  imageIdentity: `sha256:${'a'.repeat(64)}`,
  build: 'build-1',
  configSha256: 'b'.repeat(64),
  credentialRef: 'lease-ref-1',
  limits: { ...JUDGE_EXEC_LIMITS },
};

type Frame = Record<string, unknown>;
const frames = (stdout: string): Frame[] =>
  stdout.split('\n').flatMap((line) => {
    try {
      const v: unknown = JSON.parse(line);
      return v !== null && typeof v === 'object' ? [v as Frame] : [];
    } catch {
      return [];
    }
  });
const tallyOf = (stdout: string) => {
  const tally = createToolUsageTally({ workdir: null });
  for (const f of frames(stdout)) {
    if (isInit(f)) tally.claudeInit(f);
    else tally.claudeEvent(f);
  }
  return tally.finalize('stream');
};
const isInit = (f: Frame) => f.type === 'system' && f.subtype === 'init';

describe.skipIf(!enabled)('judge tools-off argv against the pinned claude binary (offline)', () => {
  it('exposes no tools and no MCP servers before any authentication, and the control sees tools', async (context) => {
    const inspected = IMAGE
      ? await spawnAndCollect('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE], {
          timeoutMs: 15_000,
        }).catch(() => null)
      : null;
    if (!IMAGE || !inspected || inspected.exitCode !== 0) {
      context.skip(
        'BENCHMARK_JUDGE_TOOLS_OFF_IMAGE is unset or not present locally; no pull/build permitted',
      );
      return;
    }
    const image = inspected.stdout.trim();
    const install = `bench_s5c3_${randomBytes(8).toString('hex')}`;
    const prompt = 'Judge: reply with the word ok.';
    const spec: CliCommandSpec = buildJudgeSpec({
      built: { prompt, promptSha256: sha256(prompt) },
      profile: PROFILE,
    });
    expect(spec.stdinPrompt).toBeUndefined();
    for (const name of Object.keys(spec.env))
      expect(name).not.toMatch(/KEY|TOKEN$|SECRET|PASSWORD|CREDENTIAL/i);

    const docker = (args: string[], timeoutMs = 20_000) =>
      spawnAndCollect('docker', args, { timeoutMs });
    const created: { id: string; name: string }[] = [];

    const run = async (label: string, args: string[]) => {
      const name = `${install}-${label}`;
      const made = await docker([
        'create',
        '--pull',
        'never',
        '--network',
        'none',
        '--user',
        '1000:1000',
        '--tmpfs',
        '/tmp/h:rw,size=64m,mode=1777',
        '-e',
        'HOME=/tmp/h',
        ...Object.entries(spec.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
        '--label',
        `${OWNER_LABEL}=${OWNER}`,
        '--label',
        `${INSTALL_LABEL}=${install}`,
        '--name',
        name,
        image,
        spec.command,
        ...args,
      ]);
      const id = made.stdout.trim();
      expect(made.exitCode).toBe(0);
      expect(id).toMatch(FULL_ID);
      created.push({ id, name });
      const out = await docker(['start', '-a', id], 120_000);
      return { ...out, id };
    };

    try {
      const positive = await run('on', spec.args);
      const initOn = frames(positive.stdout).filter(isInit);
      expect(initOn.length).toBeGreaterThan(0);
      expect(initOn[0]!.tools).toEqual([]);
      expect(initOn[0]!.mcp_servers).toEqual([]);
      for (const f of frames(positive.stdout).filter((x) => x.type === 'assistant')) {
        const content = (f.message as { content?: { type?: string }[] } | undefined)?.content ?? [];
        expect(content.some((b) => b.type === 'tool_use')).toBe(false);
      }
      const usageOn = tallyOf(positive.stdout);
      expect(usageOn.coverage).toBe('full');
      expect(usageOn.loaded).not.toBeNull();
      expect(usageOn.loaded!.toolCount).toBe(0);
      expect(usageOn.loaded!.mcpServers).toEqual([]);
      expect(usageOn.tools).toEqual({});
      expect(usageOn.mcp).toEqual([]);
      expect(usageOn.subagents).toEqual([]);
      const result = frames(positive.stdout).find((f) => f.type === 'result');
      if (result) expect(result.is_error).toBe(true);

      const at = spec.args.indexOf('--tools');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(spec.args[at + 1]).toBe('');
      const withoutFlag = spec.args.filter((_, i) => i !== at && i !== at + 1);
      const control = await run('control', withoutFlag);
      const initControl = frames(control.stdout).filter(isInit);
      expect(initControl.length).toBeGreaterThan(0);
      const usageControl = tallyOf(control.stdout);
      expect(usageControl.loaded).not.toBeNull();
      expect(usageControl.loaded!.toolCount).toBeGreaterThan(0);
      const tools = initControl[0]!.tools;
      expect(Array.isArray(tools) && tools.length > 0).toBe(true);
    } finally {
      for (const { id, name } of created) {
        const label = await docker([
          'inspect',
          '--format',
          `{{index .Config.Labels "${INSTALL_LABEL}"}}|{{index .Config.Labels "${OWNER_LABEL}"}}|{{.Name}}`,
          id,
        ]);
        if (label.stdout.trim() === `${install}|${OWNER}|/${name}`) {
          const removed = await docker(['rm', '-f', id]);
          expect(removed.exitCode).toBe(0);
        }
        const left = await docker([
          'ps',
          '-a',
          '--no-trunc',
          '--filter',
          `id=${id}`,
          '--format',
          '{{.ID}}',
        ]);
        expect(left.stdout.trim()).toBe('');
        console.log(`container ${id} name ${name} removed-and-absent`);
      }
    }
  });
});
