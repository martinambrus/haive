import { adapterApiKey, providerKeyEnvNames } from '../../cli-adapters/credential-env.js';
import { providerPrivateEnvNames } from '../../cli-adapters/private-env.js';
import { AuthVolumeListingError } from '../../sandbox/auth-volume-reaper.js';
import { toolFailureDetails, withToolOutput } from '../../tool-output-error.js';
import type { CliSpawner } from '../../cli-executor/index.js';
import {
  isKnownDeadGrokRefreshToken,
  refreshGrokCredentialsBeforeUse,
} from '../../usage-window/credential-refresh.js';
import { createHash, randomUUID } from 'node:crypto';
import { trackCodexAuthEffect } from '../../sandbox/codex-auth-effect.js';
import { GROK_CREDENTIAL_FILE } from '../../usage-window/credential-files.js';
import { readVolumeFile } from '../../usage-window/token-source.js';
import { grokTokenNeedsRefresh, parseGrokAuthFile } from '../../cli-adapters/grok-oauth.js';
import { CliAuthRetryableError } from '../../sandbox/cli-auth-errors.js';
import { cliAuthScope } from '@haive/shared/cli-auth-state';
import { ComposedImageNotVerifiedError } from '../../lsp/composed-image-refs.js';
import { asc, eq, inArray, ne, or } from 'drizzle-orm';
import { schema, tryCliAuthLock, type Database } from '@haive/database';
import {
  resolveCliAuthUserVolumeName,
  getCliProviderMetadata,
  splitSecretLikeEnv,
  type CliProviderName,
  type CliProbePathResult,
} from '@haive/shared';
import { guardedProbeFetch } from '@haive/shared/egress';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { defaultDockerRunner, type DockerRunner } from '../../sandbox/docker-runner.js';
import { resolveImageTag } from '../../sandbox/image-cache.js';
import {
  withResolvedComposedImage,
  resolveSandboxImageComposition,
} from '../../sandbox/composed-image-cache.js';
import { SANDBOX_CORE_IMAGE } from '../../sandbox/image-composer.js';
import { withImageTagLock } from '../../sandbox/image-tag-lock.js';
export { withImageTagLock } from '../../sandbox/image-tag-lock.js';
import { SANDBOX_WORKDIR } from '../../sandbox/sandbox-runner.js';
import type { BaseCliAdapter } from '../../cli-adapters/base-adapter.js';
import type { CliProviderRecord } from '../../cli-adapters/types.js';
import { resolveCliAuthMounts } from '../../sandbox/cli-auth-volume.js';
import {
  buildAuthProbeCommand,
  buildGatewayProbeCommand,
  classifyAuthProbeOutput,
  detectAmpCreditsWarning,
  isAuthProbeSupported,
} from '../../cli-adapters/auth-probe.js';
import { probeOpenRouterModelCompat } from '../../cli-adapters/openrouter-compat.js';
import { resolveOpenRouterBaseUrl } from '../../cli-adapters/openrouter-proxy.js';
import { probeOllamaEndpoint } from '../../cli-adapters/ollama-probe.js';
import { resolveProbeFetch } from '../../cli-adapters/probe-fetch.js';
import { resolveOllamaBaseUrl } from '../../cli-adapters/ollama-thinking-proxy.js';
import { log } from './_shared.js';
import { createSandboxSpawner } from './exec-core.js';
import { handleBuildSandboxImageJob } from './handlers.js';
import { providerPlainEnv } from '../../secrets/provider-secrets.js';
import {
  storedLoginRefusal,
  usableLoginMounts,
  watchLogin,
} from '../../sandbox/login-destinations.js';

/** How long a background caller waits for ANOTHER builder to finish the image it needs,
 *  and how often it re-checks. Giving up instantly instead turns a routine rebuild into a
 *  dead task: a CLI version bump queues one, and MEASURED, a plan_build burned both its
 *  mining attempts 590 ms apart while a 65 s codex rebuild was 49 s in, then failed for
 *  "no root node" because no agent had produced anything to build a plan from.
 *  Waiting spends no slot the inline path was not already spending — the cache-miss branch
 *  below builds INLINE and holds the same slot for the whole build. Bounded well under that
 *  build's own 20 min timeout because NOTHING resets a `building` row after a worker crash,
 *  so one stale row must not hang an entire fan-out. */
const IN_FLIGHT_BUILD_WAIT_MS = 5 * 60 * 1000;
const IN_FLIGHT_BUILD_POLL_MS = 2_000;

type InFlightBuildOutcome =
  /** The image is on the host — whoever was building it is done. */
  | { done: 'image_ready' }
  /** The builder recorded a failure; nothing to wait for and no point racing it. */
  | { done: 'build_failed'; error: string | null }
  /** Status left `building` with no image (build skipped, or image pruned since). */
  | { done: 'not_building' }
  /** Budget spent while the row still read `building`. */
  | { done: 'timeout' };

