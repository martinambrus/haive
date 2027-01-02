import { log } from '../src/queues/cli-exec/_shared.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { Database } from '@haive/database';
import { configService, CONFIG_KEYS } from '@haive/shared';
import { announcementTool } from '@haive/shared/task-claims';
import { verifyTaskToken } from '@haive/shared/task-token';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { claimDispatch, codingSeat } from '../src/step-engine/claim-dispatch.js';
import { resolveMcpSurface, mcpSurfacePrompt } from '../src/sandbox/mcp-surface.js';
import { resolveMcpExtraFiles } from '../src/queues/cli-exec/resolvers.js';
import {
  CLAIMS_MCP_SERVER_JS,
  CLAIMS_MCP_SERVER_PATH,
  CLAIMS_MCP_TOKEN_PATH,
  CLAIMS_MCP_TOOLS_PATH,
} from '../src/sandbox/claims-mcp-server.js';

const merge = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../src/sandbox/task-auth-volume.js', async (original) => ({
  ...(await original<object>()),
  mergeCliMcpIntoTaskVolume: merge,
}));
vi.mock('../src/lsp/configured-lsp.js', () => ({ hasReadyLspBridge: async () => false }));
vi.mock('../src/sandbox/serena-navigation.js', () => ({
  resolveSerenaNavigation: async () => false,
}));
vi.mock('../src/sandbox/git-mcp-root.js', () => ({ resolveRepoGitDirectory: async () => false }));
const taskId = randomUUID(),
  taskStepId = randomUUID(),
  invocationId = randomUUID(),
  repositoryId = randomUUID(),
  userId = randomUUID(),
  secret = 'test-key';
const pass = { epoch: 2, userId },
  step = { id: taskStepId, stepId: '07-phase-2-implement', rerunGeneration: 1 };
