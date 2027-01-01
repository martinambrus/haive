import { buildMcpConfigForCli } from '../src/sandbox/mcp-config.js';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';
import { isAuthProbeSupported } from '../src/cli-adapters/auth-probe.js';
import { isCliSetupTokenSupported } from '../src/cli-adapters/setup-token-command.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService, CONFIG_KEYS } from '@haive/shared';
import {
  assertMuseCodeDispatchAvailable,
  MuseCodeUnavailableError,
} from '../src/orchestrator/muse-code-availability.js';
const snapshots = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error('snapshot effect');
  }),
);
vi.mock('../src/repo/committed-snapshot.js', () => ({ resolveTaskCommittedSnapshots: snapshots }));
import {
  resolveDispatch,
  resolveTaskDispatch,
  type DispatchRequest,
} from '../src/orchestrator/dispatcher.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
const owner = '00000000-0000-4000-8000-0000000000a1';
const other = '00000000-0000-4000-8000-0000000000b1';
afterEach(() => vi.restoreAllMocks());
describe('worker Muse Code dispatch admission', () => {
  it.each([
    ['[]', owner, false],
    [JSON.stringify([other]), owner, false],
    [JSON.stringify([owner]), owner, true],
    [JSON.stringify([owner]), other, false],
    ['broken', owner, false],
  ])('checks persisted task and provider owner %s %s', async (ids, taskOwner, allowed) => {
    const fake = createFakeDb({ tasks: schema.tasks, cliProviders: schema.cliProviders });
    fake.insert(schema.tasks, { id: '00000000-0000-4000-8000-0000000000c1', userId: taskOwner });
    fake.insert(schema.cliProviders, {
      id: '00000000-0000-4000-8000-0000000000d1',
      userId: owner,
      name: 'muse-code',
    });
    vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
      key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : ids,
    );
    const admission = assertMuseCodeDispatchAvailable(
      fake.db as unknown as Database,
      '00000000-0000-4000-8000-0000000000c1',
      '00000000-0000-4000-8000-0000000000d1',
    );
    if (allowed) await expect(admission).resolves.toBeUndefined();
    else await expect(admission).rejects.toBeInstanceOf(MuseCodeUnavailableError);
  });
  it('does not read config or task for an existing provider', async () => {
    const fake = createFakeDb({ cliProviders: schema.cliProviders });
    fake.insert(schema.cliProviders, {
      id: '00000000-0000-4000-8000-0000000000d1',
      userId: owner,
      name: 'muse',
    });
    const read = vi.spyOn(configService, 'getFresh');
    await assertMuseCodeDispatchAvailable(
      fake.db as unknown as Database,
      '00000000-0000-4000-8000-0000000000c1',
      '00000000-0000-4000-8000-0000000000d1',
    );
    expect(read).not.toHaveBeenCalled();
  });
});

describe('dispatch refuses before snapshot preparation', () => {
  it('refuses a selected unavailable native row before any preparation', async () => {
    const fake = createFakeDb({ tasks: schema.tasks, cliProviders: schema.cliProviders });
    const taskId = '00000000-0000-4000-8000-0000000000c1';
    const id = '00000000-0000-4000-8000-0000000000d1';
    fake.insert(schema.tasks, { id: taskId, userId: owner });
    fake.insert(schema.cliProviders, { id, userId: owner, name: 'muse-code' });
    vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
      key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : '[]',
    );
    snapshots.mockClear();
    await expect(
      resolveTaskDispatch(fake.db as unknown as Database, taskId, {
        providers: [{ id, name: 'muse-code' } as CliProviderRecord],
        preferredProviderId: id,
      } as DispatchRequest),
    ).rejects.toThrow('Muse Code');
    expect(snapshots).not.toHaveBeenCalled();
  });
});

it('keeps native execution, MCP, probe and login unsupported while retaining legacy execution', () => {
  expect(cliAdapterRegistry.has('muse')).toBe(true);
  expect(cliAdapterRegistry.has('muse-code')).toBe(false);
  expect(isAuthProbeSupported('muse-code')).toBe(false);
  expect(isCliSetupTokenSupported('muse-code')).toBe(false);
  expect(
    buildMcpConfigForCli('muse-code', [{ name: 'test', command: 'node', args: [] }]),
  ).toBeNull();
  expect(buildMcpConfigForCli('muse-code', [], '/home/claude', {}, true)).toBeNull();
});

it('refuses an allowed explicit Muse Code choice before preparing another CLI', async () => {
  const fake = createFakeDb({ tasks: schema.tasks, cliProviders: schema.cliProviders });
  const taskId = '00000000-0000-4000-8000-0000000000c1';
  const id = '00000000-0000-4000-8000-0000000000d1';
  fake.insert(schema.tasks, { id: taskId, userId: owner });
  fake.insert(schema.cliProviders, { id, userId: owner, name: 'muse-code' });
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
    key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : JSON.stringify([owner]),
  );
  snapshots.mockClear();
  await expect(
    resolveTaskDispatch(fake.db as unknown as Database, taskId, {
      providers: [
        { id, name: 'muse-code', enabled: true },
        { id: 'legacy', name: 'muse', enabled: true },
      ] as CliProviderRecord[],
      preferredProviderId: id,
    } as DispatchRequest),
  ).resolves.toMatchObject({
    mode: 'skip',
    reason: expect.stringContaining('no execution adapter'),
  });
  expect(snapshots).not.toHaveBeenCalled();
});

it('pure dispatch refuses an explicit native pick without an adapter', () => {
  expect(
    resolveDispatch({
      providers: [
        { id: 'native', name: 'muse-code', enabled: true },
        { id: 'legacy', name: 'muse', enabled: true },
      ] as CliProviderRecord[],
      preferredProviderId: 'native',
      input: { kind: 'prompt', prompt: 'work', capabilities: [] },
      invokeOpts: {},
    }),
  ).toMatchObject({ mode: 'skip', reason: expect.stringContaining('no execution adapter') });
});