/** Poll until an in-flight build of `tag` resolves. The IMAGE is inspected before the status
 *  column is read, because a present image is definitive whatever any row says, while the row
 *  can still read `building` for a moment after the final layer is committed. A zero budget
 *  returns `timeout` without issuing a single query — that is what keeps the interactive
 *  probe answering "build in progress" immediately instead of spinning on a spinner. */
export async function waitForInFlightBuild(
  db: Database,
  providerId: string,
  tag: string,
  timeoutMs: number,
  runner: DockerRunner = defaultDockerRunner,
): Promise<InFlightBuildOutcome> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_BUILD_POLL_MS));
    if ((await runner.inspect(tag)).exists) return { done: 'image_ready' };
    const row = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, providerId),
      columns: { sandboxImageBuildStatus: true, sandboxImageBuildError: true },
    });
    const status = row?.sandboxImageBuildStatus;
    if (status === 'failed') {
      return { done: 'build_failed', error: row?.sandboxImageBuildError ?? null };
    }
    // Also covers a provider row that vanished mid-wait: stop waiting and let the
    // caller's build path raise the real "provider not found" instead of timing out.
    if (status !== 'building') return { done: 'not_building' };
  }
  return { done: 'timeout' };
}

/** `ensureProviderSandboxImage` could not hand back an image: another builder holds it
 *  (`building`) or its build ended without one (`failed`). A caller that has to tell the two
 *  apart decides on `reason`, never on the message. */
export class SandboxImageUnavailableError extends Error {
  constructor(
    readonly reason: 'building' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'SandboxImageUnavailableError';
    if (reason === 'failed') withToolOutput(this);
  }
}

export async function ensureProviderSandboxImage(
  db: Database,
  provider: {
    id: string;
    userId: string;
    name: string;
    cliVersion: string | null;
    sandboxDockerfileExtra: string | null;
  },
  /** 0 answers immediately when another builder holds the image — what an interactive
   *  probe wants. Background callers pass a budget and wait it out instead. */
  waitForInFlightBuildMs = 0,
  runner: DockerRunner = defaultDockerRunner,
  onBuilding?: () => void,
): Promise<string | null> {
  const resolution = resolveImageTag({
    name: provider.name as CliProviderName,
    cliVersion: provider.cliVersion || null,
    providerId: provider.id,
    sandboxDockerfileExtra: provider.sandboxDockerfileExtra,
  });
  if (!resolution) return null;

  const existing = await runner.inspect(resolution.tag);
  if (existing.exists) return resolution.tag;

  // A missing tag can mean either an inline build or a wait for another builder.
  onBuilding?.();

  const fresh = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, provider.id),
    columns: { sandboxImageBuildStatus: true },
  });
  if (fresh?.sandboxImageBuildStatus === 'building') {
    const outcome = await waitForInFlightBuild(
      db,
      provider.id,
      resolution.tag,
      waitForInFlightBuildMs,
      runner,
    );
    if (outcome.done === 'image_ready') {
      log.info(
        { providerId: provider.id, tag: resolution.tag },
        'waited out an in-flight sandbox image build',
      );
      return resolution.tag;
    }
    if (outcome.done === 'build_failed') {
      throw new SandboxImageUnavailableError(
        'failed',
        `sandbox image build failed: ${outcome.error ?? 'unknown'}`,
      );
    }
    if (outcome.done === 'timeout') {
      throw new SandboxImageUnavailableError(
        'building',
        'sandbox image build is in progress, please wait for it to finish and retry',
      );
    }
    // 'not_building' — the other builder left without an image, so fall through and
    // build it here rather than failing on a lock nobody holds any more.
  }

  log.info(
    { providerId: provider.id, tag: resolution.tag },
    'sandbox image cache miss, building inline',
  );
  const result = await handleBuildSandboxImageJob(db, {
    providerId: provider.id,
    userId: provider.userId,
  });
  if (!result.ok) {
    throw new SandboxImageUnavailableError(
      'failed',
      `sandbox image build failed: ${result.error ?? 'unknown'}`,
    );
  }
  return result.imageTag ?? null;
}

