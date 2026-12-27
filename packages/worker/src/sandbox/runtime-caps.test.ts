import type { Database } from '@haive/database';
import * as db from '../db.js';
import type { DockerRunner } from './docker-runner.js';
import { runInSandbox } from './sandbox-runner.js';
import { ReplyError } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigUnavailableError,
  configService,
  deriveRuntimeCaps,
  readHostResources,
} from '@haive/shared';
import {
  resolveRunnerCaps,
  resolveRuntimeWeightMb,
  resourceLimitsEnabled,
} from './runtime-caps.js';

describe('runtime caps with an unreadable config store', () => {
  afterEach(() => vi.restoreAllMocks());

  it('fails the spawn path but keeps resourceLimitsEnabled() lenient', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new ConfigUnavailableError('get'));
    await expect(resolveRunnerCaps('t')).rejects.toBeInstanceOf(ConfigUnavailableError);
    await expect(resourceLimitsEnabled()).resolves.toBe(false);
  });

  it('spawns the CLI sandbox with host caps when Redis refuses the switch read', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new ReplyError('LOADING'));
    const host = deriveRuntimeCaps(readHostResources());
    const run = vi.fn().mockResolvedValue({ exitCode: 0 });
    await runInSandbox(
      { command: 'cli', args: [] },
      { taskId: 't', image: 'test-image', docker: { run } as unknown as DockerRunner },
    );
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryLimitMb: host.perRunnerMemoryMb,
        cpuLimitMilli: Math.round(host.perRunnerCpus * 1000),
        pidsLimit: host.perRunnerPidsLimit,
      }),
    );
    await expect(resourceLimitsEnabled()).resolves.toBe(false);
  });

  it.each(['switch', 'overrides', 'neither'])(
    'keeps task pins on the caps and weight when Redis refuses %s',
    async (refusal) => {
      const enabled = vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
      if (refusal === 'switch') enabled.mockRejectedValue(new ReplyError('LOADING'));
      const read = vi.spyOn(configService, 'getNumber').mockResolvedValue(0);
      if (refusal !== 'neither') read.mockRejectedValue(new ReplyError('LOADING'));
      const findFirst = async () => ({ memoryLimitMb: 777, cpuLimitMilli: 625 });
      vi.spyOn(db, 'getDb').mockReturnValue({
        query: { tasks: { findFirst } },
      } as unknown as Database);
      await expect
        .soft(resolveRunnerCaps('t'))
        .resolves.toMatchObject({ memoryMb: 777, cpus: 0.625 });
      await expect.soft(resolveRuntimeWeightMb('t', 'app')).resolves.toBe(777);
      await expect.soft(resolveRuntimeWeightMb('t', 'ddev')).resolves.toBe(777);
    },
  );

  it('resolves null when config has not been initialized', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(
      new Error('ConfigService not initialized'),
    );
    await expect(resolveRunnerCaps('t')).resolves.toBeNull();
  });

  it('rejects when the flag is on and a cap read is unreadable', async () => {
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    vi.spyOn(configService, 'getNumber').mockRejectedValue(new ConfigUnavailableError('get'));
    await expect(resolveRunnerCaps('t')).rejects.toBeInstanceOf(ConfigUnavailableError);
  });

  it('keeps host caps when a non-config sizing read fails', async () => {
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    vi.spyOn(configService, 'getNumber').mockRejectedValue(new Error('bad sizing'));
    const host = deriveRuntimeCaps(readHostResources());
    await expect(resolveRunnerCaps('t')).resolves.toEqual({
      memoryMb: host.perRunnerMemoryMb,
      cpus: host.perRunnerCpus,
      pidsLimit: host.perRunnerPidsLimit,
    });
  });

  it('can stamp the runner weight even if sizing is still broken after the cap fallback', async () => {
    vi.spyOn(configService, 'getNumber').mockRejectedValue(new Error('bad sizing'));
    const host = deriveRuntimeCaps(readHostResources());
    await expect(resolveRuntimeWeightMb('t', 'app')).resolves.toBe(host.appWeightMb);
    await expect(resolveRuntimeWeightMb('t', 'ddev')).resolves.toBe(host.ddevWeightMb);
  });

  it('returns null without reading a cap when the flag is off', async () => {
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    const getNumber = vi.spyOn(configService, 'getNumber');
    await expect(resolveRunnerCaps('t')).resolves.toBeNull();
    expect(getNumber).not.toHaveBeenCalled();
  });
});
