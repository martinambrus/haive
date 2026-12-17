import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import { CONFIG_KEYS } from '@haive/shared';
import { REVIEW_DIMENSIONS } from '@haive/shared/review';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { derivePeer, PEER_FROZEN_CONFIG } from '../src/benchmark/derive/peer.js';
import * as seedCommon from '../src/benchmark/derive/seed-common.js';
import { detectContext } from '../src/benchmark/derive/types.js';
import { createSeedReader } from '../src/benchmark/seed-reader.js';
import { frozenDatabase, inspectTree } from '../src/benchmark/manifest-inputs.js';
import {
  bindWorkspace,
  validateHostPathBindings,
  WORKSPACE_SENTINEL,
} from '../src/benchmark/preparation-payload.js';
import {
  codeReviewStep,
  readReviewDagPlanMode,
  readReviewQaLevel,
} from '../src/step-engine/steps/workflow/08c-code-review.js';
import { readDagIssueFiles } from '../src/step-engine/steps/workflow/_impl-changes.js';
import { readVerificationEvents } from '../src/step-engine/steps/workflow/_verification-stamps.js';
import { loadFixTestRecords } from '../src/step-engine/steps/workflow/_fix-test-store.js';
import { loadTamperHistory } from '../src/step-engine/steps/workflow/_check-tamper-store.js';
import * as gateHouseRules from '../src/step-engine/steps/workflow/_gate-house-rules.js';
import {
  buildReviewRepo,
  peerInput,
  restoreReview,
  type ReviewRepo,
} from './support/benchmark-review-checkout.js';

const SPEC = '# Goal\nDo the requested thing.\n\n## Notes\nKeep it small.';
const approved = (body: string) => ({ spec: { stage: 'approved', body }, summary: 'Adds it' });
const porcelain = (dir: string) =>
  execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  })
    .split('\0')
    .filter(Boolean)
    .sort();

let scratch: string;
let repo: ReviewRepo;
let count = 0;
beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'bench-peer-'));
  repo = await buildReviewRepo(scratch);
});
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

async function checkout(unit: Record<string, unknown> = approved(SPEC), parent = scratch) {
  const directory = `review-${++count}`;
  const restored = await restoreReview(repo, parent, directory);
  return {
    restored,
    dir: path.join(parent, directory),
    input: peerInput(repo, restored, unit),
  };
}

