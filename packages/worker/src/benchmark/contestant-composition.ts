import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { CacheTtl } from '@haive/shared';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { TransportPolicy } from '../cli-adapters/transport-policy.js';
import { CAPTURE_RAG_MODE, ragMcpWired } from '../sandbox/rag-mode.js';
import { readPreparation } from './capture.js';
import { getObject } from './manifest-inputs.js';
import { readTreeBlobs, snapshotTree } from './mutation.js';
import { decodeLexicalCorpus } from './payloads.js';
import {
  prepareBenchmarkUnit,
  type BenchmarkProvider,
  type PrepareContext,
} from './prepare-unit.js';
import { lexicalRepositoryId } from './retrieval-restore.js';
import { RUN_MEMBER } from './run-bundle.js';
import type { ObservationPortOptions, PreparedVerification } from './observation-port.js';
import { VENDOR_LIMITS } from './protected-materialize.js';
import type { ReplayDeps } from './replay.js';
import type { DockerPort } from './resource-owner.js';
import {
  loadVerificationSource,
  VerificationSourceRefusal,
  type VerificationSource,
} from './verification-source.js';
import type { ObservationRequest } from './run.js';
import type { RetrievalMaterial } from './observation-stores.js';

/** Same value as capture-controller.ts `DEFAULT_SOURCE_ANCHOR` (that constant is not exported): the repository root. */
const DEFAULT_SOURCE_ANCHOR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);

/** The refusals `prepare` throws; the error message is the code and never carries repository, prompt or error text. */
export const CONTESTANT_REFUSAL_CODES = [
  'run_missing',
  'fixture_missing',
  'prepare_unit_failed',
  'plan_not_cli',
  'source_prompt_mismatch',
  'final_prompt_mismatch',
  'model_mismatch',
  'cli_version_mismatch',
  'effort_mismatch',
  'retrieval_material_invalid',
  'verification_missing',
  'verification_invalid',
  'verification_image_mismatch',
  'verification_hidden_mismatch',
  'verification_image_absent',
  'verification_vendor_mismatch',
] as const;
export type ContestantRefusalCode = (typeof CONTESTANT_REFUSAL_CODES)[number];

function refuse(code: ContestantRefusalCode): never {
  throw new Error(code);
}

/** VOLATILE: how long the local image inspect may take before the image counts as absent. */
export const VERIFICATION_INSPECT_TIMEOUT_MS = 30_000;

/** What the owner chose for this contestant; nothing of it is invented here. */
export interface ContestantProfile {
  provider: BenchmarkProvider;
  effortLevel?: string;
  transportPolicy: TransportPolicy;
  cacheTtl: CacheTtl;
  steeringRequested?: boolean;
}

export interface ContestantDeps {
  loadPack(req: ObservationRequest): Promise<Pack>;
  contestant(req: ObservationRequest): Promise<ContestantProfile>;
  sourceAnchor?: string;
  prepareUnit?: typeof prepareBenchmarkUnit;
  inspect?: PrepareContext['inspect'];
  /** When set, an isolated-once unit is verified: its plan is loaded and checked in `prepare`. */
  verification?: {
    vendorDir: string;
    docker: DockerPort;
    /** Used by `finish`. */
    restoreBase?: ReplayDeps['restoreBase'];
  };
}

/** What `prepare` hands `finish` for a verified unit; `pack` is the one `prepare` loaded and is never reloaded. */
export interface PreparedVerificationState extends PreparedVerification {
  source: VerificationSource;
  pack: Pack;
  unitId: string;
}

