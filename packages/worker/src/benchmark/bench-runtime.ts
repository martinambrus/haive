import type { BenchDeps, BenchStoreHandle } from './bench-commands.js';

/** Opens the benchmarks module database. Not covered against a real module database in this PR. */
async function openProductionStore(): Promise<BenchStoreHandle> {
  const { BenchRefusal } = await import('./bench-commands.js');
  const url = process.env.DATABASE_URL;
  if (!url) throw new BenchRefusal('database_unavailable');
  const [{ createDatabase }, { openModuleDatabase }, { BenchmarkStore, JudgeStore }] =
    await Promise.all([
      import('@haive/database'),
      import('@haive/shared/module-db'),
      import('@haive/module-benchmarks/store'),
    ]);
  const db = createDatabase(url);
  let moduleDb: Awaited<ReturnType<typeof openModuleDatabase>>;
  try {
    moduleDb = await openModuleDatabase(db, 'benchmarks', { createIfMissing: false });
  } catch {
    throw new BenchRefusal('database_unavailable');
  } finally {
    await db.$client.end({ timeout: 5 });
  }
  const judges = new JudgeStore(moduleDb.sql);
  return {
    store: new BenchmarkStore(moduleDb.sql),
    judges,
    getAdmissionLedger: (experimentId) => judges.getAdmissionLedger(experimentId),
    close: () => moduleDb.close(),
  };
}

/** No observation port: `run` refuses with `runtime_not_wired` until a real one is wired. `recover` also frees an observation's resources. */
export function productionBenchDeps(): BenchDeps {
  return {
    openStore: openProductionStore,
    loadReplay: async () => (await import('./native-replay.js')).nativeReplayDeps(),
    recoverResources: async (input) =>
      (await import('./observation-recovery.js')).recoverProductionResources(input),
    readSecret: async () => (await import('./credential-registry.js')).readStdinSecret(),
  };
}