describe('peer derivation over a restored review checkout', () => {
  it('freezes a hand-checked detect from the real 08c detect and the real git state', async () => {
    const { restored, input } = await checkout();
    try {
      const derived = await derivePeer(input);
      expect(derived.detect).toEqual({
        taskBrief: '# Task C\n\nRequested behavior C.',
        spec: SPEC,
        dependencyPolicy: {
          baselineRef: repo.initialCommit,
          workspaceRoots: ['/haive/workdir', '/haive/workdir'],
          drupal: false,
          drupal7: false,
          drupal7Roots: [],
          drupalRoots: ['', 'web', 'docroot', 'public', 'html'],
          ownedPaths: [],
        },
        worktreePath: WORKSPACE_SENTINEL,
        implementationFiles: {
          files: ['deleted.php', 'added.php', 'changed.php'],
          total: 3,
          truncated: false,
          scanError: null,
          changedLines: {
            'deleted.php': 'deleted',
            'added.php': 'lines 1-2',
            'changed.php': 'lines 3-4',
          },
        },
        debtBlock: '',
        level: 'none',
        promptDefectCapture: false,
        reviewDimensionIds: REVIEW_DIMENSIONS.map((d) => d.id),
        refuteLensCount: 3,
        refuteEnabled: true,
      });
      expect(derived.hostPathBindings).toEqual(['/detect/worktreePath']);
      expect(derived.form).toEqual({});
      expect(derived.plan).toEqual({ nodes: [], targetId: null, expectedVersion: null });
      expect(derived.upstream).toEqual({
        worktreeSetup: { baseBranch: repo.initialCommit, sandboxWorktreePath: '/haive/workdir' },
        specStage: {
          stage: 'approved',
          step: '04-phase-0b-pre-planning',
          spec: SPEC,
          summary: 'Adds it',
        },
        taskMeta: {
          title: input.seeds.task.title,
          description: input.seeds.task.description,
          metadata: input.seeds.task.metadata,
        },
        qaLevel: null,
        dagPlan: null,
        reviewDimensionIds: REVIEW_DIMENSIONS.map((d) => d.id),
        fixTestHistory: [],
        tamperHistory: null,
        review: { commit: repo.review.commit, initialCommit: repo.initialCommit },
        config: PEER_FROZEN_CONFIG,
      });
      expect(JSON.stringify([derived.detect, derived.upstream])).not.toContain(
        restored.repositoryAnchor,
      );
    } finally {
      await restored.close();
    }
  });

  it('excludes the overlay from the changed files and leaves the snapshot unchanged', async () => {
    const { restored, dir, input } = await checkout();
    try {
      expect(porcelain(dir).map((l) => l.slice(3))).toEqual([
        '.haive-data/knowledge_base/background.md',
        '.haive-data/knowledge_base/index.md',
        '.haive/spec.md',
      ]);
      const derived = await derivePeer(input);
      expect(porcelain(dir)).toEqual([]);
      const files = (derived.detect.implementationFiles as { files: string[] }).files;
      expect(files.sort()).toEqual(['added.php', 'changed.php', 'deleted.php']);
      expect(await inspectTree(restored.repositoryAnchor)).toEqual(restored.tree);
      const exclude = await readFile(path.join(dir, '.git/info/exclude'), 'utf8');
      expect(exclude.split('\n')).toEqual(expect.arrayContaining(['.haive/', '.haive-data/']));
    } finally {
      await restored.close();
    }
  });

  it('validates its host path binding and refuses a leak of the anchor', async () => {
    const { restored, input } = await checkout();
    try {
      const derived = await derivePeer(input);
      const prep = {
        hostPathBindings: derived.hostPathBindings,
        readSet: { detect: derived.detect, upstream: derived.upstream, database: [] },
      } as never;
      expect(() => validateHostPathBindings(prep)).not.toThrow();
      const bound = bindWorkspace(prep, restored.repositoryAnchor);
      expect(bound.detect.worktreePath).toBe(restored.repositoryAnchor);
      const leaked = structuredClone(prep) as { readSet: { upstream: Record<string, unknown> } };
      leaked.readSet.upstream.worktreePath = restored.repositoryAnchor;
      expect(() => validateHostPathBindings(leaked as never)).toThrow();

      const real = codeReviewStep.detect!.bind(codeReviewStep);
      for (const field of ['scanError', 'debtBlock'] as const) {
        const spy = vi.spyOn(codeReviewStep, 'detect').mockImplementation(async (ctx) => {
          const out = await real(ctx);
          return field === 'scanError'
            ? {
                ...out,
                implementationFiles: {
                  ...out.implementationFiles,
                  scanError: `fatal: ${restored.repositoryAnchor}`,
                },
              }
            : { ...out, debtBlock: restored.repositoryAnchor };
        });
        await expect(derivePeer(input)).rejects.toThrow('host path');
        spy.mockRestore();
      }
    } finally {
      await restored.close();
    }
  });

  it('replays its preparation reads through the real selectAgents with nothing left over', async () => {
    vi.stubEnv('HAIVE_TEST_BYPASS_LLM', '');
    const { restored, input } = await checkout();
    try {
      const derived = await derivePeer(input);
      const reader = await createSeedReader(input.seeds);
      await derived.registerPreparationReads!(reader);
      const reads = reader.registeredReads(derived.preparationReads);
      expect(reads).toHaveLength(4);
      const stamp = reads.find((r) => r.params.includes('verification.tree'))!;
      expect(stamp.rows).toEqual([
        [
          expect.any(String),
          input.seeds.identity.taskStepId,
          {
            version: 1,
            phase: 'read',
            stepId: '08c-code-review',
            round: 0,
            rerunGeneration: 0,
            iteration: 0,
            changeFingerprint: null,
            readAt: input.authored.clock,
          },
        ],
      ]);
      const replay = frozenDatabase(reads);
      const fingerprint = vi.spyOn(gateHouseRules, 'taskChangeFingerprint');
      const offers = await codeReviewStep.agentMining!.selectAgents({
        ctx: detectContext(input.seeds, restored.repositoryAnchor, replay.db),
        detected: { ...structuredClone(derived.detect), worktreePath: restored.repositoryAnchor },
        formValues: {},
        llmOutput: null,
      });
      expect(offers.some((o) => o.agentId === 'peer-reviewer')).toBe(true);
      expect(fingerprint).not.toHaveBeenCalled();
      replay.assertComplete();
    } finally {
      vi.unstubAllEnvs();
      await restored.close();
    }
  });

  it('is byte-identical across two fresh restores in different scratch directories', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'bench-peer-other-'));
    const a = await checkout();
    const b = await checkout(approved(SPEC), other);
    try {
      expect(a.restored.repositoryAnchor).not.toBe(b.restored.repositoryAnchor);
      const { registerPreparationReads: _a, ...x } = await derivePeer(a.input);
      const { registerPreparationReads: _b, ...y } = await derivePeer(b.input);
      expect(canonicalJson(x)).toBe(canonicalJson(y));
    } finally {
      await a.restored.close();
      await b.restored.close();
      await rm(other, { recursive: true, force: true });
    }
  });

  it('refuses an over-long spec section and a summary without an approved spec', async () => {
    const long = `# Goal\n${Array.from({ length: 9 }, (_, i) => `line ${i}`).join('\n')}`;
    const a = await checkout(approved(long));
    const b = await checkout({ summary: 'orphan' });
    try {
      await expect(derivePeer(a.input)).rejects.toThrow('limit 8 body lines');
      await expect(derivePeer(b.input)).rejects.toThrow('needs an approved spec');
    } finally {
      await a.restored.close();
      await b.restored.close();
    }
  });
});