export async function resolveSandboxImageTag(
  db: Database,
  taskId: string | null,
  provider: {
    id: string;
    userId: string;
    name: string;
    cliVersion: string | null;
    sandboxDockerfileExtra: string | null;
  },
  runner: DockerRunner = defaultDockerRunner,
  onBuilding?: () => void,
): Promise<string | null> {
  if (taskId) {
    const composition = await resolveSandboxImageComposition(
      db,
      taskId,
      { ...provider, name: provider.name as CliProviderName },
      runner,
      true,
      undefined,
      { verifiedProviderId: provider.id, onBuilding },
    );
    if (composition?.installContract === 2) {
      const effective = composition.effective!;
      const current = await runner.inspect(effective.tag);
      if (!current.exists || current.imageId !== effective.imageId)
        throw new Error(
          'Verified composed image changed or disappeared; verification after the plugin result is required',
        );
      const currentProvider = await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider.id),
      });
      if (
        !currentProvider ||
        currentProvider.name !== provider.name ||
        currentProvider.cliVersion !== provider.cliVersion ||
        currentProvider.sandboxDockerfileExtra !== provider.sandboxDockerfileExtra
      )
        throw new Error(
          'Composed image provider changed during resolution; resolve again with the current provider settings',
        );
      return effective.imageId;
    }
    if (composition)
      return withResolvedComposedImage(composition, async (c) => c.tag, runner, onBuilding);
  }
  return ensureProviderSandboxImage(db, provider, IN_FLIGHT_BUILD_WAIT_MS, runner, onBuilding);
}

export function createSandboxImagePeekBatch(runner: DockerRunner = defaultDockerRunner) {
  let core: ReturnType<DockerRunner['inspect']> | undefined;
  return { inspectCore: () => (core ??= runner.inspect(SANDBOX_CORE_IMAGE)) };
}

/** Advisory only: this function never ensures or builds an image, including the core. */
export async function peekSandboxImageTag(
  db: Database,
  taskId: string | null,
  provider: {
    id: string;
    name: string;
    cliVersion: string | null;
    sandboxDockerfileExtra: string | null;
  },
  runner: DockerRunner = defaultDockerRunner,
  batch = createSandboxImagePeekBatch(runner),
): Promise<{ tag: string; imageId: string } | null> {
  const config = {
    name: provider.name as CliProviderName,
    cliVersion: provider.cliVersion || null,
    sandboxDockerfileExtra: provider.sandboxDockerfileExtra,
  };
  let composition: Awaited<ReturnType<typeof resolveSandboxImageComposition>>;
  try {
    composition = taskId
      ? await resolveSandboxImageComposition(
          db,
          taskId,
          config,
          runner,
          false,
          async () => (await batch.inspectCore()).imageId,
          { verifiedProviderId: provider.id },
        )
      : null;
  } catch (err) {
    if (err instanceof ComposedImageNotVerifiedError) return null;
    throw err;
  }
  const tag =
    composition?.tag ??
    resolveImageTag({ ...config, providerId: provider.id })?.tag ??
    process.env.SANDBOX_IMAGE ??
    SANDBOX_CORE_IMAGE;
  const inspected = await (tag === SANDBOX_CORE_IMAGE ? batch.inspectCore() : runner.inspect(tag));
  if (composition?.installContract === 2) {
    const effective = composition.effective!;
    const currentProvider = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider.id),
    });
    if (
      effective.imageId !== inspected.imageId ||
      !currentProvider ||
      currentProvider.name !== provider.name ||
      currentProvider.cliVersion !== provider.cliVersion ||
      currentProvider.sandboxDockerfileExtra !== provider.sandboxDockerfileExtra
    )
      return null;
  }
  return inspected.exists && inspected.imageId ? { tag, imageId: inspected.imageId } : null;
}

