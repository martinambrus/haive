import { describe, expect, it, vi } from 'vitest';
import { Socket } from 'node:net';
const services = vi.hoisted(() => ({
  database: vi.fn(() => {
    throw new Error('Forbidden database');
  }),
  redis: vi.fn(() => {
    throw new Error('Forbidden Redis');
  }),
  executor: vi.fn(() => {
    throw new Error('Forbidden model executor');
  }),
  boot: vi.fn(() => {
    throw new Error('Forbidden worker boot import');
  }),
  queue: vi.fn(() => {
    throw new Error('Forbidden queue initialization import');
  }),
}));
vi.mock('postgres', () => ({ default: services.database }));
vi.mock('ioredis', () => ({ default: services.redis, Redis: services.redis }));
vi.mock('../src/index.js', () => services.boot());
vi.mock('../src/bootstrap.js', () => services.boot());
vi.mock('../src/queues/task-queue.js', () => services.queue());
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  executeByKind: services.executor,
  executeCliSpec: services.executor,
}));
import { authoredPacket } from './support/benchmark-authoring.js';
describe('offline authored/restoration entry imports', () => {
  it('imports and prepares typed seeds without network, DB, Redis, executor, worker boot or queues', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Forbidden network'));
    const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('Forbidden socket');
    });
    try {
      const { decodeAuthoring } = await import('../src/benchmark/authored-inputs.js');
      const { createSeedReader, deriveUnitSeeds } = await import('../src/benchmark/seed-reader.js');
      const { validateBundleHeader } = await import('../src/benchmark/restore-unit.js');
      const packet = authoredPacket();
      const loaded = decodeAuthoring(packet.authoring, packet);
      const reader = await createSeedReader(deriveUnitSeeds(loaded, 'triage-a'));
      reader.assertComplete([]);
      expect(typeof validateBundleHeader).toBe('function');
      expect(fetch).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      connect.mockRestore();
    }
  });
});