describe('peer derivation controls', () => {
  it('poisons when an unregistered production read happens in detect', async () => {
    const { restored, input } = await checkout();
    try {
      const reader = await createSeedReader(input.seeds);
      await expect(
        codeReviewStep.detect!(detectContext(input.seeds, restored.repositoryAnchor, reader.db)),
      ).rejects.toThrow();
      expect(() => reader.assertComplete()).toThrow('poisoned');
    } finally {
      await restored.close();
    }
  });
  it('fails the derivation when one registration is deleted', async () => {
    const { restored, input } = await checkout();
    try {
      vi.spyOn(seedCommon, 'registerTaskMeta').mockResolvedValue('task-meta');
      await expect(derivePeer(input)).rejects.toThrow();
    } finally {
      await restored.close();
    }
  });
  it('refuses a derivation whose production code swallowed an unknown query', async () => {
    const { restored, input } = await checkout();
    try {
      const real = codeReviewStep.detect!.bind(codeReviewStep);
      vi.spyOn(codeReviewStep, 'detect').mockImplementation(async (ctx) => {
        const out = await real(ctx);
        await ctx.db
          .select()
          .from(schema.tasks)
          .catch(() => undefined);
        return out;
      });
      await expect(derivePeer(input)).rejects.toThrow('poisoned');
    } finally {
      await restored.close();
    }
  });
  it('refuses a derivation that registered a read detect never issued', async () => {
    const { restored, input } = await checkout();
    try {
      const detect = (await derivePeer(input)).detect;
      const canned = { ...detect, worktreePath: restored.repositoryAnchor };
      vi.spyOn(codeReviewStep, 'detect').mockResolvedValue(canned as never);
      await expect(derivePeer(input)).rejects.toThrow('Missing required production projections');
    } finally {
      await restored.close();
    }
  });
  it('fails the derivation when a config key swallowed by readTolerant is not frozen', async () => {
    const { restored, input } = await checkout();
    const config = PEER_FROZEN_CONFIG as Record<string, string>;
    const saved = config[CONFIG_KEYS.REVIEW_REFUTE_LENSES]!;
    try {
      delete config[CONFIG_KEYS.REVIEW_REFUTE_LENSES];
      await expect(derivePeer(input)).rejects.toThrow('unexpected key');
    } finally {
      config[CONFIG_KEYS.REVIEW_REFUTE_LENSES] = saved;
      await restored.close();
    }
  });
  it('seeds every dimension id as the same selection a null policy resolves to', async () => {
    const { resolveReviewDimensions } = await import('@haive/shared/review');
    expect(resolveReviewDimensions(REVIEW_DIMENSIONS.map((d) => d.id))).toEqual(
      resolveReviewDimensions(null),
    );
  });
});

