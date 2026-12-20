import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ events: [] as string[], precheckCode: 0 }));
vi.mock('../src/benchmark/startup-precheck.js', () => ({
  precheckStartup: async () => {
    state.events.push('precheck');
    return state.precheckCode;
  },
}));
vi.mock('../src/benchmark/installation-measurement.js', () => ({
  primeInstallation: async () => {
    state.events.push('prime');
  },
}));
vi.mock('../src/benchmark/cli.js', () => {
  state.events.push('cli loaded');
  return {
    main: async () => {
      state.events.push('main');
      return 0;
    },
  };
});
vi.mock('../src/benchmark/bench-runtime.js', () => ({ productionBenchDeps: () => ({}) }));
vi.mock('../src/benchmark/derive/registry.js', () => ({ DERIVATIONS: {} }));
const argv = process.argv;
const exit = process.exitCode;
afterEach(() => {
  process.argv = argv;
  process.exitCode = exit;
  vi.resetModules();
  state.events = [];
  state.precheckCode = 0;
});
it('bin primes before cli.js is evaluated and before main runs', async () => {
  process.argv = [
    'node',
    'bin',
    'dry-plan',
    '--pack',
    '/synthetic/pack',
    '--input',
    '/synthetic/input',
    '--runtime',
    '/synthetic/runtime',
    '--vendor-dir',
    '/synthetic/vendor',
  ];
  await import('../src/benchmark/bin.js');
  expect(state.events).toEqual(['precheck', 'prime', 'cli loaded', 'main']);
});

it.each([2, 3])('a startup refusal (%i) loads neither the scanner nor CLI', async (code) => {
  state.precheckCode = code;
  process.argv = ['node', 'bin', 'run'];
  await import('../src/benchmark/bin.js');
  expect(state.events).toEqual(['precheck']);
  expect(process.exitCode).toBe(code);
});