export async function probeCliPath(
  db: Database,
  adapter: BaseCliAdapter,
  provider: CliProviderRecord,
  secrets: Record<string, string> = {},
  { candidateOnly = false }: { candidateOnly?: boolean } = {},
): Promise<CliProbePathResult> {
  let refused = false;
  const run = () =>
    probeCliPathUnlocked(db, adapter, provider, secrets, {
      candidateOnly,
      onStoredLoginRefusal: () => {
        refused = true;
      },
    });
  if (provider.name !== 'grok' || provider.authMode !== 'subscription') return run();
  const volume = resolveCliAuthUserVolumeName(
    { ...provider, providerId: provider.id, providerName: provider.name },
    GROK_CREDENTIAL_FILE.authPathIdx,
  );
  const read = async () => {
    const raw = await readVolumeFile(volume, GROK_CREDENTIAL_FILE.relPath, defaultDockerRunner, {
      provider: 'grok',
      throwOnFailure: true,
    });
    return {
      raw,
      fingerprint: createHash('sha256')
        .update(raw ?? '')
        .digest('hex'),
    };
  };
  // Reads are observational: a failed helper must not prevent the normal login probe.
  const before = await read().catch(() => null);
  const result = await run();
  if (refused || result.authStatus !== 'auth_expired') return result;
  const inconclusive = (reason: 'busy' | 'held' | 'failed', err: unknown = new Error(reason)) => {
    log.warn(
      {
        providerId: provider.id,
        reason,
        err: safeErrorDetails(err),
        listingReason: err instanceof AuthVolumeListingError ? err.reason : undefined,
      },
      'Grok Test renewal inconclusive',
    );
    return {
      ok: false,
      error:
        "Grok's sign-in is due for renewal and could not be renewed right now; try Test again in a few minutes.",
    };
  };
  let afterError: unknown = null;
  const after = await read().catch((err: unknown) => {
    afterError = err;
    return null;
  });
  // Without the stored login the verdict cannot be checked: never store auth_expired on a failed read.
  if (!after) return inconclusive('failed', afterError);
  // The poller (or CLI) may have replaced the file while the probe read the old login.
  // Retry once without holding a scope lock across either CLI command.
  if (before && before.fingerprint !== after.fingerprint) return run();
  const cred = after.raw ? parseGrokAuthFile(after.raw) : null;
  if (!cred || !grokTokenNeedsRefresh(cred.expiresAtMs)) return result;
  try {
    const release = await tryCliAuthLock(db, cliAuthScope(provider));
    if (!release) return inconclusive('busy');
    try {
      const current = await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider.id),
      });
      if (
        !current ||
        current.userId !== provider.userId ||
        cliAuthScope(current) !== cliAuthScope(provider)
      )
        return inconclusive('failed');
      const knownDead = async () => {
        const raw = (await read()).raw;
        const stored = raw ? parseGrokAuthFile(raw) : null;
        return stored && isKnownDeadGrokRefreshToken(volume, stored.refreshToken);
      };
      if (await knownDead()) return result;
      try {
        await refreshGrokCredentialsBeforeUse(db, current, defaultDockerRunner, release.assertHeld);
      } catch (err) {
        // The writer records invalid_grant before returning. All other failures,
        // including an uncertain grant left fenced, must leave the row alone.
        if (await knownDead()) return result;
        return inconclusive(
          err instanceof CliAuthRetryableError && err.code === 'cli_auth_busy' ? 'held' : 'failed',
          err,
        );
      }
    } finally {
      await release();
    }
  } catch (err) {
    return inconclusive('failed', err);
  }
  return run();
}

