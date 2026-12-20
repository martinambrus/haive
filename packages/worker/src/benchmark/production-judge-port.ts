import { createJudgePort, type JudgePortOptions } from './judge-port.js';
import type { JudgePort } from './judge-exec.js';
import { createChildRunner } from './observation-child-runner.js';
import { startObservationStores } from './observation-stores-production.js';

export type ProductionJudgePortInput = Omit<JudgePortOptions, 'runChild' | 'startStores'> & {
  images: { postgres: string; redis: string };
  childRuntime: import('./cohort-enforcement.js').CohortAdmission;
};

export interface ProductionJudgePortDeps {
  startObservationStores?: typeof startObservationStores;
  child?: Omit<Parameters<typeof createChildRunner>[0], 'liveInstallId' | 'expectedRuntime'>;
}

export class ProductionJudgePortRefusal extends Error {
  constructor(
    readonly code: 'image_id_invalid',
    readonly detail: 'postgres' | 'redis',
  ) {
    super(code);
    this.name = 'ProductionJudgePortRefusal';
  }
}

export function buildProductionJudgeOptions(
  input: ProductionJudgePortInput,
  deps: ProductionJudgePortDeps = {},
): JudgePortOptions {
  const { images, childRuntime, ...options } = input;
  for (const key of ['postgres', 'redis'] as const) {
    if (!/^sha256:[0-9a-f]{64}$/.test(images?.[key] ?? '')) {
      throw new ProductionJudgePortRefusal('image_id_invalid', key);
    }
  }
  const storeImages = { postgres: images.postgres, redis: images.redis };
  return {
    ...options,
    startStores: (start) =>
      (deps.startObservationStores ?? startObservationStores)({
        ...start,
        images: storeImages,
      }),
    runChild: createChildRunner({
      ...deps.child,
      liveInstallId: input.liveInstallId,
      expectedRuntime: childRuntime,
    }),
  };
}

/** G3-6 calls this through the command-scoped runtime with the experiment identity and guarded Docker port. */
export function createProductionJudgePort(
  input: ProductionJudgePortInput,
  deps: ProductionJudgePortDeps = {},
): JudgePort {
  return createJudgePort(buildProductionJudgeOptions(input, deps));
}
