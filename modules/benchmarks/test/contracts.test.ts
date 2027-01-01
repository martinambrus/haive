import { parseReportSpec } from '../src/report-contracts.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  experimentPolicySchema,
  gradeSchema,
  resultEventSchema,
  cliOptionsSchema,
  runResultSchema,
  snapshotSchema,
} from '../src/contracts.js';
import * as contracts from '../src/contracts.js';
import manifest from '../src/manifest.js';
import { BenchmarkStore } from '../src/store.js';
import { moduleManifestSchema } from '@haive/shared/modularity';
import { hash } from './fixture.js';

describe('public DTO contracts', () => {
  it('pins the production experiment slot cap without allocating slots', () => {
    expect(contracts.EXPERIMENT_SLOT_LIMIT).toBe(4096);
  });
  it('refuses an injected slot cap outside 1..production, and defaults the store to production', () => {
    for (const cap of [0, -1, 1.5, contracts.EXPERIMENT_SLOT_LIMIT + 1]) {
      expect(() => contracts.createExperimentPolicySchema(cap)).toThrow(
        'Invalid experiment slot limit',
      );
      expect(() => new BenchmarkStore({} as never, { maxSlots: cap })).toThrow(
        'Invalid experiment slot limit',
      );
    }
    const store = new BenchmarkStore({} as never) as unknown as { maxSlots: number };
    expect(store.maxSlots).toBe(contracts.EXPERIMENT_SLOT_LIMIT);
  });
  it('declares an admin-only module without browser parts', () => {
    expect(moduleManifestSchema.parse(manifest)).toMatchObject({
      id: 'benchmarks',
      apiRequiresAdmin: true,
    });
    expect(manifest).not.toHaveProperty('nav');
  });
  it('preserves unknown measurements and distinct observation/grade outcomes', () => {
    const event = {
      schemaVersion: 1,
      experimentId: randomUUID(),
      runId: randomUUID(),
      slotId: 'pilot:1',
      packId: 'fixture',
      inputHash: hash('input'),
      keyHash: hash('key'),
      fixtureId: 'unit',
      cohortHash: hash('cohort'),
      outcome: 'unknown',
      exclusions: [],
      usage: null,
      cost: null,
      wallMs: null,
      gradeState: 'unavailable',
      gradeRef: null,
      artifactRef: null,
    };
    expect(resultEventSchema.parse(event)).toEqual(event);
    expect(resultEventSchema.safeParse({ ...event, outcome: 'passed' }).success).toBe(false);
  });
  it.each([
    ['unavailable', 0],
    ['not_run', 50],
    ['graded', null],
    ['invalid_output', null],
    ['invalid_output', 1],
    ['graded', 101],
    ['graded', -1],
  ])('refuses inconsistent grade %s/%s', (status, score) => {
    expect(
      gradeSchema.safeParse({
        schemaVersion: 1,
        graderVersion: 'test@1',
        status,
        score,
        checks: [],
        trapRecall: null,
        precision: { value: null, provisional: true },
        unmatchedClaims: [],
        coverage: null,
        touchedTests: [],
      }).success,
    ).toBe(false);
  });
  it('preserves actual adapter effort vocabulary and exact routed model IDs', () => {
    const base = {
      command: 'run',
      stepId: 'triage',
      fixtureId: 'unit',
      pack: 'pack',
      providerRef: 'owned',
      model: 'anthropic/claude-opus[1m]',
      effort: 'ultra',
      experimentId: randomUUID(),
    };
    expect(cliOptionsSchema.safeParse(base).success).toBe(true);
    expect(cliOptionsSchema.safeParse({ ...base, effort: 'minimal' }).success).toBe(false);
    expect(snapshotSchema.shape.effortSource.safeParse('scale_max').success).toBe(true);
    expect(snapshotSchema.shape.effortSource.safeParse('default').success).toBe(false);
  });
  it('compares ISO timestamps by time even when fractional precision differs', () => {
    const result = {
      outcome: 'succeeded',
      exclusions: [],
      startedAt: '2026-01-01T00:00:00Z',
      endedAt: '2026-01-01T00:00:00.001Z',
      durationMs: 1,
      servedModel: null,
      effortDecision: { level: null, source: 'dropped' },
      usage: null,
      cost: null,
      tools: null,
      touchedTests: [],
      artifactRef: null,
      preApplyHash: null,
      postApplyHash: null,
    };
    expect(runResultSchema.safeParse(result).success).toBe(true);
    expect(
      runResultSchema.safeParse({ ...result, startedAt: result.endedAt, endedAt: result.startedAt })
        .success,
    ).toBe(false);
  });
  it('defaults k=2, supports A/A=4, and refuses unknown effort or implicit experiment', () => {
    const options = {
      command: 'run',
      stepId: '00-triage',
      fixtureId: 'unit',
      pack: 'packs/reference',
      providerRef: 'owned-account',
      model: 'exact-model',
      effort: 'none',
      experimentId: randomUUID(),
    };
    expect(cliOptionsSchema.parse(options)).toMatchObject({ k: 2, effort: 'none' });
    expect(cliOptionsSchema.parse({ ...options, k: 4 })).toMatchObject({ k: 4 });
    for (const bad of [
      { ...options, effort: 'turbo' },
      { ...options, k: 3 },
      { ...options, experimentId: undefined },
    ])
      expect(cliOptionsSchema.safeParse(bad).success).toBe(false);
  });
});

describe('experiment policy run index', () => {
  const snapshot = {
    stepId: '00-triage',
    fixtureId: 'triage-a',
    unitId: 'triage-a',
    agentId: null,
    seat: null,
    build: 'commit:' + 'a'.repeat(40),
    sourceHash: hash('step'),
    sourcePromptHash: hash('source'),
    finalPromptHash: hash('final'),
    fixtureHash: hash('fixture'),
    providerSnapshot: { cli: 'codex', authMode: 'subscription' },
    requestedModel: 'test-model',
    effort: 'none',
    effortSource: 'step',
    cliVersion: null,
    imageIdentity: null,
  };
  const policy = (runIndex: number) => ({
    cells: [{ id: 'cell', snapshot }],
    slots: [{ id: 'slot-1', cellId: 'cell', phase: 'pilot', runIndex }],
    limits: { maxCalls: 1, wallMs: 1000 },
    graderVersion: 'test@1',
  });
  it('accepts the largest run index the integer column holds and refuses the next', () => {
    expect(experimentPolicySchema.safeParse(policy(2147483647)).success).toBe(true);
    expect(experimentPolicySchema.safeParse(policy(2147483648)).success).toBe(false);
  });
});

it('accepts the model report axis and keeps other axes invalid', () => {
  const spec = {
    schemaVersion: 1,
    axis: 'model',
    arms: [randomUUID()],
    pilotExperimentId: null,
    graderVersion: 'synthetic',
    floor: 'pilot_range',
    confidence: 0.95,
  };
  expect(parseReportSpec(spec).axis).toBe('model');
  expect(() => parseReportSpec({ ...spec, axis: 'cli' })).toThrow('report_spec_invalid');
});
