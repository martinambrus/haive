import { logger } from '@haive/shared';
import type { Database } from '@haive/database';
import type { StepContext } from '../../step-engine/step-definition.js';
import type { CaptureUnitId, LoadedAuthoring } from '../authored-inputs.js';
import type { FrozenReadSet, TreeSnapshot } from '../manifest-inputs.js';
import type { SeedReader, UnitSeeds } from '../seed-reader.js';

export interface DerivationInput {
  authored: LoadedAuthoring;
  unitId: CaptureUnitId;
  seeds: UnitSeeds;
  repositoryAnchor: string;
  tree: TreeSnapshot;
  commit: string;
}

export interface DerivedUnit {
  /** The dispatch identity this derivation asserted for its unit. */
  identity: { shape: 'llm' | 'mining'; agentId: string | null; seat: string | null };
  detect: Record<string, unknown>;
  form: Record<string, unknown>;
  upstream: Record<string, unknown>;
  plan: FrozenReadSet['plan'];
  /** JSON pointers relative to the read set, e.g. /detect/worktreePath. */
  hostPathBindings: string[];
  /** Reader names whose compiled reads form readSet.database. */
  preparationReads: readonly string[];
  registerPreparationReads?: (reader: SeedReader) => Promise<void>;
}

export type UnitDerivation = (input: DerivationInput) => Promise<DerivedUnit>;

const DERIVE_CLI_PROVIDER_ID = '00000000-0000-4000-8000-000000000000';

export function detectContext(
  seeds: UnitSeeds,
  repositoryAnchor: string,
  db: Database,
): StepContext {
  return {
    ...seeds.identity,
    repoPath: repositoryAnchor,
    workspacePath: repositoryAnchor,
    sandboxWorkdir: '/haive/workdir',
    cliProviderId: DERIVE_CLI_PROVIDER_ID,
    db,
    logger: logger.child({ module: 'benchmark-derive' }),
    signal: new AbortController().signal,
    emitProgress: async () => {
      throw new Error('Benchmark derivation cannot start runtime work');
    },
    throwIfCancelled() {},
  };
}
