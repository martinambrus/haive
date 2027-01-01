import { tmpdir } from 'node:os';
import { ReportRefusal } from '@haive/module-benchmarks/report';
import path from 'node:path';
import { z } from 'zod';
import {
  hashSchema,
  idSchema,
  resultEventSchema,
  type PackManifest,
  type Pack,
  type RunResult,
  type ResultEvent,
} from '@haive/module-benchmarks/contracts';
import { checkPackGraderReadiness, GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import {
  canonicalJson,
  JsonLimitError,
  readPackDirectory,
  parseStrictJson,
  sha256,
} from '@haive/module-benchmarks/pack-codec';
import {
  BenchmarkStoreError,
  type AdmissionLedgerRow,
  type BenchmarkStore,
  type ExperimentRow,
  type JudgeStore,
} from '@haive/module-benchmarks/store';
import { artifactRef, ArtifactRefusal, ArtifactStore } from './artifacts.js';
import { AuthoringRefusal, CHECKOUT_ROOT } from './authoring-shared.js';
import { BENCH_COMMANDS } from './bench-names.js';
import { CohortMeasurementRefusal } from './cohort-inventory.js';
import type { CohortMeasurementDeps } from './cohort-measurement.js';
import { isCancellation, within } from './bounded-wait.js';
import { RUN_WAITS, type RunWaits } from './run-waits.js';
import type { CalibrationSourceTarget } from '@haive/module-benchmarks/calibration-source';
import {
  CalibrationReuseRefusal,
  loadCalibrationSource,
  type CalibrationReader,
} from './calibration-source.js';
import { buildRuntimePlan } from './runtime-plan.js';
import { RuntimePlanRefusal } from './runtime-document.js';
import { VerificationSourceRefusal } from './verification-source.js';
import { parsePlanInput, PlanRefusal, type BenchPlan } from './bench-plan.js';
import { createBenchJudgedChain, JudgeChainRefusal } from './bench-judged-chain.js';
import { CohortRefusal, buildCohort, isExportable } from './cohort.js';
import { readHostFile } from './manifest-inputs.js';
import { restoreBaseFromPack } from './pack-restore.js';
import type { RecoveryRequest, ResourceRecovery } from './observation-recovery.js';
import { publishPack } from './publish-pack.js';
import { RuntimePinsRefusal, writeRuntimePins } from './runtime-pins.js';
import type { DockerPort } from './resource-owner.js';
import type { RunRuntime, RunRuntimeInput } from './run-runtime.js';
import { ReplayRefusal, replayRun, type PlanDriftMode, type ReplayDeps } from './replay.js';
import { headIdentity, readReplayHead } from './replay-head.js';
import { replayStoredRun, type StoredReplayDeps } from './replay-routing.js';
import { createJudgedGrade, judgedReplayAction } from './grade.js';
import { judgingPolicyHash, publishJudgingPolicy } from './judging-policy.js';
import { SANDBOX_UID } from '../sandbox/sandbox-identity.js';
import { snapshotCli } from './snapshot-cli.js';
import {
  cancelExperiment,
  recoverExperiment,
  runSlots,
  type ObservationPort,
  type RunDeps,
  type RunSlotResult,
  type RunStore,
} from './run.js';
import { JournalRefusal, RunJournal } from './run-journal.js';
import type { MutationLimits } from './mutation.js';
import { MaterializeRefusal, snapshotVendor } from './protected-materialize.js';
import { withScratch } from './scratch.js';
import {
  cancelJudgeObservations,
  recoverJudgeObservations,
  type JudgeStorePort,
} from './judge-admission.js';

export { BENCH_COMMANDS };

export type BenchStore = RunStore &
  ReplayDeps['store'] &
  Pick<BenchmarkStore, 'insertPack' | 'createExperiment' | 'listRuns'> &
  Partial<Pick<BenchmarkStore, 'readReportSnapshot'>>;

export interface BenchStoreHandle {
  store: BenchStore;
  judges?: JudgeStorePort & Partial<Pick<JudgeStore, 'getObservation' | 'readCalibrationSet'>>;
  getAdmissionLedger(experimentId: string): Promise<AdmissionLedgerRow[]>;
  close(): Promise<void>;
}

export interface BenchDeps {
  /** Trusted measurement ports for synthetic cohort controls; production measures its own installation. */
  cohort?: CohortMeasurementDeps & { documentMaxBytes?: number };
  openStore?: () => Promise<BenchStoreHandle>;
  openCalibrationStore?: () => Promise<CalibrationReader & { close(): Promise<void> }>;
  /** G3-6 calls this only after approval and account checks; other commands never open execution. */
  openRunRuntime?: (input: RunRuntimeInput) => Promise<RunRuntime>;
  runWaits?: RunWaits;
  /** The controller identity check; defaults to the process uid. */
  controllerUid?: () => number | undefined;
  artifactRoot?: string;
  port?: ObservationPort;
  loadPack?: RunDeps['loadPack'];
  replay?: Partial<ReplayDeps>;
  /** Loads production replay ports (the native parsers) on demand; `replay` still overrides them. */
  loadReplay?: () => Promise<Partial<ReplayDeps>>;
  /** Recovers an experiment's observation resources for `bench recover`; absent, the command only recovers runs. */
  recoverResources?: (input: RecoveryRequest) => Promise<ResourceRecovery>;
  /** Env-backed registration reads its secret from stdin only; absent, that branch refuses. */
  readSecret?: () => Promise<string>;
  /** Seams of `bench runtime-pins`; absent, the checkout root and the production docker port. */
  runtimePins?: { repoRoot?: string; docker?: () => Promise<DockerPort> };
  now?: () => Date;
  monotonic?: () => number;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  cwd?: string;
  /** Parent of the replay's private scratch directory; defaults to the OS temporary directory. */
  scratchRoot?: string;
  /** Raises or lowers the `vendor-hash` walk limits; a test injects small ones. */
  vendorLimits?: Partial<MutationLimits>;
  /** Seams of `key-verification`, `key-plan-refs`, `key-calibration` and `verify-canary`; production leaves them out. */
  authoring?: {
    /** `--out` and `--detail-file` must lie outside it; defaults to this checkout. */
    repoRoot?: string;
    /** Read bound of the `--section` and `--map` files; defaults to `SECTION_MAX_BYTES` and `MAP_MAX_BYTES`. */
    sectionMaxBytes?: number;
    /** Corpus and policy read bounds for key-calibration; each defaults to 512 KiB. */
    corpusMaxBytes?: number;
    policyMaxBytes?: number;
    /** The docker port `verify-canary` runs on; defaults to the production port. */
    docker?: () => Promise<DockerPort>;
    /** Restores a unit's base tree for `verify-canary`; defaults to `restoreBaseFromPack`. */
    restoreBase?: ReplayDeps['restoreBase'];
    /** Read for the live install id and the docker selection; defaults to `process.env`. */
    env?: Readonly<Record<string, string | undefined>>;
    /** Aborts a `verify-canary` run; defaults to SIGINT and SIGTERM. */
    signal?: AbortSignal;
  };
}

export type BenchRefusalCode =
  | 'json_limit'
  | 'runtime_not_wired'
  | 'runtime_document_missing'
  | 'registry_dir_missing'
  | 'concurrency_unsupported'
  | 'controller_uid_mismatch'
  | 'judging_policy_invalid'
  | 'database_unavailable'
  | 'pack_unreadable'
  | 'pack_not_ready'
  | 'capture_not_ready'
  | 'grader_not_ready'
  | 'input_unreadable'
  | 'plan_not_approved'
  | 'account_ref_mismatch'
  | 'unsafe_root'
  | 'pack_artifact_conflict'
  | 'pack_publish_failed'
  | 'experiment_missing'
  | 'plan_mismatch'
  | 'root_mismatch'
  | 'parser_unavailable'
  | 'grading_failed';

/** The code is the contract; the message is fixed display copy. */
export class BenchRefusal extends Error {
  constructor(readonly code: BenchRefusalCode) {
    super(`Bench refused: ${code}`);
    this.name = 'BenchRefusal';
  }
}

/** The production replay default: the native extraction lives in step modules and S5a forbids a second repairer. */
export class ParserUnavailable extends BenchRefusal {
  constructor() {
    super('parser_unavailable');
  }
}

class UsageError extends Error {}

type Command = (typeof BENCH_COMMANDS)[number];
const uuid = z.uuid();
const SPECS: Record<
  Command,
  { usage: string; values: string[]; switches: string[]; required: string[] }
> = {
  composition: {
    usage: 'usage: bench composition --pack <dir> --runtime <abs file> --vendor-dir <abs dir>',
    values: ['pack', 'runtime', 'vendor-dir'],
    switches: [],
    required: ['pack', 'runtime', 'vendor-dir'],
  },
  report: {
    usage: 'usage: bench report --spec <file> [--json]',
    values: ['spec'],
    switches: ['json'],
    required: ['spec'],
  },
  cohort: {
    usage:
      'usage: bench cohort --pack <abs dir> --unit <id> --runtime <abs file> --vendor-dir <abs dir> [--check-plan <abs dry-plan.json>]',
    values: ['pack', 'unit', 'runtime', 'vendor-dir', 'check-plan'],
    switches: [],
    required: ['pack', 'unit', 'runtime', 'vendor-dir'],
  },
  validate: {
    usage: 'usage: bench validate --pack <dir>',
    values: ['pack'],
    switches: [],
    required: ['pack'],
  },
  'dry-plan': {
    usage:
      'usage: bench dry-plan --pack <dir> --input <file> --runtime <abs file> --vendor-dir <abs dir> [--calibration-source <uuid> --calibration-artifact-root <abs dir>]',
    values: [
      'pack',
      'input',
      'runtime',
      'vendor-dir',
      'calibration-source',
      'calibration-artifact-root',
    ],
    switches: [],
    required: ['pack', 'input', 'runtime', 'vendor-dir'],
  },
  run: {
    usage:
      'usage: bench run --pack <dir> --input <file> --approved-plan-hash <hash> --account-ref <id> --artifact-root <abs dir> [--experiment <uuid>] [--phase primary|extra|all] [--concurrency 1] --runtime <abs file> --vendor-dir <abs dir> [--registry-dir <abs dir>] [--calibration-source <uuid> --calibration-artifact-root <abs dir>] (a second signal exits 130 without cleanup; a send in flight then needs bench recover)',
    values: [
      'pack',
      'input',
      'approved-plan-hash',
      'account-ref',
      'artifact-root',
      'experiment',
      'phase',
      'concurrency',
      'runtime',
      'vendor-dir',
      'registry-dir',
      'calibration-source',
      'calibration-artifact-root',
    ],
    switches: [],
    required: [
      'pack',
      'input',
      'approved-plan-hash',
      'account-ref',
      'artifact-root',
      'runtime',
      'vendor-dir',
    ],
  },
  status: {
    usage: 'usage: bench status --experiment <uuid>',
    values: ['experiment'],
    switches: [],
    required: ['experiment'],
  },
  recover: {
    usage:
      'usage: bench recover --experiment <uuid> [--cancel] [--stamped-before <UTC ISO datetime: YYYY-MM-DDTHH:mm:ss[.fraction]Z; seconds required, arbitrary fractional-second precision; offsets and local times are rejected>] [--account-ref <id>] [--judge-account-ref <id>] [--registry-dir <abs dir> --helper-image <sha256:id> (required with either account ref)] --artifact-root <abs dir> (without a cutoff, only with NO live controller for the experiment; exit 3 while resources are deferred under --stamped-before)',
    values: [
      'experiment',
      'artifact-root',
      'account-ref',
      'judge-account-ref',
      'stamped-before',
      'registry-dir',
      'helper-image',
    ],
    switches: ['cancel'],
    required: ['experiment', 'artifact-root'],
  },
  replay: {
    usage:
      'usage: bench replay --run <uuid> --grader-version <id> [--key-hash <hash>] [--plan-drift refuse|regrade] --artifact-root <abs dir>',
    values: ['run', 'grader-version', 'key-hash', 'plan-drift', 'artifact-root'],
    switches: [],
    required: ['run', 'grader-version', 'artifact-root'],
  },
  'runtime-pins': {
    usage:
      'usage: bench runtime-pins --pack <abs dir> --vendor-dir <abs dir> --composer-image <sha256:id> --out <abs dir>',
    values: ['pack', 'vendor-dir', 'composer-image', 'out'],
    switches: [],
    required: ['pack', 'vendor-dir', 'composer-image', 'out'],
  },
  'vendor-hash': {
    usage: 'usage: bench vendor-hash --dir <abs dir>',
    values: ['dir'],
    switches: [],
    required: ['dir'],
  },
  credential: {
    usage:
      'usage: bench credential register --registry-dir <abs dir> --ref <id> --transport <name> [--source-volume <name>] [--label <text>] (env auth reads stdin; file auth requires --source-volume and ignores stdin)',
    values: ['registry-dir', 'ref', 'transport', 'label', 'source-volume'],
    switches: [],
    required: ['registry-dir', 'ref', 'transport'],
  },
  'key-verification': {
    usage:
      'usage: bench key-verification --pack <abs dir> --section <abs file> --out <abs dir> --author <id>',
    values: ['pack', 'section', 'out', 'author'],
    switches: [],
    required: ['pack', 'section', 'out', 'author'],
  },
  'key-calibration': {
    usage:
      'usage: bench key-calibration --pack <abs dir> --corpus <abs file> --out <abs new dir> --author <id> [--judging-policy <abs file>]',
    values: ['pack', 'corpus', 'out', 'author', 'judging-policy'],
    switches: [],
    required: ['pack', 'corpus', 'out', 'author'],
  },
  'key-plan-refs': {
    usage:
      'usage: bench key-plan-refs --pack <abs dir> --map <abs file> --out <abs dir> --author <id>',
    values: ['pack', 'map', 'out', 'author'],
    switches: [],
    required: ['pack', 'map', 'out', 'author'],
  },
  'verify-canary': {
    usage:
      'usage: bench verify-canary --pack <abs dir> --unit <unitId> --vendor-dir <abs dir> [--detail-file <abs file>]',
    values: ['pack', 'unit', 'vendor-dir', 'detail-file'],
    switches: [],
    required: ['pack', 'unit', 'vendor-dir'],
  },
};
const VALIDATORS: Record<string, (v: string) => boolean> = {
  experiment: (v) => uuid.safeParse(v).success,
  run: (v) => uuid.safeParse(v).success,
  'grader-version': (v) => idSchema.safeParse(v).success,
  'key-hash': (v) => hashSchema.safeParse(v).success,
  author: (v) => idSchema.safeParse(v).success,
  unit: (v) => idSchema.safeParse(v).success,
  'helper-image': (v) => /^sha256:[0-9a-f]{64}$/.test(v),
  'composer-image': (v) => /^sha256:[0-9a-f]{64}$/.test(v),
  phase: (v) => ['primary', 'extra', 'all'].includes(v),
  'plan-drift': (v) => v === 'refuse' || v === 'regrade',
  runtime: (v) => path.isAbsolute(v),
  'vendor-dir': (v) => path.isAbsolute(v),
  concurrency: (v) => /^[1-9][0-9]{0,2}$/.test(v),
};
/** `run` compares its account ref with the plan's instead, so only `recover` checks the shape. */
const COMMAND_VALIDATORS: Partial<Record<Command, Record<string, (v: string) => boolean>>> = {
  cohort: { pack: path.isAbsolute, 'check-plan': path.isAbsolute },
  run: { 'registry-dir': (v) => path.isAbsolute(v) },
  // a registry directory the broker would refuse must refuse here, before recovery writes anything
  recover: {
    'stamped-before': (v) => z.iso.datetime().safeParse(v).success,
    'account-ref': (v) => idSchema.safeParse(v).success,
    'judge-account-ref': (v) => idSchema.safeParse(v).success,
    'registry-dir': (v) => path.isAbsolute(v),
  },
  'runtime-pins': {
    pack: (v) => path.isAbsolute(v),
    'vendor-dir': (v) => path.isAbsolute(v),
    out: (v) => path.isAbsolute(v),
  },
  'vendor-hash': { dir: (v) => path.isAbsolute(v) },
  'key-verification': {
    pack: (v) => path.isAbsolute(v),
    section: (v) => path.isAbsolute(v),
    out: (v) => path.isAbsolute(v),
  },
  'key-calibration': {
    pack: (v) => path.isAbsolute(v),
    corpus: (v) => path.isAbsolute(v),
    out: (v) => path.isAbsolute(v),
    'judging-policy': (v) => path.isAbsolute(v),
  },
  'key-plan-refs': {
    pack: (v) => path.isAbsolute(v),
    map: (v) => path.isAbsolute(v),
    out: (v) => path.isAbsolute(v),
  },
  'verify-canary': {
    pack: (v) => path.isAbsolute(v),
    'vendor-dir': (v) => path.isAbsolute(v),
    'detail-file': (v) => path.isAbsolute(v),
  },
};

function parseArgs(command: Command, argv: readonly string[]) {
  const spec = SPECS[command];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  if (command === 'credential' && argv[1] !== 'register') throw new UsageError(spec.usage);
  for (let i = command === 'credential' ? 2 : 1; i < argv.length; i++) {
    const arg = argv[i]!;
    const name = arg.startsWith('--') ? arg.slice(2) : '';
    if (spec.switches.includes(name)) {
      if (switches.has(name)) throw new UsageError(spec.usage);
      switches.add(name);
    } else if (spec.values.includes(name)) {
      const value = argv[++i];
      if (values.has(name) || value === undefined || value.startsWith('--'))
        throw new UsageError(spec.usage);
      const check = COMMAND_VALIDATORS[command]?.[name] ?? VALIDATORS[name];
      if (check && !check(value)) throw new UsageError(spec.usage);
      values.set(
        name,
        name === 'experiment' || name === 'run' || name === 'calibration-source'
          ? value.toLowerCase()
          : value,
      );
    } else throw new UsageError(spec.usage);
  }
  if (
    values.has('calibration-source') &&
    (!uuid.safeParse(values.get('calibration-source')).success ||
      !values.has('calibration-artifact-root'))
  )
    throw new UsageError(spec.usage);
  if (
    values.has('calibration-artifact-root') &&
    !path.isAbsolute(values.get('calibration-artifact-root')!)
  )
    throw new UsageError(spec.usage);
  for (const flag of spec.required) if (!values.has(flag)) throw new UsageError(spec.usage);
  if (
    (command === 'dry-plan' || command === 'run') &&
    values.has('runtime') !== values.has('vendor-dir')
  )
    throw new UsageError(spec.usage);
  return { values, switches };
}

async function readPack(file: string): Promise<Pack> {
  try {
    return await readPackDirectory(path.dirname(file), path.basename(file));
  } catch {
    throw new BenchRefusal('pack_unreadable');
  }
}

async function readJson(file: string, maxBytes = 1024 * 1024): Promise<unknown> {
  try {
    const { data } = await readHostFile(file, maxBytes);
    return parseStrictJson(data, { jsonBytes: maxBytes });
  } catch {
    throw new BenchRefusal('input_unreadable');
  }
}

/** A port that can send nothing; recovery and cancellation never reach a model. */
const INERT_PORT: ObservationPort = {
  preflight: async () => ({ ok: false, code: 'inert' }),
  execute: async () => {
    throw new Error('inert port');
  },
};

type Ctx = {
  deps: BenchDeps;
  out: (obj: unknown) => void;
  values: Map<string, string>;
  switches: Set<string>;
  base: string;
};

async function openHandle(deps: BenchDeps): Promise<BenchStoreHandle> {
  if (!deps.openStore) throw new BenchRefusal('database_unavailable');
  return deps.openStore();
}

/** Bounds the source-only handle lifecycle, including a handle that opens after timeout. */
async function withCalibrationHandle<T>(
  deps: BenchDeps,
  use: (reader: CalibrationReader) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let abandoned = false;
  let failure: { error: unknown } | undefined;
  const pending = (async () => {
    const handle = deps.openCalibrationStore
      ? await deps.openCalibrationStore()
      : await openHandle(deps);
    try {
      if (abandoned) throw new BenchRefusal('database_unavailable');
      signal?.throwIfAborted();
      const reader = 'readCalibrationSet' in handle ? handle : handle.judges;
      if (!reader?.readCalibrationSet)
        throw new CalibrationReuseRefusal('calibration_store_unavailable');
      return await use({ readCalibrationSet: reader.readCalibrationSet.bind(reader) });
    } finally {
      const closed = await within(
        () => handle.close(),
        deps.runWaits?.closeMs ?? RUN_WAITS.closeMs,
      );
      if (!closed.ok) throw new BenchRefusal('database_unavailable');
    }
  })();
  const guarded = pending.catch((error: unknown) => {
    failure = { error };
    throw error;
  });
  const result = await within(() => guarded, deps.runWaits?.openMs ?? RUN_WAITS.openMs, signal);
  if (failure) throw failure.error;
  if (!result.ok) {
    abandoned = true;
    signal?.throwIfAborted();
    throw new BenchRefusal('database_unavailable');
  }
  return result.value;
}

async function openArtifacts(root: string): Promise<ArtifactStore> {
  if (!path.isAbsolute(root)) throw new BenchRefusal('unsafe_root');
  return ArtifactStore.open(root);
}

async function withHandle<T>(
  deps: BenchDeps,
  use: (handle: BenchStoreHandle) => Promise<T>,
): Promise<T> {
  const handle = await openHandle(deps);
  try {
    return await use(handle);
  } finally {
    await handle.close();
  }
}

const refusedLine = (code: string, extra: Record<string, unknown> = {}) => ({
  result: 'refused',
  code,
  ...extra,
});

async function cohort({ deps, values, out }: Ctx): Promise<number> {
  const [{ measureCohort, assertMeasuredCohort }, { readCohortPlan, COHORT_DOCUMENT_MAX_BYTES }] =
    await Promise.all([import('./cohort-measurement.js'), import('./cohort-check.js')]);
  const maxBytes = deps.cohort?.documentMaxBytes ?? COHORT_DOCUMENT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError('Invalid cohort document limit');
  const document = async (file: string, plan: boolean): Promise<unknown> => {
    try {
      return await readJson(file, maxBytes);
    } catch {
      if (plan) throw new CohortMeasurementRefusal('plan_invalid');
      throw new BenchRefusal('input_unreadable');
    }
  };
  const pack = await readPack(values.get('pack')!);
  const runtime = await document(values.get('runtime')!, false);
  const checkFile = values.get('check-plan');
  const checked =
    checkFile === undefined
      ? undefined
      : await readCohortPlan(
          pack,
          await document(checkFile, true),
          values.get('vendor-dir')!,
          deps.vendorLimits,
        );
  const measured = await measureCohort(
    pack,
    values.get('unit')!,
    runtime,
    values.get('vendor-dir')!,
    {
      ...deps.cohort,
      vendorLimits: deps.vendorLimits,
    },
  );
  if (checked) {
    assertMeasuredCohort(measured, checked.plan);
    out({
      result: 'matched',
      recipeVersion: measured.recipeVersion,
      recipeHash: measured.recipeHash,
      cohortHash: measured.cohortHash,
      planHash: checked.planHash,
      attested: measured.attested,
    });
  } else out({ result: 'measured', ...measured });
  return 0;
}

/** Prints the composition preimage and its identity without opening an execution resource. */
async function composition({ values, out, base, deps }: Ctx): Promise<number> {
  const { deriveRuntimeComposition } = await import('./runtime-composition.js');
  const pack = await readPack(path.resolve(base, values.get('pack')!));
  const runtime = await readJson(values.get('runtime')!);
  out(await deriveRuntimeComposition(pack, runtime, values.get('vendor-dir')!, deps.vendorLimits));
  return 0;
}

async function validate({ values, out, base }: Ctx): Promise<number> {
  const pack = await readPack(path.resolve(base, values.get('pack')!));
  const capture = checkPackCaptureReadiness(pack);
  if (!capture.runnable) {
    out(refusedLine('capture_not_ready', { issues: capture.issues.length }));
    return 3;
  }
  const grader = checkPackGraderReadiness(pack);
  if (!grader.graderReady) {
    out(refusedLine('grader_not_ready'));
    return 3;
  }
  out({
    result: 'ready',
    packId: pack.manifest.packId,
    units: pack.manifest.inputs.fixtures.length,
    manifestSha256: sha256(canonicalJson(pack.manifest)),
  });
  return 0;
}

async function loadPlan(ctx: Ctx, paid = false, signal?: AbortSignal) {
  const pack = await readPack(path.resolve(ctx.base, ctx.values.get('pack')!));
  const input = parsePlanInput(await readJson(path.resolve(ctx.base, ctx.values.get('input')!)));
  const runtimeFile = ctx.values.get('runtime');
  const { measureForPlan, verifyEffectivePlan, admitPlan } =
    await import('./cohort-enforcement.js');
  // Legacy cohorts remain readable by buildPlan/replay, but cannot create a paid approval.
  const runtime = runtimeFile ? await readJson(runtimeFile) : undefined;
  const measured = await measureForPlan(
    pack,
    buildCohort(input.cohort).cohort.fixture.unitId,
    runtime,
    ctx.values.get('vendor-dir')!,
    paid,
    ctx.deps.vendorLimits,
  );
  const selection = ctx.values.get('calibration-source') ?? input.calibrationSource;
  if (
    input.calibrationSource &&
    typeof selection === 'string' &&
    selection !== input.calibrationSource.experimentId
  )
    throw new CalibrationReuseRefusal('source_choice_mismatch');
  let calibrationTarget: CalibrationSourceTarget | undefined;
  let selectedRows: Awaited<ReturnType<typeof loadCalibrationSource>>['rows'] = [];
  const sourceRoot = ctx.values.get('calibration-artifact-root');
  if (selection && !sourceRoot) throw new CalibrationReuseRefusal('calibration_artifacts_required');
  const resolveSource = selection
    ? async (target: CalibrationSourceTarget) => {
        calibrationTarget = target;
        const artifacts = await ArtifactStore.openReadOnly(sourceRoot!);
        try {
          const loaded = await withCalibrationHandle(
            ctx.deps,
            (reader) =>
              loadCalibrationSource(reader, {
                source: input.calibrationSource ?? selection,
                target,
                artifacts,
              }),
            signal,
          );
          selectedRows = loaded.rows;
          return loaded.source;
        } finally {
          await artifacts.close();
        }
      }
    : undefined;
  const built = await buildRuntimePlan(
    pack,
    input,
    runtime,
    ctx.values.get('vendor-dir')!,
    ctx.deps.vendorLimits,
    (effective) => verifyEffectivePlan(measured, effective),
    resolveSource,
  );
  // Rebuilds use the pinned choice, never discovery or a fresh fallback.
  const revalidateCalibration = async () => {
    if (!built.plan.calibrationSource) return;
    if (!calibrationTarget || !sourceRoot)
      throw new CalibrationReuseRefusal('calibration_artifacts_required');
    const artifacts = await ArtifactStore.openReadOnly(sourceRoot);
    try {
      await withCalibrationHandle(
        ctx.deps,
        (reader) =>
          loadCalibrationSource(reader, {
            source: built.plan.calibrationSource!,
            target: calibrationTarget!,
            artifacts,
          }),
        signal,
      );
    } finally {
      await artifacts.close();
    }
  };
  return {
    pack,
    ...built,
    measured,
    calibrationTarget,
    selectedRows,
    revalidateCalibration,
    admission: admitPlan(measured, built.plan, built.planHash),
  };
}

async function dryPlan(ctx: Ctx): Promise<number> {
  const loaded = await loadPlan(ctx);
  const { plan, planHash, measured } = loaded;
  ctx.out({
    plan,
    ...(plan.calibrationSource
      ? {
          calibration: {
            mode: 'reused',
            sourceExperimentId: plan.calibrationSource.experimentId,
            observationIds: plan.calibrationSource.observationIds,
            evidenceDigest: plan.calibrationSource.evidenceDigest,
            controls: new Set(loaded.selectedRows.map((r) => r.controlId)).size,
            callsAvoided: plan.calibrationSource.observationIds.length,
            newEnvelopes: {
              contestant: plan.slots.map((s) => ({
                slotId: s.id,
                envelope: plan.admission.contestantEnvelope,
              })),
              judge: plan.judgeSlots,
            },
            ceilings: { aggregate: plan.admission.aggregate, judge: plan.admission.judge },
            endedAt: loaded.selectedRows.map((r) => r.endedAt),
            limitation:
              'An unchanged served-model alias does not establish unchanged upstream weights.',
          },
        }
      : {}),
    ...(measured.attested ? { planHash } : { code: 'build_unattested' }),
    attested: measured.attested,
    exportable: measured.attested && isExportable(plan.cohort),
  });
  return 0;
}

async function registerPack(
  store: BenchStore,
  artifacts: ArtifactStore,
  pack: Pack,
): Promise<void> {
  const m: PackManifest = pack.manifest;
  const manifestSha = sha256(canonicalJson(m));
  const ref = artifactRef('pack', manifestSha);
  const row = await store.getPack(m.packId, m.inputHash, m.keyHash);
  if (row && row.artifactRef !== ref) throw new BenchRefusal('pack_artifact_conflict');
  try {
    await publishPack(
      pack,
      { parent: path.join(artifacts.root, 'packs'), name: manifestSha },
      { private: true },
    );
  } catch {
    throw new BenchRefusal('pack_publish_failed');
  }
  if (row) return;
  try {
    await store.insertPack(pack, ref);
  } catch (error) {
    // a concurrent first run won the insert; the row it wrote must be this pack's
    if (!isUniqueViolation(error)) throw error;
    const won = await store.getPack(m.packId, m.inputHash, m.keyHash);
    if (!won || won.artifactRef !== ref) throw new BenchRefusal('pack_artifact_conflict');
  }
}

/** The SQLSTATE is the contract (unique_violation); the driver's text is display copy. */
const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';

type ResolvedRun = Extract<RunSlotResult, { status: 'finalized' | 'already_finalized' }>;
type ClosedRuntimeRefusal = { code: string; detail?: JudgeChainRefusal['detail'] };

async function resultEvent(
  deps: BenchDeps,
  artifacts: ArtifactStore,
  plan: BenchPlan,
  store: BenchStore,
  exp: ExperimentRow,
  slotId: string,
  res: ResolvedRun,
  judgeChain?: (runId: string) => Promise<void>,
  closedRuntimeRefusal: ClosedRuntimeRefusal | null = null,
) {
  let result: RunResult | null = res.result;
  let outcome: RunResult['outcome'] | null = result?.outcome ?? null;
  if (result === null && closedRuntimeRefusal === null) {
    const row = await store.getRun(res.runId);
    result = row?.result ?? null;
    outcome = row?.outcome ?? null;
  }
  const slot = exp.policy.slots.find((s) => s.id === slotId)!;
  const cell = exp.policy.cells.find((c) => c.id === slot.cellId)!;
  let gradeState: ResultEvent['gradeState'] =
    closedRuntimeRefusal === null ? 'not_run' : 'unavailable';
  let gradeRef: ResultEvent['gradeRef'] = null;
  let gradeRefusal: string | null = closedRuntimeRefusal?.code ?? null;
  let gradeRefusalDetail = closedRuntimeRefusal?.detail;
  let gradeCleanupCode: JudgeChainRefusal['cleanupCode'];
  let runtimeClosed = false;
  if (
    closedRuntimeRefusal === null &&
    outcome === 'succeeded' &&
    result !== null &&
    result.exclusions.length === 0
  ) {
    try {
      const { head, grades } = await readReplayHead(store, res.runId, GRADER_VERSION);
      if (head) {
        gradeState = grades.find((g) => headIdentity(g) === headIdentity(head))!.status;
        gradeRef = { runId: res.runId, ...head };
      } else {
        const policy = plan.runtime?.judgingPolicy;
        // With no observation pair this port computes only the native grade, using the approved options.
        const nativeGrade = policy
          ? createJudgedGrade({
              rows: { getObservation: async () => null, getObservationBySlot: async () => null },
              run: {
                id: res.runId,
                servedModel: result.servedModel,
                cli: snapshotCli(cell.snapshot.providerSnapshot),
                slotId,
              },
              policy,
            }).grade
          : undefined;
        const graded = await withReplayDeps(
          deps,
          store,
          artifacts,
          (replayDeps) =>
            replayRun(replayDeps, { runId: res.runId, graderVersion: GRADER_VERSION }),
          nativeGrade,
        );
        gradeState = graded.grade.status;
        gradeRef = {
          runId: res.runId,
          graderVersion: GRADER_VERSION,
          keyHash: graded.keyHash,
          replayIdentity: graded.gradeIdentity,
        };
      }
    } catch (error) {
      gradeRefusal = refusalCode(error);
      if (gradeRefusal === null) throw error;
      gradeState = 'unavailable';
    }
    if (gradeRefusal === null && judgeChain && gradeRef !== null) {
      try {
        await judgeChain(res.runId);
        const { head, grades } = await readReplayHead(store, res.runId, GRADER_VERSION);
        if (head) {
          gradeState = grades.find((g) => headIdentity(g) === headIdentity(head))!.status;
          gradeRef = { runId: res.runId, ...head };
        }
      } catch (error) {
        gradeRefusal = refusalCode(error);
        if (gradeRefusal === null) throw error;
        runtimeClosed = error instanceof JudgeChainRefusal && error.runtimeClosed;
        if (error instanceof JudgeChainRefusal) {
          gradeRefusalDetail = error.detail;
          gradeCleanupCode = error.cleanupCode;
        }
      }
    }
  }
  return {
    event: resultEventSchema.parse({
      schemaVersion: 1,
      experimentId: exp.id,
      runId: res.runId,
      slotId,
      packId: exp.packId,
      inputHash: exp.inputHash,
      keyHash: exp.keyHash,
      fixtureId: cell.snapshot.fixtureId,
      cohortHash: exp.cohortHash,
      outcome: outcome ?? 'unknown',
      exclusions: result?.exclusions ?? [],
      usage: result?.usage ?? null,
      cost: result?.cost ?? null,
      wallMs: result?.durationMs ?? null,
      gradeState,
      gradeRef,
      artifactRef: result?.artifactRef ?? null,
      ...(result?.secretRefusal ? { secretRefusal: result.secretRefusal } : {}),
    }),
    gradeRefusal,
    gradeRefusalDetail,
    gradeCleanupCode,
    runtimeClosed,
  };
}

async function hasLiveDispatched(store: BenchStore, experimentId: string): Promise<boolean> {
  let cursor: string | undefined;
  do {
    const page = await store.listRuns(experimentId, { limit: 100, cursor });
    if (page.items.some((r) => r.outcome === null && r.dispatchedAt !== null)) return true;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return false;
}

async function listRunIds(store: BenchStore, experimentId: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listRuns(experimentId, { limit: 100, cursor });
    for (const r of page.items) ids.push(r.id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return ids;
}

async function run(ctx: Ctx): Promise<number> {
  const controller = new AbortController();
  const cleanups = new Set<() => Promise<void>>();
  const abort = () => {
    if (controller.signal.aborted) {
      for (const cleanup of cleanups) void cleanup().catch(() => undefined);
      process.exit(130);
    }
    controller.abort();
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    try {
      const code = await runWithSignal(ctx, controller.signal, (close) => {
        cleanups.add(close);
        return () => {
          cleanups.delete(close);
        };
      });
      return controller.signal.aborted && code === 0 ? 3 : code;
    } catch (error) {
      if (isCancellation(error, controller.signal)) return 3;
      throw error;
    }
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

async function runWithSignal(
  ctx: Ctx,
  signal: AbortSignal,
  registerCleanup: (close: () => Promise<void>) => () => void,
): Promise<number> {
  const { deps, out, values } = ctx;
  const trackClose = (handle: Pick<BenchStoreHandle, 'close'>) => {
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= (async () => handle.close())());
    const unregister = registerCleanup(close);
    return async () => {
      try {
        await close();
      } finally {
        unregister();
      }
    };
  };
  const withRunHandle = async <T>(use: (handle: BenchStoreHandle) => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    const handle = await openHandle(deps);
    const close = trackClose(handle);
    try {
      signal.throwIfAborted();
      return await use(handle);
    } finally {
      await close();
    }
  };
  const withPrecheckHandle = async (use: (handle: BenchStoreHandle) => Promise<unknown>) => {
    signal.throwIfAborted();
    const openMs = deps.runWaits?.openMs ?? RUN_WAITS.openMs;
    const closeMs = deps.runWaits?.closeMs ?? RUN_WAITS.closeMs;
    let abandoned = false;
    let close: (() => Promise<void>) | undefined;
    let failure: { error: unknown } | undefined;
    const pending = (async () => {
      let handle: BenchStoreHandle;
      try {
        handle = await openHandle(deps);
      } catch (error) {
        failure = { error };
        throw error;
      }
      close = trackClose({
        async close() {
          const closed = await within(() => handle.close(), closeMs);
          if (!closed.ok) throw new BenchRefusal('database_unavailable');
        },
      });
      try {
        if (abandoned) return;
        signal.throwIfAborted();
        await use(handle);
      } catch (error) {
        failure = { error };
        throw error;
      } finally {
        await close();
      }
    })();
    const checked = await within(() => pending, openMs, signal);
    if (failure) throw failure.error;
    if (!checked.ok) {
      abandoned = true;
      if (close) void close().catch(() => undefined);
      signal.throwIfAborted();
      throw new BenchRefusal('database_unavailable');
    }
  };
  const loaded = await loadPlan(ctx, true, signal);
  const { pack, plan, planHash, experimentInput, admission } = loaded;
  signal.throwIfAborted();
  const { verifyAdmission } = await import('./cohort-enforcement.js');
  await verifyAdmission(admission, plan, planHash);
  if (values.get('approved-plan-hash') !== planHash) {
    out(refusedLine('plan_not_approved'));
    return 3;
  }
  if (values.get('account-ref') !== plan.providerRef) {
    out(refusedLine('account_ref_mismatch'));
    return 3;
  }
  if (!checkPackCaptureReadiness(pack).runnable) {
    out(refusedLine('capture_not_ready'));
    return 3;
  }
  if (!checkPackGraderReadiness(pack, plan.runtime?.judgingPolicy.graderOptions).graderReady) {
    out(refusedLine('grader_not_ready'));
    return 3;
  }
  const root = values.get('artifact-root')!;
  if (!path.isAbsolute(root)) {
    out(refusedLine('unsafe_root'));
    return 3;
  }
  const concurrency = Number(values.get('concurrency') ?? '1');
  if (concurrency !== 1) throw new BenchRefusal('concurrency_unsupported');
  if (
    plan.runtime &&
    judgingPolicyHash(plan.runtime.judgingPolicy) !== plan.cohort.judge.policyHash
  )
    throw new BenchRefusal('judging_policy_invalid');
  if (!deps.port) {
    if (!plan.runtime) throw new BenchRefusal('runtime_document_missing');
    if (!values.has('registry-dir')) throw new BenchRefusal('registry_dir_missing');
    if (!deps.openRunRuntime) throw new BenchRefusal('runtime_not_wired');
    if ((deps.controllerUid ?? (() => process.getuid?.()))() !== SANDBOX_UID)
      throw new BenchRefusal('controller_uid_mismatch');
  }
  await verifyAdmission(admission, plan, planHash);
  await loaded.revalidateCalibration();
  const artifacts = await openArtifacts(root);
  signal.throwIfAborted();
  const phase = values.get('phase') ?? 'primary';
  const journal = new RunJournal(artifacts.root);
  const given = values.get('experiment');
  const readExperiment = async (store: BenchStore): Promise<ExperimentRow | null> => {
    let exp: ExperimentRow | null = null;
    if (given) {
      exp = await store.getExperiment(given);
      if (!exp) throw new BenchRefusal('experiment_missing');
      if (exp.policy.admission?.planHash !== planHash) throw new BenchRefusal('plan_mismatch');
      // before any write: a run dispatched under another root keeps its journal entry there
      if (!(await journal.hasExperiment(exp.id)) && (await hasLiveDispatched(store, exp.id)))
        throw new BenchRefusal('root_mismatch');
    }
    return exp;
  };
  if (!deps.port && given) await withPrecheckHandle(({ store }) => readExperiment(store));
  signal.throwIfAborted();
  const execute = async (handle: BenchStoreHandle, port: ObservationPort, runtime?: RunRuntime) => {
    const { store } = handle;
    let exp = await readExperiment(store);
    signal.throwIfAborted();
    if (plan.runtime) await publishJudgingPolicy(artifacts, plan.runtime.judgingPolicy);
    signal.throwIfAborted();
    await registerPack(store, artifacts, pack);
    signal.throwIfAborted();
    if (!exp) exp = await store.createExperiment(experimentInput);
    await journal.markExperiment(exp.id);
    // before any slot runs, so a crash mid-run still leaves the operator the id to resume
    out({ result: 'experiment', experimentId: exp.id, planHash, created: !given });
    const slotIds = plan.slots.filter((s) => phase === 'all' || s.phase === phase).map((s) => s.id);
    const runDeps: RunDeps = {
      store,
      journal,
      artifacts,
      port: plan.calibrationSource
        ? {
            ...port,
            execute: port.execute.bind(port),
            async preflight(request) {
              await loaded.revalidateCalibration();
              const result = await port.preflight(request);
              await loaded.revalidateCalibration();
              return result;
            },
          }
        : port,
      loadPack: deps.loadPack,
      now: deps.now ?? (() => new Date()),
      monotonic: deps.monotonic ?? (() => performance.now()),
      maxInFlight: concurrency,
    };
    const judgeChain = runtime
      ? createBenchJudgedChain({
          runtime,
          plan,
          planHash,
          pack,
          artifacts,
          calibrationArtifactRoot: values.get('calibration-artifact-root'),
          signal,
          now: runDeps.now,
          monotonic: runDeps.monotonic,
          replay: (runId) =>
            withReplayDeps(deps, store, artifacts, (replayDeps) =>
              replayStoredRun(
                { ...replayDeps, judges: runtime.judges },
                {
                  runId,
                  graderVersion: GRADER_VERSION,
                },
              ),
            ),
        })
      : undefined;
    const { results, notStarted } = await runSlots(runDeps, {
      experimentId: exp.id,
      slotIds,
      concurrency,
      approvedPlanHash: planHash,
      accountRef: values.get('account-ref')!,
      signal,
    });
    let code = 0;
    let closedRuntimeRefusal: ClosedRuntimeRefusal | null = null;
    for (const { slotId, result } of results) {
      if (result.status === 'finalized' || result.status === 'already_finalized') {
        let reported: Awaited<ReturnType<typeof resultEvent>>;
        try {
          reported = await resultEvent(
            deps,
            artifacts,
            plan,
            store,
            exp,
            slotId,
            result,
            judgeChain,
            closedRuntimeRefusal,
          );
        } catch (error) {
          if (isCancellation(error, signal)) throw signal.reason;
          // Independent failures remain unexpected even when cancellation is concurrent.
          if (signal.aborted || (error instanceof Error && error.name === 'AbortError'))
            throw error;
          reported = await resultEvent(
            deps,
            artifacts,
            plan,
            store,
            exp,
            slotId,
            result,
            undefined,
            { code: refusalCode(error) ?? 'grading_failed' },
          );
        }
        const { event, gradeRefusal, gradeRefusalDetail, gradeCleanupCode, runtimeClosed } =
          reported;
        out(event);
        if (gradeRefusal !== null) {
          code = 3;
          out(
            refusedLine(gradeRefusal, {
              experimentId: exp.id,
              slotId,
              runId: result.runId,
              ...(gradeRefusalDetail === undefined ? {} : { detail: gradeRefusalDetail }),
              ...(gradeCleanupCode === undefined ? {} : { cleanupCode: gradeCleanupCode }),
            }),
          );
        }
        if (runtimeClosed && gradeRefusal !== null)
          closedRuntimeRefusal = { code: gradeRefusal, detail: gradeRefusalDetail };
      } else if (result.status === 'cancelled') {
        code = 3;
        out({ result: 'cancelled', experimentId: exp.id, slotId, dispatchedAt: null });
      } else if (result.status === 'refused') {
        code = 3;
        out(
          refusedLine(result.code, {
            experimentId: exp.id,
            slotId,
            ...(result.detail ? { detail: result.detail } : {}),
            ...(result.paths?.length ? { paths: result.paths } : {}),
          }),
        );
      } else if (result.status === 'in_flight') {
        code = 3;
        out(
          refusedLine('recovery_required', { experimentId: exp.id, slotId, runId: result.runId }),
        );
      } else out({ result: 'lost_claim', experimentId: exp.id, slotId, runId: result.runId });
    }
    if (notStarted.length) {
      code = 3;
      out({ result: 'not_started', experimentId: exp.id, slotIds: notStarted });
    }
    return code;
  };
  if (deps.port) return withRunHandle((handle) => execute(handle, deps.port!));
  let runtime: RunRuntime;
  try {
    runtime = await deps.openRunRuntime!({
      admission,
      plan,
      planHash,
      artifacts,
      registryDir: values.get('registry-dir')!,
      vendorDir: values.get('vendor-dir')!,
      signal,
      waits: deps.runWaits,
    });
  } catch (error) {
    if (isCancellation(error, signal)) {
      if (
        error instanceof Error &&
        'cleanupCode' in error &&
        error.cleanupCode === 'cleanup_unverified'
      )
        out(refusedLine('cleanup_unverified'));
      throw error;
    }
    const { RunRuntimeRefusal } = await import('./run-runtime.js');
    if (!(error instanceof RunRuntimeRefusal)) throw error;
    out(
      refusedLine(error.code, {
        ...(error.detail === undefined ? {} : { detail: error.detail }),
        ...(error.cleanupCode === undefined ? {} : { cleanupCode: error.cleanupCode }),
      }),
    );
    return 3;
  }
  let code = 3;
  const close = trackClose(runtime);
  try {
    signal.throwIfAborted();
    code = await execute(runtime, runtime.port, runtime);
  } finally {
    try {
      await close();
    } catch {
      out(refusedLine('cleanup_unverified'));
      if (code === 0) code = 3;
    }
  }
  return code;
}

async function status(ctx: Ctx): Promise<number> {
  const id = ctx.values.get('experiment')!;
  return withHandle(ctx.deps, async (handle) => {
    const exp = await handle.store.getExperiment(id);
    if (!exp) throw new BenchRefusal('experiment_missing');
    const outcomes = { succeeded: 0, failed: 0, timed_out: 0, cancelled: 0, unknown: 0 };
    let unfinalized = 0;
    let stamped = 0;
    let runs = 0;
    let cursor: string | undefined;
    do {
      const page = await handle.store.listRuns(id, { limit: 100, cursor });
      for (const r of page.items) {
        runs += 1;
        if (r.outcome === null) {
          unfinalized += 1;
          if (r.dispatchedAt !== null) stamped += 1;
        } else outcomes[r.outcome] += 1;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    const ledger = await handle.getAdmissionLedger(id);
    ctx.out({
      result: 'status',
      experimentId: id,
      experimentStatus: exp.status,
      ...(exp.policy.calibrationSource
        ? {
            calibration: {
              mode: 'reused',
              sourceExperimentId: exp.policy.calibrationSource.experimentId,
              observationIds: exp.policy.calibrationSource.observationIds,
              evidenceDigest: exp.policy.calibrationSource.evidenceDigest,
              callsAvoided: exp.policy.calibrationSource.observationIds.length,
            },
          }
        : exp.policy.admission?.judgeSlots?.some((s) => s.kind === 'calibration')
          ? { calibration: { mode: 'fresh', sourceExperimentId: exp.id } }
          : {}),
      planHash: exp.policy.admission?.planHash ?? null,
      slots: exp.policy.slots.length,
      runs,
      outcomes,
      unfinalized,
      stampedUnfinalized: stamped,
      ledger: ledger.map((r) => ({
        family: r.family,
        runId: r.runId,
        reservedTokens: r.reservedTokens,
        reservedUsd: r.reservedUsd,
        chargedTokens: r.chargedTokens,
        chargedUsd: r.chargedUsd,
        outcome: r.outcome,
      })),
    });
    return 0;
  });
}

async function report(ctx: Ctx): Promise<number> {
  const { readReportSpec, readBenchmarkReport, renderBenchmarkReport } =
    await import('./report.js');
  const spec = await readReportSpec(path.resolve(ctx.base, ctx.values.get('spec')!));
  return withHandle(ctx.deps, async (handle) => {
    if (!handle.store.readReportSnapshot) throw new BenchRefusal('database_unavailable');
    const result = await readBenchmarkReport(
      { readReportSnapshot: handle.store.readReportSnapshot.bind(handle.store) },
      spec,
    );
    const stdout = ctx.deps.stdout ?? ((line: string) => void process.stdout.write(`${line}\n`));
    stdout(renderBenchmarkReport(result, ctx.switches.has('json')));
    return 0;
  });
}

async function recover(ctx: Ctx): Promise<number> {
  const { deps, values, out } = ctx;
  const experimentId = values.get('experiment')!;
  const stampedBefore = values.get('stamped-before');
  const recoveryInput = { experimentId, ...(stampedBefore === undefined ? {} : { stampedBefore }) };
  const accountRef = values.get('account-ref');
  const judgeAccountRef = values.get('judge-account-ref');
  const registryDir = values.get('registry-dir');
  const helperImageId = values.get('helper-image');
  const hasRef = accountRef !== undefined || judgeAccountRef !== undefined;
  if (hasRef !== (registryDir !== undefined) || hasRef !== (helperImageId !== undefined))
    throw new UsageError(SPECS.recover.usage);
  // never silently skipped: a credential ref nothing can recover refuses before any write
  if (hasRef && !deps.recoverResources) throw new BenchRefusal('runtime_not_wired');
  const artifacts = await openArtifacts(values.get('artifact-root')!);
  const journal = new RunJournal(artifacts.root);
  return withHandle(deps, async ({ store, judges }) => {
    const experiment = await store.getExperiment(experimentId);
    if (!experiment) throw new BenchRefusal('experiment_missing');
    const judgeSlots = experiment.policy.admission?.judgeSlots ?? [];
    if (judgeSlots.length > 0 && !judges) throw new BenchRefusal('runtime_not_wired');
    // before any write: a root that never served the experiment would finalize its stamped runs unknown
    if (!(await journal.hasExperiment(experimentId))) throw new BenchRefusal('root_mismatch');
    const judgeIds: string[] = [];
    for (const slot of judgeSlots) {
      const observation = await judges!.getObservationBySlot(experimentId, slot.id);
      if (observation) judgeIds.push(observation.id);
    }
    // start-only: drops the staging leftovers of a crashed controller (see the usage text)
    if (stampedBefore === undefined) await artifacts.recover();
    const runDeps: RunDeps = {
      store,
      journal,
      artifacts,
      port: deps.port ?? INERT_PORT,
      now: deps.now ?? (() => new Date()),
      monotonic: deps.monotonic ?? (() => performance.now()),
    };
    const judgeDeps = judges ? { judges, now: runDeps.now } : undefined;
    const judgeRecovery =
      judgeDeps && judgeSlots.length > 0
        ? {
            ...(ctx.switches.has('cancel')
              ? await cancelJudgeObservations(judgeDeps, { experimentId })
              : {}),
            ...(await recoverJudgeObservations(judgeDeps, recoveryInput)),
            ...(judgeAccountRef === undefined
              ? { credential: { status: 'not_recovered', code: 'judge_account_ref_missing' } }
              : {}),
          }
        : undefined;
    const runRecovery = ctx.switches.has('cancel')
      ? await cancelExperiment(runDeps, recoveryInput)
      : await recoverExperiment(runDeps, recoveryInput);
    const resourcesDeferred = stampedBefore !== undefined && deps.recoverResources !== undefined;
    if (ctx.switches.has('cancel'))
      out({
        result: 'cancelled',
        experimentId,
        ...runRecovery,
        ...(resourcesDeferred ? { resourcesDeferred: true } : {}),
        ...(judgeRecovery ? { judges: judgeRecovery } : {}),
      });
    else
      out({
        result: 'recovered',
        experimentId,
        ...runRecovery,
        ...(resourcesDeferred ? { resourcesDeferred: true } : {}),
        ...(judgeRecovery ? { judges: judgeRecovery } : {}),
      });
    // A reserved row may stamp after the snapshot; a cutoff cannot authorize reclaiming its scope or credential.
    if (resourcesDeferred || runRecovery.live?.length || judgeRecovery?.live.length) return 3;
    if (!deps.recoverResources) return 0;
    const refs = [
      ...new Set([accountRef, judgeAccountRef].filter((ref): ref is string => ref !== undefined)),
    ];
    let complete = true;
    const observationIds = [...(await listRunIds(store, experimentId)), ...judgeIds];
    for (const [index, ref] of (refs.length > 0 ? refs : [undefined]).entries()) {
      const report = await deps.recoverResources({
        experimentId,
        runIds: index === 0 ? observationIds : [],
        observationIds,
        scopesParent: path.join(artifacts.root, 'scopes'),
        ...(index === 0 ? { probeRoot: artifacts.root } : {}),
        ...(ref === undefined ? {} : { accountRef: ref, registryDir, helperImageId }),
      });
      const { checked, absent, recovered, problems, credential } = report;
      out({
        result: 'resources',
        experimentId,
        role:
          ref !== undefined && ref === judgeAccountRef && ref !== accountRef
            ? 'judge'
            : 'contestant',
        complete: report.complete,
        checked,
        absent,
        recovered,
        problems,
        credential,
      });
      complete = complete && report.complete;
    }
    return complete ? 0 : 3;
  });
}

async function withReplayDeps<T>(
  deps: BenchDeps,
  store: BenchStore,
  artifacts: ArtifactStore,
  use: (replayDeps: StoredReplayDeps) => Promise<T>,
  grade?: ReplayDeps['grade'],
): Promise<T> {
  return withScratch(deps.scratchRoot ?? tmpdir(), async (scratchParent) => {
    const replayDeps: StoredReplayDeps = {
      store,
      artifacts,
      restoreBase: restoreBaseFromPack,
      parseAnswer: () => {
        throw new ParserUnavailable();
      },
      scratchParent,
      builds: { apply: null, parser: 'unwired', grader: GRADER_VERSION },
      ...(grade ? { grade } : {}),
      ...(deps.loadReplay ? await deps.loadReplay() : {}),
      ...deps.replay,
    };
    return use(replayDeps);
  });
}

async function replay(ctx: Ctx): Promise<number> {
  const { deps, values, out } = ctx;
  const artifacts = await openArtifacts(values.get('artifact-root')!);
  return withHandle(deps, ({ store, judges }) =>
    withReplayDeps(deps, store, artifacts, async (replayDeps) => {
      const res = await replayStoredRun(
        { ...replayDeps, ...(judges ? { judges } : {}) },
        {
          runId: values.get('run')!,
          graderVersion: values.get('grader-version')!,
          ...(values.has('key-hash') ? { keyHash: values.get('key-hash')! } : {}),
          ...(values.has('plan-drift')
            ? { planDrift: values.get('plan-drift') as PlanDriftMode }
            : {}),
        },
      );
      out({
        result: 'replayed',
        runId: values.get('run')!,
        gradeIdentity: res.gradeIdentity,
        keyHash: res.keyHash,
        headIdentity: res.headIdentity,
        ...(res.status === 'historical' ? { historical: true } : {}),
        ...('judged' in res ? { judged: res.judged, action: judgedReplayAction(res.judged) } : {}),
        gradeState: res.grade.status,
        score: res.grade.score,
        artifactRef: res.artifactRef,
        ...(res.planDrift === undefined ? {} : { planDrift: res.planDrift }),
      });
      return 0;
    }),
  );
}

async function credential({ deps, values, out }: Ctx): Promise<number> {
  const { RegisterRefusal, registerCredential, registrationSource } =
    await import('./credential-registry.js');
  try {
    const label = values.get('label');
    const transport = values.get('transport')!;
    const sourceVolume = values.get('source-volume');
    const { spec } = registrationSource(transport, sourceVolume);
    if (spec.env && !deps.readSecret) throw new BenchRefusal('runtime_not_wired');
    const done = await registerCredential({
      registryDir: values.get('registry-dir')!,
      ref: values.get('ref')!,
      transport,
      ...(sourceVolume === undefined ? {} : { sourceVolume }),
      ...(label === undefined ? {} : { label }),
      ...(spec.env ? { secret: await deps.readSecret!() } : {}),
    });
    out({ result: 'registered', ...done });
    return 0;
  } catch (error) {
    if (!(error instanceof RegisterRefusal)) throw error;
    out(refusedLine(error.code));
    return 3;
  }
}

async function runtimePins({ deps, values, out }: Ctx): Promise<number> {
  const pack = await readPack(values.get('pack')!);
  const report = await writeRuntimePins({
    pack,
    vendorDir: values.get('vendor-dir')!,
    composerImage: values.get('composer-image')!,
    out: values.get('out')!,
    inputDirs: [values.get('pack')!, values.get('vendor-dir')!],
    repoRoot: deps.runtimePins?.repoRoot,
    scratchRoot: deps.scratchRoot ?? tmpdir(),
    docker: deps.runtimePins?.docker,
    vendorLimits: deps.vendorLimits,
  });
  out(report);
  return 0;
}

/** The hash `plan.vendor.treeSha256` pins: the materializer's own vendor walk, so what is printed is what `vendor_mismatch` compares. */
async function vendorHash({ deps, values, out }: Ctx): Promise<number> {
  const tree = await snapshotVendor(values.get('dir')!, deps.vendorLimits);
  out({
    treeSha256: tree.hash,
    entries: tree.files.length + tree.directories.length,
    bytes: tree.files.reduce((sum, file) => sum + file.bytes, 0),
  });
  return 0;
}

/** Writes the pack with `key.tests.verification` set; prints hashes only, never plan, test or key text. */
async function keyVerification({ deps, values, out }: Ctx): Promise<number> {
  const { writeKeyVerification } = await import('./key-verification.js');
  const report = await writeKeyVerification({
    pack: await readPack(values.get('pack')!),
    sectionFile: values.get('section')!,
    author: values.get('author')!,
    now: (deps.now ?? (() => new Date()))(),
    out: values.get('out')!,
    repoRoot: deps.authoring?.repoRoot ?? CHECKOUT_ROOT,
    sectionMaxBytes: deps.authoring?.sectionMaxBytes,
  });
  out({ result: 'written', ...report });
  return 0;
}

/** Writes the pack with its plan units' refs rebound to captured node ids; prints hashes and counts only. */
async function keyPlanRefs({ deps, values, out }: Ctx): Promise<number> {
  const { writeKeyPlanRefs } = await import('./key-plan-refs.js');
  const report = await writeKeyPlanRefs({
    pack: await readPack(values.get('pack')!),
    mapFile: values.get('map')!,
    author: values.get('author')!,
    now: (deps.now ?? (() => new Date()))(),
    out: values.get('out')!,
    repoRoot: deps.authoring?.repoRoot ?? CHECKOUT_ROOT,
    mapMaxBytes: deps.authoring?.sectionMaxBytes,
  });
  out({ result: 'written', ...report });
  return 0;
}

/** Writes an authored calibration corpus; prints only pack identity, hashes and counts. */
async function keyCalibration({ deps, values, out }: Ctx): Promise<number> {
  const { writeKeyCalibration } = await import('./key-calibration.js');
  const report = await writeKeyCalibration({
    pack: await readPack(values.get('pack')!),
    corpusFile: values.get('corpus')!,
    judgingPolicyFile: values.get('judging-policy'),
    author: values.get('author')!,
    now: (deps.now ?? (() => new Date()))(),
    out: values.get('out')!,
    repoRoot: deps.authoring?.repoRoot ?? CHECKOUT_ROOT,
    corpusMaxBytes: deps.authoring?.corpusMaxBytes,
    policyMaxBytes: deps.authoring?.policyMaxBytes,
  });
  out({ result: 'written', ...report });
  return 0;
}

/** Runs the pack's plan on its reference and on the untouched base; prints codes and counts only. */
async function verifyCanary({ deps, values, out }: Ctx): Promise<number> {
  const { runVerifyCanary } = await import('./verify-canary.js');
  const detailFile = values.get('detail-file');
  const seams = deps.authoring ?? {};
  const report = await runVerifyCanary({
    pack: await readPack(values.get('pack')!),
    unitId: values.get('unit')!,
    vendorDir: values.get('vendor-dir')!,
    ...(detailFile === undefined ? {} : { detailFile }),
    repoRoot: seams.repoRoot ?? CHECKOUT_ROOT,
    // Docker Desktop's daemon binds only paths it can see (under the WSL home, not /tmp): the vendor tree is a bind source too, so its parent is on the same side.
    scratchRoot: deps.scratchRoot ?? path.dirname(values.get('vendor-dir')!),
    ...(seams.docker ? { docker: seams.docker } : {}),
    ...(seams.restoreBase ? { restoreBase: seams.restoreBase } : {}),
    ...(seams.env ? { env: seams.env } : {}),
    ...(seams.signal ? { signal: seams.signal } : {}),
  });
  out({ result: 'canary', ...report });
  return report.ok ? 0 : 3;
}

const HANDLERS: Record<Command, (ctx: Ctx) => Promise<number>> = {
  cohort,
  composition,
  validate,
  'dry-plan': dryPlan,
  run,
  status,
  report,
  recover,
  replay,
  credential,
  'runtime-pins': runtimePins,
  'vendor-hash': vendorHash,
  'key-verification': keyVerification,
  'key-plan-refs': keyPlanRefs,
  'key-calibration': keyCalibration,
  'verify-canary': verifyCanary,
};

/** The stable `code` of a typed refusal, never its message. */
function refusalCode(error: unknown): string | null {
  if (error instanceof ReportRefusal) return error.code;
  if (error instanceof JsonLimitError) return 'json_limit' satisfies BenchRefusalCode;
  if (error instanceof BenchmarkStoreError) return `store_${error.code}`;
  if (
    error instanceof CalibrationReuseRefusal ||
    error instanceof CohortMeasurementRefusal ||
    error instanceof BenchRefusal ||
    error instanceof PlanRefusal ||
    error instanceof RuntimePlanRefusal ||
    error instanceof VerificationSourceRefusal ||
    error instanceof ReplayRefusal ||
    error instanceof ArtifactRefusal ||
    error instanceof JournalRefusal ||
    error instanceof CohortRefusal ||
    error instanceof RuntimePinsRefusal ||
    error instanceof MaterializeRefusal ||
    error instanceof AuthoringRefusal ||
    error instanceof JudgeChainRefusal
  )
    return error.code;
  return null;
}

async function commandContext(
  argv: readonly string[],
  deps: BenchDeps,
  handle: (ctx: Ctx) => Promise<number>,
): Promise<number> {
  const stdout = deps.stdout ?? ((line) => void process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line) => void process.stderr.write(`${line}\n`));
  const command = argv[0] as Command;
  try {
    const { values, switches } = parseArgs(command, argv);
    const base = path.resolve(deps.cwd ?? process.env.INIT_CWD ?? process.cwd());
    const ctx: Ctx = {
      deps,
      values,
      switches,
      base,
      out: (obj) => stdout(JSON.stringify(obj)),
    };
    return await handle(ctx);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(error.message);
      return 2;
    }
    const code = refusalCode(error);
    if (code !== null) {
      const extra =
        error instanceof CohortMeasurementRefusal && error.paths.length > 0
          ? { paths: error.paths }
          : (error instanceof RuntimePlanRefusal ||
                error instanceof AuthoringRefusal ||
                error instanceof VerificationSourceRefusal ||
                error instanceof JudgeChainRefusal) &&
              error.detail !== undefined
            ? {
                detail: error.detail,
                ...(error instanceof RuntimePlanRefusal && error.reason
                  ? { reason: error.reason }
                  : {}),
              }
            : error instanceof ReplayRefusal
              ? {
                  ...(error.judged
                    ? { judged: error.judged, action: judgedReplayAction(error.judged) }
                    : {}),
                  ...(error.secretRefusal ? { secretRefusal: error.secretRefusal } : {}),
                }
              : {};
      stdout(JSON.stringify(refusedLine(code, extra)));
      return 3;
    }
    stdout(JSON.stringify({ result: 'failed', code: 'unexpected' }));
    return 1;
  }
}

export async function runBenchCommand(argv: readonly string[], deps: BenchDeps): Promise<number> {
  return commandContext(argv, deps, (ctx) => HANDLERS[argv[0] as Command](ctx));
}

/** Refuses usage and a non-approved plan offline, but grants no execution authority.
 * Called only in the disposable precheck process, never in the measured controller. */
export async function precheckBenchCommand(
  argv: readonly string[],
  deps: Pick<BenchDeps, 'stdout' | 'stderr' | 'cwd'> = {},
): Promise<number> {
  return commandContext(argv, deps, async (ctx) => {
    if (argv[0] !== 'run') return 0;
    const approval = ctx.values.get('approved-plan-hash')!;
    if (!hashSchema.safeParse(approval).success) throw new BenchRefusal('plan_not_approved');
    let computed: string;
    try {
      const pack = await readPack(path.resolve(ctx.base, ctx.values.get('pack')!));
      const input = parsePlanInput(
        await readJson(path.resolve(ctx.base, ctx.values.get('input')!)),
      );
      if (ctx.values.has('calibration-source') || input.calibrationSource) return 0;
      const runtime = await readJson(ctx.values.get('runtime')!);
      computed = (await buildRuntimePlan(pack, input, runtime, ctx.values.get('vendor-dir')!))
        .planHash;
    } catch {
      // A failure to derive is not an approval verdict. Preserve measured refusal precedence,
      // in particular judge build drift before calibration. The controller will fail closed.
      return 0;
    }
    if (computed !== approval) throw new BenchRefusal('plan_not_approved');
    return 0;
  });
}
