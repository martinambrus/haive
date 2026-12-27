import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import { resolveMcpExtraFiles } from '../src/queues/cli-exec/resolvers.js';
import { createSandboxSpawner } from '../src/queues/cli-exec/exec-core.js';
import { GEMINI_OWNED_SETTINGS_PATH } from '../src/queues/cli-exec/gemini-project-settings.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { forgetGeminiSettings } from '../src/sandbox/gemini-settings.js';
import { emptyMcpSurface, resolveMcpSurface } from '../src/sandbox/mcp-surface.js';
import { expandPrivateCopies, runInSandbox } from '../src/sandbox/sandbox-runner.js';
import {
  mergeGeminiMcpIntoSettings,
  resolveTaskAuthMounts,
} from '../src/sandbox/task-auth-volume.js';

vi.mock('../src/sandbox/task-auth-volume.js', async (original) => ({
  ...(await original<object>()),
  mergeGeminiMcpIntoSettings: vi.fn(async () => true),
}));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<object>()),
  runInSandbox: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
}));
vi.mock('../src/sandbox/mcp-surface.js', async (original) => ({
  ...(await original<object>()),
  resolveMcpSurface: vi.fn(),
}));

const flag = '--allowed-mcp-server-names';
const sentinel = '__haive_no_mcp__';
const spec = new GeminiAdapter().buildCliInvocation(
  { cliArgs: null, envVars: null } as never,
  'hello',
  {
    transportPolicy: {
      model: 'test',
      effort: null,
      nativeWebDenied: false,
      toolsOff: false,
      mcp: 'inherit',
    },
  },
);
const project = { command: 'project', args: ["'quoted'"], env: { KEY: 'private' } };
const resolve = (profile: 'full' | 'rag_only' | 'none') =>
  resolveMcpExtraFiles(
    null as never,
    'task',
    'gemini',
    '/haive/workdir',
    null,
    profile,
    false,
    true,
  );

beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  vi.spyOn(configService, 'getNumber').mockImplementation(async (_key, value) => value!);
  vi.mocked(resolveMcpSurface).mockImplementation(async (_db, _task, ragOnly) => ({
    ...emptyMcpSurface(),
    userServers: ragOnly ? {} : { docs: project, 'bad,name': {}, '--option': {}, [sentinel]: {} },
  }));
  vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
    exists: true,
    imageId: 'sha256:' + 'a'.repeat(64),
  });
  vi.spyOn(defaultDockerRunner, 'run').mockResolvedValue({
    exitCode: 0,
    stdout:
      '{"advanced":{"ignoreLocalEnv":true},"skills":{"disabled":["kept"]},"mcpServers":{"image":{}}}',
    stderr: '',
    durationMs: 1,
    timedOut: false,
  });
});
afterEach(() => {
  forgetGeminiSettings();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function launch(mcp: Awaited<ReturnType<typeof resolve>>, input = spec) {
  await createSandboxSpawner(
    null,
    'image',
    null,
    '/haive/workdir',
    null,
    [],
    mcp.files,
    resolveTaskAuthMounts('gemini', 'task'),
    'task',
    null,
    mcp.extraArgs,
    null,
    undefined,
    false,
    undefined,
    undefined,
    mcp.geminiServers,
  )(input);
  const [sent, options] = vi.mocked(runInSandbox).mock.calls.at(-1)!;
  const file = sent.extraFiles?.find((f) => f.containerPath === GEMINI_OWNED_SETTINGS_PATH);
  expect(file?.rootOwned).toBe(true);
  expect(sent.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(GEMINI_OWNED_SETTINGS_PATH);
  const system = JSON.parse(file!.content);
  expect(system.skills.disabled).toEqual(['kept']);
  return { sent, system, seed: expandPrivateCopies(options!.extraMounts!).seed };
}

it('only requests legacy cleanup on the shared home, even with a nonempty profile', async () => {
  await resolve('full');
  expect(mergeGeminiMcpIntoSettings).toHaveBeenCalledExactlyOnceWith('task', {}, undefined, {
    clear: true,
  });
});

it('boots siblings after both preparations with only their own servers and the run definition winning', async () => {
  const full = await resolve('full');
  const limited = await resolve('rag_only');
  const runs = [await launch(full), await launch(limited)];
  expect(defaultDockerRunner.run).toHaveBeenCalledTimes(1);
  const root = mkdtempSync(join(tmpdir(), 'gemini-siblings-'));
  try {
    for (const dir of ['source/0', 'source/1']) mkdirSync(join(root, dir), { recursive: true });
    const shared = {
      selectedAuthType: 'fixture',
      mcpServers: { docs: { command: 'home' }, personal: {}, filesystem: { command: 'old' } },
    };
    const source = join(root, 'source/1/settings.json');
    writeFileSync(source, JSON.stringify(shared));
    for (const [i, { sent, system, seed }] of runs.entries()) {
      const home = join(root, 'home-' + i);
      for (const dir of ['.config/gemini', '.gemini'])
        mkdirSync(join(home, dir), { recursive: true });
      execFileSync('sh', [
        '-c',
        seed.replaceAll('/haive/private-copy', join(root, 'source')).replaceAll('/home/node', home),
      ]);
      const user = JSON.parse(readFileSync(join(home, '.gemini/settings.json'), 'utf8'));
      expect(user.selectedAuthType).toBe('fixture');
      expect(user.mcpServers.personal).toEqual({});
      // Gemini 0.74.1 resolves the user definition first even under an allowlist.
      const effective = { ...system.mcpServers, ...user.mcpServers };
      const names = Object.keys(system.mcpServers);
      expect(names.sort()).toEqual(i ? ['filesystem'] : ['docs', 'filesystem']);
      expect(sent.args.slice(-2)).toEqual([flag, Object.keys(system.mcpServers).join(',')]);
      for (const name of names) expect(effective[name]).toEqual(system.mcpServers[name]);
      if (!i) expect(effective.docs).toEqual(project);
    }
    expect(JSON.parse(readFileSync(source, 'utf8'))).toEqual(shared);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('refuses a failed preparation before spawn', async () => {
  const none = await resolve('none');
  vi.mocked(defaultDockerRunner.run).mockResolvedValueOnce({
    exitCode: 1,
    stdout: '',
    stderr: 'private',
    timedOut: false,
    durationMs: 1,
  });
  await expect(launch(none)).rejects.toMatchObject({ name: 'GeminiSettingsPreparationError' });
  expect(runInSandbox).not.toHaveBeenCalled();
});

it('uses a nonempty sentinel for no servers', async () => {
  const { sent, system } = await launch(await resolve('none'));
  expect(system.mcpServers).toEqual({});
  expect(sent.args.slice(-2)).toEqual([flag, sentinel]);
});

it.each(['--allowed-mcp-server-names=personal', '--allowedMcpServerNames', '--'])(
  'refuses a conflicting raw argument %s without a stamp',
  async (arg) => {
    const input = { ...spec, transportPolicy: undefined, args: [arg, ...spec.args] };
    await expect(launch(await resolve('full'), input)).rejects.toThrow(/allowlist/i);
    expect(runInSandbox).not.toHaveBeenCalled();
  },
);

it('verifies exactly one matching allowlist, owned path and file against the resolved inventory', () => {
  const geminiServers = { docs: project };
  const file = {
    containerPath: GEMINI_OWNED_SETTINGS_PATH,
    rootOwned: true,
    content: JSON.stringify({ mcpServers: geminiServers }),
  };
  const args = [...spec.args, flag, 'docs'];
  const delivered = {
    command: spec.command,
    args,
    env: { ...spec.env, GEMINI_CLI_SYSTEM_SETTINGS_PATH: GEMINI_OWNED_SETTINGS_PATH },
    files: [file],
    geminiServers,
  };
  const verify = (change: object) =>
    verifyDeliveredPolicy(spec.transportPolicy!, { ...delivered, ...change });
  expect(verify({}).enforcement).toBe('verified');
  for (const change of [
    { args: spec.args },
    { args: [...args, flag, 'docs'] },
    { args: [...spec.args, flag, 'docs,extra'] },
    { env: {} },
    { files: [] },
    { files: [{ ...file, rootOwned: false }] },
    { files: [{ ...file, content: '{"mcpServers":{"docs":{}}}' }] },
  ])
    expect(() => verify(change)).toThrow();
});
