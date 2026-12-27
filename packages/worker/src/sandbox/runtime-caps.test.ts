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

  it('keeps a switch refusal retryable if it occurs at spawn after admission', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new ReplyError('LOADING'));
    await expect(resolveRunnerCaps('t')).rejects.toMatchObject({ retryable: true });
    await expect(resourceLimitsEnabled()).resolves.toBe(false);
  });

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
