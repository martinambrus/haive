import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema, type Database } from '@haive/database';
import { declareDepsStep } from '../src/step-engine/steps/env-replicate/01-declare-deps.js';
import type {
  DeclareDepsDetect,
  DeclareDepsFormValues,
} from '../src/step-engine/steps/env-replicate/01-declare-deps.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

// 02-generate-dockerfile relinks tasks onto each other's env templates, so the row
// apply() finds via getTaskEnvTemplate can define OTHER tasks' environments too.
// Rewriting a changed definition into it would switch their php/database/webserver
// with no event and force each of them to rebuild.

interface Harness {
  ctx: StepContext;
  updated: Record<string, unknown>[];
  inserted: Record<string, unknown>[];
}

function makeHarness(
  existing: { id: string; baseImage: string; declaredDeps: Record<string, unknown> } | null,
  sharingTaskIds: string[],
  repo: { lspServers?: string[] | null; providerName?: string } = {},
): Harness {
  const providers = repo.providerName
    ? [{ id: 'p-1', name: repo.providerName, enabled: true, createdAt: new Date(0) }]
    : [];
  const updated: Record<string, unknown>[] = [];
  const inserted: Record<string, unknown>[] = [];
  const db = {
    query: {
      tasks: {
        findFirst: vi.fn(async () => ({
          envTemplateId: existing?.id ?? null,
          repositoryId: 'repo-1',
        })),
      },
      envTemplates: { findFirst: vi.fn(async () => existing ?? undefined) },
    },
    // Provider resolution has no configured providers in this fixture. Other callers:
    // the repositories row (ends in .limit(1)) and
    // liveTasksSharingEnvTemplate (awaits the .where() directly).
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => [
            {
              lspServerVersions: null,
              chromeDevtoolsMcpVersion: null,
              lspServers: repo.lspServers ?? null,
            },
          ],
          then: (resolve: (rows: { id: string }[]) => unknown) =>
            resolve(
              table === schema.cliProviders ? providers : sharingTaskIds.map((id) => ({ id })),
            ),
        }),
      }),
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: () => {
          updated.push(v);
          // appendStepWarning reads the row back.
          return Object.assign(Promise.resolve(), { returning: async () => [v] });
        },
      }),
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => {
          inserted.push(v);
          return [{ id: 'tpl-forked' }];
        },
      }),
    }),
  } as unknown as Database;
  const ctx = {
    taskId: 'task-1',
    userId: 'user-1',
    cliProviderId: null,
    db,
    logger: { info: vi.fn() },
  } as unknown as StepContext;
  // linkTaskToEnvTemplate goes through the same update() mock, without declaredDeps.
  return { ctx, updated, inserted };
}

const detected = {
  runtimes: [],
  containerTool: 'ddev',
  webserver: 'apache-fpm',
  ddevProjectName: null,
  database: { kind: 'mariadb', version: '10.11' },
  suggestedLsp: [],
  cliSupportsLsp: false,
} as unknown as DeclareDepsDetect;

const formValues = {
  runtimes: ['php'],
  phpVersion: '5.6',
  containerTool: 'ddev',
  webserver: 'apache-fpm',
  databaseKind: 'mariadb',
  databaseVersion: '10.11',
  preinstallDeps: true,
  browserTesting: true,
  extraPackages: '',
} as DeclareDepsFormValues;

function run(h: Harness) {
  return declareDepsStep.apply(h.ctx, {
    detected,
    formValues,
    iteration: 0,
    previousIterations: [],
  } as Parameters<typeof declareDepsStep.apply>[1]);
}

const NGINX_DEPS = { containerTool: 'ddev', webserver: 'nginx-fpm' };

