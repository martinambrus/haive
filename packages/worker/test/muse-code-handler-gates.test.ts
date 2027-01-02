// Command: controls authored before implementation; pnpm --filter @haive/worker test test/muse-code-handler-gates.test.ts
import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { configService, CONFIG_KEYS } from '@haive/shared';
const effects = vi.hoisted(() => ({ image: vi.fn(), secrets: vi.fn() }));
vi.mock('../src/queues/cli-exec/images.js', async (original) => ({
  ...(await original<object>()),
  ensureProviderSandboxImage: effects.image,
}));
vi.mock('../src/secrets/provider-secrets.js', async (original) => ({
  ...(await original<object>()),
  resolveProviderSecrets: effects.secrets,
}));
import { handleProbeJob, handleLoginCreateJob } from '../src/queues/cli-exec/handlers.js';
import { MuseCodeUnavailableError } from '../src/orchestrator/muse-code-availability.js';
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
it.each(['probe', 'login'])(
  'refuses gated %s before secrets or images with a typed error',
  async (kind) => {
    const userId = '00000000-0000-4000-8000-000000000001';
    vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
      key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : '[]',
    );
    const db = {
      query: { cliProviders: { findFirst: async () => ({ id: 'p', userId, name: 'muse-code' }) } },
    } as unknown as Database;
    const pending =
      kind === 'probe'
        ? handleProbeJob(db, { providerId: 'p', userId, targetMode: 'cli' })
        : handleLoginCreateJob(db, { providerId: 'p', userId });
    await expect(pending).rejects.toBeInstanceOf(MuseCodeUnavailableError);
    expect(effects.image).not.toHaveBeenCalled();
    expect(effects.secrets).not.toHaveBeenCalled();
  },
);