async function probeCliPathUnlocked(
  db: Database,
  adapter: BaseCliAdapter,
  provider: CliProviderRecord,
  secrets: Record<string, string>,
  {
    candidateOnly,
    onStoredLoginRefusal,
  }: {
    candidateOnly: boolean;
    onStoredLoginRefusal?: () => void;
  },
): Promise<CliProbePathResult> {
  if (candidateOnly) {
    if (provider.name !== 'claude-code') return { ok: false };
    // Keep the configured command/wrapper and endpoint, but supply no competing legacy
    // credential. Encrypted provider secrets are not resolved by this probe's caller.
    const { ANTHROPIC_CUSTOM_HEADERS: _headers, ...env } = provider.envVars ?? {};
    provider = { ...provider, envVars: splitSecretLikeEnv(env, provider.name).envVars };
  }
  const startedAt = Date.now();
  const resolvedCommand = resolveProviderExecutable(adapter, provider);
  // The auth probe mounts the stored login and sends it where the row connects.
  let authMounts: Awaited<ReturnType<typeof resolveCliAuthMounts>> = [];
  let replaced: Awaited<ReturnType<typeof watchLogin>>;
  try {
    const mounts = resolveCliAuthMounts(
      {
        userId: provider.userId,
        providerId: provider.id,
        providerName: provider.name,
        authMode: provider.authMode,
        isolateAuth: provider.isolateAuth,
      },
      { writable: true },
    );
    // Read before the check: a login can replace a volume until a container holds it.
    replaced = await watchLogin(db, provider, mounts);

    const refusal = await storedLoginRefusal(db, provider);
    if (refusal) {
      onStoredLoginRefusal?.();
      return {
        ok: false,
        error: refusal,
        durationMs: Date.now() - startedAt,
        authStatus: 'auth_expired',
        authMessage: refusal,
      };
    }
    if (!candidateOnly && isAuthProbeSupported(provider.name)) {
      authMounts = await usableLoginMounts(db, provider, mounts);
    }
  } catch (err) {
    return { ok: false, error: safeErrorMessage(err), durationMs: Date.now() - startedAt };
  }
  let sandboxImage: string | null;
  try {
    sandboxImage = await ensureProviderSandboxImage(db, provider);
  } catch (err) {
    return {
      ok: false,
      error: safeErrorMessage(err),
      durationMs: Date.now() - startedAt,
    };
  }
  return trackCodexAuthEffect(provider, async () => {
    try {
      const spawn = createSandboxSpawner(
        provider.wrapperContent,
        sandboxImage,
        null,
        SANDBOX_WORKDIR,
        null,
        // egressDomains: a --version probe needs no model egress.
        [],
        [],
        authMounts,
        null,
        null,
        [],
        null,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        { id: randomUUID(), scope: cliAuthScope(provider) },
      );
      const spawner: CliSpawner = (spec, opts) =>
        trackCodexAuthEffect(
          provider,
          () => spawn(spec, opts),
          (result) =>
            result.containerRemoval === 'gone' ||
            (result.containerRemoval !== 'unknown' && !result.timedOut && result.exitCode !== null),
        );
      // Asked as each sandbox is made: the image wait above gave a login time to replace a volume.
      let loginReplaced: string | null = null;
      const startRefusal =
        replaced || (provider.name === 'codex' && provider.authMode === 'subscription')
          ? async () => {
              return (loginReplaced = replaced ? await replaced(authMounts) : null);
            }
          : undefined;
      const versionResult = await spawner(
        {
          command: resolvedCommand,
          args: ['--version'],
          env: providerPlainEnv(provider),
          privateEnvNames: providerPrivateEnvNames(providerPlainEnv(provider), {}),
        },
        { timeoutMs: 15_000, startRefusal },
      );
      if (versionResult.exitCode !== 0) {
        const error =
          versionResult.error ??
          (versionResult.stderr.trim() ||
            `exit ${versionResult.exitCode ?? 'unknown'} from sandbox probe`);
        return { ok: false, error, durationMs: Date.now() - startedAt };
      }
      const versionDetail =
        versionResult.stdout.trim() || versionResult.stderr.trim() || 'binary reachable';

      if (!isAuthProbeSupported(provider.name)) {
        // Before anything about the model: does this provider have a credential at all?
        // Nothing else in this branch notices when it does not — `claude --version`
        // succeeds regardless, and the compat check below returns null without a token —
        // so a provider saved with no key reported a fully green Test and then failed
        // every step on the binary's own "Not logged in · Please run /login".
        const missingKey = resolveMissingApiKeyError(provider, secrets);
        if (missingKey) {
          return {
            ok: false,
            detail: versionDetail,
            error: missingKey,
            durationMs: Date.now() - startedAt,
          };
        }

        // OpenRouter: the binary reaching the endpoint says nothing about whether the
        // CHOSEN MODEL can run a step, and the catalog cannot predict it (a failing
        // model still advertises `tools`). One request through the real base URL finds
        // out, and unlike the CLI path it can read the upstream's actual sentence.
        //
        // Reported as a FAILED test rather than amp-style advisory. Amp's $0-balance
        // warning describes a risk; this describes a certainty — the model cannot run
        // any step that has tools, which is nearly all of them. Returning ok:true
        // alongside "cannot run a task step" is a contradiction that reads as noise,
        // and it was reported as confusing the first time it fired.
        const compatError = await resolveOpenRouterCompatWarning(db, provider, secrets);
        if (compatError) {
          return {
            ok: false,
            detail: versionDetail,
            error: compatError,
            durationMs: Date.now() - startedAt,
          };
        }

        // Ollama: nothing above this line looks at the endpoint or the model, so every
        // Ollama provider tested green regardless of how it was configured. See
        // ollama-probe.ts for what that cost.
        const ollamaResult = await resolveOllamaProbeOutcome(db, provider, secrets);
        if (ollamaResult) {
          return {
            ...ollamaResult,
            detail: versionDetail,
            durationMs: Date.now() - startedAt,
          };
        }
        return { ok: true, detail: versionDetail, durationMs: Date.now() - startedAt };
      }

      const gatewayProbe = buildGatewayProbeCommand(adapter, provider, versionDetail);
      const authSpec = gatewayProbe ?? buildAuthProbeCommand(provider, resolvedCommand);
      const authResult = await spawner(
        {
          command: authSpec.command,
          args: authSpec.args,
          env: { ...authSpec.env, ...secrets },
          privateEnvNames: providerPrivateEnvNames(authSpec.env, secrets),
        },
        { timeoutMs: 25_000, startRefusal },
      );
      if (loginReplaced) {
        return {
          ok: false,
          detail: versionDetail,
          error: loginReplaced,
          durationMs: Date.now() - startedAt,
        };
      }
      // A model run answers in its own words, token counts included, so only its exit code says
      // that it succeeded.
      const answered = gatewayProbe !== null && authResult.exitCode === 0;
      const classification = classifyAuthProbeOutput(
        {
          stdout: answered ? '' : authResult.stdout,
          stderr: answered ? '' : authResult.stderr,
          exitCode: authResult.exitCode ?? -1,
          timedOut: authResult.timedOut,
        },
        {
          providerName: provider.name,
          authMode: provider.authMode,
          envVars: provider.envVars,
          cliArgs: provider.cliArgs,
          secrets: [
            ...Object.values(secrets),
            ...Object.values(splitSecretLikeEnv(authSpec.env ?? {}, provider.name).secrets),
          ],
        },
      );
      const durationMs = Date.now() - startedAt;
      if (classification.status === 'ok') {
        // Credentials are valid; still flag foreseeable run-time blockers (e.g. an
        // amp account with $0 balance that can't run the non-interactive `amp -x`).
        const warning = provider.name === 'amp' ? detectAmpCreditsWarning(authResult.stdout) : null;
        return {
          ok: true,
          detail: versionDetail,
          durationMs,
          authStatus: 'ok',
          authMessage: classification.message,
          ...(warning ? { warning } : {}),
        };
      }
      return {
        ok: false,
        detail: versionDetail,
        error: classification.message,
        durationMs,
        authStatus: classification.status,
        authMessage: classification.message,
      };
    } catch (err) {
      return { ok: false, error: safeErrorMessage(err), durationMs: Date.now() - startedAt };
    }
  });
}