describe('01-declare-deps apply on a shared env template', () => {
  it.each([
    ['none', ['php'], true],
    ['ddev', ['php'], false],
    ['none', ['node'], false],
  ] as const)(
    'persists Composer drivers for %s with %j: %s',
    async (containerTool, runtimes, persists) => {
      const h = makeHarness(null, []);
      await declareDepsStep.apply(h.ctx, {
        detected: { ...detected, phpDatabaseExtensions: ['pgsql', 'sqlite3'] },
        formValues: { ...formValues, containerTool, runtimes: [...runtimes] },
        iteration: 0,
        previousIterations: [],
      } as Parameters<typeof declareDepsStep.apply>[1]);
      const deps = h.inserted[0]?.declaredDeps as Record<string, unknown>;
      if (persists) expect(deps.phpDatabaseExtensions).toEqual(['pgsql', 'sqlite3']);
      else expect(deps).not.toHaveProperty('phpDatabaseExtensions');
    },
  );

  it('invalidates saved Dockerfile and image when Composer drivers change', async () => {
    const probe = makeHarness(null, []);
    const args = {
      detected,
      formValues: { ...formValues, containerTool: 'none' },
      iteration: 0,
      previousIterations: [],
    } as Parameters<typeof declareDepsStep.apply>[1];
    await declareDepsStep.apply(probe.ctx, args);
    const deps = probe.inserted[0]?.declaredDeps as Record<string, unknown>;
    const h = makeHarness({ id: 'tpl-solo', baseImage: 'ubuntu:24.04', declaredDeps: deps }, []);
    await declareDepsStep.apply(h.ctx, {
      ...args,
      detected: { ...detected, phpDatabaseExtensions: ['sqlite3'] },
    });
    expect(h.updated[0]).toMatchObject({
      generatedDockerfile: null,
      builtImageId: null,
      lastBuiltAt: null,
      dockerfileHash: null,
      declaredDeps: { phpDatabaseExtensions: ['sqlite3'] },
    });
  });

  it('forks a row of its own when the shared definition would change', async () => {
    const h = makeHarness(
      { id: 'tpl-shared', baseImage: 'ubuntu:24.04', declaredDeps: NGINX_DEPS },
      ['task-2'],
    );
    const out = await run(h);
    expect(out.envTemplateId).toBe('tpl-forked');
    expect(h.inserted).toHaveLength(1);
    expect((h.inserted[0]?.declaredDeps as Record<string, unknown>).webserver).toBe('apache-fpm');
    // The shared row keeps its own definition; only the task link is written.
    expect(h.updated.some((u) => 'declaredDeps' in u)).toBe(false);
  });

  it('writes in place when no other live task shares the row', async () => {
    const h = makeHarness(
      { id: 'tpl-solo', baseImage: 'ubuntu:24.04', declaredDeps: NGINX_DEPS },
      [],
    );
    const out = await run(h);
    expect(out.envTemplateId).toBe('tpl-solo');
    expect(h.inserted).toEqual([]);
    expect((h.updated[0]?.declaredDeps as Record<string, unknown>).webserver).toBe('apache-fpm');
  });

  it('writes in place on a shared row when the definition is unchanged', async () => {
    // Capture what apply() builds from these form values, then feed it back as the
    // shared row's deps: an unchanged re-declaration redefines nothing, so there is
    // nothing to protect the sharers from.
    const probe = makeHarness(
      { id: 'tpl-solo', baseImage: 'ubuntu:24.04', declaredDeps: NGINX_DEPS },
      [],
    );
    await run(probe);
    const sameDeps = probe.updated[0]?.declaredDeps as Record<string, unknown>;

    const h = makeHarness({ id: 'tpl-shared', baseImage: 'ubuntu:24.04', declaredDeps: sameDeps }, [
      'task-2',
    ]);
    const out = await run(h);
    expect(out.envTemplateId).toBe('tpl-shared');
    expect(h.inserted).toEqual([]);
  });
});

describe('01-declare-deps apply drops the repository language-server selection', () => {
  const warnings = (h: Harness) =>
    h.updated
      .filter((v) => 'warningMessage' in v)
      .map((v) => new PgDialect().sqlToQuery(v.warningMessage as SQL).params.join(' '));

  async function declare(providerName: string, lspServers: string[] | null) {
    const h = makeHarness(null, [], { providerName, lspServers });
    await run(h);
    return { h, deps: h.inserted[0]!.declaredDeps as { lspServers: string[] } };
  }

  it('says so when the task CLI has no Claude plugin', async () => {
    const { h, deps } = await declare('codex', ['intelephense', 'vtsls']);
    expect(deps.lspServers).toEqual([]);
    expect(warnings(h)).toHaveLength(1);
    expect(warnings(h)[0]).toContain('intelephense, vtsls');
    expect(warnings(h)[0]).toContain('Codex');
    expect(warnings(h)[0]).toContain('not installed in the environment image');
    expect(warnings(h)[0]).toContain('Serena');
  });

  it.each([
    ['codex', ['vtsls']],
    ['amp', ['intelephense']],
  ] as const)('does not promise PHP navigation to %s with %j', async (name, servers) => {
    const { h } = await declare(name, [...servers]);
    expect(warnings(h)).toHaveLength(1);
    expect(warnings(h)[0]).not.toContain('Serena');
  });

  it('is silent when the CLI installs the selection', async () => {
    // vtsls, not PHP: a PHP-only selection would go on to the composed-LSP adoption decision.
    const { h, deps } = await declare('claude-code', ['vtsls']);
    expect(deps.lspServers).toEqual(['vtsls']);
    expect(warnings(h)).toEqual([]);
  });

  it.each([null, []])('is silent when the repository selected nothing (%j)', async (servers) => {
    const { h } = await declare('codex', servers);
    expect(warnings(h)).toEqual([]);
  });
});
