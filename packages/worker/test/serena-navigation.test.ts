import { type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Database } from '@haive/database';
import { describe, expect, it, vi } from 'vitest';
import type { DockerRunner } from '../src/sandbox/docker-runner.js';
import {
  probeSerenaImage,
  recordNavigationEvent,
  resolveSerenaNavigation,
  serenaOffFiles,
  serenaSelected,
} from '../src/sandbox/serena-navigation.js';
import {
  SERENA_MCP_IMAGE_LABEL,
  SERENA_MCP_OFF_MARKER,
  SERENA_MCP_VERSION,
} from '../src/sandbox/serena-mcp-pin.js';

const HIT = {
  providerName: 'codex' as const,
  ragOnly: false,
  hasWorktree: true,
  lspServers: ['php'],
};

describe('serenaSelected', () => {
  it('selects an eligible worktree run of a PHP repository', () => {
    expect(serenaSelected(HIT)).toBe(true);
  });

  it.each([
    ['an ineligible provider', { providerName: 'claude-code' as const }],
    ['a rag-only run', { ragOnly: true }],
    ['a run without a worktree', { hasWorktree: false }],
    ['a selection without PHP', { lspServers: ['typescript'] }],
    ['no selection', { lspServers: null }],
    ['an unknown selection key', { lspServers: ['php', 'cobol'] }],
  ])('refuses %s', (_name, over) => {
    expect(serenaSelected({ ...HIT, ...over })).toBe(false);
  });
});

let images = 0;
const nextImage = () => `sha256:image-${++images}`;

type RunResult = Awaited<ReturnType<DockerRunner['run']>>;
const ran = (over: Partial<RunResult> = {}) =>
  ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, ...over }) as RunResult;

function runnerFor(
  imageId: string | null,
  run: () => Promise<RunResult> = async () => ran(),
  version: string | undefined = SERENA_MCP_VERSION,
) {
  const spy = vi.fn(run);
  return {
    spy,
    runner: {
      inspect: async () => ({
        exists: imageId !== null,
        imageId,
        labels: version === undefined ? {} : { [SERENA_MCP_IMAGE_LABEL]: version },
      }),
      run: spy,
    } as unknown as DockerRunner,
  };
}