describe('extracted production reads keep their SQL byte-for-byte', () => {
  const id = '00000000-0000-4000-8000-0000000000aa';
  const record = () => {
    const log: [string, unknown[], string][] = [];
    const db = drizzle(
      async (sql, params, method) => {
        log.push([sql, params, method]);
        return { rows: [] };
      },
      { schema },
    ) as unknown as Database;
    return { log, db };
  };
  // Recorded from the unchanged inline production code (g-peer/sql-before.json).
  const sql = {
    dagPlan:
      'select "mode" from "task_dag_plans" "taskDagPlans" where "taskDagPlans"."task_id" = $1 limit $2',
    qa: 'select "adversarial_qa_level" from "tasks" "tasks" where "tasks"."id" = $1 limit $2',
    dagIssues:
      'select "files_modified" from "task_dag_issues" where "task_dag_issues"."task_id" = $1',
    stamps:
      'select "id", "task_step_id", "payload" from "task_events" where ("task_events"."task_id" = $1 and "task_events"."event_type" = $2) order by "task_events"."created_at" desc, "task_events"."id" desc',
    open: 'select "payload"->>\'invocationId\' from "task_events" where ("task_events"."task_id" = $1 and "task_events"."event_type" = $2 and not exists (select 1 from task_events settled\n        where settled.task_id = "task_events"."task_id" and settled.event_type = $3\n        and settled.payload->>\'invocationId\' = "task_events"."payload"->>\'invocationId\'))',
    starts:
      'select "id", "task_id", "task_step_id", "event_type", "payload", "created_at" from "task_events" where ("task_events"."task_id" = $1 and "task_events"."event_type" = $2) order by "task_events"."created_at" desc, "task_events"."id" desc limit $3',
    tamper:
      'select "payload" from "task_events" where ("task_events"."task_id" = $1 and "task_events"."event_type" = $2) limit $3',
  };
  it('issues the recorded SQL from the helpers', async () => {
    const cases = [
      [sql.dagPlan, [id, 1], (db: Database) => readReviewDagPlanMode(db, id)],
      [sql.qa, [id, 1], (db: Database) => readReviewQaLevel(db, id)],
      [sql.dagIssues, [id], (db: Database) => readDagIssueFiles(db, id)],
      [
        sql.stamps,
        [id, 'verification.tree'],
        (db: Database) => readVerificationEvents({ taskId: id } as never, db),
      ],
    ] as const;
    for (const [expected, params, run] of cases) {
      const r = record();
      await run(r.db);
      expect(r.log).toEqual([[expected, params, 'all']]);
    }
    const r = record();
    await loadFixTestRecords(r.db, id, 30, { patches: false });
    await loadTamperHistory(r.db, id);
    expect(r.log).toEqual([
      [sql.open, [id, 'fix_tests.before', 'fix_tests.after'], 'all'],
      [sql.starts, [id, 'fix_tests.before', 30], 'all'],
      [sql.tamper, [id, 'verification.check_tamper', 1], 'all'],
    ]);
  });
});
