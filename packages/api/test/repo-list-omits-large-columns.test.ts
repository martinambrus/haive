import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock('../src/middleware/maintenance.js', () => ({
  requireNewWorkAllowed: async (_c: any, next: any) => next(),
  admitNewWork: async () => {},
  assertNewWorkAllowed: async () => {},
}));
vi.mock('../src/queues.js', async (original) => ({
  ...(await original<any>()),
  getRepoQueue: () => ({ add: async () => ({ id: 'queued' }) }),
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
}));

import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { repoRoutes } from '../src/routes/repos.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const REPO = '00000000-0000-4000-8000-0000000000b1';
const MARKER = 'render-context-marker-4f1c';
const RULES_MARKER = 'agent-rules-override-marker-9b2e';

const app = new Hono<AppEnv>();
app.route('/', repoRoutes);
app.onError(errorHandler);

/** Every select the list makes (task counts, onboarding facts, artifact dates) finds nothing. */
function noRows(): unknown {
  const query: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'groupBy', 'orderBy', 'limit'])
    query[method] = () => query;
  query.then = (ok: (rows: unknown[]) => unknown, bad: (err: unknown) => unknown) =>
    Promise.resolve([]).then(ok, bad);
  return query;
}

/** One repository holding both large columns. A route's query runs through the fake's own
 *  `findMany` (the list) or `findFirst` (one repository), which return the columns that query
 *  names, as Postgres sends them; `fetched` keeps those rows, since the route drops from the
 *  response what it does not ship. The list's other queries are the ones the fake has no builder
 *  for. */
function setup() {
  const fake = createFakeDb({
    repositories: schema.repositories,
    repoUploads: schema.repoUploads,
    auditEvents: schema.auditEvents,
    projectStateOutbox: schema.projectStateOutbox,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'repo',
    status: 'ready',
    source: 'local_path',
    writable: false,
    fileTree: ['src/a.ts', 'src/b.ts', 'docs/readme.md'],
    renderContext: {
      projectInfo: { name: MARKER },
      framework: 'drupal',
      acceptedAgentIds: ['code-reviewer'],
      customAgentSpecs: [],
      lspLanguages: [],
      rtkChoiceRecorded: true,
    },
    agentRulesOverride: `${RULES_MARKER}\n`,
    projectToolingConsent: { marker: randomBytes(16).toString('hex') },
  });
  const fetched: Record<string, unknown>[] = [];
  h.db = {
    ...fake.db,
    // Populate the returned database column even on newly created rows, so omission is exercised.
    transaction: async (fn: any) =>
      fake.db.transaction((tx) =>
        fn({
          ...tx,
          insert: (table: any) => ({
            values: (values: any) =>
              tx
                .insert(table)
                .values(
                  table === schema.repositories
                    ? { ...values, projectToolingConsent: { marker: 'private-consent' } }
                    : values,
                ),
          }),
        }),
      ),
    query: {
      ...fake.db.query,
      repositories: {
        findMany: async (opts?: Record<string, unknown>) => {
          const rows = await fake.db.query.repositories.findMany(opts);
          fetched.push(...rows);
          return rows;
        },
        findFirst: async (opts?: Record<string, unknown>) => {
          const row = await fake.db.query.repositories.findFirst(opts);
          if (row) fetched.push(row);
          return row;
        },
      },
    },
    select: noRows,
  };
  return { fake, fetched };
}

describe('listing repositories', () => {
  it('leaves out the render context and the file tree, which the list polls every 5 seconds', async () => {
    const { fake } = setup();
    const stored = fake.rows(schema.repositories)[0]!;
    expect(stored.renderContext).not.toBeNull();
    expect(stored.fileTree).not.toBeNull();

    const res = await app.request('/');

    expect(res.status).toBe(200);
    const text = await res.text();
    const { repositories } = JSON.parse(text) as { repositories: Record<string, unknown>[] };
    expect(repositories).toHaveLength(1);
    const repo = repositories[0]!;
    expect(repo.id).toBe(REPO);
    expect(repo.name).toBe('repo');
    expect(repo).not.toHaveProperty('renderContext');
    expect(repo).not.toHaveProperty('fileTree');
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain('src/a.ts');
  });

  it('does not fetch the render context at all, only the tree the list reads its paths from', async () => {
    const { fetched } = setup();

    expect((await app.request('/')).status).toBe(200);

    expect(fetched).toHaveLength(1);
    expect(fetched[0]).not.toHaveProperty('renderContext');
    expect(fetched[0]).toHaveProperty('fileTree');
  });

  it('leaves out the AGENTS.md rules override, up to 64 KiB, and does not fetch it', async () => {
    const { fake, fetched } = setup();
    expect(fake.rows(schema.repositories)[0]!.agentRulesOverride).toBe(`${RULES_MARKER}\n`);

    const res = await app.request('/');

    expect(res.status).toBe(200);
    const text = await res.text();
    const { repositories } = JSON.parse(text) as { repositories: Record<string, unknown>[] };
    expect(repositories[0]).not.toHaveProperty('agentRulesOverride');
    expect(text).not.toContain(RULES_MARKER);
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).not.toHaveProperty('agentRulesOverride');
  });

  it('still ships the top-level paths the list renders, read from the tree it leaves out', async () => {
    setup();

    const res = await app.request('/');

    const { repositories } = (await res.json()) as { repositories: { topLevelPaths: string[] }[] };
    expect(repositories[0]!.topLevelPaths).toEqual(['docs', 'src']);
  });
});