/** Wrapper CLIs that cannot run at all without a user-supplied key, mapped to the env
 *  names their adapter's own token line actually reads.
 *
 *  The Claude wrappers ship no `claude /login` flow — the key arrives only as a provider env var
 *  or an encrypted secret — and they sit outside isAuthProbeSupported, which is what left
 *  this uncovered: that branch runs a real `<cli> <auth probe>` and would have caught it.
 *
 *  The lists mirror each adapter's precedence expression, NOT the single canonical
 *  `apiKeyEnvName`: zai also accepts Z_AI_API_KEY (zai.ts), so checking the narrower
 *  field alone would fail a zai provider that is correctly configured. Add a name here
 *  whenever an adapter's token line gains one. Native Muse requires META_API_KEY only
 *  in api_key mode; its subscription login probe remains deferred to U4.
 *
 *  ollama is deliberately absent though it is the same shape of provider: it falls back
 *  to the literal `ollama` token a local daemon accepts (ollama.ts), so an empty key set
 *  is its normal in-stack state rather than a fault. */
const WRAPPER_REQUIRED_KEY_ENVS: Partial<Record<CliProviderName, readonly string[]>> = {
  openrouter: providerKeyEnvNames('openrouter'),
  zai: providerKeyEnvNames('zai'),
  muse: providerKeyEnvNames('muse'),
  'muse-code': providerKeyEnvNames('muse-code'),
};

/** The Test-connection failure for a wrapper provider that has no API key at all, or
 *  null when a key is present (and for every provider outside the map above).
 *
 *  Reports only a MISSING key, never an invalid one. probeOpenRouterModelCompat treats
 *  401/403 as inconclusive on purpose (see its comment) and this keeps that contract:
 *  absence is a fact we can read locally, rejection is the upstream's opinion.
 *
 *  Deliberately carries no `authStatus`. Nothing ever writes auth_status back to `ok`
 *  for an api_key provider — assertUserAuthReady only touches subscription rows — so a
 *  status set here would outlive the user adding the key and go permanently stale. */
function resolveMissingApiKeyError(
  provider: CliProviderRecord,
  secrets: Record<string, string>,
): string | null {
  if (provider.name === 'muse-code' && provider.authMode !== 'api_key') return null;
  const accepted = WRAPPER_REQUIRED_KEY_ENVS[provider.name];
  if (!accepted) return null;
  const env = { ...(provider.envVars ?? {}), ...secrets };
  if (accepted.some((name) => (provider.name === 'muse-code' ? env[name]?.trim() : env[name])))
    return null;
  const meta = getCliProviderMetadata(provider.name);
  if (provider.name === 'muse-code') {
    return 'No Muse Code API key is configured for this provider. Add a secret named META_API_KEY holding your key.';
  }
  return (
    `No ${meta.displayName} API key is configured for this provider. Add a secret named ` +
    `${meta.apiKeyEnvName ?? 'ANTHROPIC_AUTH_TOKEN'} holding your key.`
  );
}

/** The Test-connection advisory for an OpenRouter provider whose selected model
 *  rejects the claude binary's request shape, or null when there is nothing to say.
 *
 *  Probes THROUGH whatever base URL the run will actually use (resolveOpenRouterBaseUrl
 *  — normally the compat proxy), not the raw gateway. That is the whole point: the
 *  proxy hoists the trailing system message that most of this class trips over, so
 *  probing openrouter.ai directly would condemn models that work perfectly well in
 *  practice. Reaching this warning now means the model fails even WITH the rewrite,
 *  or that the provider has been pointed at the raw endpoint by hand.
 *
 *  Returns null for every inconclusive outcome (no model set, no key, unreachable,
 *  auth/quota error) — see probeOpenRouterModelCompat. A false alarm here would tell
 *  the user to change a model that is actually fine, which is worse than staying
 *  quiet and letting the run report it. */
