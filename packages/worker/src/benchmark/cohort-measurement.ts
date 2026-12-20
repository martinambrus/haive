import type { Pack } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256, validatePack } from '@haive/module-benchmarks/pack-codec';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import { computeBuildStamp, OBJECT_ID } from '../build-stamp.js';
import { buildCohort, compareCohorts, type Cohort } from './cohort.js';
import {
  COHORT_RECIPE,
  COHORT_RECIPE_HASH,
  CohortMeasurementRefusal,
  INSTALLATION_ROOT,
  readInstallationFile,
  readInventory,
  resolveInstallation,
  type ExecutionMode,
  type InventoryLimits,
} from './cohort-inventory.js';
import { environmentSchema, readPreparation } from './capture.js';
import { getObject, inspectSources } from './manifest-inputs.js';
import { NATIVE_PARSER_BUILD } from './native-parser-build.js';
import {
  assertCorpusSnapshot,
  decodeCaptureRuntime,
  decodeLexicalCorpus,
  readLexicalSnapshot,
} from './payloads.js';
import { RECIPE_SOURCE_HASHES } from './recipe-hashes.js';
import { deriveRuntimeCohort } from './runtime-cohort.js';
import {
  parseRuntimeDocument,
  RuntimePlanRefusal,
  type RuntimeDocument,
} from './runtime-document.js';
import { CAPTURE_RAG_MODE, ragMcpWired } from '../sandbox/rag-mode.js';
import { buildJudgeSpec, JudgeSpecRefusal } from './judge-exec.js';
import { VerificationSourceRefusal } from './verification-source.js';
import { MaterializeRefusal } from './protected-materialize.js';
import { judgeConfigSha256 } from './judge-port.js';
import type { MutationLimits } from './mutation.js';

export interface InstallationInventory {
  executionMode: ExecutionMode;
  worker: string;
  libraries: string;
  module: string;
}
/** Trusted measurement ports for synthetic tests. The CLI supplies no caller-selected installation roots. */
export interface CohortMeasurementDeps {
  inventory?: () => Promise<InstallationInventory>;
  buildStamp?: () => Promise<string>;
  sources?: (names: readonly string[]) => Promise<Record<string, string>>;
  dependencyHash?: () => Promise<string>;
  inventoryLimits?: InventoryLimits;
  dependencyMaxBytes?: number;
  vendorLimits?: Partial<MutationLimits>;
}
export interface CohortMeasurement {
  recipeVersion: string;
  recipeHash: string;
  cohort: Cohort;
  cohortHash: string;
  runtimePins: { judge: { build: string; configSha256: string; egressHash: string } };
  attested: boolean;
}
const installationChecks = new WeakMap<InstallationInventory, () => Promise<void>>();
const measurementInstallations = new WeakMap<CohortMeasurement, InstallationInventory>();
export function measuredInstallation(measured: CohortMeasurement): InstallationInventory {
  const inventory = measurementInstallations.get(measured);
  if (!inventory) return unavailable();
  return inventory;
}
export async function verifyInstallation(inventory: InstallationInventory): Promise<void> {
  const check = installationChecks.get(inventory);
  if (!check) return unavailable();
  await check();
}
export const DEPENDENCY_MAX_BYTES = 16 * 1024 * 1024;
const H = (x: unknown) => sha256(canonicalJson(x));
const unavailable = (): never => {
  throw new CohortMeasurementRefusal('cohort_measurement_unavailable');
};

export async function measureInstallation(
  limits?: InventoryLimits,
): Promise<InstallationInventory> {
  const installation = await resolveInstallation(limits);
  const [worker, libraries, module] = await Promise.all([
    readInventory('worker', installation.executionMode, installation.worker, limits),
    readInventory('libraries', installation.executionMode, installation.libraries, limits),
    readInventory('benchmark-module', installation.executionMode, installation.module, limits),
  ]);
  const result = {
    executionMode: installation.executionMode,
    worker: worker.hash,
    libraries: libraries.hash,
    module: module.hash,
  };
  installationChecks.set(result, async () => {
    try {
      const current = await resolveInstallation(limits);
      if (H(current) !== H(installation)) throw new Error('changed');
      await Promise.all([
        worker.verifyUnchanged(),
        libraries.verifyUnchanged(),
        module.verifyUnchanged(),
      ]);
    } catch {
      throw new CohortMeasurementRefusal('cohort_measurement_changed');
    }
  });
  await verifyInstallation(result);
  return result;
}

/** Offline measurement: capture facts come only from the validated selected preparation.
 * It returns replacements for the judge runtime pins; it never edits a plan or enforces a run gate.
 */
