import { expect, it, vi } from 'vitest';
import { publishCliSteer } from '../src/queues/cli-stream-publisher.js';

const h = vi.hoisted(() => {
  const pipeline = {
    xadd: vi.fn().mockReturnThis(),
    expire: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([]),
  };
  return { pipeline };
});
vi.mock('../src/redis.js', () => ({
  getRedis: () => ({ multi: () => h.pipeline }),
}));

it.each([undefined, false] as const)(
  'publishes steer delivery evidence (%s) on the existing stream',
  async (delivered) => {
    h.pipeline.xadd.mockClear();
    await publishCliSteer('run', {
      id: 's',
      text: 'Continue',
      ...(delivered === false ? { delivered } : {}),
    });
    expect(h.pipeline.xadd).toHaveBeenCalledExactlyOnceWith(
      'cli-stream:run',
      'MAXLEN',
      '~',
      5000,
      '*',
      'stream',
      'steer',
      'id',
      's',
      'text',
      'Continue',
      ...(delivered === false ? ['delivered', 'false'] : []),
    );
  },
);
