import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { CacheTtl } from '@haive/shared';
import { visitCredentials } from '@haive/shared/credential-scan';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { readGradingKey, unitOf } from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { TransportPolicy } from '../cli-adapters/transport-policy.js';
import { CAPTURE_RAG_MODE, ragMcpWired } from '../sandbox/rag-mode.js';
import { readPreparation } from './capture.js';
import { getObject } from './manifest-inputs.js';
import { ensureDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { reportedFilesOf } from './implementation-answer.js';
import {
  changedFiles,
  deletedPaths,
  MutationRefusal,
  readTreeBlobs,
  snapshotTree,
  underViolation,
  type CandidateFile,
  type CandidateTree,
} from './mutation.js';
import { decodeLexicalCorpus, readLexicalSnapshot } from './payloads.js';
import {
  prepareBenchmarkUnit,
  type BenchmarkProvider,
  type PrepareContext,
} from './prepare-unit.js';
import { lexicalRepositoryId } from './retrieval-restore.js';
import { RUN_MEMBER } from './run-bundle.js';
import type {
  FinishScope,
  ObservationPortOptions,
  PreparedVerification,
} from './observation-port.js';
import { restoreBaseFromPack } from './pack-restore.js';
import {
  materializeVerification,
  MaterializeRefusal,
  verdictOfRefusal,
  VENDOR_LIMITS,
  type Materialized,
} from './protected-materialize.js';
import { runProtectedVerification, VERIFY_ROLE } from './protected-verify.js';
import type { ReplayDeps } from './replay.js';
import type { DockerPort } from './resource-owner.js';
import {
  loadVerificationSource,
  VerificationSourceRefusal,
  type VerificationSource,
} from './verification-source.js';
import { buildVerifierMembers, type VerifierMembers } from './verifier-member.js';
import type { ObservationRequest } from './run.js';
import type { RetrievalMaterial } from './observation-stores.js';

/** Same value as capture-controller.ts `DEFAULT_SOURCE_ANCHOR` (that constant is not exported): the repository root. */
export const DEFAULT_SOURCE_ANCHOR = path.resolve(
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
  'verification_overlay_conflict',
  'verification_image_absent',
  'verification_vendor_mismatch',
  'verification_runtime_vendor_mismatch',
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
  /** The grading unit's own lint extensions; nothing else of the key is kept. */
  lintExtensions: readonly string[];
}

export async function imagePresent(docker: DockerPort, image: string): Promise<boolean> {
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

export async function vendorMatches(vendorDir: string, treeSha256: string): Promise<boolean> {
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

/** The reasons the evidence of a verification that never reached the supervisor carries; each is a closed code. */
export const VERIFICATION_EVIDENCE_REASON = {
  scopeUnavailable: 'scope_unavailable',
  failed: 'verification_failed',
  candidateUnreadable: 'candidate_unreadable',
} as const;

type VerificationReason =
  (typeof VERIFICATION_EVIDENCE_REASON)[keyof typeof VERIFICATION_EVIDENCE_REASON];

const unavailableMembers = (reason: VerificationReason, planSha256: string): VerifierMembers =>
  buildVerifierMembers({ result: { status: 'unavailable', reason }, files: [], planSha256 });

/** A failure of any kind here costs only the verifier members: the caller keeps the answer and the candidate. */
async function verifyCandidate(input: {
  state: PreparedVerificationState;
  deps: NonNullable<ContestantDeps['verification']>;
  scope: FinishScope;
  repoPath: string;
  answer: string;
  preRun: CandidateTree;
  result: CandidateTree;
  changed: readonly CandidateFile[];
  blobs: ReadonlyMap<string, Buffer>;
}): Promise<VerifierMembers> {
  const { state, deps, scope, repoPath, preRun, changed, blobs } = input;
  const { source, lintExtensions } = state;
  const bounded = await scope.bounded(async (signal): Promise<VerifierMembers> => {
    await ensureDirNoFollow(scope.scopeDir, 'verify', { mode: 0o700 });
    const scratchParent = path.join(scope.scopeDir, 'verify');
    const held: { release(): Promise<void> }[] = [];
    let retain = false;
    try {
      let candidate: Materialized;
      try {
        candidate = await materializeVerification({
          candidateAnchor: repoPath,
          vendorAnchor: deps.vendorDir,
          plan: source.plan,
          scratchParent,
          lintExtensions,
        });
      } catch (err) {
        if (err instanceof MaterializeRefusal)
          return buildVerifierMembers({
            result: verdictOfRefusal(err),
            files: [],
            planSha256: source.planSha256,
          });
        throw err;
      }
      held.push(candidate);

      // The base is restored once: for the reference, and for the originals the diffs start from.
      const before = new Map(preRun.files.map((f) => [f.path, f]));
      const modified = changed.flatMap((f) =>
        underViolation(preRun, f.path) ? [] : (before.get(f.path) ?? []),
      );
      let restore: Awaited<ReturnType<ReplayDeps['restoreBase']>> | undefined;
      if (source.reference || modified.length > 0) {
        try {
          restore = await (deps.restoreBase ?? restoreBaseFromPack)(
            state.pack,
            state.unitId,
            scratchParent,
          );
          held.push(restore);
        } catch (err) {
          if (source.reference) throw err;
        }
      }
      // Read before the reference overlay is written into the restored tree.
      const originals = new Map<string, Buffer>();
      if (restore)
        for (const file of modified) {
          try {
            const read = await readTreeBlobs(restore.anchor, [file]);
            originals.set(file.path, read.get(file.sha256)!);
          } catch {
            // This file alone is recorded without its original.
          }
        }

      let reference: Materialized | undefined;
      if (source.reference && restore) {
        for (const [rel, text] of Object.entries(source.reference.overlay))
          await writeFileNoFollow(restore.anchor, rel, text, { createParents: true });
        reference = await materializeVerification({
          candidateAnchor: restore.anchor,
          vendorAnchor: deps.vendorDir,
          plan: source.plan,
          scratchParent,
          lintExtensions,
        });
        held.push(reference);
      }

      const verdict = await runProtectedVerification({
        materialized: candidate,
        ...(reference ? { reference } : {}),
        vendorAnchor: deps.vendorDir,
        plan: source.plan,
        actualFiles: changed.map((f) => f.path),
        reportedFiles: reportedFilesOf(input.answer),
        lintExtensions,
        docker: scope.docker,
        journal: scope.journal,
        signal,
        limits: { cleanup: { role: VERIFY_ROLE } },
      });
      retain = verdict.evidence.retainScratch || verdict.evidence.canary?.retainScratch === true;
      return buildVerifierMembers({
        result: verdict,
        files: [
          ...changed.map((f) => {
            const bytes = blobs.get(f.sha256);
            if (bytes === undefined)
              return { path: f.path, bytes: null, unreadable: true as const };
            const base =
              underViolation(preRun, f.path) || (before.has(f.path) && !originals.has(f.path))
                ? undefined
                : (originals.get(f.path) ?? null);
            return { path: f.path, bytes, ...(base === undefined ? {} : { base }) };
          }),
          ...deletedPaths(preRun, input.result).map((path) => ({ path, bytes: null })),
        ],
        planSha256: candidate.planSha256,
      });
    } finally {
      // A scratch whose cleanup is unverified may still be mounted by a container: it stays.
      if (!retain) for (const item of held) await item.release().catch(() => undefined);
    }
  });
  return bounded.ok
    ? bounded.value
    : unavailableMembers(VERIFICATION_EVIDENCE_REASON.failed, source.planSha256);
}

/** The spec as the run bundle keeps it. An env value the secret scan would refuse is blanked, since one
 *  hit drops the whole run: Ollama and other key-based providers pass their login through env. Only env
 *  is touched, so a credential anywhere else in the spec is still refused. */
function withoutLoginValues(spec: Record<string, unknown>): Record<string, unknown> {
  if (!spec.env || typeof spec.env !== 'object') return spec;
  const env = Object.entries(spec.env).map(([name, value]) => {
    let hit = false;
    visitCredentials(canonicalJson({ [name]: value }), () => {
      hit = true;
    });
    return [name, hit ? '<redacted>' : value];
  });
  return { ...spec, env: Object.fromEntries(env) };
}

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
        let lintExtensions: string[];
        try {
          lintExtensions = unitOf(readGradingKey(pack), snapshot.unitId).lintExtensions ?? [];
        } catch {
          return refuse('verification_invalid');
        }
        verification = {
          image: source.image,
          verifierHash: source.verifierHash,
          source,
          pack,
          unitId: snapshot.unitId,
          lintExtensions,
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
      const delivery = Buffer.from(canonicalJson(withoutLoginValues(plain)));

      let retrieval: RetrievalMaterial | null = null;
      const preparation = readPreparation(ref);
      const reads = preparation.readSet;
      if (ragMcpWired(reads.runtime.ragMode ?? CAPTURE_RAG_MODE)) {
        const snapshotId = reads.retrieval.settings.snapshotId;
        if (typeof snapshotId !== 'string') return refuse('retrieval_material_invalid');
        let corpus: ReturnType<typeof decodeLexicalCorpus>;
        let snapshot: ReturnType<typeof readLexicalSnapshot>;
        try {
          corpus = decodeLexicalCorpus(getObject(pack.objects, reads.retrieval.corpus));
          snapshot = readLexicalSnapshot(fixture.retrievalSnapshot, pack.objects);
        } catch {
          return refuse('retrieval_material_invalid');
        }
        retrieval = {
          corpus,
          snapshot,
          // The search settings the retrieval service runs with live in the corpus; the read set carries only the snapshot id.
          settings: corpus.settings,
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
        retrieval,
        preRunTree,
        ...(verification ? { verification } : {}),
      };
    },

    async finish(req, { outcome, repoPath, preRunTree: base, verification, scope }) {
      const done: Awaited<ReturnType<NonNullable<ObservationPortOptions['finish']>>> = {};
      if (typeof outcome?.rawOutput === 'string' && outcome.rawOutput.length > 0)
        done.answer = Buffer.from(outcome.rawOutput, 'utf8');
      if (!req.run) refuse('run_missing');
      if (base !== null) {
        // An unreadable candidate costs the candidate members, never the answer.
        let read: {
          preRun: CandidateTree;
          result: CandidateTree;
          changed: CandidateFile[];
          blobs: Map<string, Buffer>;
        } | null = null;
        // A tree past the snapshot limits is the candidate's own doing, never the harness's.
        let limited = false;
        try {
          const result = await snapshotTree(repoPath);
          // The bundle needs blobs only for added or modified files.
          const changed = changedFiles(base, result);
          const blobs = await readTreeBlobs(repoPath, changed);
          done.candidate = { base, result, blobs };
          read = { preRun: base, result, changed, blobs };
        } catch (err) {
          read = null;
          limited = err instanceof MutationRefusal && err.code === 'limit';
        }
        const state = verification as PreparedVerificationState | null | undefined;
        if (!state || !deps.verification) {
          done.verifier = Buffer.from(VERIFIER_UNWIRED_RECORD);
          done.incomplete = [RUN_MEMBER.verifier];
        } else {
          const members =
            read === null
              ? limited
                ? buildVerifierMembers({
                    result: { status: 'invalid', reason: 'tree_limit' },
                    files: [],
                    planSha256: state.source.planSha256,
                  })
                : unavailableMembers(
                    VERIFICATION_EVIDENCE_REASON.candidateUnreadable,
                    state.source.planSha256,
                  )
              : !scope
                ? unavailableMembers(
                    VERIFICATION_EVIDENCE_REASON.scopeUnavailable,
                    state.source.planSha256,
                  )
                : await verifyCandidate({
                    state,
                    deps: deps.verification,
                    scope,
                    repoPath,
                    answer: done.answer?.toString('utf8') ?? '',
                    ...read,
                  });
          if (members.verifier) done.verifier = members.verifier;
          done.verifierEvidence = members.verifierEvidence;
        }
      }
      return done;
    },
  };
}