export async function measureCohort(
  pack: Pack,
  unitId: string,
  rawRuntime: unknown,
  vendorDir: string,
  deps: CohortMeasurementDeps = {},
  enforcement?: { judgeBuild: string; paid: boolean },
): Promise<CohortMeasurement> {
  try {
    validatePack(pack);
    const fixtures = pack.manifest.inputs.fixtures.filter((f) => f.unitId === unitId);
    if (fixtures.length !== 1) return unavailable();
    const fixture = fixtures[0]!;
    const preparation = readPreparation({
      packId: pack.manifest.packId,
      fixture,
      objects: new Map(pack.objects),
    });
    const { readSet: reads, treeBefore: tree } = preparation;
    const treeHash = H({ files: tree.files, directories: tree.directories });
    if (treeHash !== tree.hash) return unavailable();
    const environment = environmentSchema.parse(getObject(pack.objects, fixture.environment));
    const capturedRuntime = decodeCaptureRuntime(
      getObject(pack.objects, pack.manifest.inputs.runtime),
    );
    if (
      environment.imageIdentity !== reads.runtime.image ||
      reads.runtime.image !== capturedRuntime.capture.preparationImageId ||
      environment.platform !== process.platform ||
      environment.architecture !== process.arch
    )
      return unavailable();
    const runtime = parseRuntimeDocument(rawRuntime);
    const adapter = cliAdapterRegistry.get(runtime.contestant.provider.name);
    const scans = preparation.instructionScans.filter((s) => s.provider === adapter.providerName);
    if (
      scans.length !== 1 ||
      scans[0]!.rulesFile !== adapter.rulesFile ||
      scans[0]!.rulesFileMode !== adapter.rulesFileMode
    )
      return unavailable();
    if (runtime.contestant.provider.rulesContent !== reads.rules.provider)
      throw new RuntimePlanRefusal('runtime_mismatch');
    const sourceNames = Object.keys(preparation.sourceHashes);
    const inventory = deps.inventory ?? (() => measureInstallation(deps.inventoryLimits));
    const buildStamp =
      deps.buildStamp ?? (() => computeBuildStamp({ startDir: INSTALLATION_ROOT }));
    const sources =
      deps.sources ?? ((names: readonly string[]) => inspectSources(INSTALLATION_ROOT, names));
    const dependencyHash =
      deps.dependencyHash ??
      (async () =>
        sha256(
          (
            await readInstallationFile(
              INSTALLATION_ROOT,
              'pnpm-lock.yaml',
              deps.dependencyMaxBytes ?? DEPENDENCY_MAX_BYTES,
            )
          ).data,
        ));
    const take = async () => {
      const [inventories, build, sourceHashes, dependency] = await Promise.all([
        inventory(),
        buildStamp(),
        sources(sourceNames),
        dependencyHash(),
      ]);
      return { inventories, build, sourceHashes, dependency };
    };
    const before = await take();
    if (
      enforcement?.paid &&
      !(before.build.startsWith('commit:') && OBJECT_ID.test(before.build.slice(7)))
    )
      throw new CohortMeasurementRefusal('build_unattested');
    if (enforcement !== undefined && before.build !== enforcement.judgeBuild)
      throw new CohortMeasurementRefusal('cohort_measurement_mismatch', [
        'runtime.judge.profile.build',
      ]);
    if (H(before.sourceHashes) !== H(preparation.sourceHashes))
      throw new CohortMeasurementRefusal('cohort_measurement_mismatch', ['producer.sourceHash']);
    const { inventories, build } = before;
    if (!['source', 'dist'].includes(inventories.executionMode))
      throw new CohortMeasurementRefusal('cohort_recipe_unsupported');
    const role = (role: string, facts: unknown = null) =>
      H({
        recipeVersion: COHORT_RECIPE.version,
        role,
        executionMode: inventories.executionMode,
        inventories,
        facts,
      });
    const selection = {
      contestant: {
        adapter: adapter.providerName,
        transport: runtime.transport,
        executable: adapter.defaultExecutable,
      },
      judge: {
        adapter: runtime.judge.profile.adapter,
        transport: runtime.judge.profile.transport,
        executable: (
          cliAdapterRegistry.list().find((a) => a.providerName === runtime.judge.profile.adapter) ??
          unavailable()
        ).defaultExecutable,
      },
    };
    const probe = 'Neutral configuration probe.';
    const built = { prompt: probe, promptSha256: sha256(probe) };
    runtime.judge.profile.build = build;
    runtime.judge.profile.configSha256 = judgeConfigSha256(
      buildJudgeSpec({ built, profile: runtime.judge.profile }),
      built.promptSha256,
    );
    // Replace a typed egress claim before deriving the effective runtime; the shared derivation owns the formula.
    delete runtime.judge.profile.egressHash;
    let retrieval: Cohort['retrieval'] = {
      snapshotHash: null,
      chunkerHash: null,
      indexHash: null,
      textConfig: null,
    };
    // Prepare derives retrieval from the captured mode (contestant-composition.ts), so a runtime
    // that disagrees with it in either direction measures a cohort that cannot run.
    if (runtime.retrieval !== ragMcpWired(reads.runtime.ragMode ?? CAPTURE_RAG_MODE))
      throw new RuntimePlanRefusal('runtime_mismatch');
    if (runtime.retrieval) {
      if (H(reads.retrieval.corpus) !== H(pack.manifest.inputs.retrieval)) return unavailable();
      const corpus = decodeLexicalCorpus(getObject(pack.objects, reads.retrieval.corpus));
      assertCorpusSnapshot(readLexicalSnapshot(fixture.retrievalSnapshot, pack.objects), tree);
      if (
        corpus.recipe.collectorSourceHash !== RECIPE_SOURCE_HASHES.collector ||
        corpus.recipe.chunkerSourceHash !== RECIPE_SOURCE_HASHES.chunker
      )
        return unavailable();
      retrieval = {
        snapshotHash: fixture.retrievalSnapshot!.sha256,
        chunkerHash: corpus.recipe.chunkerSourceHash,
        indexHash: reads.retrieval.corpus.sha256,
        textConfig: corpus.recipe.textConfig,
      };
    }
    const cohort: Cohort = {
      schemaVersion: 1,
      pack: {
        packId: pack.manifest.packId,
        inputHash: pack.manifest.inputHash,
        keyHash: pack.manifest.keyHash,
      },
      fixture: {
        unitId: fixture.unitId,
        stepId: fixture.stepId,
        shape: fixture.shape,
        agentId: fixture.agentId,
        seat: fixture.seat,
        fixtureHash: H(fixture),
      },
      portable: {
        treeHash,
        stateHash: pack.manifest.inputs.state.sha256,
        readSetHash: H(reads),
        sourcePromptHash: fixture.sourcePrompt.sha256,
        finalPromptHash: fixture.finalPrompt.sha256,
      },
      producer: {
        build,
        sourceHash: H(preparation.sourceHashes),
        dependencyHash: before.dependency,
        libraryHash: inventories.libraries,
        moduleHash: inventories.module,
        adapterHash: role('adapter', selection),
      },
      process: { node: process.versions.node, platform: process.platform, arch: process.arch },
      images: { agent: capturedRuntime.capture.preparationImageId, verifier: null },
      frozen: {
        configHash: H(reads.config),
        rulesHash: H(reads.rules),
        approvalsHash: H(reads.approvals),
        personasHash: H(reads.personas),
        instructionScanHash: H(preparation.instructionScans),
      },
      retrieval,
      implementation: {
        applyHash: role('apply', COHORT_RECIPE.apply),
        parserHash: role('parser', NATIVE_PARSER_BUILD),
        graderHash: role('grader', GRADER_VERSION),
        verifierHash: null,
        limitsHash: role('pending-limits'),
      },
      transport: {
        toolPolicyHash: role('pending-tools'),
        egressHash: role('pending-egress'),
        acceptanceHash: role('acceptance', { selection, version: COHORT_RECIPE.acceptance }),
      },
      judge: { policyHash: null, calibrationHash: null, familyMapHash: null, bindingHash: null },
    };
    const derived = await deriveRuntimeCohort(
      pack,
      { cohort },
      runtime,
      vendorDir,
      deps.vendorLimits,
    );
    const result = buildCohort(derived.cohort);
    // One full stable byte inventory, then a cheap metadata/resolution witness.
    if (!deps.inventory) await verifyInstallation(inventories);
    const after = deps.inventory
      ? await take()
      : {
          inventories,
          build: await buildStamp(),
          sourceHashes: await sources(sourceNames),
          dependency: await dependencyHash(),
        };
    if (H(before) !== H(after)) throw new CohortMeasurementRefusal('cohort_measurement_changed');
    const measurement: CohortMeasurement = {
      recipeVersion: COHORT_RECIPE.version,
      recipeHash: COHORT_RECIPE_HASH,
      cohort: result.cohort,
      cohortHash: result.hash,
      runtimePins: {
        judge: {
          build,
          configSha256: derived.runtime.judge.profile.configSha256,
          egressHash: derived.runtime.judge.profile.egressHash!,
        },
      },
      attested: build.startsWith('commit:') && OBJECT_ID.test(build.slice('commit:'.length)),
    };
    if (!deps.inventory) measurementInstallations.set(measurement, inventories);
    return measurement;
  } catch (error) {
    if (
      error instanceof CohortMeasurementRefusal ||
      error instanceof RuntimePlanRefusal ||
      error instanceof VerificationSourceRefusal ||
      error instanceof MaterializeRefusal
    )
      throw error;
    if (error instanceof JudgeSpecRefusal)
      throw new RuntimePlanRefusal('judge_plan_refused', 'profile_refused');
    // Pack/source readers can carry private values and paths in their errors. None crosses this boundary.
    return unavailable();
  }
}

/** Every emitted mismatch path belongs to the strict cohort schema or this fixed judge pin list. */
export function assertMeasuredCohort(
  measured: CohortMeasurement,
  expected: { cohort: Cohort; runtime?: RuntimeDocument },
): void {
  if (
    measured.recipeVersion !== COHORT_RECIPE.version ||
    measured.recipeHash !== COHORT_RECIPE_HASH
  )
    throw new CohortMeasurementRefusal('cohort_recipe_unsupported');
  const paths = compareCohorts(measured.cohort, expected.cohort).differing;
  for (const key of ['build', 'configSha256', 'egressHash'] as const)
    if (measured.runtimePins.judge[key] !== expected.runtime?.judge.profile[key])
      paths.push(`runtime.judge.profile.${key}`);
  if (paths.length)
    throw new CohortMeasurementRefusal('cohort_measurement_mismatch', [...new Set(paths)].sort());
}