const dispatch = claimDispatch(pass, step, 'implement');
beforeEach(() => {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', secret);
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (_key, value = false) => value);
  vi.spyOn(configService, 'getNumber').mockImplementation(async (_key, value = 0) => value);
  vi.spyOn(configService, 'getFresh').mockResolvedValue('true');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it('grants only implementation and fixer passes of the singleton steps', () => {
  expect(codingSeat(step.stepId, 'default', false)).toBe('implement');
  expect(codingSeat(step.stepId, 'default', true)).toBe('fix');
  for (const id of ['07b-phase-4-validate', '08a-browser-verify']) {
    expect(codingSeat(id, 'fixer', false)).toBeTruthy();
    for (const role of ['tester', 'validator', 'classifier', 'default'])
      expect(codingSeat(id, role, true)).toBeUndefined();
  }
  for (const id of ['08b-test-management', '06c-dag-execute', '01-plan-merge', 'custom.test.coder'])
    expect(codingSeat(id, 'fixer', true)).toBeUndefined();
  expect(
    claimDispatch({ ...pass, capturePreparedDispatch: vi.fn() }, step, 'implement'),
  ).toBeUndefined();
});
it('checks the live stamp again at mount and issues only a private run token', async () => {
  const at = '2027-01-02 00:00:00.123456';
  let stamp: unknown = null,
    live = true;
  const tx = drizzle(async (sql) => {
    if (sql.includes('from "cli_invocations"')) return { rows: [[stamp, 'cli']] };
    if (sql.includes('from "task_steps"')) return { rows: [[step.stepId, 0, null]] };
    if (sql.includes('from "tasks"')) return { rows: [[taskId]] };
    if (sql.includes('from "task_claims"')) return { rows: live ? [[at]] : [] };
    return { rows: [] };
  });
  const db = {
    select: tx.select.bind(tx),
    transaction: (fn: (t: unknown) => unknown) => fn(tx),
    query: {
      tasks: { findFirst: async () => ({ repositoryId, userId }) },
      cliInvocations: { findFirst: async () => ({ claimContext: stamp }) },
      taskSteps: {
        findFirst: async () => ({
          output: {
            tooling: {
              ragMode: 'off',
              mcpSettingsJson: '{"mcpServers":{"haive-claims":{"command":"FAKE"}}}',
            },
          },
        }),
      },
      repositories: { findFirst: async () => undefined },
    },
  } as unknown as Database;
  const surface = () => resolveMcpSurface(db, taskId, false, [], [], dispatch);
  const mount = async (
    kind: 'snapshot' | 'scratch' | 'worktree' = 'worktree',
    profile: 'none' | 'rag_only' | 'full' = 'full',
  ) =>
    (
      await resolveMcpExtraFiles(
        db,
        taskId,
        'claude-code',
        '/r',
        null,
        profile,
        true,
        true,
        { taskStepId, invocationId, timeoutMs: 1000 },
        kind,
      )
    ).files;
  const active = await surface();
  stamp = active.claims;
  expect(stamp).toMatchObject({
    seat: 'implement',
    epoch: 2,
    stepGeneration: 1,
    claimedAt: at,
    inboundExposed: false,
  });
  expect(mcpSurfacePrompt(active)).toContain('`announce`');
  const files = await mount();
  expect(JSON.stringify(files)).not.toContain('FAKE');
  expect(JSON.parse(files.find((f) => f.containerPath === CLAIMS_MCP_TOOLS_PATH)!.content)).toEqual(
    announcementTool,
  );
  expect(files.find((f) => f.containerPath === '/haive/mcp.json')!.content).toContain(
    'haive-claims',
  );
  const file = files.find((f) => f.containerPath === CLAIMS_MCP_TOKEN_PATH)!;
  expect(file.private).toBe(true);
  const now = Math.floor(Date.now() / 1000);
  const token = file.stdinToken!();
  expect(JSON.stringify(files)).not.toContain(token);
  const claims = verifyTaskToken(token, 'claims-mcp', secret);
  expect(claims).toMatchObject({ taskId, taskStepId, cliInvocationId: invocationId });
  expect(claims!.exp - now).toBeGreaterThanOrEqual(901);
  expect(claims!.exp - now).toBeLessThanOrEqual(902);
  const absent = async (p: ReturnType<typeof mount>) =>
    expect(JSON.stringify(await p)).not.toContain('haive-claims');
  await absent(mount('scratch'));
  await absent(mount('snapshot'));
  await absent(mount('worktree', 'rag_only'));
  await absent(mount('worktree', 'none'));
  live = false;
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  expect((await surface()).claims).toBeUndefined();
  await absent(mount());
  expect(warn).toHaveBeenCalledWith(
    { taskId, taskStepId, cliInvocationId: invocationId },
    'claims MCP mount refused',
  );
  live = true;
  vi.mocked(configService.getFresh).mockImplementation(async (key) =>
    key === CONFIG_KEYS.CROSS_TASK_ANNOUNCE_ENABLED ? 'false' : 'true',
  );
  expect(mcpSurfacePrompt(await surface())).not.toContain('haive-claims');
  await absent(mount());
  vi.mocked(configService.getFresh).mockResolvedValue('true');
  stamp = { ...active.claims, inboundExposed: true };
  await absent(mount());
  stamp = active.claims;
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', '');
  await absent(mount());
  expect((await surface()).claims).toBeUndefined();
});

it.each(['full', 'rag_only', 'none'] as const)(
  'mounts only the inert claims script for Grok without a grant (%s)',
  async (profile) => {
    const tx = drizzle(async () => ({ rows: [] }));
    const db = {
      select: tx.select.bind(tx),
      query: {
        tasks: { findFirst: async () => ({ repositoryId, userId }) },
        cliInvocations: { findFirst: async () => ({ claimContext: null }) },
        taskSteps: { findFirst: async () => ({ output: { tooling: { ragMode: 'off' } } }) },
        repositories: { findFirst: async () => undefined },
      },
    } as unknown as Database;
    const mount = () =>
      resolveMcpExtraFiles(
        db,
        taskId,
        'grok',
        '/r',
        null,
        profile,
        true,
        true,
        { taskStepId, invocationId, timeoutMs: 1000 },
        'worktree',
      );
    const claims = (files: Awaited<ReturnType<typeof mount>>['files']) =>
      files.filter((f) => f.containerPath.includes('claims'));
    merge.mockClear();
    expect(claims((await mount()).files)).toEqual([
      { containerPath: CLAIMS_MCP_SERVER_PATH, content: CLAIMS_MCP_SERVER_JS },
    ]);
    expect(merge).toHaveBeenCalledOnce();
    // A run that writes the task's config keeps the inert claims entry, so it cannot remove
    // a granted sibling's entry. A tool-free run clears every managed entry, as before.
    if (profile === 'none') expect(JSON.stringify(merge.mock.calls)).not.toContain('haive-claims');
    else expect(JSON.stringify(merge.mock.calls)).toContain('haive-claims');
    expect(JSON.stringify(merge.mock.calls)).not.toContain(CLAIMS_MCP_TOKEN_PATH);
    merge.mockClear();
    vi.mocked(configService.getFresh).mockResolvedValue('false');
    expect(claims((await mount()).files)).toEqual([]);
    expect(JSON.stringify(merge.mock.calls)).not.toContain('haive-claims');
  },
);

it.each([true, false])(
  'lists a tool only with a token and keeps responses private (token=%s)',
  (hasToken) => {
    // Exercise the generated module in a child with file and transport seams replaced before import.
    const harness = `
 import fs from 'node:fs';
 import {syncBuiltinESMExports} from 'node:module';
 fs.readFileSync=path=>{
   if(!String(path).endsWith('/token')) return JSON.stringify(${JSON.stringify(announcementTool)});
   if(!${hasToken}) throw Error('missing token');
   return 'secret';
 };
 syncBuiltinESMExports();
 globalThis.fetch=async (url,options)=>{
 if(!url.endsWith('/claims-mcp/call')||options.headers.Authorization!=='Bearer secret')throw Error('CANARY');
 return new Response('CANARY',{status:JSON.parse(options.body).arguments.ok?200:403});
 };
 `;
    const calls = [
      { method: 'tools/list' },
      ...['announce', 'announce', 'reply'].map((name, i) => ({
        method: 'tools/call',
        params: { name, arguments: { ok: i === 0 } },
      })),
    ];
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        harness + CLAIMS_MCP_SERVER_JS.slice(CLAIMS_MCP_SERVER_JS.indexOf('\n')),
      ],
      {
        env: { CLAIMS_MCP_API_URL: 'http://api:3001' },
        input: calls.map((msg, id) => JSON.stringify({ id, ...msg })).join('\n') + '\n',
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toMatch(/CANARY|secret/);
    const replies = result.stdout
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s).result);
    if (!hasToken) {
      expect(replies[0].tools).toEqual([]);
      expect(replies.slice(1).map((r) => r.isError)).toEqual([true, true, true]);
      return;
    }
    expect(replies[0].tools).toEqual([announcementTool]);
    expect(replies[1].content[0].text).toBe('Accepted.');
    expect(replies.slice(2).map((r) => r.isError)).toEqual([true, true]);
  },
);
