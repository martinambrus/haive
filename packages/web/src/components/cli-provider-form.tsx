'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  CLAUDE_USAGE_OAUTH_SECRET,
  DEFAULT_AGENT_RULES,
  IN_STACK_OLLAMA_URL,
  IN_STACK_OLLAMA_HOSTS,
  isEndpointEnvName,
  splitSecretLikeEnv,
  type RefreshCliVersionsJobResult,
} from '@haive/shared/constants';
import {
  setCliProviderSecretRequestSchema,
  loginDestinations,
  providerKeyDestinations,
  sendsSecretElsewhere,
} from '@haive/shared/schemas';
import {
  api,
  CLI_DEFAULT_EGRESS_DOMAINS,
  DEFAULT_CLI_NETWORK_POLICY,
  type ApiError,
  type CliAuthMode,
  type CliNetworkMode,
  type CliNetworkPolicy,
  type CliPackageVersionsEntry,
  type CliProvider,
  type CliProviderCatalogEntry,
  type CliProviderName,
  type CliProviderSecret,
  type CliModelLimits,
  type CliModelProvisionStatus,
  type CliSandboxBuildStatus,
  type OpenRouterModelEntry,
} from '@/lib/api-client';
import {
  antigravityModelArg,
  configArgValue,
  GROK_AUTO_COMPACT_VERIFIED_VERSION,
  isBelowGrokAutoCompactVerified,
  normalizeCliArgsArray,
  resolveContextWindow,
  resolveModelContextWindow,
} from '@haive/shared/auto-compact';
import { Button, FormError, Input, Label } from '@/components/ui';
import { LatestRefresh } from '@/components/latest-refresh';
import { RefreshFailures } from '@/components/refresh-failures';
import { runCatalogVersionRefresh, type QueuedJobPhase } from '@/lib/cli-jobs';
import { CLI_LOGIN_PROVIDERS } from '@/lib/usage-reconnect';
import { OllamaModelDownload } from '@/components/ollama-model-download';
import { OpenRouterModelPicker } from '@/components/openrouter-model-picker';
import { Dialog } from '@/components/dialog';
import { IMAGE_BUILDING_REASON, IMAGE_FAILED_REASON } from '@/lib/cli-image-build';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { MarkdownView } from '@/components/markdown/markdown-view';

interface ProviderDisableImpact {
  taskCount: number;
  stepCount: number;
  composedLspFailureTaskCount?: number;
  composedLspFailureTasks?: Array<{ id: string }>;
  incomplete?: boolean;
  invalidTasks?: Array<{ id: string; code: string }>;
}

const COMPOSED_FAILURE_TASK_ID_LIMIT = 5;

// The secret an interactive login stores, under the same name each time.
const LOGIN_TOKEN_SECRET = 'CLAUDE_CODE_OAUTH_TOKEN';

interface CliProviderFormProps {
  mode: 'create' | 'edit';
  provider?: CliProvider;
  metadata: CliProviderCatalogEntry;
  // Reports the persisted row for sibling controls after either Save or Rebuild image.
  onProviderSaved?: (provider: CliProvider) => void;
  // Emits a human-readable reason the Test connection button should be
  // disabled, or null if it should be enabled. Lets the parent page render
  // the matching notice and gate the sibling test component without knowing
  // anything about the form's internal state.
  onTestBlockChange?: (blockMessage: string | null) => void;
  onImageBlockChange?: (blockMessage: string | null) => void;
  // Bumped by the parent after an external event wrote a new secret (e.g. a
  // successful interactive CLI login). Triggers the secrets-load effect so the
  // textarea + existingSecrets reflect the server state without a page reload.
  secretsReloadNonce?: number;
}

const TEST_BLOCK_DIRTY =
  'Unsaved form changes detected. Save the form first so the probe runs against the updated ' +
  'configuration instead of the values last written to the database.';

interface FormState {
  name: CliProviderName;
  label: string;
  executablePath: string;
  wrapperPath: string;
  wrapperContent: string;
  envVarsText: string;
  secretsText: string;
  cliArgsText: string;
  rulesContent: string;
  authMode: CliAuthMode;
  cliVersion: string;
  effortLevel: string;
  autoCompactWindow: string;
  autoCompactPercent: string;
  model: string;
  modelfile: string;
  sandboxDockerfileExtra: string;
  enabled: boolean;
  isolateAuth: boolean;
  disableThinking: boolean;
  networkMode: CliNetworkMode;
  networkDomainsText: string;
  networkIpsText: string;
  egressDomainsText: string;
}

