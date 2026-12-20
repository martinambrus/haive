import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  events: [] as string[],
  precheckCode: 0,
  realPrecheck: false,
}));
vi.mock('../src/benchmark/startup-precheck.js', () => ({
  precheckStartup: async (argv: readonly string[]) => {
    state.events.push('precheck');
    if (state.realPrecheck) {
      const real = await vi.importActual<typeof import('../src/benchmark/startup-precheck.js')>(
        '../src/benchmark/startup-precheck.js',
      );
      return real.precheckStartup(argv);
    }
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
  state.realPrecheck = false;
  vi.restoreAllMocks();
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

// Real disposable precheck processes, with the scanner/CLI factories as load detectors.
it.each(
  ['dry-plan', 'run'].flatMap((command) =>
    ['--runtime', '--vendor-dir', 'both'].map((missing) => ({ command, missing })),
  ),
)(
  '$command missing $missing exits with usage before loading the scanner or CLI',
  async ({ command, missing }) => {
    state.realPrecheck = true;
    const args = [
      command,
      '--pack',
      '/synthetic/pack',
      '--input',
      '/synthetic/input',
      ...(command === 'run'
        ? [
            '--approved-plan-hash',
            'a'.repeat(64),
            '--account-ref',
            'acct',
            '--artifact-root',
            '/synthetic/artifacts',
          ]
        : []),
      ...(missing === '--runtime' || missing === 'both' ? [] : ['--runtime', '/synthetic/runtime']),
      ...(missing === '--vendor-dir' || missing === 'both'
        ? []
        : ['--vendor-dir', '/synthetic/vendor']),
    ];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const errors: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => {
      errors.push(String(chunk));
      return true;
    });
    process.argv = ['node', 'bin', ...args];
    await import('../src/benchmark/bin.js');
    expect(state.events).toEqual(['precheck']);
    expect(process.exitCode).toBe(2);
    expect(stdout).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(new RegExp(`^usage: bench ${command} `));
  },
  30_000,
);
