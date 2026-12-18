import { randomUUID } from 'node:crypto';
import { GRADER_VERSION, type JudgeItem } from '@haive/module-benchmarks/graders';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import type { GradeRow, GradeSummary, PackRow, RunRow } from '@haive/module-benchmarks/store';
import { CONTESTANT } from './benchmark-judge-evidence-fixture.js';
import { judgeItems } from './benchmark-judge-admission-fixture.js';

export const UNIT_ID = 'unit-1';
export const KEY_HASH = sha256('key of the pack');
export const INPUT_HASH = sha256('input of the pack');

export interface PendingGrade {
  replayIdentity: string;
  graderVersion: string;
  status: GradeRow['status'];
  coverage: Record<string, unknown>;
  runId?: string;
}

export function pendingCoverage(items: unknown = judgeItems(), over: Record<string, unknown> = {}) {
  return {
    gradingStatus: 'needs_judge',
    judgeItems: items,
    unitId: UNIT_ID,
    keyHash: KEY_HASH,
    ...over,
  };
}
export function pendingGrade(over: Partial<PendingGrade> = {}): PendingGrade {
  return {
    replayIdentity: sha256(randomUUID()),
    graderVersion: GRADER_VERSION,
    status: 'not_run',
    coverage: pendingCoverage(),
    ...over,
  };
}

/** The four reads the binding port makes, over synthetic rows. `pageSize` makes the page loop
 *  visible; `reads` counts store calls. */
export class FakeBindingStore {
  runs = new Map<string, RunRow>();
  packs: PackRow[] = [];
  grades: PendingGrade[] = [];
  reads: string[] = [];
  pageSize = 100;
  constructor(readonly experimentId: string) {}

  addRun(over: Partial<RunRow> = {}): RunRow {
    const run = {
      id: randomUUID(),
      experimentId: this.experimentId,
      slotId: 'contestant-1',
      packId: 'pack-1',
      inputHash: INPUT_HASH,
      keyHash: KEY_HASH,
      snapshot: { unitId: UNIT_ID, providerSnapshot: {} },
      outcome: 'succeeded',
      result: { servedModel: CONTESTANT },
      ...over,
    } as unknown as RunRow;
    this.runs.set(run.id, run);
    return run;
  }
  addPack(generator: unknown = { kind: 'model', family: 'openai', model: 'author-model' }) {
    this.packs.push({
      packId: 'pack-1',
      inputHash: INPUT_HASH,
      keyHash: KEY_HASH,
      manifest: { generator },
    } as unknown as PackRow);
  }
  async getRun(id: string) {
    this.reads.push('getRun');
    return this.runs.get(id) ?? null;
  }
  async getPack(packId: string, inputHash: string, keyHash: string) {
    this.reads.push('getPack');
    return (
      this.packs.find(
        (p) => p.packId === packId && p.inputHash === inputHash && p.keyHash === keyHash,
      ) ?? null
    );
  }
  async listGrades(runId: string, query: { limit: number; cursor?: string }) {
    this.reads.push('listGrades');
    const rows = [...this.grades].sort((a, b) => a.replayIdentity.localeCompare(b.replayIdentity));
    const start = query.cursor ? Number(query.cursor) : 0;
    const size = Math.min(query.limit, this.pageSize);
    const slice = rows.slice(start, start + size);
    return {
      items: slice.map(
        (g) =>
          ({
            runId,
            graderVersion: g.graderVersion,
            keyHash: KEY_HASH,
            replayIdentity: g.replayIdentity,
            status: g.status,
          }) as unknown as GradeSummary,
      ),
      nextCursor: start + size < rows.length ? String(start + size) : null,
    };
  }
  async getGrade(runId: string, graderVersion: string, keyHash: string, replayIdentity: string) {
    this.reads.push('getGrade');
    const g = this.grades.find(
      (x) => x.replayIdentity === replayIdentity && x.graderVersion === graderVersion,
    );
    if (!g || keyHash !== KEY_HASH) return null;
    return {
      runId: g.runId ?? runId,
      graderVersion,
      keyHash,
      replayIdentity,
      status: g.status,
      breakdown: { coverage: g.coverage },
    } as unknown as GradeRow;
  }
}

export function bindingStore(experimentId: string, items: JudgeItem[] = judgeItems()) {
  const store = new FakeBindingStore(experimentId);
  const run = store.addRun();
  store.addPack();
  store.grades.push(pendingGrade({ coverage: pendingCoverage(items) }));
  return { store, run };
}