async function resolveOpenRouterCompatWarning(
  db: Database,
  provider: CliProviderRecord,
  secrets: Record<string, string>,
): Promise<string | null> {
  if (provider.name !== 'openrouter') return null;
  const model = provider.model?.trim();
  if (!model) return null;
  const env = { ...(provider.envVars ?? {}), ...secrets };
  const token = env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY;
  if (!token) return null;
  const baseUrl = resolveOpenRouterBaseUrl(env);
  const fetchImpl = await resolveProbeFetch(db, provider.userId, env.ANTHROPIC_BASE_URL ?? null);
  const compat = await probeOpenRouterModelCompat({ baseUrl, token, model, fetchImpl });
  if (compat.compatible) return null;
  const because = compat.detail ? ` Upstream said: "${compat.detail}".` : '';
  const custom = env.ANTHROPIC_BASE_URL
    ? ` This provider sets ANTHROPIC_BASE_URL by hand, so it bypasses Haive's ` +
      `OpenRouter compatibility proxy — clearing that env var may be enough to fix it.`
    : ` Haive's compatibility proxy already rewrites the request and this model still ` +
      `rejects it, so pick a different one — Anthropic models always work, and openai/*, ` +
      `x-ai/* and most others do too.`;
  return (
    `The model "${model}" rejects the request Claude Code sends, so it cannot run a ` +
    `task step.${because}${custom}`
  );
}

/** The Test-connection outcome for an Ollama provider that could not be verified,
 *  or null when one round-trip succeeded.
 *
 *  Two checks, cheapest first. The model field is required by the adapter itself
 *  (buildCliInvocation throws without it) and its absence is readable locally, so it
 *  never costs a request. Everything else needs the endpoint's own answer: the base
 *  URL, the token and the model tag are only ever right or wrong TOGETHER, and the
 *  claude binary reports all three failures the same way at run time.
 *
 *  Probes THROUGH resolveOllamaBaseUrl — the URL the run will use, thinking-proxy
 *  included — for the same reason the OpenRouter probe does: testing a different
 *  endpoint than the run reports on something nobody executes.
 *
 *  The token falls back to the literal 'ollama' exactly as the adapter does, so a
 *  local-daemon provider with no key configured probes the way it will run. */
async function resolveOllamaProbeOutcome(
  db: Database,
  provider: CliProviderRecord,
  secrets: Record<string, string>,
): Promise<CliProbePathResult | null> {
  if (provider.name !== 'ollama') return null;
  const model = provider.model?.trim();
  if (!model) {
    return {
      ok: false,
      error:
        'No model is set for this provider. Ollama has no default, so every task step ' +
        'fails with "ollama provider requires a model" — and a step summary fails silently. ' +
        'Set the Model field to a local name (qwen3-coder:30b) or a cloud one ' +
        '(qwen3-coder:480b-cloud).',
    };
  }
  const env = { ...(provider.envVars ?? {}), ...secrets };
  const token = adapterApiKey('ollama', env) ?? 'ollama';
  const baseUrl = resolveOllamaBaseUrl(env, {
    model,
    disableThinking: provider.disableThinking,
  });
  const fetchImpl = await resolveProbeFetch(db, provider.userId, env.ANTHROPIC_BASE_URL ?? null);
  const result = await probeOllamaEndpoint({ baseUrl, token, model, fetchImpl });
  if (result.ok) return null;
  // The guard masks a refusal as ENOTFOUND, so this also covers a name that does not resolve.
  if (fetchImpl === guardedProbeFetch && result.transportCode === 'ENOTFOUND') {
    return {
      ok: true,
      warning:
        'The Ollama endpoint probe was refused by the egress guard, or the name does not resolve. ' +
        'Provider availability is unconfirmed. Task runs connect from inside the sandbox under ' +
        'its own network policy. An administrator can add private endpoints to the allowlist ' +
        'for this probe.',
    };
  }

  const because = result.detail ? ` It answered: "${result.detail}".` : '';
  // A hand-set base URL is the single likeliest cause, and the one the error text
  // cannot explain on its own: `localhost` names the SANDBOX from inside a run, not
  // this machine, so a daemon on the host is unreachable there however well it
  // responds here.
  const hint = env.ANTHROPIC_BASE_URL
    ? ` This provider sets ANTHROPIC_BASE_URL to ${env.ANTHROPIC_BASE_URL} by hand. Clearing ` +
      `it lets Haive route the model itself — the in-stack daemon at ` +
      `http://ollama:11434 for a local model, https://ollama.com for a -cloud one. Note ` +
      `that localhost inside a sandbox is the sandbox, never this host.`
    : ` Check that the model tag exists and, for a -cloud model, that the ` +
      `ANTHROPIC_AUTH_TOKEN secret holds a valid ollama.com key.`;
  return {
    ok: false,
    error: `Ollama could not serve a request for "${model}" at ${baseUrl}.${because}${hint}`,
  };
}