describe('reading one repository', () => {
  it('leaves out the render context and the file tree, which no caller of it reads', async () => {
    const { fake } = setup();
    const stored = fake.rows(schema.repositories)[0]!;
    expect(stored.renderContext).not.toBeNull();
    expect(stored.fileTree).not.toBeNull();

    const res = await app.request(`/${REPO}`);

    expect(res.status).toBe(200);
    const text = await res.text();
    const { repository } = JSON.parse(text) as { repository: Record<string, unknown> };
    expect(repository).not.toHaveProperty('renderContext');
    expect(repository).not.toHaveProperty('fileTree');
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain('src/a.ts');
  });

  it('does not fetch either of them', async () => {
    const { fetched } = setup();

    expect((await app.request(`/${REPO}`)).status).toBe(200);

    expect(fetched).toHaveLength(1);
    expect(fetched[0]).not.toHaveProperty('renderContext');
    expect(fetched[0]).not.toHaveProperty('fileTree');
  });

  it('leaves out the AGENTS.md rules override, up to 64 KiB, and does not fetch it', async () => {
    const { fake, fetched } = setup();
    expect(fake.rows(schema.repositories)[0]!.agentRulesOverride).toBe(`${RULES_MARKER}\n`);

    const res = await app.request(`/${REPO}`);

    expect(res.status).toBe(200);
    const text = await res.text();
    const { repository } = JSON.parse(text) as { repository: Record<string, unknown> };
    expect(repository).not.toHaveProperty('agentRulesOverride');
    expect(text).not.toContain(RULES_MARKER);
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).not.toHaveProperty('agentRulesOverride');
  });

  it('still ships the fields its callers read', async () => {
    setup();

    const res = await app.request(`/${REPO}`);

    const { repository } = (await res.json()) as { repository: Record<string, unknown> };
    expect(repository).toMatchObject({
      id: REPO,
      name: 'repo',
      status: 'ready',
      source: 'local_path',
      writable: false,
    });
  });
});

for (const path of ['/', `/${REPO}`])
  it(`omits installation-local tooling consent from ${path}`, async () => {
    const { fake, fetched } = setup();
    expect(fake.rows(schema.repositories)[0]!.projectToolingConsent).not.toBeNull();
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('projectToolingConsent');
    expect(fetched[0]).not.toHaveProperty('projectToolingConsent');
  });

it('omits installation-local tooling consent from POST /', async () => {
  const { fake } = setup();
  const res = await app.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'blank', name: 'new-repo' }),
  });
  expect(res.status).toBe(201);
  expect(fake.rows(schema.repositories).at(-1)?.projectToolingConsent).toBeTruthy();
  expect(await res.text()).not.toContain('projectToolingConsent');
});
it('omits installation-local tooling consent from PATCH /:id/exclusions', async () => {
  const { fake } = setup();
  const res = await app.request(`/${REPO}/exclusions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopeExcludeGlobs: [] }),
  });
  expect(res.status).toBe(200);
  expect(fake.rows(schema.repositories)[0]?.projectToolingConsent).toBeTruthy();
  expect(await res.text()).not.toContain('projectToolingConsent');
});
it('omits installation-local tooling consent from upload /complete', async () => {
  const { fake } = setup();
  const root = await mkdtemp(join(tmpdir(), 'omitted-upload-'));
  const id = randomUUID();
  const dir = join(root, '_uploads', USER);
  const archivePath = join(dir, `${id}.zip.partial`);
  vi.stubEnv('REPO_STORAGE_ROOT', root);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(archivePath, 'archive');
    fake.insert(schema.repoUploads, {
      id,
      userId: USER,
      name: 'upload',
      filename: 'upload.zip',
      archiveFormat: 'zip',
      totalSize: 7,
      bytesReceived: 7,
      chunkSize: 7,
      archivePath,
      status: 'uploading',
    });
    const res = await app.request(`/upload/${id}/complete`, { method: 'POST' });
    expect(res.status).toBe(201);
    expect(fake.rows(schema.repositories).at(-1)?.projectToolingConsent).toBeTruthy();
    expect(await res.text()).not.toContain('projectToolingConsent');
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
