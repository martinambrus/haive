import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { toGradeDto } from '@haive/module-benchmarks/graders';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { BenchmarkStore } from '@haive/module-benchmarks/store';
import { authoredPack, buildKit } from './support/benchmark-judged-replay-fixture.js';

const pack = authoredPack();
const grade = toGradeDto(buildKit(pack).pending);
const head = {
  graderVersion: grade.graderVersion,
  keyHash: pack.manifest.keyHash,
  replayIdentity: sha256('head'),
};

function fixture(heads: (typeof head)[]) {
  const statements: string[] = [];
  const tx = async (strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    statements.push(sql);
    if (sql.includes('FROM benchmark_runs'))
      return [
        {
          id: randomUUID(),
          outcome: 'succeeded',
          pack_id: pack.manifest.packId,
          input_hash: pack.manifest.inputHash,
        },
      ];
    if (sql.includes('FROM benchmark_grades'))
      return heads.map((h) => ({
        grader_version: h.graderVersion,
        key_hash: h.keyHash,
        replay_identity: h.replayIdentity,
      }));
    return [];
  };
  const sql = {
    begin: async (run: (t: typeof tx) => Promise<void>) => run(tx),
    json: (v: unknown) => v,
  };
  const store = new BenchmarkStore(sql as never);
  const input = {
    runId: randomUUID(),
    graderVersion: grade.graderVersion,
    keyHash: pack.manifest.keyHash,
    replayIdentity: sha256('new'),
    grade,
    applyBuild: null,
    graderBuild: 'fixture',
    supersedes: null,
    artifactRef: null,
  };
  return { store, input, statements };
}

describe('guarded replay grade append', () => {
  it('refuses a concurrent first head before INSERT', async () => {
    const w = fixture([head]);
    await expect(w.store.appendGrade(w.input, { expectedHead: null })).rejects.toMatchObject({
      code: 'grade_head_changed',
    });
    expect(w.statements.some((s) => s.includes('INSERT'))).toBe(false);
  });

  it.each(['keyHash', 'graderVersion', 'replayIdentity'] as const)(
    'compares the expected %s under the run lock',
    async (field) => {
      const w = fixture([{ ...head, [field]: sha256('rival') }]);
      await expect(w.store.appendGrade(w.input, { expectedHead: head })).rejects.toMatchObject({
        code: 'grade_head_changed',
      });
      expect(w.statements[0]).toContain('FOR NO KEY UPDATE');
      expect(w.statements.some((s) => s.includes('INSERT'))).toBe(false);
    },
  );

  it('refuses ambiguous heads under the same lock', async () => {
    const w = fixture([head, { ...head, replayIdentity: sha256('rival') }]);
    await expect(w.store.appendGrade(w.input, { expectedHead: head })).rejects.toMatchObject({
      code: 'grade_head_changed',
    });
    expect(w.statements.some((s) => s.includes('INSERT'))).toBe(false);
  });

  it.each([null, head])('inserts against the matching snapshot %j', async (expectedHead) => {
    const w = fixture(expectedHead ? [expectedHead] : []);
    await expect(w.store.appendGrade(w.input, { expectedHead })).resolves.toBeUndefined();
    expect(w.statements[0]).toContain('FOR NO KEY UPDATE');
    expect(w.statements[1]).toContain('SELECT h.grader_version, h.key_hash, h.replay_identity');
    expect(w.statements[1]).toContain('NOT EXISTS');
    expect(w.statements[2]).toContain('INSERT');
  });
});
