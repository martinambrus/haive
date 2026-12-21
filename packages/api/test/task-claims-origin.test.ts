import { describe, expect, it, vi } from 'vitest';
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  configService: { get: async () => null, getBoolean: async () => true },
}));
vi.mock('../src/db.js', () => ({
  getDb: () => {
    throw new Error('must authenticate first');
  },
}));
const { createApiApp } = await import('../src/index.js');
describe('Proceed anyway admission', () => {
  const app = createApiApp('http://localhost:3000');
  const path = '/tasks/00000000-0000-4000-8000-000000000001/claims/proceed';
  const post = (origin?: string) =>
    app.request(path, {
      method: 'POST',
      headers: {
        host: 'localhost:3001',
        'content-type': 'application/json',
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify({ parkId: '00000000-0000-4000-8000-000000000002' }),
    });
  it('is mounted behind requireAuth and absent from PUBLIC', async () => {
    expect(
      app.routes.some((r) => r.method === 'POST' && r.path === '/tasks/:id/claims/proceed'),
    ).toBe(true);
    expect((await post('http://localhost:3000')).status).toBe(401);
    expect((await post()).status).toBe(401);
  });
  it('rejects foreign pages before reading state', async () => {
    for (const origin of ['http://localhost:5173', 'null'])
      expect((await post(origin)).status).toBe(403);
  });
});
