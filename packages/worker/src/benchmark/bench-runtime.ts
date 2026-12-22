import type { BenchDeps, BenchStoreHandle } from './bench-commands.js';
type Database = import('@haive/database').Database;

export async function openProductionModuleStore(db: Database): Promise<BenchStoreHandle> {
  const [{ openModuleDatabase }, { BenchmarkStore, JudgeStore }] = await Promise.all([
    import('@haive/shared/module-db'),
    import('@haive/module-benchmarks/store'),
  ]);
  const moduleDb = await openModuleDatabase(db, 'benchmarks', { createIfMissing: false });
  try {
    const judges = new JudgeStore(moduleDb.sql);
    return {
      store: new BenchmarkStore(moduleDb.sql),
      judges,
      getAdmissionLedger: (experimentId) => judges.getAdmissionLedger(experimentId),
      close: () => moduleDb.close(),
    };
  } catch (error) {
    await moduleDb.close();
    throw error;
  }
}

/** Opens the benchmarks module database. Not covered against a real module database in this PR. */
async function openProductionStore(): Promise<BenchStoreHandle> {
  const { BenchRefusal } = await import('./bench-commands.js');
  const url = process.env.DATABASE_URL;
  if (!url) throw new BenchRefusal('database_unavailable');
  const { createDatabase } = await import('@haive/database');
  const db = createDatabase(url);
  let ended: Promise<void> | undefined;
  const end = () => (ended ??= Promise.resolve().then(() => db.$client.end({ timeout: 5 })));
  let handle: BenchStoreHandle | undefined;
  try {
    handle = await openProductionModuleStore(db);
    await end();
    return handle;
  } catch {
    await Promise.allSettled([handle?.close(), end()]);
    throw new BenchRefusal('database_unavailable');
  }
}

/** G3-6 calls the lazy runtime opener after approval and account checks; recover also frees observation resources. */
export function productionBenchDeps(): BenchDeps {
  return {
    openRunRuntime: async (input) => (await import('./run-runtime.js')).openRunRuntime(input),
    openStore: openProductionStore,
    openCalibrationStore: async () => {
      const handle = await openProductionStore();
      return {
        readCalibrationSet: handle.judges!.readCalibrationSet!.bind(handle.judges),
        close: handle.close,
      };
    },
    loadReplay: async () => (await import('./native-replay.js')).nativeReplayDeps(),
    recoverResources: async (input) =>
      (await import('./observation-recovery.js')).recoverProductionResources(input),
    readSecret: async () => (await import('./credential-registry.js')).readStdinSecret(),
  };
}
