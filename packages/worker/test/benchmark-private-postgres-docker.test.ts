import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared';
import { createDockerPort } from '../src/benchmark/docker-port.js';
import {
  migratePrivateDatabase,
  openSqlRunner,
  provisionPrivateDatabase,
  verifyPrivateDatabase,
} from '../src/benchmark/private-database.js';
import {
  PrivatePostgresFailure,
  startPrivatePostgres,
  type PrivatePostgres,
} from '../src/benchmark/private-postgres.js';
import {
  ResourceJournal,
  cleanupJournalled,
  resolveIdentity,
  type DockerPort,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';

/**
 * Opt-in, manual: starts the real per-observation Postgres against the local docker, provisions,
 * verifies and migrates a private database on it, and tears it down. Never pulls or builds, never
 * touches the dev stack. Every object it creates carries the owner labels and a nondefault install
 * label and is removed by its exact id. An enabled run without the image FAILS: it never skips.
 */
const enabled = process.env.BENCHMARK_PRIVATE_POSTGRES_DOCKER_TEST === '1';
const OWNER = 't867p5-test';
const IMAGE_REF = 'pgvector/pgvector:pg18';
const STEP_TIMEOUT_MS = 300_000;
const COMMAND_MS = 30_000;
const FULL_ID = /^[0-9a-f]{64}$/;
const IMAGE_ID_FORMAT = /^sha256:[0-9a-f]{64}$/;

describe.skipIf(!enabled)('benchmark private postgres against the local docker', () => {
  let identity!: OwnerIdentity;
  let installId = '';
  let journal!: ResourceJournal;
  let port!: DockerPort;
  let imageId = '';
  const ledger: string[] = [];
  const measured: Record<string, unknown> = {};

  const dk = (args: string[]) => port(args, { timeoutMs: COMMAND_MS });
  const measure = (question: string, observed: unknown): void => {
    measured[question] = observed;
  };
  const distBuilt = (): Promise<boolean> =>
    access(fileURLToPath(new URL('migrate/index.js', import.meta.resolve('@haive/database')))).then(
      () => true,
      () => false,
    );

  beforeAll(async () => {
    identity = resolveIdentity(
      { owner: OWNER, experiment: randomUUID(), observation: randomUUID() },
      'haive',
    );
    installId = identity.installId;
    journal = new ResourceJournal(identity);
    port = createDockerPort();
    const inspected = await dk(['image', 'inspect', '--format', '{{.Id}}', IMAGE_REF]);
    imageId = inspected.stdout.trim();
    if (inspected.exitCode !== 0 || !IMAGE_ID_FORMAT.test(imageId)) {
      throw new Error(`the postgres image is not present locally: ${IMAGE_REF}`);
    }
  }, STEP_TIMEOUT_MS);

  afterAll(async () => {
    const problems: string[] = [];
    for (const [question, observed] of Object.entries(measured)) {
      process.stdout.write(`measured ${question}: ${JSON.stringify(observed)}\n`);
    }
    for (const id of ledger) {
      const r = await dk(['rm', '-f', '-v', id]);
      const gone = await dk(['inspect', id]);
      if (gone.exitCode === 0)
        problems.push(`could not remove container ${id}: ${r.stderr.slice(-200)}`);
    }
    try {
      const report = await cleanupJournalled(journal, port);
      if (report.unverified.length > 0 || report.refused.length > 0) {
        problems.push('journal cleanup left unverified or refused entries');
      }
    } catch (e) {
      problems.push(`journal cleanup threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    const filter = `label=${INSTALL_LABEL}=${installId}`;
    const left = [
      await dk(['ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']),
      await dk(['network', 'ls', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']),
      await dk(['volume', 'ls', '--filter', filter, '--format', '{{.Name}}']),
    ];
    for (const r of left) {
      if (r.exitCode !== 0 || r.timedOut) problems.push('leftover listing failed');
      else if (r.stdout.trim() !== '') problems.push(`leftover objects: ${r.stdout.trim()}`);
    }
    if (problems.length > 0) throw new Error(problems.join('; '));
  }, STEP_TIMEOUT_MS);

  it(
    'starts, provisions, verifies, migrates and tears down a private postgres',
    async () => {
      const startedAt = Date.now();
      const pg: PrivatePostgres = await startPrivatePostgres({
        docker: port,
        journal,
        image: imageId,
      });
      ledger.push(pg.id);
      measure('start-to-ready-ms', Date.now() - startedAt);
      expect(pg.id).toMatch(FULL_ID);
      expect(pg.endpoint).toEqual({ host: '127.0.0.1', port: pg.port });
      const stats = await dk(['stats', '--no-stream', '--format', '{{.MemUsage}}', pg.id]);
      measure('idle-memory-usage', stats.stdout.trim());

      const admin = await openSqlRunner(pg.adminUrl);
      try {
        const db = await provisionPrivateDatabase({
          admin,
          identity,
          endpoint: pg.endpoint,
          disposableServer: true,
          endpointPolicy: { forbidden: [], resolve: async () => [] },
        });
        const sql = await openSqlRunner(db.url);
        try {
          await verifyPrivateDatabase(sql, db);
        } finally {
          await sql.end();
        }
        if (await distBuilt()) {
          const { applied } = await migratePrivateDatabase(db, { installId });
          measure('migrations-applied', applied);
          expect(applied).toBeGreaterThan(0);
        } else {
          measure('migrate-skipped', '@haive/database dist is not built');
        }
      } finally {
        await admin.end();
      }

      const torn = await pg.teardown();
      expect(torn).toEqual({ status: 'verified-absent', removed: [pg.name], unverified: [] });
      const left = await dk([
        'ps',
        '-a',
        '--no-trunc',
        '--filter',
        `id=${pg.id}`,
        '--format',
        '{{.ID}}',
      ]);
      expect(left.exitCode).toBe(0);
      expect(left.stdout.trim()).toBe('');
      ledger.splice(ledger.indexOf(pg.id), 1);
    },
    STEP_TIMEOUT_MS,
  );

  it(
    'refuses an image id docker does not have and leaves nothing',
    async () => {
      const missing = `sha256:${'0'.repeat(63)}1`;
      const failure = await startPrivatePostgres({ docker: port, journal, image: missing }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(PrivatePostgresFailure);
      expect((failure as PrivatePostgresFailure).code).toBe('postgres_image_missing');
      const left = await dk([
        'ps',
        '-a',
        '--no-trunc',
        '--filter',
        `label=${INSTALL_LABEL}=${installId}`,
        '--format',
        '{{.ID}}',
      ]);
      expect(left.stdout.trim()).toBe('');
    },
    STEP_TIMEOUT_MS,
  );
});