describe('probeSerenaImage', () => {
  it('starts nothing for an image without the layer label', async () => {
    const { runner, spy } = runnerFor(nextImage(), async () => ran(), '0.0.1');
    expect(await probeSerenaImage('img', runner)).toBe('no_layer');
    expect(spy).not.toHaveBeenCalled();
  });

  it('runs the probe confined and by image id, and caches success', async () => {
    const id = nextImage();
    const { runner, spy } = runnerFor(id);
    expect(await probeSerenaImage('img', runner)).toBe('ok');
    expect(await probeSerenaImage('img', runner)).toBe('ok');
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0]).toMatchObject([
      {
        image: id,
        network: 'none',
        user: 'node',
        pull: 'never',
        capDrop: ['ALL'],
        securityOpt: ['no-new-privileges'],
        timeoutMs: 45_000,
        labels: { 'haive.toolchain-probe': '1' },
      },
    ]);
  });

  it.each([3, 126, 127])('caches the failure of exit %s', async (exitCode) => {
    const { runner, spy } = runnerFor(nextImage(), async () => ran({ exitCode }));
    expect(await probeSerenaImage('img', runner)).toBe('probe_failed');
    expect(await probeSerenaImage('img', runner)).toBe('probe_failed');
    expect(spy).toHaveBeenCalledOnce();
  });

  it.each([
    ['a timeout', async () => ran({ exitCode: null, timedOut: true })],
    ['the script deadline', async () => ran({ exitCode: 4 })],
    ['a docker failure', async () => ran({ exitCode: 125 })],
    ['a thrown run', async () => Promise.reject(new Error('daemon'))],
  ])('does not cache %s', async (_name, run) => {
    const { runner, spy } = runnerFor(nextImage(), run);
    expect(await probeSerenaImage('img', runner)).toBe('probe_failed');
    expect(await probeSerenaImage('img', runner)).toBe('probe_failed');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('shares one run between concurrent calls', async () => {
    const { runner, spy } = runnerFor(nextImage());
    expect(
      await Promise.all([probeSerenaImage('img', runner), probeSerenaImage('img', runner)]),
    ).toEqual(['ok', 'ok']);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('fails on a missing image', async () => {
    const { runner, spy } = runnerFor(null);
    expect(await probeSerenaImage('img', runner)).toBe('probe_failed');
    expect(spy).not.toHaveBeenCalled();
  });
});

function dbFor(opts: { templateStatus?: string; lspServers?: string[]; rows?: unknown[] } = {}) {
  const inserted: Array<{ taskId: string; eventType: string; payload: unknown }> = [];
  const reads = vi.fn();
  const read =
    <T>(value: T) =>
    async () => {
      reads();
      return value;
    };
  const db = {
    query: {
      tasks: { findFirst: read({ repositoryId: 'repo-1', envTemplateId: 'env-1' }) },
      repositories: { findFirst: read({ lspServers: opts.lspServers ?? ['php'] }) },
      envTemplates: {
        findFirst: read({
          status: opts.templateStatus ?? 'ready',
          generatedDockerfile: 'FROM x',
        }),
      },
      taskEvents: {
        findMany: async ({ where }: { where: SQL }) => {
          reads();
          if (opts.rows) return opts.rows;
          const { params } = new PgDialect().sqlToQuery(where);
          return inserted.filter(({ taskId, eventType, payload }) =>
            [taskId, eventType, ...Object.values(payload as object)].every((v) =>
              params.includes(v),
            ),
          );
        },
      },
    },
    insert: () => ({
      values: async (row: (typeof inserted)[number]) => {
        inserted.push(row);
      },
    }),
  } as unknown as Database;
  return { db, inserted, reads };
}

let tasks = 0;
const nextTask = () => `task-${++tasks}`;
const resolve = (db: Database, runner: DockerRunner, taskId = nextTask(), image = 'img') =>
  resolveSerenaNavigation(db, {
    taskId,
    providerName: 'codex',
    sandboxImage: image || null,
    ragOnly: false,
    hasWorktree: true,
    runner,
  });

describe('resolveSerenaNavigation', () => {
  it('declares on a hit and records nothing', async () => {
    const { db, inserted } = dbFor();
    expect(await resolve(db, runnerFor(nextImage()).runner)).toBe(true);
    expect(inserted).toEqual([]);
  });

  it('records a miss once, and again for another reason', async () => {
    const { db, inserted } = dbFor();
    const taskId = nextTask();
    const miss = runnerFor(nextImage(), async () => ran(), '0.0.1').runner;
    expect(await resolve(db, miss, taskId)).toBe(false);
    expect(await resolve(db, miss, taskId)).toBe(false);
    expect(inserted).toEqual([
      {
        taskId,
        eventType: 'navigation.skipped',
        payload: { provider: 'codex', reason: 'no_layer' },
      },
    ]);
    const broken = runnerFor(nextImage(), async () => ran({ exitCode: 3 })).runner;
    expect(await resolve(db, broken, taskId)).toBe(false);
    expect(inserted[1]!.payload).toEqual({ provider: 'codex', reason: 'probe_failed' });
  });

  it.each([
    ['no image', ''],
    ['no layer', 'img'],
  ])('names the missing environment image: %s', async (_name, image) => {
    const { db, inserted } = dbFor({ templateStatus: 'building' });
    const miss = runnerFor(nextImage(), async () => ran(), '0.0.1').runner;
    expect(await resolve(db, miss, nextTask(), image)).toBe(false);
    expect(inserted[0]!.payload).toEqual({ provider: 'codex', reason: 'no_environment_image' });
  });

  it('stays quiet for a repository that did not ask for PHP', async () => {
    const { db, inserted } = dbFor({ lspServers: ['typescript'] });
    expect(await resolve(db, runnerFor(nextImage()).runner)).toBe(false);
    expect(inserted).toEqual([]);
  });

  it.each([
    ['an ineligible provider', { providerName: 'claude-code' as const }],
    ['a rag-only run', { ragOnly: true }],
    ['a run without a worktree', { hasWorktree: false }],
  ])('reads no database for %s', async (_name, over) => {
    const { db, reads } = dbFor();
    const got = await resolveSerenaNavigation(db, {
      taskId: nextTask(),
      providerName: 'codex',
      sandboxImage: 'img',
      ragOnly: false,
      hasWorktree: true,
      runner: runnerFor(nextImage()).runner,
      ...over,
    });
    expect(got).toBe(false);
    expect(reads).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    expect(await resolve({} as Database, runnerFor(nextImage()).runner)).toBe(false);
  });
});

describe('recordNavigationEvent', () => {
  it('writes one event for calls at the same moment', async () => {
    const { db, inserted } = dbFor();
    const taskId = nextTask();
    const record = () =>
      recordNavigationEvent(db, taskId, 'navigation.start_failed', { provider: 'codex' });
    await Promise.all([record(), record()]);
    expect(inserted).toHaveLength(1);
  });

  it('keeps nothing in memory after the write', async () => {
    const { db, inserted, reads } = dbFor();
    const taskId = nextTask();
    const record = () =>
      recordNavigationEvent(db, taskId, 'navigation.start_failed', { provider: 'codex' });
    await record();
    await record();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(inserted).toHaveLength(1);
  });

  it('writes nothing when the event is already stored', async () => {
    const { db, inserted } = dbFor({ rows: [{ id: 'e1' }] });
    await recordNavigationEvent(db, nextTask(), 'navigation.start_failed', { provider: 'codex' });
    expect(inserted).toEqual([]);
  });
});

describe('serenaOffFiles', () => {
  it('marks an eligible provider only', () => {
    expect(serenaOffFiles('codex')).toEqual([
      { containerPath: SERENA_MCP_OFF_MARKER, content: '' },
    ]);
    expect(serenaOffFiles('claude-code')).toEqual([]);
  });
});