function parseLinesList(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

interface BuildState {
  status: CliSandboxBuildStatus;
  error: string | null;
  imageTag: string | null;
  builtAt: string | null;
}

function envVarsToText(envVars: Record<string, string> | null | undefined): string {
  if (!envVars) return '';
  return Object.entries(envVars)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function parseEnvVars(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    if (line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    let key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (key.startsWith('export ')) key = key.slice('export '.length).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) result[key] = value;
  }
  return result;
}

// The secrets box as loaded: names only, the values stay on the server.
function secretNameLines(names: string[]): string {
  return names.map((name) => `${name}=`).join('\n');
}

// A secret-like env line the save stored, or that holds no value, leaves the box as it left the
// stored env vars: left there, it would store again a secret deleted later. A value the secrets box
// overrode was not stored, so its line stays.
function withoutStoredSecrets(
  envText: string,
  moved: Record<string, string>,
  stored: Record<string, string>,
): string {
  return envText
    .split('\n')
    .filter(
      (line) =>
        !Object.entries(parseEnvVars(line)).some(
          ([name, value]) => Object.hasOwn(moved, name) && (value === '' || value === stored[name]),
        ),
    )
    .join('\n');
}

interface ProviderSecrets {
  secrets: CliProviderSecret[];
  loginTokenExcluded?: boolean;
}

function loginTokenWrittenAt(secrets: CliProviderSecret[]): string | undefined {
  return secrets.find((s) => s.secretName === LOGIN_TOKEN_SECRET)?.updatedAt;
}

// `name=`, the stored marker, in place of every line that sets `name`.
function withoutValue(text: string, name: string): string {
  return text
    .split('\n')
    .map((line) => (Object.hasOwn(parseEnvVars(line), name) ? `${name}=` : line))
    .join('\n');
}

// The box after the stored names are read again. Typed lines stay, and a name stored since the last
// read is added, because a save deletes every stored secret the text does not list. `rewritten` is
// stored anew under an old name by a login: the box never showed that value, so no removed line was
// about it, and whatever was typed for it gives way to the marker.
function withStoredNames(
  typed: string,
  lastRead: string,
  names: string[],
  rewritten?: string,
): string {
  if (typed === lastRead) return secretNameLines(names);
  const kept = rewritten ? withoutValue(typed, rewritten) : typed;
  const listed = parseEnvVars(kept);
  const seen = parseEnvVars(lastRead);
  const added = names.filter(
    (name) => !Object.hasOwn(listed, name) && (name === rewritten || !Object.hasOwn(seen, name)),
  );
  if (added.length === 0) return kept;
  return `${kept.trimEnd()}\n${secretNameLines(added)}`.trimStart();
}

/** The secrets a save carries by name: the secret-like env lines, then the secrets box, which wins.
 *  On a save that moves where the provider connects, an empty placeholder line does not hide a key
 *  typed in the env field: that is the key typed again. Not the login token, which a login may have
 *  stored since it was typed there. */
function formSecrets(
  envVarsText: string,
  secretsText: string,
  moves: boolean,
  providerName?: string,
): Record<string, string> {
  const merged = splitSecretLikeEnv(parseEnvVars(envVarsText), providerName).secrets;
  for (const [name, value] of Object.entries(parseEnvVars(secretsText))) {
    const boxWins = value.length > 0 || !moves || name === LOGIN_TOKEN_SECRET;
    if (boxWins || !Object.hasOwn(merged, name)) merged[name] = value;
  }
  return merged;
}

/** Empty values represent stored names; every typed value uses the API's schema and its
 *  endpoint-name refusal, so a save the API would refuse sends nothing. */
function validateFormSecrets(
  envVarsText: string,
  secretsText: string,
  moves = false,
  providerName?: string,
): void {
  for (const [secretName, value] of Object.entries(
    formSecrets(envVarsText, secretsText, moves, providerName),
  )) {
    if (value.length === 0) continue;
    if (isEndpointEnvName(secretName, providerName)) {
      throw new Error(
        `${secretName} chooses where the CLI connects: set it as an environment variable, not as a secret`,
      );
    }
    const parsed = setCliProviderSecretRequestSchema.safeParse({ secretName, value });
    if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  }
}

/** Where the env field sends the provider's stored key. */
function destinationsOf(name: CliProviderName, envVarsText: string): string[] {
  return providerKeyDestinations(name, splitSecretLikeEnv(parseEnvVars(envVarsText), name).envVars);
}

function parseCliArgs(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

function statesEqual(a: FormState, b: FormState): boolean {
  return (
    a.label === b.label &&
    a.executablePath === b.executablePath &&
    a.wrapperPath === b.wrapperPath &&
    a.wrapperContent === b.wrapperContent &&
    a.envVarsText === b.envVarsText &&
    a.secretsText === b.secretsText &&
    a.cliArgsText === b.cliArgsText &&
    a.rulesContent === b.rulesContent &&
    a.authMode === b.authMode &&
    a.cliVersion === b.cliVersion &&
    a.effortLevel === b.effortLevel &&
    a.autoCompactWindow === b.autoCompactWindow &&
    a.autoCompactPercent === b.autoCompactPercent &&
    a.model === b.model &&
    a.modelfile === b.modelfile &&
    a.sandboxDockerfileExtra === b.sandboxDockerfileExtra &&
    a.enabled === b.enabled &&
    a.isolateAuth === b.isolateAuth &&
    a.disableThinking === b.disableThinking &&
    a.networkMode === b.networkMode &&
    a.networkDomainsText === b.networkDomainsText &&
    a.networkIpsText === b.networkIpsText &&
    a.egressDomainsText === b.egressDomainsText
  );
}

export function CliProviderForm({
  mode,
  provider,
  metadata,
  onProviderSaved,
  onTestBlockChange,
  onImageBlockChange,
  secretsReloadNonce = 0,
}: CliProviderFormProps) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<ApiError['issues']>(undefined);

  function captureError(err: unknown, fallback: string): void {
    const e = err as ApiError;
    setError(e?.message ?? fallback);
    setIssues(e?.issues);
  }

  function clearError(): void {
    setError(null);
    setIssues(undefined);
  }

  const networkIssues = (issues ?? []).filter((i) => i.path?.startsWith('networkPolicy') === true);
  const [submitting, setSubmitting] = useState(false);
  // A ref takes the gate before either action awaits or React renders disabled controls.
  const persistenceInFlight = useRef(false);
  // A created row that could not be removed again: another submit would make a second one.
  const [createBlocked, setCreateBlocked] = useState(false);
  const [disableImpact, setDisableImpact] = useState<ProviderDisableImpact | null>(null);
  const disableAnswer = useRef<((confirmed: boolean) => void) | null>(null);
  useEffect(
    () => () => {
      disableAnswer.current?.(false);
    },
    [],
  );
  function answerDisable(confirmed: boolean) {
    disableAnswer.current?.(confirmed);
    disableAnswer.current = null;
    setDisableImpact(null);
  }
  const [existingSecrets, setExistingSecrets] = useState<Pick<CliProviderSecret, 'secretName'>[]>(
    [],
  );
  const [loginTokenExcluded, setLoginTokenExcluded] = useState(false);
  // The load rewrites the text when it answers, and a save deletes every secret the text does not
  // list, so the field takes no typing until then.
  const [secretsLoaded, setSecretsLoaded] = useState(mode !== 'edit');
  const [secretsError, setSecretsError] = useState<string | null>(null);
  const [secretsRetry, setSecretsRetry] = useState(0);
  // A save waits for this read: its answer would otherwise replace what the save left.
  const readingSecrets = !secretsLoaded && !secretsError;
  // Moved on by every read, the save's own included, so an earlier one answering late is dropped.
  const secretsReads = useRef(0);
  // The box as last read or saved, which tells typed lines from loaded ones, and the reload nonce
  // of that read, which tells whether a login completed since.
  const lastRead = useRef<{ text: string; tokenWrittenAt?: string; loginNonce: number }>({
    text: '',
    loginNonce: secretsReloadNonce,
  });
  // The newest reload nonce, for a save that was already running when a login completed.
  const latestLoginNonce = useRef(secretsReloadNonce);
  latestLoginNonce.current = secretsReloadNonce;
  // Set when a save was written but the stored secrets could not be read back.
  const [savedUnread, setSavedUnread] = useState(false);
  const [buildState, setBuildState] = useState<BuildState>({
    status: provider?.sandboxImageBuildStatus ?? 'idle',
    error: provider?.sandboxImageBuildError ?? null,
    imageTag: provider?.sandboxImageTag ?? null,
    builtAt: provider?.sandboxImageBuiltAt ?? null,
  });
  const [buildRequesting, setBuildRequesting] = useState(false);
  const [modelProvision, setModelProvision] = useState<{
    status: CliModelProvisionStatus;
    error: string | null;
  }>({
    status: provider?.modelProvisionStatus ?? 'idle',
    error: provider?.modelProvisionError ?? null,
  });
  const [versionCache, setVersionCache] = useState<CliPackageVersionsEntry | null>(
    metadata.versionCache,
  );
  const [canReadRefresh, setCanReadRefresh] = useState(false);
  useEffect(() => {
    if (!metadata.versionPinnable) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const { user } = await api.get<{ user: { role: 'admin' | 'user' } | null }>(
          '/auth/me',
          controller.signal,
        );
        if (!controller.signal.aborted) setCanReadRefresh(user?.role === 'admin');
      } catch (err) {
        if (controller.signal.aborted) return;
        setCanReadRefresh(false);
        // Match job polling: transport errors, 5xx, timeouts and throttling can recover;
        // an authentication or authorization refusal needs no background retry.
        const status = (err as ApiError).status;
        if (status === undefined || status >= 500 || status === 408 || status === 429)
          timer = setTimeout(() => void read(), 10_000);
      }
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [metadata.versionPinnable]);
  const [refreshingVersions, setRefreshingVersions] = useState(false);
  const [refreshPhase, setRefreshPhase] = useState<QueuedJobPhase>('queued');
  const [refreshResult, setRefreshResult] = useState<RefreshCliVersionsJobResult | null>(null);
  // Limitations the worker learned from failed invocations. Read-only here: the values are
  // written from observed failures, and the only client action is discarding them.
  const [modelLimits, setModelLimits] = useState<CliModelLimits | null>(
    provider?.modelLimits ?? null,
  );
  const [clearingLimits, setClearingLimits] = useState(false);

  const [state, setState] = useState<FormState>({
    name: provider?.name ?? metadata.name,
    label: provider?.label ?? metadata.displayName,
    executablePath: provider?.executablePath ?? '',
    wrapperPath: provider?.wrapperPath ?? '',
    wrapperContent: provider?.wrapperContent ?? '',
    envVarsText: envVarsToText(provider?.envVars),
    secretsText: '',
    cliArgsText: (mode === 'create'
      ? (metadata.defaultCliArgs ?? [])
      : (provider?.cliArgs ?? [])
    ).join('\n'),
    // An inheriting provider may store an older default; show the live one it actually follows.
    rulesContent:
      provider?.rulesInherited === true
        ? DEFAULT_AGENT_RULES
        : (provider?.rulesContent ?? DEFAULT_AGENT_RULES),
    authMode: provider?.authMode ?? metadata.defaultAuthMode,
    cliVersion:
      provider?.cliVersion ??
      (metadata.versionPinnable
        ? (metadata.versionCache?.versions[0] ?? metadata.versionCache?.latestVersion ?? '')
        : ''),
    effortLevel: metadata.effortScale ? (provider?.effortLevel ?? metadata.effortScale.max) : '',
    autoCompactWindow:
      provider?.autoCompactWindow == null ? '' : String(provider.autoCompactWindow),
    autoCompactPercent:
      provider?.autoCompactPercent == null ? '' : String(provider.autoCompactPercent),
    // An existing row keeps its stored model (none means the CLI default); only a new row starts at the catalog default.
    model: provider ? (provider.model ?? '') : (metadata.defaultModel ?? ''),
    modelfile: provider?.modelfile ?? '',
    sandboxDockerfileExtra: provider?.sandboxDockerfileExtra ?? '',
    enabled: provider?.enabled ?? true,
    isolateAuth: provider?.isolateAuth ?? false,
    disableThinking: provider?.disableThinking ?? false,
    networkMode:
      provider?.networkPolicy?.mode ??
      (metadata.name === 'muse-code' ? 'none' : DEFAULT_CLI_NETWORK_POLICY.mode),
    networkDomainsText: (provider?.networkPolicy?.domains ?? []).join('\n'),
    networkIpsText: (provider?.networkPolicy?.ips ?? []).join('\n'),
    egressDomainsText: (provider?.egressDomains ?? []).join('\n'),
  });

  // Catalog entry for the currently selected OpenRouter model, reported up by the
  // picker. Only used to decide whether the reasoning-effort selector is worth
  // showing; null whenever the model is unknown to the catalog, which deliberately
  // FAILS OPEN (the selector stays visible) rather than hiding a control we are not
  // sure about.
  const [openRouterModel, setOpenRouterModel] = useState<OpenRouterModelEntry | null>(null);

  const compactLever = metadata.autoCompactWindow;
  const compactText =
    compactLever?.kind === 'env-percent' ? state.autoCompactPercent : state.autoCompactWindow;
  const compactValue = compactText.trim() === '' ? null : Number(compactText);
  const isAntigravity = metadata.name === 'antigravity';
  const knownCompactWindow = isAntigravity
    ? resolveModelContextWindow(antigravityModelArg(parseCliArgs(state.cliArgsText)))
    : metadata.supportsModelSelection
      ? resolveModelContextWindow(
          state.model,
          openRouterModel?.id === state.model ? openRouterModel.contextLength : null,
        )
      : null;
  const compactWarningThreshold =
    knownCompactWindow == null
      ? null
      : compactLever?.kind === 'config-arg'
        ? Math.floor(0.9 * knownCompactWindow)
        : knownCompactWindow;
  const compactConflict =
    compactLever?.kind === 'env' || compactLever?.kind === 'env-percent'
      ? Object.hasOwn(parseEnvVars(state.envVarsText), compactLever.name)
      : compactLever?.kind === 'config-arg'
        ? configArgValue(
            normalizeCliArgsArray(parseCliArgs(state.cliArgsText)),
            compactLever.key,
          ) !== undefined
        : false;

  function compactSetting(snapshot: FormState): {
    autoCompactWindow?: number | null;
    autoCompactPercent?: number | null;
  } {
    if (!compactLever) return {};
    if (compactLever.kind === 'env-percent') {
      if (snapshot.autoCompactPercent.trim() === '')
        return { autoCompactPercent: null, autoCompactWindow: null };
      const value = Number(snapshot.autoCompactPercent);
      if (!Number.isInteger(value) || value < 1 || value > 100) {
        throw new Error('Auto-compact threshold must be an integer from 1 to 100 percent.');
      }
      return { autoCompactPercent: value, autoCompactWindow: null };
    }
    if (snapshot.autoCompactWindow.trim() === '') return { autoCompactWindow: null };
    const value = Number(snapshot.autoCompactWindow);
    if (!Number.isInteger(value) || value < 100000 || value > 10000000) {
      throw new Error('Auto-compact window must be an integer from 100,000 to 10,000,000 tokens.');
    }
    return { autoCompactWindow: value };
  }

  // Full snapshot of the last known saved form state. Any field that diverges
  // from this snapshot is considered unsaved, and the edit page uses that to
  // gate the Test connection button so the probe never runs against a stale
  // DB row that does not match what the user sees in the form.
  const [savedState, setSavedState] = useState<FormState>(() => state);

  const formDirty = !statesEqual(state, savedState);

  // Whether saving `next` would connect somewhere new, and the stored secrets it would keep. The api
  // refuses a save that does both, since a stored secret is sent only where it was stored for.
  const movesDestination = (next: FormState) =>
    mode === 'edit' &&
    !!provider &&
    sendsSecretElsewhere(
      destinationsOf(provider.name, savedState.envVarsText),
      destinationsOf(provider.name, next.envVarsText),
    );
  const keptSecrets = (next: FormState) => {
    const listed = formSecrets(next.envVarsText, next.secretsText, true, next.name);
    return existingSecrets.filter(
      (s) =>
        s.secretName !== CLAUDE_USAGE_OAUTH_SECRET &&
        !isEndpointEnvName(s.secretName, state.name) &&
        listed[s.secretName] === '',
    );
  };
  const movesKey = movesDestination(state);
  const movesStoredKey = movesKey && keptSecrets(state).length > 0;
  // A login kept in a file is used only where it was made for, and at its vendor.
  const movesStoredLogin =
    movesKey &&
    !!provider &&
    provider.name !== 'claude-code' &&
    CLI_LOGIN_PROVIDERS.includes(provider.name) &&
    state.authMode === 'subscription' &&
    sendsSecretElsewhere(
      loginDestinations(provider.name, []),
      destinationsOf(provider.name, state.envVarsText),
    );
  const missingSharedToken =
    secretsLoaded &&
    loginTokenExcluded &&
    !state.isolateAuth &&
    state.authMode === savedState.authMode &&
    !movesKey;
  // A token typed here is written to the Claude providers that share this one's login and connect
  // where it does.
  const movesSharedToken =
    movesKey &&
    provider?.name === 'claude-code' &&
    !state.isolateAuth &&
    (existingSecrets.some((s) => s.secretName === LOGIN_TOKEN_SECRET) ||
      !!formSecrets(state.envVarsText, state.secretsText, true, state.name)[LOGIN_TOKEN_SECRET]);

  // Upgrade hint: the saved pin is a known, older entry in the version list.
  // versions[] is newest-first; the upgrade target is versions[0] (the newest
  // published), NOT the dist-tag latestVersion (which can lag). idx 0 = already
  // newest; idx -1 = pinned ahead of the cache → no hint (never prompt a
  // downgrade).
  const cliVersionList = versionCache?.versions ?? [];
  const installedCliVersion = provider?.cliVersion ?? null;
  const newestCliVersion = cliVersionList[0] ?? null;
  const cliUpgradeAvailable =
    metadata.versionPinnable &&
    !!installedCliVersion &&
    !!newestCliVersion &&
    cliVersionList.indexOf(installedCliVersion) > 0;

  // In-stack Ollama base URL for the model-download button, or null when the
  // provider targets cloud/remote (those models are not pulled by the in-stack
  // daemon). Only host `ollama`/`haive-ollama` is the API-pullable daemon.
  const ollamaInStackUrl: string | null =
    metadata.name === 'ollama'
      ? (() => {
          const raw =
            (parseEnvVars(state.envVarsText).ANTHROPIC_BASE_URL ?? '').trim() ||
            IN_STACK_OLLAMA_URL;
          try {
            return IN_STACK_OLLAMA_HOSTS.has(new URL(raw).hostname) ? raw : null;
          } catch {
            return IN_STACK_OLLAMA_URL;
          }
        })()
      : null;

  // Does the chosen Ollama model reason at all? Read from /api/show's
  // `capabilities`, which answers for cloud tags too. Advisory for the
  // reasoning-effort selector only: Ollama's Anthropic endpoint nulls the think
  // value for a model without the capability instead of failing, so a null
  // verdict — unreachable daemon, model not pulled yet, probe errored — simply
  // renders nothing rather than blocking anything.
  const [ollamaSupportsThinking, setOllamaSupportsThinking] = useState<boolean | null>(null);
  const ollamaProbeModel = metadata.name === 'ollama' ? state.model.trim() : '';
  useEffect(() => {
    if (!ollamaInStackUrl || !ollamaProbeModel) {
      setOllamaSupportsThinking(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .post<{
          supportsThinking: boolean | null;
        }>('/tooling/ollama-model-capabilities', {
          ollamaUrl: ollamaInStackUrl,
          model: ollamaProbeModel,
        })
        .then((r) => {
          if (!cancelled) setOllamaSupportsThinking(r.supportsThinking);
        })
        .catch(() => {
          if (!cancelled) setOllamaSupportsThinking(null);
        });
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ollamaInStackUrl, ollamaProbeModel]);

  // Precedence: dirty wins over building wins over failed. A dirty form
  // overrides an in-flight build so the user is told to save first; after
  // save/rebuild the building state takes over so the probe is held back
  // until the new image is ready.
  const imageBlockMessage: string | null =
    buildState.status === 'building'
      ? IMAGE_BUILDING_REASON
      : buildState.status === 'failed'
        ? IMAGE_FAILED_REASON
        : null;
  const testBlockMessage: string | null = formDirty ? TEST_BLOCK_DIRTY : imageBlockMessage;

  useEffect(() => {
    onTestBlockChange?.(testBlockMessage);
  }, [testBlockMessage, onTestBlockChange]);

  useEffect(() => {
    onImageBlockChange?.(imageBlockMessage);
  }, [imageBlockMessage, onImageBlockChange]);

  useEffect(() => {
    if (mode !== 'edit' || !provider?.id) return;
    let cancelled = false;
    const read = ++secretsReads.current;
    const loggedIn = secretsReloadNonce !== lastRead.current.loginNonce;
    setSecretsLoaded(false);
    setSecretsError(null);
    (async () => {
      try {
        const { secrets, loginTokenExcluded } = await api.get<ProviderSecrets>(
          `/cli-providers/${provider.id}/secrets`,
        );
        if (cancelled || read !== secretsReads.current) return;
        setLoginTokenExcluded(loginTokenExcluded === true);
        setExistingSecrets(secrets);
        const names = secrets.map((s) => s.secretName);
        const nextSecretsText = secretNameLines(names);
        const previous = lastRead.current;
        const tokenWrittenAt = loginTokenWrittenAt(secrets);
        const newToken =
          loggedIn && tokenWrittenAt !== undefined && tokenWrittenAt !== previous.tokenWrittenAt;
        lastRead.current = {
          text: nextSecretsText,
          tokenWrittenAt,
          loginNonce: secretsReloadNonce,
        };
        // Auto-filled placeholder text is not a user edit, so the baseline is
        // updated in lockstep to keep the dirty flag from tripping on mount.
        setState((prev) => ({
          ...prev,
          secretsText: withStoredNames(
            prev.secretsText,
            previous.text,
            names,
            newToken ? LOGIN_TOKEN_SECRET : undefined,
          ),
        }));
        setSavedState((prev) => ({ ...prev, secretsText: nextSecretsText }));
        setSecretsLoaded(true);
      } catch (err) {
        // The box stays read-only: a save cannot list what was never read.
        if (!cancelled && read === secretsReads.current) {
          setSecretsError(err instanceof Error ? err.message : 'Request failed');
          // The login's token is unread: a save must not write an older typed one over it.
          if (loggedIn) {
            setState((prev) => ({
              ...prev,
              secretsText: withoutValue(prev.secretsText, LOGIN_TOKEN_SECRET),
            }));
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, provider?.id, secretsReloadNonce, secretsRetry]);

  useEffect(() => {
    if (mode !== 'edit' || !provider?.id) return;
    // An optimistic build may still be awaiting disable confirmation or persistence.
    // Do not let the stored, pre-request status clear its Test connection gate.
    if (buildRequesting) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const { provider: fresh } = await api.get<{ provider: CliProvider }>(
          `/cli-providers/${provider.id}`,
        );
        if (cancelled) return;
        setBuildState((prev) =>
          prev.status === fresh.sandboxImageBuildStatus &&
          prev.error === fresh.sandboxImageBuildError &&
          prev.imageTag === fresh.sandboxImageTag &&
          prev.builtAt === fresh.sandboxImageBuiltAt
            ? prev
            : {
                status: fresh.sandboxImageBuildStatus,
                error: fresh.sandboxImageBuildError,
                imageTag: fresh.sandboxImageTag,
                builtAt: fresh.sandboxImageBuiltAt,
              },
        );
      } catch {
        // Keep polling even if a single request fails.
      }
    };
    // A build another starter began (a login, a Test) shows up on the slow tick while idle.
    const interval = setInterval(tick, buildState.status === 'building' ? 2500 : 15_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [mode, provider?.id, buildState.status, buildRequesting]);

  // Poll model provisioning (pull/build on the in-stack daemon) to completion so
  // re-opening a provider reflects whether its model finished or failed — without
  // a worker restart. Mirrors the sandbox-image build poll above.
  useEffect(() => {
    if (mode !== 'edit' || !provider?.id) return;
    if (modelProvision.status !== 'provisioning') return;
    let cancelled = false;
    const tick = async () => {
      try {
        const { provider: fresh } = await api.get<{ provider: CliProvider }>(
          `/cli-providers/${provider.id}`,
        );
        if (cancelled) return;
        setModelProvision({
          status: fresh.modelProvisionStatus,
          error: fresh.modelProvisionError,
        });
      } catch {
        // Keep polling even if a single request fails.
      }
    };
    const interval = setInterval(tick, 2500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [mode, provider?.id, modelProvision.status]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setState((prev) => ({ ...prev, [key]: value }));
  }

  async function handleRefreshVersions() {
    if (!metadata.versionPinnable) return;
    setRefreshPhase('queued');
    setRefreshingVersions(true);
    clearError();
    setRefreshResult(null);
    try {
      const { entry, result } = await runCatalogVersionRefresh(metadata.name, setRefreshPhase);
      setVersionCache(entry);
      const newest = entry.versions[0] ?? entry.latestVersion;
      setState((prev) => (prev.cliVersion || !newest ? prev : { ...prev, cliVersion: newest }));
      setRefreshResult(result ?? null);
    } catch (err) {
      captureError(err, 'Failed to refresh versions');
    } finally {
      setRefreshingVersions(false);
    }
  }

  // Discards the learned limitations. Standalone rather than part of persistEdit: the
  // rest of the form may be mid-edit, and discarding a learn should not commit it.
  async function handleClearModelLimits(): Promise<void> {
    if (!provider?.id) return;
    clearError();
    setClearingLimits(true);
    try {
      await api.patch(`/cli-providers/${provider.id}`, { clearModelLimits: true });
      setModelLimits(null);
      router.refresh();
    } catch (err) {
      captureError(err, 'Failed to clear learned model limits');
    } finally {
      setClearingLimits(false);
    }
  }

  // Commits every field of the current form to the DB (PATCH + secrets sync),
  // then rebases the saved-state baseline onto the just-saved snapshot so the
  // dirty flag clears. Shared between Rebuild image (stays on page) and Save
  // (redirects) so both flows persist the same payload and leave the form in
  // a consistent "clean" state. 'cancelled': the user backed out of the disable
  // dialog. 'unread': all was written, but the secrets could not be read back.
  async function persistEdit(): Promise<'cancelled' | 'saved' | 'unread'> {
    if (mode !== 'edit' || !provider?.id) return 'cancelled';
    setSavedUnread(false);
    const snapshot = state;
    validateFormSecrets(
      snapshot.envVarsText,
      snapshot.secretsText,
      movesDestination(snapshot),
      snapshot.name,
    );
    // The logins the snapshot knows of: those a read had shown when it was taken.
    const snapshotLogin = lastRead.current.loginNonce;
    if (savedState.enabled && !snapshot.enabled) {
      // The preview is advisory: an unavailable or older API must not prevent saving.
      const impact = await api
        .get<ProviderDisableImpact>(`/cli-providers/${provider.id}/disable-impact`)
        .catch(() => null);
      if (
        impact &&
        (impact.incomplete ||
          impact.taskCount > 0 ||
          impact.stepCount > 0 ||
          (impact.composedLspFailureTaskCount ?? 0) > 0)
      ) {
        const confirmed = await new Promise<boolean>((resolve) => {
          disableAnswer.current = resolve;
          setDisableImpact(impact);
        });
        if (!confirmed) return 'cancelled';
      }
    }

    const networkPolicy: CliNetworkPolicy = {
      mode: snapshot.networkMode,
      domains:
        snapshot.networkMode === 'allowlist' ? parseLinesList(snapshot.networkDomainsText) : [],
      ips: snapshot.networkMode === 'allowlist' ? parseLinesList(snapshot.networkIpsText) : [],
    };

    const { envVars: cleanEnvVars, secrets: movedSecrets } = splitSecretLikeEnv(
      parseEnvVars(snapshot.envVarsText),
      snapshot.name,
    );
    const payload = {
      label: snapshot.label,
      executablePath: snapshot.executablePath,
      wrapperPath: snapshot.wrapperPath,
      wrapperContent: snapshot.wrapperContent,
      envVars: cleanEnvVars,
      cliArgs: parseCliArgs(snapshot.cliArgsText),
      rulesContent: snapshot.rulesContent,
      authMode: snapshot.authMode,
      cliVersion: snapshot.cliVersion || null,
      effortLevel: metadata.effortScale ? snapshot.effortLevel || null : null,
      ...compactSetting(snapshot),
      model: metadata.supportsModelSelection ? snapshot.model.trim() || null : null,
      modelfile: snapshot.modelfile.trim() || null,
      sandboxDockerfileExtra: snapshot.sandboxDockerfileExtra,
      enabled: snapshot.enabled,
      isolateAuth: snapshot.isolateAuth,
      disableThinking: snapshot.disableThinking,
      networkPolicy,
      egressDomains: parseLinesList(snapshot.egressDomainsText),
    };

    const moves = movesDestination(snapshot);
    const parsedSecrets = formSecrets(
      snapshot.envVarsText,
      snapshot.secretsText,
      moves,
      snapshot.name,
    );
    const submittedNames = new Set(Object.keys(parsedSecrets));

    // A login the snapshot does not know of, read since or not, stored a newer token than anything in
    // it: from then on no write of this save deletes or replaces that token.
    const held = (name: string) =>
      name === LOGIN_TOKEN_SECRET && latestLoginNonce.current !== snapshotLogin;
    const keeps = (name: string) => submittedNames.has(name) || held(name);
    const written: Record<string, string> = {};

    const typed = Object.entries(parsedSecrets).filter(([, value]) => value.length > 0);
    const removed = existingSecrets
      .map((s) => s.secretName)
      .filter((name) => !submittedNames.has(name));
    const providerId = provider.id;
    const forget = (name: string) =>
      setExistingSecrets((current) => current.filter((secret) => secret.secretName !== name));
    // A save that moves where the provider connects sends the typed values and the removed names
    // with the settings, so a refused save changes no key. The usage grant is written on its own,
    // as always, and an endpoint stored as a secret is only ever deleted.
    const sendable = (name: string) =>
      moves &&
      name !== CLAUDE_USAGE_OAUTH_SECRET &&
      !isEndpointEnvName(name, snapshot.name) &&
      !held(name);
    const sent = typed.filter(([name]) => sendable(name));
    const cleared = removed.filter(sendable);

    const { provider: updated } = await api.patch<{ provider: CliProvider }>(
      `/cli-providers/${provider.id}`,
      {
        ...payload,
        ...(sent.length > 0 ? { secrets: Object.fromEntries(sent) } : {}),
        ...(cleared.length > 0 ? { clearSecrets: cleared } : {}),
      },
    );
    // The settings are committed even if a later secret write or image build fails.
    onProviderSaved?.(updated);
    Object.assign(written, Object.fromEntries(sent));
    cleared.forEach(forget);

    // An endpoint stored as a secret goes last: the api refuses deleting it while a key would follow
    // it, so removing both lines works in one save.
    const endpointsLast = [...removed].sort(
      (a, b) =>
        Number(isEndpointEnvName(a, snapshot.name)) - Number(isEndpointEnvName(b, snapshot.name)),
    );
    for (const name of endpointsLast) {
      if (cleared.includes(name) || held(name)) continue;
      await api.delete(`/cli-providers/${providerId}/secrets/${encodeURIComponent(name)}`);
      forget(name);
    }

    for (const [secretName, value] of typed) {
      if (sent.some(([name]) => name === secretName) || held(secretName)) continue;
      await api.post(`/cli-providers/${provider.id}/secrets`, { secretName, value });
      written[secretName] = value;
    }

    // Every write above is committed: a failed read-back is not a failed save.
    let stored: CliProviderSecret[] | null = null;
    const ownRead = ++secretsReads.current;
    try {
      const read = await api.get<ProviderSecrets>(`/cli-providers/${provider.id}/secrets`);
      stored = read.secrets;
      setLoginTokenExcluded(read.loginTokenExcluded === true);
      setSecretsError(null);
    } catch (err) {
      setSecretsError(err instanceof Error ? err.message : 'Request failed');
    }
    // A read issued since, or a login no read has seen, gets a read of its own below.
    const overtaken =
      ownRead !== secretsReads.current || latestLoginNonce.current !== lastRead.current.loginNonce;
    // Unread, the box lists what this save left stored and stays closed until a read succeeds.
    const names = stored?.map((s) => s.secretName) ?? [
      ...new Set([
        ...existingSecrets.map((s) => s.secretName).filter(keeps),
        ...Object.keys(written),
      ]),
    ];
    setExistingSecrets(stored ?? names.map((secretName) => ({ secretName })));
    const nextSecretsText = secretNameLines(names);
    lastRead.current = {
      ...lastRead.current,
      text: nextSecretsText,
      // Overtaken, the older time is kept so that the next read sees a login's token as new.
      tokenWrittenAt:
        stored && !overtaken ? loginTokenWrittenAt(stored) : lastRead.current.tokenWrittenAt,
    };

    // A line typed while this save ran stays too.
    setState((prev) => ({
      ...prev,
      envVarsText: withoutStoredSecrets(prev.envVarsText, movedSecrets, written),
      secretsText: withStoredNames(prev.secretsText, snapshot.secretsText, names),
    }));
    setSavedState({
      ...snapshot,
      envVarsText: withoutStoredSecrets(snapshot.envVarsText, movedSecrets, written),
      secretsText: nextSecretsText,
    });
    setSecretsLoaded(stored !== null);
    setSavedUnread(stored === null);
    if (overtaken) setSecretsRetry((n) => n + 1);
    return stored ? 'saved' : 'unread';
  }

  async function handleRebuildImage() {
    if (mode !== 'edit' || !provider?.id || persistenceInFlight.current || readingSecrets) return;
    try {
      validateFormSecrets(
        state.envVarsText,
        state.secretsText,
        movesDestination(state),
        state.name,
      );
    } catch (err) {
      captureError(err, 'Failed to start build');
      return;
    }
    persistenceInFlight.current = true;
    setBuildRequesting(true);
    clearError();
    const previousBuildState = buildState;
    // Flip build gating on synchronously with the click so Test connection stays
    // disabled through the dirty -> building handoff when persistEdit clears dirty.
    setBuildState((prev) => ({ ...prev, status: 'building', error: null }));
    try {
      if (formDirty) {
        if ((await persistEdit()) === 'cancelled') {
          setBuildState(previousBuildState);
          return;
        }
      }
      await api.post(`/cli-providers/${provider.id}/sandbox-image/build`);
    } catch (err) {
      captureError(err, 'Failed to start build');
      try {
        const { provider: fresh } = await api.get<{ provider: CliProvider }>(
          `/cli-providers/${provider.id}`,
        );
        setBuildState({
          status: fresh.sandboxImageBuildStatus,
          error: fresh.sandboxImageBuildError,
          imageTag: fresh.sandboxImageTag,
          builtAt: fresh.sandboxImageBuiltAt,
        });
      } catch {
        // Best effort refetch; leave optimistic 'building' in place.
      }
    } finally {
      persistenceInFlight.current = false;
      setBuildRequesting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (persistenceInFlight.current || createBlocked || readingSecrets) return;
    persistenceInFlight.current = true;
    clearError();
    setSubmitting(true);
    try {
      if (mode === 'create') {
        validateFormSecrets(state.envVarsText, state.secretsText, false, state.name);
        const networkPolicy: CliNetworkPolicy = {
          mode: state.networkMode,
          domains:
            state.networkMode === 'allowlist' ? parseLinesList(state.networkDomainsText) : [],
          ips: state.networkMode === 'allowlist' ? parseLinesList(state.networkIpsText) : [],
        };

        const { envVars: cleanEnvVars, secrets: movedSecrets } = splitSecretLikeEnv(
          parseEnvVars(state.envVarsText),
          state.name,
        );
        const payload = {
          name: state.name,
          label: state.label,
          executablePath: state.executablePath,
          wrapperPath: state.wrapperPath,
          wrapperContent: state.wrapperContent,
          envVars: cleanEnvVars,
          cliArgs: parseCliArgs(state.cliArgsText),
          rulesContent: state.rulesContent,
          authMode: state.authMode,
          cliVersion: state.cliVersion || null,
          effortLevel: metadata.effortScale ? state.effortLevel || null : null,
          ...compactSetting(state),
          model: metadata.supportsModelSelection ? state.model.trim() || null : null,
          modelfile: state.modelfile.trim() || null,
          sandboxDockerfileExtra: state.sandboxDockerfileExtra,
          enabled: state.enabled,
          isolateAuth: state.isolateAuth,
          disableThinking: state.disableThinking,
          networkPolicy,
          egressDomains: parseLinesList(state.egressDomainsText),
        };

        const { provider: created } = await api.post<{ provider: CliProvider }>(
          '/cli-providers',
          payload,
        );

        const parsedSecrets = { ...movedSecrets, ...parseEnvVars(state.secretsText) };
        try {
          for (const [secretName, value] of Object.entries(parsedSecrets)) {
            if (value.length > 0) {
              await api.post(`/cli-providers/${created.id}/secrets`, { secretName, value });
            }
          }
        } catch (err) {
          // Without its secrets the row is unusable, and a second submit would add another one.
          try {
            await api.delete(`/cli-providers/${created.id}`);
          } catch {
            setCreateBlocked(true);
            throw new Error(
              `The provider "${state.label}" was created without its secrets and could not be removed. Delete it from the CLI providers list, then create it again.`,
            );
          }
          throw err;
        }
      } else if (provider) {
        // A failed read-back keeps the form open: it says so and offers Retry.
        if ((await persistEdit()) !== 'saved') return;
      } else {
        throw new Error('No provider context for edit mode');
      }

      router.push('/cli-providers');
      router.refresh();
    } catch (err) {
      captureError(err, 'Failed to save provider');
    } finally {
      persistenceInFlight.current = false;
      setSubmitting(false);
    }
  }

  const incompleteImpactNotice = disableImpact?.incomplete
    ? `**Counts are incomplete.** ${disableImpact.invalidTasks?.length ?? 'Some'} ${disableImpact.invalidTasks?.length === 1 ? 'task could' : 'tasks could'} not be checked. The counts below cover only tasks that could be checked.\n\n`
    : '';

  const composedFailureCount = disableImpact?.composedLspFailureTaskCount ?? 0;
  const composedFailureIds = (disableImpact?.composedLspFailureTasks ?? []).slice(
    0,
    COMPOSED_FAILURE_TASK_ID_LIMIT,
  );
  const omittedComposedFailureCount = composedFailureCount - composedFailureIds.length;
  const composedFailureNotice =
    composedFailureCount > 0
      ? `**Warning:** ${composedFailureCount} ${composedFailureCount === 1 ? 'task will fail at its' : 'tasks will fail at their'} next CLI step until a provider in each task's allowed set is re-enabled in CLI providers. Affected task IDs: ${composedFailureIds.map((t) => t.id).join(', ')}${omittedComposedFailureCount > 0 ? ` and ${omittedComposedFailureCount} more` : ''}.\n\n`
      : '';
  const pinnedHoldNotice =
    (disableImpact?.taskCount ?? 0) > 0
      ? `${disableImpact?.taskCount} ${disableImpact?.taskCount === 1 ? 'task has' : 'tasks have'} ${disableImpact?.stepCount ?? 0} remaining ${disableImpact?.stepCount === 1 ? 'step' : 'steps'} pinned to this provider. These steps will be held when they next need this CLI, unless skipped by the workflow. Enable the provider again or switch the step's CLI to continue. This is a snapshot; counts can change before you save.`
      : '';

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <Dialog
        open={disableImpact !== null}
        onOpenChange={(open) => {
          if (!open) answerDisable(false);
        }}
        aria-label="Disable CLI provider"
      >
        <div className="flex flex-col gap-4 p-6">
          <h2 className="text-lg font-semibold">Disable CLI provider</h2>
          <MarkdownView
            body={`${incompleteImpactNotice}${composedFailureNotice}${pinnedHoldNotice}`}
          />
          <div className="flex gap-2">
            <Button type="button" onClick={() => answerDisable(true)}>
              Disable provider
            </Button>
            <Button type="button" variant="ghost" onClick={() => answerDisable(false)}>
              Cancel
            </Button>
          </div>
        </div>
      </Dialog>
      <FormError message={error} />

      <div>
        <Label>Name</Label>
        <div className="mt-1 text-sm text-neutral-300">
          {metadata.displayName} <span className="text-xs text-neutral-500">({state.name})</span>
        </div>
      </div>

      <div>
        <Label htmlFor="label">Label</Label>
        <Input
          id="label"
          value={state.label}
          onChange={(e) => update('label', e.target.value)}
          required
        />
      </div>

      <div>
        <Label htmlFor="executablePath">Executable path</Label>
        <Input
          id="executablePath"
          value={state.executablePath}
          onChange={(e) => update('executablePath', e.target.value)}
          placeholder={metadata.defaultExecutable}
        />
        <p className="mt-1 text-xs text-neutral-500">
          Leave blank to use the default ({metadata.defaultExecutable}).
        </p>
      </div>

      <div>
        <Label htmlFor="wrapperPath">Wrapper script path</Label>
        <Input
          id="wrapperPath"
          value={state.wrapperPath}
          onChange={(e) => update('wrapperPath', e.target.value)}
          placeholder="(optional)"
        />
        <p className="mt-1 text-xs text-neutral-500">
          If set, used as the actual invoked executable (inside the sandbox). Must exist in the
          sandbox image, or use Wrapper script content below to inject one at runtime.
        </p>
      </div>

      <div>
        <Label htmlFor="wrapperContent">Wrapper script content</Label>
        <textarea
          id="wrapperContent"
          rows={6}
          className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
          value={state.wrapperContent}
          onChange={(e) => update('wrapperContent', e.target.value)}
          placeholder='#!/bin/bash&#10;exec /usr/local/bin/claude "$@"'
        />
        <p className="mt-1 text-xs text-neutral-500">
          Optional. Materialized to <code className="font-mono">/haive/wrapper.sh</code> inside the
          sandbox at each run, chmod +x, then used as the executable (overrides executable and
          wrapper path). Useful for inline logging wrappers or flag injection.
        </p>
      </div>

      <div>
        <Label htmlFor="authMode">Authentication mode</Label>
        <select
          id="authMode"
          className="h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100"
          value={state.authMode}
          onChange={(e) => update('authMode', e.target.value as CliAuthMode)}
        >
          {metadata.defaultAuthMode !== 'api_key' && (
            <option value="subscription">Subscription (CLI login)</option>
          )}
          {metadata.apiKeyEnvName !== null && (
            <option value="api_key">API key (env-var creds)</option>
          )}
        </select>
      </div>

      {state.name === 'antigravity' && state.authMode === 'subscription' && (
        <div className="rounded-md border border-amber-500/40 bg-amber-950/30 p-3 text-xs text-amber-300">
          <p className="font-semibold">Data retention / training warning</p>
          <p className="mt-1">
            Antigravity&apos;s &quot;Continue with Google&quot; sign-in uses Google&apos;s consumer
            terms, under which your prompts and the code in your repositories may be retained and
            used to train Google&apos;s models. Haive does not offer an API-key alternative for this
            provider yet, so this applies to every Antigravity task.{' '}
            <a
              href="https://policies.google.com/terms"
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-amber-100"
            >
              Review Google&apos;s terms
            </a>
            .
          </p>
        </div>
      )}

      <div>
        <Label htmlFor="cliVersion">CLI version</Label>
        {!metadata.installSupported ? (
          <p className="mt-1 text-xs text-neutral-500">
            No first-party CLI is available for this provider. The sandbox will not install a
            binary; configure your own via Custom Dockerfile lines below.
          </p>
        ) : metadata.artifactVersion ? (
          <div className="mt-1 text-xs text-neutral-500">
            <InlineMarkdown
              body={`Haive installs the fixed build ${metadata.artifactVersion}, checked against its recorded checksum. It cannot be pinned to another version.`}
            />
          </div>
        ) : !metadata.versionPinnable ? (
          <p className="mt-1 text-xs text-neutral-500">
            This provider uses an installer script and cannot be pinned to a specific version. The
            sandbox image installs whichever version the installer ships the first time the provider
            runs.
          </p>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <select
                id="cliVersion"
                className="h-10 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100"
                value={state.cliVersion}
                onChange={(e) => update('cliVersion', e.target.value)}
                disabled={!versionCache?.versions.length}
              >
                {!versionCache?.versions.length && (
                  <option value="">Click Refresh to load versions</option>
                )}
                {versionCache?.versions.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                variant="ghost"
                onClick={handleRefreshVersions}
                disabled={refreshingVersions}
                title="Refresh version list from registry"
              >
                {refreshingVersions
                  ? refreshPhase === 'running'
                    ? 'Refreshing...'
                    : 'Queued...'
                  : 'Refresh'}
              </Button>
            </div>
            {cliUpgradeAvailable && newestCliVersion && (
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded border border-amber-900 bg-amber-950/30 px-2 py-1 text-xs">
                <span className="text-amber-300">
                  Newer version available: installed {installedCliVersion} → {newestCliVersion}
                </span>
                {state.cliVersion !== newestCliVersion && (
                  <button
                    type="button"
                    className="font-semibold text-amber-200 underline underline-offset-2 hover:text-amber-100"
                    onClick={() => update('cliVersion', newestCliVersion)}
                  >
                    Use latest
                  </button>
                )}
                <span className="text-neutral-500">Save to apply &amp; rebuild.</span>
              </div>
            )}
            <p className="mt-1 text-xs text-neutral-500">
              The sandbox image for this CLI and version is built on first use and cached, then
              reused across all providers that pin the same version. Auto-update is always disabled
              inside the image so your pin cannot drift.
            </p>
            {versionCache?.fetchedAt && (
              <p className="mt-1 text-xs text-neutral-400">
                Version list refreshed {new Date(versionCache.fetchedAt).toLocaleString()} (max
                every 12h automatically).
              </p>
            )}
            {versionCache?.fetchError && (
              <p className="mt-1 text-xs text-red-400">
                Last refresh failed: {versionCache.fetchError}
              </p>
            )}
            {canReadRefresh ? (
              <LatestRefresh
                endpoint={`/cli-providers/catalog/${metadata.name}/refresh-result`}
                active={refreshingVersions}
                result={refreshResult}
              />
            ) : (
              // The role read can fail; this manual run's own result reaches only an admin anyway.
              <RefreshFailures result={refreshResult} />
            )}
          </>
        )}
      </div>

      {metadata.supportsModelSelection && (
        <div>
          <Label htmlFor="model">Model</Label>
          {metadata.name === 'openrouter' ? (
            <OpenRouterModelPicker
              value={state.model}
              onChange={(model) => update('model', model)}
              onSelectedMetaChange={setOpenRouterModel}
            />
          ) : (
            <Input
              id="model"
              value={state.model}
              onChange={(e) => update('model', e.target.value)}
              placeholder={metadata.defaultModel ?? 'qwen3-coder:480b-cloud'}
            />
          )}
          {metadata.name === 'openrouter' ? null : metadata.name === 'ollama' ? (
            <p className="mt-1 text-xs text-neutral-500">
              The Ollama model this provider runs (required). Use a local/pulled name (
              <code className="font-mono">qwen3-coder:30b</code>), a cloud model (
              <code className="font-mono">qwen3-coder:480b-cloud</code>), or a custom model (
              <code className="font-mono">mannix/gemma4-98e:CD-Q6_K</code>).
            </p>
          ) : (
            <p className="mt-1 text-xs text-neutral-500">
              The model this CLI runs. Leave empty to use whatever the CLI&apos;s own config
              selects.
            </p>
          )}
          {ollamaInStackUrl && state.model.trim() && (
            <OllamaModelDownload model={state.model.trim()} ollamaUrl={ollamaInStackUrl} />
          )}
          {mode === 'edit' && modelProvision.status !== 'idle' && (
            <p
              className={`mt-1.5 text-xs ${
                modelProvision.status === 'failed'
                  ? 'text-red-400'
                  : modelProvision.status === 'ready'
                    ? 'text-green-400'
                    : 'text-amber-400'
              }`}
            >
              {modelProvision.status === 'provisioning' &&
                'Provisioning model on the local daemon (pull/build)…'}
              {modelProvision.status === 'ready' && 'Model is ready on the local daemon.'}
              {modelProvision.status === 'failed' &&
                `Model provisioning failed: ${modelProvision.error ?? 'unknown error'}`}
            </p>
          )}
        </div>
      )}

      {/* Outside the model-selection block on purpose: a CLI with no model field
          (claude-code, codex, …) still learns limits, keyed under the empty model.
          Shown only while the learn matches the SAVED model — the exact condition under
          which the worker applies it. Saving a different model retires the learn on its
          own, with no clearing step. */}
      {mode === 'edit' && modelLimits && modelLimits.model === (provider?.model ?? '') && (
        <div className="rounded-md border border-neutral-800 bg-neutral-950 p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="text-xs text-neutral-400">
              <p className="font-medium text-neutral-300">Learned model limits</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {modelLimits.vision === false && (
                  <li>
                    Cannot read images — screenshots are disabled and agents are told to verify with
                    text-based browser tools.
                  </li>
                )}
                {modelLimits.maxOutputTokens !== undefined && (
                  <li>
                    Output-token ceiling raised to{' '}
                    <code className="font-mono">{modelLimits.maxOutputTokens}</code>.
                  </li>
                )}
                {modelLimits.maxOutputTokensExhausted && (
                  <li>Ceiling will not be raised further for this model.</li>
                )}
              </ul>
              <p className="mt-1.5 text-neutral-500">
                Recorded automatically from failed runs on{' '}
                <code className="font-mono">{modelLimits.model || '(no model)'}</code>. Clear this
                if the model itself has changed behind the same name.
              </p>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleClearModelLimits}
              disabled={clearingLimits}
            >
              {clearingLimits ? 'Clearing…' : 'Clear'}
            </Button>
          </div>
        </div>
      )}

      {metadata.name === 'ollama' && (
        <div>
          <Label htmlFor="modelfile">Custom Modelfile (optional)</Label>
          <textarea
            id="modelfile"
            rows={6}
            className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
            value={state.modelfile}
            onChange={(e) => update('modelfile', e.target.value)}
            placeholder={'FROM qwen3-coder:30b\nPARAMETER num_ctx 262144\nTEMPLATE """..."""'}
          />
          <p className="mt-1 text-xs text-neutral-500">
            Build the model above on top of a base model with a custom template, context length,
            system prompt, or parameters. Built on the in-stack daemon via{' '}
            <code className="font-mono">ollama create</code> (parsed to{' '}
            <code className="font-mono">/api/create</code>). Leave empty to pull the model name
            as-is. The model is (re)built on worker boot.
          </p>
        </div>
      )}

      {metadata.name === 'ollama' && (
        <div className="flex items-start gap-2">
          <input
            id="disableThinking"
            type="checkbox"
            className="mt-1 h-4 w-4 rounded border-neutral-700 bg-neutral-900 text-indigo-500 focus:ring-indigo-500"
            checked={state.disableThinking}
            onChange={(e) => update('disableThinking', e.target.checked)}
          />
          <div className="flex flex-col">
            <Label htmlFor="disableThinking">Disable model thinking</Label>
            <p className="text-xs text-neutral-500">
              For Ollama Cloud reasoning models that hide their answer in the thinking channel and
              return an empty visible response (e.g.{' '}
              <code className="font-mono">deepseek-v4-pro:cloud</code>). Routes this provider&apos;s
              requests through a proxy that disables thinking, so the model replies with visible
              text. Currently wired for cloud models only — a provider on a local model keeps
              thinking on regardless. Lowering Reasoning effort below is often enough to fix an
              empty response without turning thinking off.
            </p>
          </div>
        </div>
      )}

      {compactLever && (
        <div>
          <Label
            htmlFor={
              compactLever.kind === 'env-percent' ? 'autoCompactPercent' : 'autoCompactWindow'
            }
          >
            {compactLever.kind === 'env-percent'
              ? 'Auto-compact threshold (%)'
              : 'Auto-compact window (tokens)'}
          </Label>
          <Input
            id={compactLever.kind === 'env-percent' ? 'autoCompactPercent' : 'autoCompactWindow'}
            type="number"
            min={compactLever.kind === 'env-percent' ? 1 : 100000}
            max={compactLever.kind === 'env-percent' ? 100 : 10000000}
            step={1}
            placeholder="CLI default"
            value={compactText}
            onChange={(e) =>
              update(
                compactLever.kind === 'env-percent' ? 'autoCompactPercent' : 'autoCompactWindow',
                e.target.value,
              )
            }
          />
          <div className="mt-1 text-xs text-neutral-400">
            <InlineMarkdown
              body={
                compactLever.kind === 'env-percent'
                  ? 'Verified with grok 1.0.94; empty = CLI default. Sets the percentage of the model context window at which Grok compacts, including manual terminal runs.'
                  : isAntigravity
                    ? `Empty keeps the CLI default. Haive limits Antigravity’s auto-compact window to the model’s context window. If the window is unknown, Haive uses an estimate of ${resolveContextWindow('antigravity', null).toLocaleString()} tokens.`
                    : compactLever.kind === 'env'
                      ? 'Empty keeps the CLI default. Claude Code uses 400,000 tokens unless the model has its own default, and caps a configured window at the window it assumes for the model. It does not know the real window of a non-Anthropic model, so for one set this below that model’s window, or the provider may reject a long run before it compacts. This also applies to manual terminal runs: `/autocompact` reports that the environment variable takes precedence.'
                      : 'Empty keeps the CLI default. This sets Codex’s auto-compaction threshold for orchestrated runs; it does not increase the model’s context window.'
              }
            />
            {compactLever.kind !== 'env-percent' && (
              <InlineMarkdown body="A larger window can cost more per call after crossing a price tier and use up subscription limits faster." />
            )}
          </div>
          {compactLever.kind !== 'env-percent' &&
            compactValue != null &&
            knownCompactWindow != null &&
            compactWarningThreshold != null &&
            compactValue > compactWarningThreshold && (
              <div className="mt-1 text-xs text-amber-400">
                <InlineMarkdown
                  body={`This is above ${compactLever.kind === 'config-arg' ? '90% of ' : ''}the provider’s known model window (${knownCompactWindow.toLocaleString()} tokens). ${isAntigravity ? 'Haive caps the value at that window.' : compactLever.kind === 'env' ? 'Claude Code may not know this model’s real window, and then will not compact before it, so the provider may reject a long run.' : 'Codex caps it at 90% of the model’s window.'}`}
                />
              </div>
            )}
          {compactValue != null && compactConflict && (
            <div className="mt-1 text-xs text-amber-400">
              <InlineMarkdown
                body={`The raw override in ${compactLever.kind === 'config-arg' ? 'CLI arguments' : 'environment variables'} wins; this field is ignored.`}
              />
            </div>
          )}
          {compactLever.kind === 'env-percent' &&
            (compactValue != null || compactConflict) &&
            state.cliVersion &&
            isBelowGrokAutoCompactVerified(state.cliVersion) && (
              <div className="mt-1 text-xs text-amber-400">
                <InlineMarkdown
                  body={`This grok version (${state.cliVersion}) is older than ${GROK_AUTO_COMPACT_VERIFIED_VERSION}, the one the threshold was verified with. It may ignore the setting, and the context badge would still assume it.`}
                />
              </div>
            )}
        </div>
      )}

      {metadata.effortScale && (
        <div>
          <Label>Reasoning effort</Label>
          <div className="mt-2 flex flex-col gap-2">
            {metadata.effortScale.values.map((level) => (
              <label key={level} className="flex items-start gap-2 text-sm text-neutral-200">
                <input
                  type="radio"
                  name="effortLevel"
                  className="mt-1"
                  value={level}
                  checked={state.effortLevel === level}
                  onChange={() => update('effortLevel', level)}
                />
                <div>
                  <div className="font-medium">{level}</div>
                </div>
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-neutral-500">
            Forwarded to the CLI through its native reasoning/effort knob (env var for Claude-family
            CLIs; for Codex, <code className="font-mono">--effort</code> from 0.180.0 and{' '}
            <code className="font-mono">-c model_reasoning_effort</code> before it). Lower levels
            are faster and cheaper but reduce reasoning depth. Default is{' '}
            <code className="font-mono">{metadata.effortScale.max}</code>; tasks that produce
            long-lived configuration (onboarding) warn before starting if this provider is set below
            that default.
          </p>
          {metadata.name === 'ollama' && (
            <p className="mt-1 text-xs text-neutral-500">
              Ollama Cloud models honor all four levels. Most local models treat the setting as
              on/off only — their built-in renderers read whether thinking is enabled, not how hard
              to think — so expect no difference between levels there. The exception to
              &ldquo;higher is stronger&rdquo; is <code className="font-mono">max</code>: some
              models (gpt-oss) do not recognise it and reason less than at{' '}
              <code className="font-mono">high</code>, which is why the default is{' '}
              <code className="font-mono">high</code>.
            </p>
          )}
          {metadata.name === 'ollama' && ollamaSupportsThinking === false && (
            <p className="mt-1 text-xs text-amber-500">
              No <code className="font-mono">thinking</code> capability reported for{' '}
              <code className="font-mono">{ollamaProbeModel}</code>, so this setting will have no
              effect on it. It is harmless — Ollama drops the level for such models rather than
              failing the run — but pick a reasoning-capable model if you want the knob to do
              something.
            </p>
          )}
          {metadata.name === 'openrouter' && openRouterModel?.supportsReasoning === false && (
            <p className="mt-1 text-xs text-amber-500">
              <code className="font-mono">{openRouterModel.id}</code> does not advertise a reasoning
              parameter, so this setting will have no effect on it. It is harmless — OpenRouter
              accepts every level and normalizes it away for such models — but pick a
              reasoning-capable model if you want the knob to do something.
            </p>
          )}
        </div>
      )}

      <div>
        <Label htmlFor="sandboxDockerfileExtra">Custom Dockerfile lines (sandbox image)</Label>
        <textarea
          id="sandboxDockerfileExtra"
          rows={6}
          className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
          value={state.sandboxDockerfileExtra}
          onChange={(e) => update('sandboxDockerfileExtra', e.target.value)}
          placeholder="# Appended after the CLI install lines on top of haive-cli-sandbox:latest&#10;RUN apk add --no-cache jq&#10;RUN npm install -g some-tool"
        />
        <p className="mt-1 text-xs text-neutral-500">
          Leave empty to reuse the shared cached image for this CLI and version. If you add lines
          here, the image is tagged{' '}
          <code className="font-mono">haive-cli-sandbox:provider-&lt;id&gt;</code> and rebuilt on
          demand for this provider only (no cross-user sharing).
        </p>

        {mode === 'edit' && provider?.id && (
          <div className="mt-3 rounded-md border border-neutral-800 bg-neutral-950/60 p-3 text-xs">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="text-neutral-400">Image build status:</span>
                <span
                  className={
                    buildState.status === 'ready'
                      ? 'font-semibold text-emerald-400'
                      : buildState.status === 'building'
                        ? 'font-semibold text-amber-400'
                        : buildState.status === 'failed'
                          ? 'font-semibold text-red-400'
                          : 'font-semibold text-neutral-400'
                  }
                >
                  {buildState.status}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                onClick={handleRebuildImage}
                disabled={
                  submitting ||
                  buildRequesting ||
                  readingSecrets ||
                  buildState.status === 'building'
                }
              >
                {buildState.status === 'building'
                  ? 'Building...'
                  : buildRequesting
                    ? 'Starting...'
                    : 'Rebuild image'}
              </Button>
            </div>
            {buildState.imageTag && (
              <p className="mt-1 text-neutral-500">
                Tag: <code className="font-mono text-neutral-300">{buildState.imageTag}</code>
              </p>
            )}
            {buildState.builtAt && (
              <p className="mt-1 text-neutral-500">
                Built at: {new Date(buildState.builtAt).toLocaleString()}
              </p>
            )}
            {buildState.status === 'failed' && buildState.error && (
              <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-red-950/40 p-2 font-mono text-[11px] text-red-300">
                {buildState.error}
              </pre>
            )}
          </div>
        )}
      </div>

      <div>
        <Label htmlFor="secrets" className="text-amber-400">
          Secrets
        </Label>
        {metadata.name === 'ollama' && (
          <p className="mb-1 mt-1 text-xs text-neutral-400">
            <span className="text-white">Ollama Cloud</span> (
            <code className="font-mono">:cloud</code> models): create a key at{' '}
            <a
              href="https://ollama.com/settings/keys"
              target="_blank"
              rel="noreferrer"
              className="text-indigo-400 underline underline-offset-2 hover:text-indigo-300"
            >
              ollama.com/settings/keys
            </a>{' '}
            and paste it below as <code className="font-mono">ANTHROPIC_AUTH_TOKEN=…</code> (or{' '}
            <code className="font-mono">OLLAMA_API_KEY=…</code>). Local models need no key.
          </p>
        )}
        {mode === 'edit' && existingSecrets.length > 0 && (
          <p className="mb-1 text-xs font-semibold text-yellow-400">
            {existingSecrets.length} secret{existingSecrets.length === 1 ? '' : 's'} configured.
            Values are hidden — leave the value empty to keep unchanged, type a value to replace,
            delete the line to remove.
          </p>
        )}
        {secretsError && (
          <div className="mb-2 flex flex-col items-start gap-2">
            <FormError message={`The stored secrets could not be read: ${secretsError}`} />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setSecretsRetry((n) => n + 1)}
              disabled={submitting || buildRequesting}
            >
              Retry
            </Button>
          </div>
        )}
        <textarea
          id="secrets"
          rows={5}
          className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100 read-only:opacity-60"
          value={state.secretsText}
          readOnly={!secretsLoaded}
          aria-busy={readingSecrets}
          onChange={(e) => update('secretsText', e.target.value)}
          placeholder={metadata.apiKeyEnvName ? `${metadata.apiKeyEnvName}=sk-...` : 'KEY=VALUE'}
        />
        {movesStoredKey && (
          <InlineMarkdown
            className="text-xs text-amber-300"
            body="This change sends the stored key to a new address: enter it again or clear it (remove its line)."
          />
        )}
        {movesStoredLogin && (
          <InlineMarkdown
            className="text-xs text-amber-300"
            body="The stored login is not sent to a new address: log in again after saving."
          />
        )}
        {(movesSharedToken || missingSharedToken) && (
          <InlineMarkdown
            className="text-xs text-amber-300"
            body={
              missingSharedToken
                ? 'The shared login token does not cover this address. Paste a token here or use Log in on this row if available.'
                : 'The Claude login token is shared: a token typed here changes it on every Claude provider that shares this login and connects to the same address. Removing its line clears it only on this one.'
            }
          />
        )}
        <p className="mt-1 text-xs text-neutral-500">
          One KEY=VALUE per line. Envelope-encrypted (AES-256-GCM) at rest and injected as
          environment variables into the sandbox at run time.
        </p>
      </div>

      <div>
        <Label htmlFor="envVars">Environment variables</Label>
        <p className="mb-1 mt-1 text-xs font-bold text-red-500">
          Don&apos;t put secrets (API keys, tokens, passwords) here — any variable whose name
          contains KEY / TOKEN / SECRET / PASSWORD is automatically moved to the encrypted Secrets
          field above when you save.
        </p>
        <textarea
          id="envVars"
          rows={5}
          className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
          value={state.envVarsText}
          onChange={(e) => update('envVarsText', e.target.value)}
          placeholder="KEY=VALUE"
        />
        <p className="mt-1 text-xs text-neutral-500">
          One KEY=VALUE per line, stored as plaintext metadata.
        </p>
      </div>

      <div>
        <Label htmlFor="cliArgs">Extra CLI arguments</Label>
        <textarea
          id="cliArgs"
          rows={3}
          className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
          value={state.cliArgsText}
          onChange={(e) => update('cliArgsText', e.target.value)}
          placeholder="--verbose"
        />
        <p className="mt-1 text-xs text-neutral-500">
          One argument per line. A line that looks like{' '}
          <code className="font-mono text-neutral-300">--flag value</code> is split at the first
          whitespace into two argv elements; the value is taken verbatim from there to the end of
          the line, so embedded quotes, punctuation, and any other characters survive unchanged.
          Everything else is treated as a single argument. A single pair of outer matching quotes
          around the value (or around a whole standalone line) is stripped, so{' '}
          <code className="font-mono text-neutral-300">
            --mcp-config &quot;.claude/mcp.json&quot;
          </code>{' '}
          becomes <code className="font-mono text-neutral-300">--mcp-config</code> +{' '}
          <code className="font-mono text-neutral-300">.claude/mcp.json</code>. For long prose
          values, wrap the whole value in a single pair of quotes; no shell escape rules apply
          inside.
        </p>
      </div>

      <div>
        <Label htmlFor="rulesContent">Agent rules</Label>
        <textarea
          id="rulesContent"
          rows={10}
          className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
          value={state.rulesContent}
          onChange={(e) => update('rulesContent', e.target.value)}
          placeholder="- Behavioural rule one..."
        />
        <p className="mt-1 text-xs text-neutral-500">
          {state.rulesContent.trim() === '' || state.rulesContent === DEFAULT_AGENT_RULES
            ? 'This CLI inherits the Haive default rules and follows their updates; any other text here makes it a custom override.'
            : 'Custom rules: they replace the Haive default for this CLI and no longer follow its updates. Clear the field to inherit the default again.'}
        </p>
        <p className="mt-1 text-xs text-neutral-500">
          These rules go to this CLI&apos;s agents on every Haive dispatch. The rules block in a
          repository&apos;s <code className="font-mono text-neutral-300">AGENTS.md</code> is set per
          repository, on its Tooling page.
        </p>
      </div>

      <div>
        <Label>Network access</Label>
        <div className="mt-2 flex flex-col gap-2">
          <label className="flex items-start gap-2 text-sm text-neutral-200">
            <input
              type="radio"
              name="networkMode"
              className="mt-1"
              checked={state.networkMode === 'full'}
              onChange={() => update('networkMode', 'full')}
            />
            <div>
              <div className="font-medium">Full internet</div>
              <div className="text-xs text-neutral-500">
                Sandbox can reach any domain or IP.{state.name !== 'muse-code' ? ' Default.' : ''}
              </div>
            </div>
          </label>
          <label className="flex items-start gap-2 text-sm text-neutral-200">
            <input
              type="radio"
              name="networkMode"
              className="mt-1"
              checked={state.networkMode === 'none'}
              onChange={() => update('networkMode', 'none')}
            />
            <div>
              <div className="font-medium">No network</div>
              <div className="text-xs text-neutral-500">
                No general internet egress. Only the CLI&apos;s own model/auth domains (set below)
                are reachable, through a proxy, so the agent can still reach its LLM — nothing else
                is.
              </div>
            </div>
          </label>
          <label className="flex items-start gap-2 text-sm text-neutral-200">
            <input
              type="radio"
              name="networkMode"
              className="mt-1"
              checked={state.networkMode === 'allowlist'}
              onChange={() => update('networkMode', 'allowlist')}
            />
            <div>
              <div className="font-medium">Allowlist (domains / IPs)</div>
              <div className="text-xs text-neutral-500">
                Only the listed destinations are reachable. Enforced by a per-task squid forward
                proxy on an isolated docker network; the sandbox only sees squid. Traffic that does
                not respect <code className="font-mono">HTTP_PROXY</code> will fail (no route).
              </div>
            </div>
          </label>
        </div>

        {state.networkMode === 'allowlist' && networkIssues.length > 0 && (
          <div className="mt-3">
            <FormError message={networkIssues.map((i) => `${i.path} — ${i.message}`).join('; ')} />
          </div>
        )}

        {state.networkMode === 'allowlist' && (
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div>
              <Label htmlFor="networkDomains">Allowed domains</Label>
              <textarea
                id="networkDomains"
                rows={4}
                className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
                value={state.networkDomainsText}
                onChange={(e) => update('networkDomainsText', e.target.value)}
                placeholder="api.anthropic.com&#10;*.npmjs.org&#10;example.*"
              />
              <p className="mt-1 text-xs text-neutral-500">
                One hostname per line. Wildcards: <code className="font-mono">*.example.com</code>{' '}
                matches all subdomains, <code className="font-mono">example.*</code> matches any
                single-label TLD. A name that resolves to a private or internal address (for example{' '}
                <code className="font-mono">host.docker.internal</code>) is blocked: list its IP
                under Allowed IPs instead.
              </p>
            </div>
            <div>
              <Label htmlFor="networkIps">Allowed IPs / CIDRs</Label>
              <textarea
                id="networkIps"
                rows={4}
                className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
                value={state.networkIpsText}
                onChange={(e) => update('networkIpsText', e.target.value)}
                placeholder="10.0.0.0/8&#10;192.168.1.42"
              />
              <p className="mt-1 text-xs text-neutral-500">One IP or CIDR per line.</p>
            </div>
          </div>
        )}

        {(state.networkMode === 'none' || state.networkMode === 'allowlist') && (
          <div className="mt-3 border-t border-neutral-800 pt-3">
            <Label htmlFor="egressDomains">CLI model / auth domains</Label>
            {(CLI_DEFAULT_EGRESS_DOMAINS[state.name] ?? []).length > 0 && (
              <p className="mt-1 text-xs text-neutral-500">
                Always allowed for {state.name} (built in):{' '}
                <code className="font-mono text-neutral-300">
                  {(CLI_DEFAULT_EGRESS_DOMAINS[state.name] ?? []).join(', ')}
                </code>
              </p>
            )}
            <textarea
              id="egressDomains"
              rows={3}
              className="mt-2 block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
              value={state.egressDomainsText}
              onChange={(e) => update('egressDomainsText', e.target.value)}
              placeholder="custom-model-host.example.com"
            />
            <p className="mt-1 text-xs text-neutral-500">
              Extra hosts the CLI needs for its own model/auth servers (e.g. a custom base URL), on
              top of the built-in defaults. Routed through the proxy so the agent&apos;s LLM works
              under No network / Allowlist. One hostname per line; same wildcard rules as above. A
              host on a private or internal address is reached only when typed as its IPv4 address.
            </p>
          </div>
        )}
      </div>

      <div className="flex items-center gap-2">
        <input
          id="enabled"
          type="checkbox"
          className="h-4 w-4 rounded border-neutral-700 bg-neutral-900 text-indigo-500 focus:ring-indigo-500"
          checked={state.enabled}
          onChange={(e) => update('enabled', e.target.checked)}
        />
        <Label htmlFor="enabled">Enabled</Label>
      </div>

      <div className="flex items-start gap-2">
        <input
          id="isolateAuth"
          type="checkbox"
          className="mt-1 h-4 w-4 rounded border-neutral-700 bg-neutral-900 text-indigo-500 focus:ring-indigo-500"
          checked={state.isolateAuth}
          onChange={(e) => update('isolateAuth', e.target.checked)}
        />
        <div className="flex flex-col">
          <Label htmlFor="isolateAuth">Isolate auth from other {state.name} providers</Label>
          <InlineMarkdown
            className="text-xs text-neutral-500"
            body={`Your ${state.name} providers share a login by default within the same auth mode.${CLI_LOGIN_PROVIDERS.includes(state.name) ? ' Each provider can use it only at an address it covers.' : ''} API-key and subscription logins stay separate. Enable isolation to use a different account for this provider. You may need to sign in again after changing this setting.`}
          />
        </div>
      </div>

      {savedUnread && (
        <p role="status" className="text-sm text-emerald-400">
          Saved.
          {formDirty ? ' Later edits are not saved yet.' : ''}
          {secretsError ? ' The stored secrets could not be read back: Retry under Secrets.' : ''}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={submitting || buildRequesting || createBlocked || readingSecrets}
        >
          {submitting ? 'Saving...' : mode === 'create' ? 'Create' : 'Save'}
        </Button>
        <Button type="button" variant="ghost" onClick={() => router.back()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
