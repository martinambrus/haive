import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  CHILD_READY_KIND,
  CHILD_REFUSED_KIND,
  CHILD_RESULT_KIND,
  CHILD_REFUSED_EXIT_CODE,
} from '../src/benchmark/child-protocol.js';
import {
  COHORT_RECIPE,
  COHORT_RECIPE_HASH,
  CohortMeasurementRefusal,
} from '../src/benchmark/cohort-inventory.js';
const state = vi.hoisted(() => ({
  measure: vi.fn(),
  verify: vi.fn(),
  execute: false,
  end: vi.fn(async () => {}),
  result: undefined as unknown,
}));
vi.mock('../src/benchmark/private-database.js', async (original) => ({
  ...(await original<typeof import('../src/benchmark/private-database.js')>()),
  openSqlRunner: async () => ({ end: state.end }),
  verifyPrivateDatabase: async () => {},
}));
vi.mock('../src/benchmark/private-redis.js', () => ({
  connectRedis: vi.fn(),
  verifyPrivateRedis: async () => {},
}));
vi.mock('../src/benchmark/installation-measurement.js', () => ({
  measureInstallation: state.measure,
  verifyInstallation: state.verify,
}));
vi.mock('../src/benchmark/observation-child-run.js', () => ({
  silenceChildLogs: async () => {},
  processRunIo: () => ({}),
  runChildRunPhase: async (io: {
    execute: (frame: never, signal: AbortSignal) => Promise<unknown>;
  }) => {
    if (state.execute) state.result = await io.execute({} as never, new AbortController().signal);
  },
}));
import { runObservationChild } from '../src/benchmark/observation-child-main.js';
const inventory = {
  executionMode: 'source',
  worker: 'a'.repeat(64),
  libraries: 'b'.repeat(64),
  module: 'c'.repeat(64),
};
let lines: Record<string, any>[];
beforeEach(() => {
  lines = [];
  state.execute = false;
  state.result = undefined;
  state.measure.mockReset().mockResolvedValue(inventory);
  state.verify.mockReset().mockResolvedValue(undefined);
  state.end.mockClear();
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    lines.push(JSON.parse(String(chunk)));
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());
const run = () =>
  runObservationChild({ observation: 'observation', db: {}, redis: {} } as never, {
    HAIVE_INSTALL_ID: 'bench_test',
  });
it('answers a scan failure with only a refusal frame and closes the store', async () => {
  state.measure.mockRejectedValue(new CohortMeasurementRefusal('cohort_measurement_changed'));
  expect(await run()).toBe(CHILD_REFUSED_EXIT_CODE);
  expect(lines).toEqual([{ kind: CHILD_REFUSED_KIND, code: 'cohort_measurement_changed' }]);
  expect(state.end).toHaveBeenCalledOnce();
  expect(state.verify).not.toHaveBeenCalled();
});
it('ready carries this child inventory and process facts', async () => {
  expect(await run()).toBe(0);
  expect(lines).toEqual([
    expect.objectContaining({
      kind: CHILD_READY_KIND,
      inventory: {
        ...inventory,
        recipeVersion: COHORT_RECIPE.version,
        recipeHash: COHORT_RECIPE_HASH,
      },
      node: { version: process.version, platform: process.platform, arch: process.arch },
    }),
  ]);
});
it('a post-frame witness refusal prevents executor loading and returns code only', async () => {
  state.execute = true;
  state.verify.mockRejectedValue(new CohortMeasurementRefusal('cohort_measurement_changed'));
  expect(await run()).toBe(0);
  expect(state.verify).toHaveBeenCalledWith(inventory);
  expect(state.result).toEqual({
    kind: CHILD_RESULT_KIND,
    status: 'refused',
    code: 'cohort_measurement_changed',
    created: [],
    cleaned: [],
  });
  expect(state.end).toHaveBeenCalledOnce();
});