function resolveProviderExecutable(adapter: BaseCliAdapter, provider: CliProviderRecord): string {
  const wrapper = provider.wrapperPath?.trim();
  if (wrapper) return wrapper;
  const explicit = provider.executablePath?.trim();
  if (explicit) return explicit;
  return adapter.defaultExecutable;
}

/** Point the provider at the image of `imageTag` while its config still asks for it, and on a shared
 *  tag every sibling whose config asks for it too. Returns whether the provider itself moved, and the
 *  tags the rows it moved named before, for the caller to remove once no row names them. */
export async function markProvidersReady(
  db: Database,
  imageTag: string,
  providerId: string,
  shared: boolean,
): Promise<{ self: boolean; replaced: string[] }> {
  const now = new Date();
  const c = schema.cliProviders;
  return db.transaction(async (tx) => {
    // A sibling still `building` has a build of its own queued or running, forced or not, and
    // reports its own result: marking it here re-enabled its Rebuild button mid-rebuild.
    const siblings = ne(c.sandboxImageBuildStatus, 'building');
    const rows = await tx
      .select({
        id: c.id,
        name: c.name,
        cliVersion: c.cliVersion,
        sandboxDockerfileExtra: c.sandboxDockerfileExtra,
        tag: c.sandboxImageTag,
      })
      .from(c)
      .where(shared ? or(eq(c.id, providerId), siblings) : eq(c.id, providerId))
      // One lock order for every build, so two marking overlapping siblings cannot deadlock.
      .orderBy(asc(c.id))
      .for('update');
    const configTag = (r: (typeof rows)[number]) => {
      try {
        return resolveImageTag({
          name: r.name as CliProviderName,
          cliVersion: r.cliVersion || null,
          providerId: r.id,
          sandboxDockerfileExtra: r.sandboxDockerfileExtra,
        })?.tag;
      } catch (err) {
        log.warn({ err, providerId: r.id }, 'ignoring provider with invalid image configuration');
        return undefined;
      }
    };
    // Keyed on config, never on the tag a row names: a failed build leaves its row on the image it
    // had, and a row a build of a config it has since left would move is the newer build's to move.
    const moving = rows.filter((r) => configTag(r) === imageTag);
    const self = moving.some((r) => r.id === providerId);
    if (moving.length === 0) return { self, replaced: [] };
    await tx
      .update(c)
      .set({
        sandboxImageTag: imageTag,
        sandboxImageBuildStatus: 'ready',
        sandboxImageBuildError: null,
        sandboxImageBuiltAt: now,
        updatedAt: now,
      })
      .where(
        inArray(
          c.id,
          moving.map((r) => r.id),
        ),
      );
    const replaced = moving.flatMap((r) => (r.tag && r.tag !== imageTag ? [r.tag] : []));
    return { self, replaced: [...new Set(replaced)] };
  });
}

export async function removeOrphanedPreviousImage(
  db: Database,
  args: { providerId: string; previousDbTag: string | null; newTag: string | null },
  runner: DockerRunner = defaultDockerRunner,
): Promise<{
  removed: boolean;
  reason: 'no-previous' | 'same-tag' | 'still-in-use' | 'missing' | 'remove-failed' | 'removed';
}> {
  const { previousDbTag, newTag, providerId } = args;
  if (!previousDbTag) return { removed: false, reason: 'no-previous' };
  if (previousDbTag === newTag) return { removed: false, reason: 'same-tag' };
  return withImageTagLock(previousDbTag, async () => {
    const stillInUse = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.sandboxImageTag, previousDbTag),
      columns: { id: true },
    });
    if (stillInUse) {
      log.info(
        { providerId, previousDbTag, newTag, otherProviderId: stillInUse.id },
        'keeping previous sandbox image, still referenced by another provider',
      );
      return { removed: false, reason: 'still-in-use' };
    }
    const inspected = await runner.inspect(previousDbTag);
    if (!inspected.exists) return { removed: false, reason: 'missing' };
    const removeResult = await runner.remove(previousDbTag);
    if (removeResult.ok) {
      log.info({ providerId, previousDbTag, newTag }, 'removed orphaned previous sandbox image');
      return { removed: true, reason: 'removed' };
    }
    log.warn(
      {
        providerId,
        previousDbTag,
        newTag,
        ...toolFailureDetails(removeResult),
      },
      'failed to remove orphaned previous sandbox image',
    );
    return { removed: false, reason: 'remove-failed' };
  });
}
