import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { BenchmarkStore } from '../src/store.js';
import { sealManifest } from '../src/pack-codec.js';
import { fixture, hash, secret } from './fixture.js';

describe('store credential refusal before SQL', () => {
  it.each(['createExperiment', 'finalizeRun', 'appendGrade', 'insertPack'] as const)(
    'scans original strings at %s',
    async (method) => {
      const assignment = `api_key = "${secret()}"`;
      const sql = Object.assign(vi.fn().mockRejectedValue(new Error('SQL reached')), {
        json: vi.fn((value: unknown) => value),
        begin: vi.fn().mockRejectedValue(new Error('transaction reached')),
      });
      const store = new BenchmarkStore(sql as unknown as postgres.Sql);
      let operation: Promise<unknown>;
      if (method === 'createExperiment') {
        operation = store.createExperiment({
          packId: 'fixture',
          inputHash: hash('input'),
          keyHash: hash('key'),
          cohort: { nested: { text: assignment } },
          policy: {
            cells: [
              {
                id: 'cell',
                snapshot: {
                  stepId: 'triage',
                  fixtureId: 'fixture',
                  unitId: 'unit',
                  agentId: null,
                  seat: null,
                  build: 'commit:test',
                  sourceHash: hash('source'),
                  sourcePromptHash: hash('prompt'),
                  finalPromptHash: hash('final'),
                  fixtureHash: hash('fixture'),
                  providerSnapshot: {},
                  requestedModel: 'test-model',
                  effort: 'none',
                  effortSource: 'step',
                  cliVersion: null,
                  imageIdentity: null,
                },
              },
            ],
            slots: [{ id: 'slot', cellId: 'cell', phase: 'pilot', runIndex: 0 }],
            limits: { maxCalls: 1, wallMs: 1 },
            graderVersion: 'test@1',
          },
        });
      } else if (method === 'finalizeRun') {
        operation = store.finalizeRun(randomUUID(), {
          outcome: 'unknown',
          exclusions: [],
          startedAt: null,
          endedAt: new Date().toISOString(),
          durationMs: null,
          servedModel: null,
          effortDecision: null,
          usage: { notes: [assignment] },
          cost: null,
          tools: null,
          touchedTests: [],
          artifactRef: null,
          preApplyHash: null,
          postApplyHash: null,
        });
      } else if (method === 'appendGrade') {
        operation = store.appendGrade({
          runId: randomUUID(),
          graderVersion: 'test@1',
          keyHash: hash('key'),
          replayIdentity: hash('replay'),
          grade: {
            schemaVersion: 1,
            graderVersion: 'test@1',
            status: 'unavailable',
            score: null,
            checks: [{ [assignment]: true }],
            trapRecall: null,
            precision: { value: null, provisional: true },
            unmatchedClaims: [],
            coverage: null,
            touchedTests: [],
          },
          applyBuild: null,
          graderBuild: 'commit:test',
          supersedes: null,
          artifactRef: null,
        });
      } else {
        const f = fixture();
        f.manifest.inputs.files[0]!.path = 'src/' + assignment;
        operation = store.insertPack({ ...f, manifest: sealManifest(f.manifest) }, 'artifact:test');
      }
      await expect(operation).rejects.toThrow('Secret-looking material refused');
      expect(sql).not.toHaveBeenCalled();
      expect(sql.begin).not.toHaveBeenCalled();
    },
  );
});