async function imagePresent(docker: DockerPort, image: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), VERIFICATION_INSPECT_TIMEOUT_MS);
  });
  try {
    const seen = await Promise.race([
      docker(['image', 'inspect', '--format', '{{.Id}}', image], {
        timeoutMs: VERIFICATION_INSPECT_TIMEOUT_MS,
      }),
      timedOut,
    ]);
    return seen !== null && seen.exitCode === 0 && !seen.timedOut && seen.stdout.trim() === image;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function vendorMatches(vendorDir: string, treeSha256: string): Promise<boolean> {
  try {
    const tree = await snapshotTree(vendorDir, { limits: VENDOR_LIMITS });
    return tree.violations.length === 0 && tree.hash === treeSha256;
  } catch {
    return false;
  }
}

/** The verifier member while no verifier is wired: published incomplete so replay refuses to grade it. */
export const VERIFIER_UNWIRED_RECORD = canonicalJson({
  status: 'incomplete',
  reason: 'verifier_unwired',
});

export function createContestant(
  deps: ContestantDeps,
): Required<Pick<ObservationPortOptions, 'prepare' | 'finish'>> {
  const sourceAnchor = deps.sourceAnchor ?? DEFAULT_SOURCE_ANCHOR;
  const prepareUnit = deps.prepareUnit ?? prepareBenchmarkUnit;

  return {
    async prepare(req, { repoPath }) {
      const run = req.run ?? refuse('run_missing');
      const snapshot = run.snapshot;
      const profile = await deps.contestant(req);
      const pack = await deps.loadPack(req);
      const fixture =
        pack.manifest.inputs.fixtures.find((f) => f.unitId === snapshot.unitId) ??
        refuse('fixture_missing');
      const ref = { packId: pack.manifest.packId, fixture, objects: pack.objects };

      // Every check that can refuse a verification runs before anything is spent or created.
      let verification: PreparedVerificationState | null = null;
      if (deps.verification && fixture.applyMode === 'isolated-once') {
        let source: VerificationSource;
        try {
          source = loadVerificationSource(pack);
        } catch (err) {
          if (err instanceof VerificationSourceRefusal) return refuse(err.code);
          throw err;
        }
        if (!(await imagePresent(deps.verification.docker, source.image)))
          refuse('verification_image_absent');
        if (!(await vendorMatches(deps.verification.vendorDir, source.plan.vendor.treeSha256)))
          refuse('verification_vendor_mismatch');
        verification = {
          image: source.image,
          verifierHash: source.verifierHash,
          source,
          pack,
          unitId: snapshot.unitId,
        };
      }

      let prepared: Awaited<ReturnType<typeof prepareBenchmarkUnit>>;
      try {
        prepared = await prepareUnit(ref, {
          repositoryAnchor: repoPath,
          sourceAnchor,
          provider: profile.provider,
          effortLevel: profile.effortLevel,
          steeringRequested: profile.steeringRequested,
          transportPolicy: profile.transportPolicy,
          inspect: deps.inspect,
        });
      } catch {
        return refuse('prepare_unit_failed');
      }
      const { sourcePrompt, dispatchPlan } = prepared;
      if (dispatchPlan.invocation?.kind !== 'cli') refuse('plan_not_cli');

      const source = Buffer.from(sourcePrompt);
      const final = Buffer.from(dispatchPlan.effectivePrompt ?? '');
      if (sha256(source) !== snapshot.sourcePromptHash) refuse('source_prompt_mismatch');
      if (sha256(final) !== snapshot.finalPromptHash) refuse('final_prompt_mismatch');
      if (profile.provider.model !== snapshot.requestedModel) refuse('model_mismatch');
      if (profile.provider.cliVersion !== snapshot.cliVersion) refuse('cli_version_mismatch');
      const effort = dispatchPlan.effort ?? null;
      if (
        (effort?.level ?? 'none') !== snapshot.effort ||
        (effort?.source ?? 'none') !== snapshot.effortSource
      )
        refuse('effort_mismatch');

      // The host cwd is used only by the host spawner and is not part of the frozen delivery.
      const { cwd: _cwd, ...spec } = dispatchPlan.invocation.spec;
      const plain = JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
      const delivery = Buffer.from(canonicalJson(plain));

      let retrieval: RetrievalMaterial | null = null;
      const preparation = readPreparation(ref);
      const reads = preparation.readSet;
      if (ragMcpWired(reads.runtime.ragMode ?? CAPTURE_RAG_MODE)) {
        const snapshotId = reads.retrieval.settings.snapshotId;
        if (typeof snapshotId !== 'string') return refuse('retrieval_material_invalid');
        const corpus = decodeLexicalCorpus(getObject(pack.objects, reads.retrieval.corpus));
        retrieval = {
          corpus,
          // The search settings the retrieval service runs with live in the corpus; the read set carries only the snapshot id.
          settings: corpus.settings,
          snapshotId,
          treeBefore: preparation.treeBefore,
          repositoryId: lexicalRepositoryId(snapshotId),
          lspAvailable: reads.runtime.lsp,
        };
      }

      // The pre-run tree of an isolated-once run (the model edits the restored repository in place) travels on the prepared value.
      const preRunTree =
        fixture.applyMode === 'isolated-once' ? await snapshotTree(repoPath) : null;

      return {
        spec: plain,
        prompts: { source, final },
        delivery,
        effortDecision: effort,
        provider: {
          name: profile.provider.name,
          authMode: profile.provider.authMode,
          cacheTtl: profile.cacheTtl,
          modelKey: profile.provider.model,
        },
        observedCliVersion: null,
        retrieval,
        preRunTree,
        ...(verification ? { verification } : {}),
      };
    },

    async finish(req, { outcome, repoPath, preRunTree: base }) {
      const done: Awaited<ReturnType<NonNullable<ObservationPortOptions['finish']>>> = {};
      if (typeof outcome?.rawOutput === 'string' && outcome.rawOutput.length > 0)
        done.answer = Buffer.from(outcome.rawOutput, 'utf8');
      if (!req.run) refuse('run_missing');
      if (base !== null) {
        const result = await snapshotTree(repoPath);
        const baseByPath = new Map(base.files.map((f) => [f.path, `${f.sha256}:${f.mode}`]));
        // The bundle needs blobs only for added or modified files; a mode-only change is still modified and needs the blob.
        const changed = result.files.filter(
          (f) => baseByPath.get(f.path) !== `${f.sha256}:${f.mode}`,
        );
        const blobs = await readTreeBlobs(repoPath, changed);
        done.candidate = { base, result, blobs };
        done.verifier = Buffer.from(VERIFIER_UNWIRED_RECORD);
        done.incomplete = [RUN_MEMBER.verifier];
      }
      return done;
    },
  };
}
