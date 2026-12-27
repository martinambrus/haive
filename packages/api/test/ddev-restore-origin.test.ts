import { describe, expect, it, vi } from 'vitest';

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  configService: { get: async () => null, getBoolean: async () => true },
}));
vi.mock('../src/db.js', () => ({ getDb: () => ({}) }));

const { createApiApp } = await import('../src/index.js');

describe('a DDEV decision', () => {
  const app = createApiApp('http://localhost:3000');
  const post = (origin?: string) =>
    app.request('/tasks/00000000-0000-4000-8000-000000000001/ddev/resolve-restore', {
      method: 'POST',
      headers: { host: 'localhost:3001', ...(origin ? { origin } : {}) },
    });

  it('from another page is refused before anything else reads it', async () => {
    for (const origin of ['http://localhost:5173', 'null']) {
      const res = await post(origin);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'Refused a request from another page' });
    }
  });

  it('DDEV from the app itself is past the origin gate: the route asks for a login instead', async () => {
    expect((await post('http://localhost:3000')).status).toBe(401);
  });
});
