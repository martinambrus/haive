'use client';

import { MarkdownView } from '@/components/markdown/markdown-view';
import { LinkButton } from '@/components/ui';
import { AdminMailCard } from '@/components/admin-mail-card';
import {
  GATE_SIGNAL_MODES,
  GATE_SIGNAL_NAMES,
  GATE_SIGNALS,
  type GateSignal,
  type GateSignalMode,
} from '@haive/shared/constants';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { usePageTitle } from '@/lib/use-page-title';
import { formatBytes } from '@/lib/format-bytes';
import {
  api,
  getCustomToolsSwitch,
  setCustomToolsSwitch,
  type AdminHealthResponse,
} from '@/lib/api-client';
import { TabNav } from '@/components/tabs';
import { ModuleTaskTitle } from '@/components/module-tasks-open-dialog';
import {
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  FormError,
} from '@/components/ui';

/** What the sweepable CLI text columns currently occupy. Shown beside the retention
 *  windows because both default to "keep forever" — the size is the half of that decision
 *  the settings could not previously answer. The mining agents' own prompts share the
 *  prompt window. */
type CliRetentionUsage = {
  invocations: number;
  withStreamLog: number;
  withPrompt: number;
  streamLogBytes: number;
  promptBytes: number;
  withDispatchPrompt: number;
  dispatchPromptBytes: number;
};

type CrossTaskClaimsSettings = {
  enabled: boolean;
  parkEnabled: boolean;
  holderIdleMinutes: number;
};

/** Runtime governor settings. Every number is 0 = auto-derive from this host. */
type RuntimeLimitsSettings = {
  enabled: boolean;
  memoryMb: number;
  cpus: number;
  maxConcurrent: number;
  idleReapMinutes: number;
  ddevWeightMb: number;
  appWeightMb: number;
  agentWeightMb: number;
  browserWeightMb: number;
  agentFloor: number;
  agentPoolMeasuredEnabled: boolean;
  agentPoolSafetyMb: number;
  agentReserveEnabled: boolean;
  agentReserveMaxHoldMinutes: number;
  agentPreemptionEnabled: boolean;
  agentPreemptionMinRunMinutes: number;
  runtimePreemptionEnabled: boolean;
  runtimePreemptionMaxWaitMinutes: number;
};

/** What those settings actually produce on this host, resolved server-side so the card can
 *  state the capacity instead of making the operator divide budget by weight. */
type RagEmbeddingSettings = {
  embedTimeoutMs: number;
  queryTimeoutMs: number;
  warmupTimeoutMs: number;
  batchSize: number;
  strictEnabled: boolean;
};

type RuntimeCapacity = {
  budgetMb: number;
  ddevWeightMb: number;
  appWeightMb: number;
  agentWeightMb: number;
  browserWeightMb: number;
  concurrentDdev: number;
  concurrentDdevWithBrowser: number;
  concurrentApp: number;
  agentsIdle: number;
  agentSafetyMb: number;
  /** Null when the measured path is off or the host's free memory cannot be read. */
  agentsMeasured: number | null;
};

type RuntimeLimitsResponse = RuntimeLimitsSettings & { capacity: RuntimeCapacity };

/** The runtime-limits card's inputs, as raw text (so a half-typed value isn't clamped). The
 *  booleans are excluded: a checkbox saves on the spot, there is nothing to half-type. */
type RuntimeLimitsForm = {
  [
    K in keyof Omit<
      RuntimeLimitsSettings,
      | 'enabled'
      | 'agentPoolMeasuredEnabled'
      | 'agentReserveEnabled'
      | 'agentPreemptionEnabled'
      | 'runtimePreemptionEnabled'
    >
  ]: string;
};

/** Settings -> text inputs. One place, so a new knob can't be loaded but not saved. */
function runtimeLimitsFormOf(s: RuntimeLimitsSettings): RuntimeLimitsForm {
  return {
    memoryMb: String(s.memoryMb),
    cpus: String(s.cpus),
    maxConcurrent: String(s.maxConcurrent),
    idleReapMinutes: String(s.idleReapMinutes),
    ddevWeightMb: String(s.ddevWeightMb),
    appWeightMb: String(s.appWeightMb),
    agentWeightMb: String(s.agentWeightMb),
    browserWeightMb: String(s.browserWeightMb),
    agentFloor: String(s.agentFloor),
    agentPoolSafetyMb: String(s.agentPoolSafetyMb),
    agentReserveMaxHoldMinutes: String(s.agentReserveMaxHoldMinutes),
    agentPreemptionMinRunMinutes: String(s.agentPreemptionMinRunMinutes),
    runtimePreemptionMaxWaitMinutes: String(s.runtimePreemptionMaxWaitMinutes),
  };
}

/** Mirrors REGISTRATION_MODES in @haive/shared. Declared locally because web must not import the
 *  shared barrel — the same reason the stats page re-declares its own row shapes. */
type RegistrationMode = 'open' | 'invite' | 'closed';

/** One recorded `unsupported` codex app-server verdict, as GET /admin/config/codex-app-server lists
 *  it. `source` says whether the pre-run check or a run that fell back recorded it. */
type CodexAppServerFailure = {
  taskId: string;
  taskTitle: string;
  ownerId: string;
  providerId: string;
  providerLabel: string | null;
  stage: string | null;
  detail: string | null;
  source: string | null;
  binaryVersion: string | null;
  providerCliVersion: string | null;
  at: string;
};

/** The settings are one page of ~30 independent switches, so they are grouped rather than
 *  stacked. The global pause switch is deliberately outside this: it renders above the bar on
 *  every tab. */
const SETTINGS_TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'capacity', label: 'Capacity' },
  { key: 'execution', label: 'CLI execution' },
  { key: 'cost', label: 'Cost' },
  { key: 'workflow', label: 'Workflow' },
  { key: 'environments', label: 'Environments' },
  { key: 'data', label: 'Data & access' },
];

type SettingRead = { tab: string; title: string; run: () => Promise<() => void> };
type LoadFailure = { tab: string; title: string; status?: number; message: string };

function settingRead<T>(
  tab: string,
  title: string,
  path: string,
  apply: (data: T) => void,
): SettingRead {
  return { tab, title, run: () => api.get<T>(path).then((data) => () => apply(data)) };
}

function isSettingsTab(v: string | null): boolean {
  return !!v && SETTINGS_TABS.some((t) => t.key === v);
}

export default function AdminPage() {
  return (
    // useSearchParams needs a Suspense boundary to keep the route from opting the whole page
    // out of static rendering.
    <Suspense fallback={<div className="text-sm text-neutral-500">Loading...</div>}>
      <AdminPageInner />
    </Suspense>
  );
}

function AdminPageInner() {
  usePageTitle('Admin console');
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab = isSettingsTab(searchParams.get('tab')) ? searchParams.get('tab')! : 'overview';

  function setParam(key: string, value: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (value) params.set(key, value);
    else params.delete(key);
    const qs = params.toString();
    router.replace(qs ? `/admin?${qs}` : '/admin', { scroll: false });
  }

  const [health, setHealth] = useState<AdminHealthResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [maxParallel, setMaxParallel] = useState<number | null>(null);
  const [maxParallelInput, setMaxParallelInput] = useState('');
  const [savingConcurrency, setSavingConcurrency] = useState(false);
  const [steeringEnabled, setSteeringEnabled] = useState<boolean | null>(null);
  const [savingSteering, setSavingSteering] = useState(false);
  const [museCodeEnabled, setMuseCodeEnabled] = useState<boolean | null>(null);
  const [museCodeUserIds, setMuseCodeUserIds] = useState<string | null>(null);
  const [savingMuseCode, setSavingMuseCode] = useState(false);

  const [codexAppServerEnabled, setCodexAppServerEnabled] = useState<boolean | null>(null);
  const [codexAppServerFailures, setCodexAppServerFailures] = useState<CodexAppServerFailure[]>([]);
  const [codexAppServerViewerId, setCodexAppServerViewerId] = useState<string | null>(null);
  const [savingCodexAppServer, setSavingCodexAppServer] = useState(false);
  const [agentIsolationEnabled, setAgentIsolationEnabled] = useState<boolean | null>(null);
  const [savingAgentIsolation, setSavingAgentIsolation] = useState(false);
  const [agentRulesInjectionEnabled, setAgentRulesInjectionEnabled] = useState<boolean | null>(
    null,
  );
  const [savingAgentRulesInjection, setSavingAgentRulesInjection] = useState(false);
  const [houseRulesEnabled, setHouseRulesEnabled] = useState<boolean | null>(null);
  const [savingHouseRules, setSavingHouseRules] = useState(false);
  const [customToolsEnabled, setCustomToolsEnabled] = useState<boolean | null>(null);
  const [savingCustomTools, setSavingCustomTools] = useState(false);
  const [prWorkflowEnabled, setPrWorkflowEnabled] = useState<boolean | null>(null);
  const [savingPrWorkflow, setSavingPrWorkflow] = useState(false);
  const [taskOutcomesEnabled, setTaskOutcomesEnabled] = useState<boolean | null>(null);
  const [savingTaskOutcomes, setSavingTaskOutcomes] = useState(false);
  const [ragEmbedding, setRagEmbedding] = useState<RagEmbeddingSettings | null>(null);
  const [ragEmbedInputs, setRagEmbedInputs] = useState({
    embedTimeoutMs: '',
    queryTimeoutMs: '',
    warmupTimeoutMs: '',
    batchSize: '',
  });
  const [savingRagEmbedding, setSavingRagEmbedding] = useState(false);
  const [softTimeoutEnabled, setSoftTimeoutEnabled] = useState<boolean | null>(null);
  const [softTimeoutPercentInput, setSoftTimeoutPercentInput] = useState('');
  const [savingSoftTimeout, setSavingSoftTimeout] = useState(false);
  const [timeoutBaseInput, setTimeoutBaseInput] = useState('');
  const [timeoutLadderInput, setTimeoutLadderInput] = useState('');
  const [timeoutRungs, setTimeoutRungs] = useState<number[] | null>(null);
  const [savingTimeoutLadder, setSavingTimeoutLadder] = useState(false);
  const [usageWindowEnabled, setUsageWindowEnabled] = useState<boolean | null>(null);
  const [savingUsageWindow, setSavingUsageWindow] = useState(false);
  const [usageAlertEnabled, setUsageAlertEnabled] = useState<boolean | null>(null);
  const [usageAlertThresholdInput, setUsageAlertThresholdInput] = useState('');
  const [savingUsageAlert, setSavingUsageAlert] = useState(false);
  const [usageScopeOnly, setUsageScopeOnly] = useState<boolean | null>(null);
  const [savingUsageScopeOnly, setSavingUsageScopeOnly] = useState(false);
  const [ideEnabled, setIdeEnabled] = useState<boolean | null>(null);
  const [savingIde, setSavingIde] = useState(false);
  const [claimsEnabled, setClaimsEnabled] = useState<boolean | null>(null);
  const [savingClaims, setSavingClaims] = useState(false);
  const [claimParkEnabled, setClaimParkEnabled] = useState(false);
  const [holderIdleInput, setHolderIdleInput] = useState('');
  const [planCanvasEnabled, setPlanCanvasEnabled] = useState<boolean | null>(null);
  const [registrationMode, setRegistrationMode] = useState<RegistrationMode | null>(null);
  const [savingRegistrationMode, setSavingRegistrationMode] = useState(false);
  const [ollamaAllowlist, setOllamaAllowlist] = useState<string | null>(null);
  const [ollamaAllowlistInput, setOllamaAllowlistInput] = useState('');
  const [savingOllamaAllowlist, setSavingOllamaAllowlist] = useState(false);
  const [privateAllowlist, setPrivateAllowlist] = useState<string | null>(null);
  const [privateAllowlistInput, setPrivateAllowlistInput] = useState('');
  const [savingPrivateAllowlist, setSavingPrivateAllowlist] = useState(false);
  const [savingPlanCanvas, setSavingPlanCanvas] = useState(false);
  const [taskTypes, setTaskTypes] = useState<{
    customEnabled: boolean;
    moduleEnabled: boolean;
  } | null>(null);
  const [savingTaskTypes, setSavingTaskTypes] = useState(false);
  const [debugModeEnabled, setDebugModeEnabled] = useState<boolean | null>(null);
  const [savingDebugMode, setSavingDebugMode] = useState(false);
  const [browserAccessEnabled, setBrowserAccessEnabled] = useState<boolean | null>(null);
  const [savingBrowserAccess, setSavingBrowserAccess] = useState(false);
  const [dbAccessEnabled, setDbAccessEnabled] = useState<boolean | null>(null);
  const [savingDbAccess, setSavingDbAccess] = useState(false);
  const [ddevRegistryCacheEnabled, setDdevRegistryCacheEnabled] = useState<boolean | null>(null);
  const [savingDdevRegistryCache, setSavingDdevRegistryCache] = useState(false);
  const [allowanceWatchMode, setAllowanceWatchModeState] = useState<string | null>(null);
  const [savingAllowanceWatch, setSavingAllowanceWatch] = useState(false);
  const [ddevControlEnabled, setDdevControlEnabled] = useState<boolean | null>(null);
  const [savingDdevControl, setSavingDdevControl] = useState(false);
  const [fairEnabled, setFairEnabled] = useState<boolean | null>(null);
  const [savingFair, setSavingFair] = useState(false);
  const [claudeSettingsProtected, setClaudeSettingsProtected] = useState<boolean | null>(null);
  const [savingClaudeSettings, setSavingClaudeSettings] = useState(false);
  const [geminiSettingsProtected, setGeminiSettingsProtected] = useState<boolean | null>(null);
  const [savingGeminiSettings, setSavingGeminiSettings] = useState(false);
  const [grokSettingsProtected, setGrokSettingsProtected] = useState<boolean | null>(null);
  const [savingGrokSettings, setSavingGrokSettings] = useState(false);
  const [modelIdentityStrict, setModelIdentityStrict] = useState<boolean | null>(null);
  const [savingModelIdentityStrict, setSavingModelIdentityStrict] = useState(false);
  const [promptCaching1hEnabled, setPromptCaching1hEnabled] = useState<boolean | null>(null);
  const [pricing, setPricing] = useState<{
    autoUpdateEnabled: boolean;
    displayCurrency: string;
    currencies: readonly string[];
  } | null>(null);
  const [savingPricing, setSavingPricing] = useState(false);
  const [savingPromptCaching1h, setSavingPromptCaching1h] = useState(false);
  const [tersenessLevel, setTersenessLevel] = useState<string | null>(null);
  const [savingTerseness, setSavingTerseness] = useState(false);
  const [specViewMode, setSpecViewMode] = useState<string | null>(null);
  const [savingSpecView, setSavingSpecView] = useState(false);
  const [gateSignals, setGateSignals] = useState<Record<GateSignal, GateSignalMode> | null>(null);
  const [savingGateSignal, setSavingGateSignal] = useState(false);
  const [stepGuidanceEnabled, setStepGuidanceEnabled] = useState<boolean | null>(null);
  const [savingStepGuidance, setSavingStepGuidance] = useState(false);
  const [reviewRefuteLenses, setReviewRefuteLenses] = useState<number>(3);
  const [qaVerifyLenses, setQaVerifyLenses] = useState<number>(3);
  const [qaVerifyEnabled, setQaVerifyEnabled] = useState<boolean | null>(null);
  const [savingQaVerify, setSavingQaVerify] = useState(false);
  const [reviewRefuteEnabled, setReviewRefuteEnabled] = useState<boolean | null>(null);
  const [savingReviewRefute, setSavingReviewRefute] = useState(false);
  const [maxPerTask, setMaxPerTask] = useState<number | null>(null);
  const [maxPerTaskInput, setMaxPerTaskInput] = useState('');
  const [savingPerTask, setSavingPerTask] = useState(false);

  const [attachmentMaxBytes, setAttachmentMaxBytes] = useState<number | null>(null);
  const [attachmentMaxMbInput, setAttachmentMaxMbInput] = useState('');
  const [savingAttachmentMax, setSavingAttachmentMax] = useState(false);
  const [streamLogRetentionDays, setStreamLogRetentionDays] = useState<number | null>(null);
  const [streamLogRetentionInput, setStreamLogRetentionInput] = useState('');
  const [savingStreamLogRetention, setSavingStreamLogRetention] = useState(false);
  const [promptRetentionDays, setPromptRetentionDays] = useState<number | null>(null);
  const [promptRetentionInput, setPromptRetentionInput] = useState('');
  const [savingPromptRetention, setSavingPromptRetention] = useState(false);
  const [retentionUsage, setRetentionUsage] = useState<CliRetentionUsage | null>(null);
  const [chromeMcpTimeoutMs, setChromeMcpTimeoutMs] = useState<number | null>(null);
  const [chromeMcpTimeoutInput, setChromeMcpTimeoutInput] = useState('');
  const [savingChromeMcpTimeout, setSavingChromeMcpTimeout] = useState(false);
  const [runtimeLimits, setRuntimeLimits] = useState<RuntimeLimitsResponse | null>(null);
  const [runtimeLimitsForm, setRuntimeLimitsForm] = useState<RuntimeLimitsForm>({
    memoryMb: '0',
    cpus: '0',
    maxConcurrent: '0',
    idleReapMinutes: '180',
    ddevWeightMb: '0',
    appWeightMb: '0',
    agentWeightMb: '0',
    browserWeightMb: '0',
    agentFloor: '0',
    agentPoolSafetyMb: '0',
    agentReserveMaxHoldMinutes: '3',
    agentPreemptionMinRunMinutes: '5',
    runtimePreemptionMaxWaitMinutes: '10',
  });
  const [savingRuntimeLimits, setSavingRuntimeLimits] = useState(false);

  const [loadFailures, setLoadFailures] = useState<LoadFailure[]>([]);

  const load = useCallback(async (only?: string[]) => {
    const reads: SettingRead[] = [
      {
        tab: 'overview',
        title: 'Platform health',
        // Applied on arrival: health must not wait for the config reads.
        run: () =>
          api.get<AdminHealthResponse>('/admin/health').then((data) => {
            setHealth(data);
            return () => {};
          }),
      },
      settingRead<{ maxParallelAgents: number }>(
        'capacity',
        'Performance',
        '/admin/config/concurrency',
        (concurrencyData) => {
          setMaxParallel(concurrencyData.maxParallelAgents);
          setMaxParallelInput(String(concurrencyData.maxParallelAgents));
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Muse Code',
        '/admin/config/muse-code',
        (data) => setMuseCodeEnabled(data.enabled),
      ),
      settingRead<{ userIds: string[] }>(
        'execution',
        'Muse Code acceptance users',
        '/admin/config/muse-code-acceptance-user-ids',
        (data) => setMuseCodeUserIds(data.userIds.join('\n')),
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Mid-run steering',
        '/admin/config/steering',
        (steeringData) => {
          setSteeringEnabled(steeringData.enabled);
        },
      ),
      settingRead<{ enabled: boolean; viewerId: string; recentFailures: CodexAppServerFailure[] }>(
        'execution',
        'Codex steering (app-server)',
        '/admin/config/codex-app-server',
        (codexAppServerData) => {
          setCodexAppServerEnabled(codexAppServerData.enabled);
          setCodexAppServerFailures(codexAppServerData.recentFailures);
          setCodexAppServerViewerId(codexAppServerData.viewerId);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Per-call agent isolation',
        '/admin/config/agent-isolation',
        (agentIsolationData) => {
          setAgentIsolationEnabled(agentIsolationData.enabled);
        },
      ),
      settingRead<{ enabled: boolean; percent: number }>(
        'execution',
        'CLI soft timeout',
        '/admin/config/cli-soft-timeout',
        (softTimeoutData) => {
          setSoftTimeoutEnabled(softTimeoutData.enabled);
          setSoftTimeoutPercentInput(String(softTimeoutData.percent));
        },
      ),
      settingRead<{ baseMinutes: number; ladder: string; rungs: number[] }>(
        'execution',
        'CLI timeout ladder',
        '/admin/config/cli-timeout-ladder',
        (timeoutLadderData) => {
          setTimeoutBaseInput(String(timeoutLadderData.baseMinutes));
          setTimeoutLadderInput(timeoutLadderData.ladder);
          setTimeoutRungs(timeoutLadderData.rungs);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'environments',
        'In-task editor (IDE)',
        '/admin/config/ide',
        (ideData) => {
          setIdeEnabled(ideData.enabled);
        },
      ),
      settingRead<CrossTaskClaimsSettings>(
        'workflow',
        'Cross-task claims',
        '/admin/config/cross-task-claims',
        (claimsData) => {
          setClaimsEnabled(claimsData.enabled);
          setClaimParkEnabled(claimsData.parkEnabled);
          setHolderIdleInput(String(claimsData.holderIdleMinutes));
        },
      ),
      settingRead<{ enabled: boolean }>(
        'workflow',
        'Plan canvas',
        '/admin/config/plan-canvas',
        (planCanvasData) => {
          setPlanCanvasEnabled(planCanvasData.enabled);
        },
      ),
      settingRead<{ customEnabled: boolean; moduleEnabled: boolean }>(
        'workflow',
        'Non-built-in task types',
        '/admin/config/task-types',
        (taskTypesData) => {
          setTaskTypes(taskTypesData);
        },
      ),
      settingRead<{ mode: RegistrationMode }>(
        'data',
        'Who may create an account',
        '/admin/config/registration-mode',
        (registrationModeData) => {
          setRegistrationMode(registrationModeData.mode);
        },
      ),
      settingRead<{ allowlist: string }>(
        'data',
        'Private endpoint allowlist',
        '/admin/config/private-endpoint-allowlist',
        (privateAllowlistData) => {
          setPrivateAllowlist(privateAllowlistData.allowlist);
          setPrivateAllowlistInput(privateAllowlistData.allowlist);
        },
      ),
      settingRead<{ allowlist: string }>(
        'data',
        'Ollama model allowlist',
        '/admin/config/ollama-model-allowlist',
        (ollamaAllowlistData) => {
          setOllamaAllowlist(ollamaAllowlistData.allowlist);
          setOllamaAllowlistInput(ollamaAllowlistData.allowlist);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'environments',
        'Step debugging',
        '/admin/config/debug-mode',
        (debugModeData) => {
          setDebugModeEnabled(debugModeData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'environments',
        'Direct browser access',
        '/admin/config/browser-access',
        (browserAccessData) => {
          setBrowserAccessEnabled(browserAccessData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'environments',
        'Direct database access',
        '/admin/config/db-access',
        (dbAccessData) => {
          setDbAccessEnabled(dbAccessData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'environments',
        'DDEV image cache',
        '/admin/config/ddev-registry-cache',
        (ddevRegistryCacheData) => {
          setDdevRegistryCacheEnabled(ddevRegistryCacheData.enabled);
        },
      ),
      settingRead<{ mode: string }>(
        'execution',
        'Provider-outage recovery',
        '/admin/config/allowance-watch',
        (allowanceWatchData) => {
          setAllowanceWatchModeState(allowanceWatchData.mode);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'environments',
        'DDEV control (agent MCP)',
        '/admin/config/ddev-control',
        (ddevControlData) => {
          setDdevControlEnabled(ddevControlData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'capacity',
        'Fair scheduling',
        '/admin/config/fair-scheduling',
        (fairData) => {
          setFairEnabled(fairData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Claude project settings protection',
        '/admin/config/claude-project-settings-protection',
        (claudeSettingsProtectionData) => {
          setClaudeSettingsProtected(claudeSettingsProtectionData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Gemini project settings protection',
        '/admin/config/gemini-project-settings-protection',
        (geminiSettingsProtectionData) => {
          setGeminiSettingsProtected(geminiSettingsProtectionData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Grok project settings protection',
        '/admin/config/grok-project-settings-protection',
        (grokSettingsProtectionData) => {
          setGrokSettingsProtected(grokSettingsProtectionData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Strict model identity',
        '/admin/config/model-identity-strict',
        (modelIdentityStrictData) => {
          setModelIdentityStrict(modelIdentityStrictData.enabled);
        },
      ),
      settingRead<{ maxAgentsPerTask: number }>(
        'capacity',
        'Per-task agent cap',
        '/admin/config/max-agents-per-task',
        (perTaskData) => {
          setMaxPerTask(perTaskData.maxAgentsPerTask);
          setMaxPerTaskInput(String(perTaskData.maxAgentsPerTask));
        },
      ),
      settingRead<{ maxBytes: number }>(
        'data',
        'Task attachment size',
        '/admin/config/attachment-max-bytes',
        (attachmentData) => {
          setAttachmentMaxBytes(attachmentData.maxBytes);
          setAttachmentMaxMbInput(
            String(Math.round((attachmentData.maxBytes / 1024 / 1024) * 100) / 100),
          );
        },
      ),
      settingRead<{ enabled: boolean }>(
        'cost',
        '1-hour prompt cache (claude-family)',
        '/admin/config/prompt-caching-1h',
        (promptCaching1hData) => {
          setPromptCaching1hEnabled(promptCaching1hData.enabled);
        },
      ),
      settingRead<{ autoUpdateEnabled: boolean; displayCurrency: string; currencies: string[] }>(
        'cost',
        'Model pricing and spend',
        '/admin/config/cli-pricing',
        (pricingData) => {
          setPricing(pricingData);
        },
      ),
      settingRead<{ level: string }>(
        'workflow',
        'Output terseness',
        '/admin/config/terseness',
        (tersenessData) => {
          setTersenessLevel(tersenessData.level);
        },
      ),
      settingRead<{ mode: string }>(
        'workflow',
        'Spec sent to agents',
        '/admin/config/spec-view',
        (specViewData) => {
          setSpecViewMode(specViewData.mode);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'workflow',
        'Learned step guidance',
        '/admin/config/step-guidance',
        (stepGuidanceData) => {
          setStepGuidanceEnabled(stepGuidanceData.enabled);
        },
      ),
      settingRead<{ enabled: boolean; lenses: number }>(
        'workflow',
        'Refute blocking review findings',
        '/admin/config/review-refute',
        (reviewRefuteData) => {
          setReviewRefuteEnabled(reviewRefuteData.enabled);
          setReviewRefuteLenses(reviewRefuteData.lenses ?? 3);
        },
      ),
      settingRead<{ enabled: boolean; lenses: number }>(
        'workflow',
        'Verify adversarial QA proofs-of-concept',
        '/admin/config/qa-verify',
        (qaVerifyData) => {
          setQaVerifyEnabled(qaVerifyData.enabled);
          setQaVerifyLenses(qaVerifyData.lenses ?? 3);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'cost',
        'Subscription usage display',
        '/admin/config/usage-window',
        (usageWindowData) => {
          setUsageWindowEnabled(usageWindowData.enabled);
        },
      ),
      settingRead<{ enabled: boolean; thresholdPct: number }>(
        'cost',
        'Subscription usage alerts',
        '/admin/config/usage-alert',
        (usageAlertData) => {
          setUsageAlertEnabled(usageAlertData.enabled);
          setUsageAlertThresholdInput(String(usageAlertData.thresholdPct));
        },
      ),
      settingRead<{ enabled: boolean }>(
        'cost',
        'Claude usage login scope',
        '/admin/config/claude-usage-profile-scope-only',
        (usageScopeOnlyData) => {
          setUsageScopeOnly(usageScopeOnlyData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'workflow',
        'Pull-request close-out',
        '/admin/config/pr-workflow',
        (prWorkflowData) => {
          setPrWorkflowEnabled(prWorkflowData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'workflow',
        'Task outcomes',
        '/admin/config/task-outcomes',
        (taskOutcomesData) => {
          setTaskOutcomesEnabled(taskOutcomesData.enabled);
        },
      ),
      settingRead<RuntimeLimitsResponse>(
        'capacity',
        'Runtime resource limits',
        '/admin/config/runtime-limits',
        (runtimeLimitsData) => {
          setRuntimeLimits(runtimeLimitsData);
          setRuntimeLimitsForm(runtimeLimitsFormOf(runtimeLimitsData));
        },
      ),
      settingRead<{ retentionDays: number }>(
        'data',
        'CLI transcript retention',
        '/admin/config/cli-stream-log-retention',
        (streamLogRetentionData) => {
          setStreamLogRetentionDays(streamLogRetentionData.retentionDays);
          setStreamLogRetentionInput(String(streamLogRetentionData.retentionDays));
        },
      ),
      settingRead<{ retentionDays: number }>(
        'data',
        'CLI prompt retention',
        '/admin/config/cli-prompt-retention',
        (promptRetentionData) => {
          setPromptRetentionDays(promptRetentionData.retentionDays);
          setPromptRetentionInput(String(promptRetentionData.retentionDays));
        },
      ),
      settingRead<{ timeoutMs: number }>(
        'execution',
        'Chrome MCP tool timeout',
        '/admin/config/chrome-mcp-timeout',
        (chromeMcpTimeoutData) => {
          setChromeMcpTimeoutMs(chromeMcpTimeoutData.timeoutMs);
          setChromeMcpTimeoutInput(String(chromeMcpTimeoutData.timeoutMs));
        },
      ),
      settingRead<RagEmbeddingSettings>(
        'data',
        'RAG embedding budgets',
        '/admin/config/rag-embedding',
        (ragEmbeddingData) => {
          setRagEmbedding(ragEmbeddingData);
          setRagEmbedInputs({
            embedTimeoutMs: String(ragEmbeddingData.embedTimeoutMs),
            queryTimeoutMs: String(ragEmbeddingData.queryTimeoutMs),
            warmupTimeoutMs: String(ragEmbeddingData.warmupTimeoutMs),
            batchSize: String(ragEmbeddingData.batchSize),
          });
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'Agent rules in every prompt',
        '/admin/config/agent-rules-injection',
        (agentRulesInjectionData) => {
          setAgentRulesInjectionEnabled(agentRulesInjectionData.enabled);
        },
      ),
      settingRead<{ enabled: boolean }>(
        'execution',
        'House rules in every prompt',
        '/admin/config/house-rules',
        (houseRulesData) => {
          setHouseRulesEnabled(houseRulesData.enabled);
        },
      ),
      {
        tab: 'workflow',
        title: 'Custom tools',
        run: () =>
          getCustomToolsSwitch().then((customToolsData) => () => {
            setCustomToolsEnabled(customToolsData.enabled);
          }),
      },
      settingRead<Record<GateSignal, GateSignalMode>>(
        'workflow',
        'Gate 2 signals',
        '/admin/config/gate-signals',
        (gateSignalsData) => {
          setGateSignals(gateSignalsData);
        },
      ),
    ];
    const wanted = only ? reads.filter((read) => only.includes(read.title)) : reads;
    const titles = new Set(wanted.map((read) => read.title));
    const others = (failures: LoadFailure[]) => failures.filter((f) => !titles.has(f.title));
    setLoadFailures(others);
    const results = await Promise.allSettled(wanted.map((read) => read.run()));
    const failed: LoadFailure[] = [];
    results.forEach((result, i) => {
      const { tab, title } = wanted[i]!;
      try {
        if (result.status === 'rejected') throw result.reason;
        result.value();
      } catch (err) {
        const e = err as { status?: number; message?: string };
        const message = e.message ?? 'Failed to load admin data';
        failed.push({ tab, title, status: e.status, message });
      }
    });
    // No setError(null) on success: a retry must not erase another card's save error.
    if (failed.some((f) => f.status === 403)) {
      setError('Admin access required');
    } else {
      setLoadFailures((current) => [...others(current), ...failed]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Retention sizes are display-only and nothing depends on them, so they are fetched apart from
  // load(): a failure needs no error card.
  useEffect(() => {
    let cancelled = false;
    api
      .get<CliRetentionUsage>('/admin/config/cli-retention-usage')
      .then((usage) => {
        if (!cancelled) setRetentionUsage(usage);
      })
      .catch(() => {
        /* the card renders without sizes */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function saveConcurrency() {
    const value = Number.parseInt(maxParallelInput, 10);
    if (!Number.isInteger(value) || value < 0) {
      setError('Max parallel agents must be an integer of 0 (auto) or more.');
      return;
    }
    setSavingConcurrency(true);
    try {
      const result = await api.put<{ maxParallelAgents: number }>('/admin/config/concurrency', {
        maxParallelAgents: value,
      });
      setMaxParallel(result.maxParallelAgents);
      setMaxParallelInput(String(result.maxParallelAgents));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update concurrency');
    } finally {
      setSavingConcurrency(false);
    }
  }

  async function savePerTask() {
    const value = Number.parseInt(maxPerTaskInput, 10);
    if (!Number.isInteger(value) || value < 1) {
      setError('Max agents per task must be an integer of at least 1.');
      return;
    }
    setSavingPerTask(true);
    try {
      const result = await api.put<{ maxAgentsPerTask: number }>(
        '/admin/config/max-agents-per-task',
        { maxAgentsPerTask: value },
      );
      setMaxPerTask(result.maxAgentsPerTask);
      setMaxPerTaskInput(String(result.maxAgentsPerTask));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update per-task cap');
    } finally {
      setSavingPerTask(false);
    }
  }

  async function saveAttachmentMax() {
    const mb = Number.parseFloat(attachmentMaxMbInput);
    if (!Number.isFinite(mb) || mb < 1) {
      setError('Max attachment size must be at least 1 MB.');
      return;
    }
    const bytes = Math.round(mb * 1024 * 1024);
    setSavingAttachmentMax(true);
    try {
      const result = await api.put<{ maxBytes: number }>('/admin/config/attachment-max-bytes', {
        maxBytes: bytes,
      });
      setAttachmentMaxBytes(result.maxBytes);
      setAttachmentMaxMbInput(String(Math.round((result.maxBytes / 1024 / 1024) * 100) / 100));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update attachment size limit');
    } finally {
      setSavingAttachmentMax(false);
    }
  }

  async function saveStreamLogRetention() {
    const days = Number.parseInt(streamLogRetentionInput, 10);
    if (!Number.isFinite(days) || days < 0 || days > 3650) {
      setError('CLI transcript retention must be between 0 and 3650 days.');
      return;
    }
    setSavingStreamLogRetention(true);
    try {
      const result = await api.put<{ retentionDays: number }>(
        '/admin/config/cli-stream-log-retention',
        { retentionDays: days },
      );
      setStreamLogRetentionDays(result.retentionDays);
      setStreamLogRetentionInput(String(result.retentionDays));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update CLI transcript retention');
    } finally {
      setSavingStreamLogRetention(false);
    }
  }

  async function savePromptRetention() {
    const days = Number.parseInt(promptRetentionInput, 10);
    if (!Number.isFinite(days) || days < 0 || days > 3650) {
      setError('CLI prompt retention must be between 0 and 3650 days.');
      return;
    }
    setSavingPromptRetention(true);
    try {
      const result = await api.put<{ retentionDays: number }>(
        '/admin/config/cli-prompt-retention',
        { retentionDays: days },
      );
      setPromptRetentionDays(result.retentionDays);
      setPromptRetentionInput(String(result.retentionDays));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update CLI prompt retention');
    } finally {
      setSavingPromptRetention(false);
    }
  }

  async function saveChromeMcpTimeout() {
    const ms = Number.parseInt(chromeMcpTimeoutInput, 10);
    if (!Number.isFinite(ms) || ms < 0 || ms > 3_600_000 || (ms > 0 && ms < 1000)) {
      setError('Chrome MCP tool timeout must be 0 (no cap) or between 1000 and 3600000 ms.');
      return;
    }
    setSavingChromeMcpTimeout(true);
    try {
      const result = await api.put<{ timeoutMs: number }>('/admin/config/chrome-mcp-timeout', {
        timeoutMs: ms,
      });
      setChromeMcpTimeoutMs(result.timeoutMs);
      setChromeMcpTimeoutInput(String(result.timeoutMs));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update Chrome MCP tool timeout');
    } finally {
      setSavingChromeMcpTimeout(false);
    }
  }

  async function saveRuntimeLimits(next: RuntimeLimitsSettings) {
    setSavingRuntimeLimits(true);
    try {
      const result = await api.put<RuntimeLimitsResponse>('/admin/config/runtime-limits', next);
      setRuntimeLimits(result);
      setRuntimeLimitsForm(runtimeLimitsFormOf(result));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update runtime limits');
    } finally {
      setSavingRuntimeLimits(false);
    }
  }

  function saveRuntimeNumbers() {
    if (!runtimeLimits) return;
    const numbers = {
      memoryMb: Number.parseInt(runtimeLimitsForm.memoryMb, 10),
      cpus: Number.parseInt(runtimeLimitsForm.cpus, 10),
      maxConcurrent: Number.parseInt(runtimeLimitsForm.maxConcurrent, 10),
      idleReapMinutes: Number.parseInt(runtimeLimitsForm.idleReapMinutes, 10),
      ddevWeightMb: Number.parseInt(runtimeLimitsForm.ddevWeightMb, 10),
      appWeightMb: Number.parseInt(runtimeLimitsForm.appWeightMb, 10),
      agentWeightMb: Number.parseInt(runtimeLimitsForm.agentWeightMb, 10),
      browserWeightMb: Number.parseInt(runtimeLimitsForm.browserWeightMb, 10),
      agentFloor: Number.parseInt(runtimeLimitsForm.agentFloor, 10),
      agentPoolSafetyMb: Number.parseInt(runtimeLimitsForm.agentPoolSafetyMb, 10),
      agentReserveMaxHoldMinutes: Number.parseInt(runtimeLimitsForm.agentReserveMaxHoldMinutes, 10),
      agentPreemptionMinRunMinutes: Number.parseInt(
        runtimeLimitsForm.agentPreemptionMinRunMinutes,
        10,
      ),
      runtimePreemptionMaxWaitMinutes: Number.parseInt(
        runtimeLimitsForm.runtimePreemptionMaxWaitMinutes,
        10,
      ),
    };
    if (Object.values(numbers).some((n) => !Number.isInteger(n) || n < 0)) {
      setError('Runtime limit values must be integers of 0 or more.');
      return;
    }
    void saveRuntimeLimits({
      enabled: runtimeLimits.enabled,
      agentPoolMeasuredEnabled: runtimeLimits.agentPoolMeasuredEnabled,
      agentReserveEnabled: runtimeLimits.agentReserveEnabled,
      agentPreemptionEnabled: runtimeLimits.agentPreemptionEnabled,
      runtimePreemptionEnabled: runtimeLimits.runtimePreemptionEnabled,
      ...numbers,
    });
  }

  async function saveMuseCode(nextEnabled?: boolean) {
    setSavingMuseCode(true);
    try {
      if (nextEnabled !== undefined) {
        const result = await api.put<{ enabled: boolean }>('/admin/config/muse-code', {
          enabled: nextEnabled,
        });
        setMuseCodeEnabled(result.enabled);
      } else {
        const userIds = (museCodeUserIds ?? '').split(/[,\s]+/).filter(Boolean);
        const result = await api.put<{ userIds: string[] }>(
          '/admin/config/muse-code-acceptance-user-ids',
          { userIds },
        );
        setMuseCodeUserIds(result.userIds.join('\n'));
      }
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update Muse Code availability');
    } finally {
      setSavingMuseCode(false);
    }
  }

  async function setSteering(next: boolean) {
    setSavingSteering(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/steering', {
        enabled: next,
      });
      setSteeringEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update steering');
    } finally {
      setSavingSteering(false);
    }
  }

  async function setCodexAppServer(next: boolean) {
    setSavingCodexAppServer(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/codex-app-server', {
        enabled: next,
      });
      setCodexAppServerEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update codex app-server steering');
    } finally {
      setSavingCodexAppServer(false);
    }
  }

  async function setAgentIsolation(next: boolean) {
    setSavingAgentIsolation(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/agent-isolation', {
        enabled: next,
      });
      setAgentIsolationEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update agent isolation');
    } finally {
      setSavingAgentIsolation(false);
    }
  }

  async function setAgentRulesInjection(next: boolean) {
    setSavingAgentRulesInjection(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/agent-rules-injection', {
        enabled: next,
      });
      setAgentRulesInjectionEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update agent rules injection');
    } finally {
      setSavingAgentRulesInjection(false);
    }
  }

  async function setHouseRules(next: boolean) {
    setSavingHouseRules(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/house-rules', {
        enabled: next,
      });
      setHouseRulesEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update house rules');
    } finally {
      setSavingHouseRules(false);
    }
  }

  async function setCustomTools(next: boolean) {
    setSavingCustomTools(true);
    try {
      const result = await setCustomToolsSwitch(next);
      setCustomToolsEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update custom tools');
    } finally {
      setSavingCustomTools(false);
    }
  }

  async function setPrWorkflow(next: boolean) {
    setSavingPrWorkflow(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/pr-workflow', {
        enabled: next,
      });
      setPrWorkflowEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update PR workflow');
    } finally {
      setSavingPrWorkflow(false);
    }
  }

  async function setTaskOutcomes(next: boolean) {
    setSavingTaskOutcomes(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/task-outcomes', {
        enabled: next,
      });
      setTaskOutcomesEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update task outcomes');
    } finally {
      setSavingTaskOutcomes(false);
    }
  }

  // Strict flag and the four numbers share one endpoint, so the toggle re-sends the
  // current inputs and Save re-sends the current flag (same shape as saveSoftTimeout).
  async function saveRagEmbedding(strictEnabled: boolean, inputs: typeof ragEmbedInputs) {
    const parsed = {
      embedTimeoutMs: Number.parseInt(inputs.embedTimeoutMs, 10),
      queryTimeoutMs: Number.parseInt(inputs.queryTimeoutMs, 10),
      warmupTimeoutMs: Number.parseInt(inputs.warmupTimeoutMs, 10),
      batchSize: Number.parseInt(inputs.batchSize, 10),
    };
    const bounds: Array<[keyof typeof parsed, string, number, number]> = [
      ['embedTimeoutMs', 'Ingest batch timeout', 5_000, 1_800_000],
      ['queryTimeoutMs', 'Query embed timeout', 1_000, 300_000],
      ['warmupTimeoutMs', 'Model warm-up timeout', 5_000, 1_800_000],
      ['batchSize', 'Batch size', 1, 64],
    ];
    for (const [key, label, min, max] of bounds) {
      const value = parsed[key];
      if (!Number.isFinite(value) || value < min || value > max) {
        setError(`${label} must be between ${min} and ${max}.`);
        return;
      }
    }
    setSavingRagEmbedding(true);
    try {
      const result = await api.put<RagEmbeddingSettings>('/admin/config/rag-embedding', {
        ...parsed,
        strictEnabled,
      });
      setRagEmbedding(result);
      setRagEmbedInputs({
        embedTimeoutMs: String(result.embedTimeoutMs),
        queryTimeoutMs: String(result.queryTimeoutMs),
        warmupTimeoutMs: String(result.warmupTimeoutMs),
        batchSize: String(result.batchSize),
      });
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update RAG embedding budgets');
    } finally {
      setSavingRagEmbedding(false);
    }
  }

  // Enabled and percent share one endpoint, so the toggle re-sends the current percent
  // and the Save button re-sends the current enabled flag.
  async function saveSoftTimeout(enabled: boolean, percentRaw: string) {
    const percent = Number.parseInt(percentRaw, 10);
    if (!Number.isFinite(percent) || percent < 1 || percent > 99) {
      setError('Soft timeout percent must be between 1 and 99.');
      return;
    }
    setSavingSoftTimeout(true);
    try {
      const result = await api.put<{ enabled: boolean; percent: number }>(
        '/admin/config/cli-soft-timeout',
        { enabled, percent },
      );
      setSoftTimeoutEnabled(result.enabled);
      setSoftTimeoutPercentInput(String(result.percent));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update soft timeout');
    } finally {
      setSavingSoftTimeout(false);
    }
  }

  async function saveTimeoutLadder(baseRaw: string, ladderRaw: string) {
    const baseMinutes = Number.parseInt(baseRaw, 10);
    if (!Number.isFinite(baseMinutes) || baseMinutes < 5 || baseMinutes > 480) {
      setError('Timeout base must be between 5 and 480 minutes.');
      return;
    }
    setSavingTimeoutLadder(true);
    try {
      const result = await api.put<{ baseMinutes: number; ladder: string; rungs: number[] }>(
        '/admin/config/cli-timeout-ladder',
        { baseMinutes, ladder: ladderRaw },
      );
      setTimeoutBaseInput(String(result.baseMinutes));
      setTimeoutLadderInput(result.ladder);
      setTimeoutRungs(result.rungs);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update the timeout ladder');
    } finally {
      setSavingTimeoutLadder(false);
    }
  }

  // Enabled and threshold share one endpoint, so the toggle re-sends the current
  // threshold and the Save button re-sends the current enabled flag.
  async function saveUsageAlert(enabled: boolean, thresholdRaw: string) {
    const thresholdPct = Number.parseInt(thresholdRaw, 10);
    if (!Number.isFinite(thresholdPct) || thresholdPct < 1 || thresholdPct > 50) {
      setError('Usage alert threshold must be between 1 and 50 percent.');
      return;
    }
    setSavingUsageAlert(true);
    try {
      const result = await api.put<{ enabled: boolean; thresholdPct: number }>(
        '/admin/config/usage-alert',
        { enabled, thresholdPct },
      );
      setUsageAlertEnabled(result.enabled);
      setUsageAlertThresholdInput(String(result.thresholdPct));
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update usage alerts');
    } finally {
      setSavingUsageAlert(false);
    }
  }

  async function setUsageWindow(next: boolean) {
    setSavingUsageWindow(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/usage-window', {
        enabled: next,
      });
      setUsageWindowEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update usage-window display');
    } finally {
      setSavingUsageWindow(false);
    }
  }

  async function setClaudeUsageScopeOnly(next: boolean) {
    setSavingUsageScopeOnly(true);
    try {
      const result = await api.put<{ enabled: boolean }>(
        '/admin/config/claude-usage-profile-scope-only',
        { enabled: next },
      );
      setUsageScopeOnly(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update Claude usage login scope');
    } finally {
      setSavingUsageScopeOnly(false);
    }
  }

  async function setPromptCaching1h(next: boolean) {
    setSavingPromptCaching1h(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/prompt-caching-1h', {
        enabled: next,
      });
      setPromptCaching1hEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update prompt caching');
    } finally {
      setSavingPromptCaching1h(false);
    }
  }

  /** One PUT for both pricing settings: the API takes them together, and they are the
   *  same decision (whether rates track the feeds, and what currency they are shown in). */
  async function savePricing(patch: { autoUpdateEnabled?: boolean; displayCurrency?: string }) {
    if (!pricing) return;
    setSavingPricing(true);
    setError(null);
    try {
      const next = {
        autoUpdateEnabled: patch.autoUpdateEnabled ?? pricing.autoUpdateEnabled,
        displayCurrency: patch.displayCurrency ?? pricing.displayCurrency,
      };
      const result = await api.put<{
        autoUpdateEnabled: boolean;
        displayCurrency: string;
        currencies: string[];
      }>('/admin/config/cli-pricing', next);
      setPricing(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update pricing settings');
    } finally {
      setSavingPricing(false);
    }
  }

  async function setTerseness(next: string) {
    setSavingTerseness(true);
    try {
      const result = await api.put<{ level: string }>('/admin/config/terseness', {
        level: next,
      });
      setTersenessLevel(result.level);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update terseness');
    } finally {
      setSavingTerseness(false);
    }
  }

  async function setSpecView(next: string) {
    setSavingSpecView(true);
    try {
      const result = await api.put<{ mode: string }>('/admin/config/spec-view', {
        mode: next,
      });
      setSpecViewMode(result.mode);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update spec view mode');
    } finally {
      setSavingSpecView(false);
    }
  }

  async function setGateSignal(signal: GateSignal, next: string) {
    setSavingGateSignal(true);
    try {
      const result = await api.put<Record<GateSignal, GateSignalMode>>(
        '/admin/config/gate-signals',
        { [signal]: next },
      );
      setGateSignals(result);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update gate signals');
    } finally {
      setSavingGateSignal(false);
    }
  }

  async function setStepGuidance(next: boolean) {
    setSavingStepGuidance(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/step-guidance', {
        enabled: next,
      });
      setStepGuidanceEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update step guidance');
    } finally {
      setSavingStepGuidance(false);
    }
  }

  async function setReviewRefute(next: boolean, lenses = reviewRefuteLenses) {
    setSavingReviewRefute(true);
    try {
      const result = await api.put<{ enabled: boolean; lenses: number }>(
        '/admin/config/review-refute',
        { enabled: next, lenses },
      );
      setReviewRefuteEnabled(result.enabled);
      setReviewRefuteLenses(result.lenses ?? lenses);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update review refutation');
    } finally {
      setSavingReviewRefute(false);
    }
  }

  async function setQaVerify(next: boolean, lenses = qaVerifyLenses) {
    setSavingQaVerify(true);
    try {
      const result = await api.put<{ enabled: boolean; lenses: number }>(
        '/admin/config/qa-verify',
        { enabled: next, lenses },
      );
      setQaVerifyEnabled(result.enabled);
      setQaVerifyLenses(result.lenses ?? lenses);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update QA PoC verification');
    } finally {
      setSavingQaVerify(false);
    }
  }

  async function setIde(next: boolean) {
    setSavingIde(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/ide', {
        enabled: next,
      });
      setIdeEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update editor switch');
    } finally {
      setSavingIde(false);
    }
  }

  // A PUT carries the current claims value plus the one field being changed.
  async function saveClaims(
    enabled: boolean,
    change: Partial<Omit<CrossTaskClaimsSettings, 'enabled'>> = {},
  ) {
    setSavingClaims(true);
    try {
      const result = await api.put<CrossTaskClaimsSettings>('/admin/config/cross-task-claims', {
        enabled,
        ...change,
      });
      setClaimsEnabled(result.enabled);
      if (change.parkEnabled !== undefined) setClaimParkEnabled(result.parkEnabled);
      if (change.holderIdleMinutes !== undefined) {
        setHolderIdleInput(String(result.holderIdleMinutes));
      }
      setError(null);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Failed to save claims setting');
    } finally {
      setSavingClaims(false);
    }
  }

  function saveHolderIdleMinutes(enabled: boolean) {
    const minutes = Number(holderIdleInput);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      setError('Minutes must be a whole number between 1 and 10080.');
      return;
    }
    void saveClaims(enabled, { holderIdleMinutes: minutes });
  }

  async function setPlanCanvas(next: boolean) {
    setSavingPlanCanvas(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/plan-canvas', {
        enabled: next,
      });
      setPlanCanvasEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update plan canvas switch');
    } finally {
      setSavingPlanCanvas(false);
    }
  }

  async function saveTaskTypes(next: { customEnabled: boolean; moduleEnabled: boolean }) {
    setSavingTaskTypes(true);
    try {
      setTaskTypes(
        await api.put<{ customEnabled: boolean; moduleEnabled: boolean }>(
          '/admin/config/task-types',
          next,
        ),
      );
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update task type switches');
    } finally {
      setSavingTaskTypes(false);
    }
  }

  async function saveRegistrationMode(next: RegistrationMode) {
    setSavingRegistrationMode(true);
    try {
      const result = await api.put<{ mode: RegistrationMode }>('/admin/config/registration-mode', {
        mode: next,
      });
      setRegistrationMode(result.mode);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update the registration mode');
    } finally {
      setSavingRegistrationMode(false);
    }
  }

  async function saveOllamaAllowlist(raw: string) {
    setSavingOllamaAllowlist(true);
    try {
      const result = await api.put<{ allowlist: string }>('/admin/config/ollama-model-allowlist', {
        allowlist: raw,
      });
      setOllamaAllowlist(result.allowlist);
      setOllamaAllowlistInput(result.allowlist);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update the Ollama model allowlist');
    } finally {
      setSavingOllamaAllowlist(false);
    }
  }

  async function savePrivateAllowlist(raw: string) {
    setSavingPrivateAllowlist(true);
    try {
      const result = await api.put<{ allowlist: string }>(
        '/admin/config/private-endpoint-allowlist',
        { allowlist: raw },
      );
      setPrivateAllowlist(result.allowlist);
      setPrivateAllowlistInput(result.allowlist);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update the private endpoint allowlist');
    } finally {
      setSavingPrivateAllowlist(false);
    }
  }

  async function setDebugMode(next: boolean) {
    setSavingDebugMode(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/debug-mode', {
        enabled: next,
      });
      setDebugModeEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update debug mode switch');
    } finally {
      setSavingDebugMode(false);
    }
  }

  async function setBrowserAccess(next: boolean) {
    setSavingBrowserAccess(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/browser-access', {
        enabled: next,
      });
      setBrowserAccessEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update browser access');
    } finally {
      setSavingBrowserAccess(false);
    }
  }

  async function setDbAccess(next: boolean) {
    setSavingDbAccess(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/db-access', {
        enabled: next,
      });
      setDbAccessEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update database access');
    } finally {
      setSavingDbAccess(false);
    }
  }

  async function setDdevRegistryCache(next: boolean) {
    setSavingDdevRegistryCache(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/ddev-registry-cache', {
        enabled: next,
      });
      setDdevRegistryCacheEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update DDEV image cache');
    } finally {
      setSavingDdevRegistryCache(false);
    }
  }

  async function setAllowanceWatchMode(next: string) {
    setSavingAllowanceWatch(true);
    try {
      const result = await api.put<{ mode: string }>('/admin/config/allowance-watch', {
        mode: next,
      });
      setAllowanceWatchModeState(result.mode);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update provider-outage watch');
    } finally {
      setSavingAllowanceWatch(false);
    }
  }

  async function setDdevControl(next: boolean) {
    setSavingDdevControl(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/ddev-control', {
        enabled: next,
      });
      setDdevControlEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update DDEV-control MCP');
    } finally {
      setSavingDdevControl(false);
    }
  }

  async function setFair(next: boolean) {
    setSavingFair(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/fair-scheduling', {
        enabled: next,
      });
      setFairEnabled(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update fair scheduling');
    } finally {
      setSavingFair(false);
    }
  }

  async function setClaudeSettingsProtectionSwitch(next: boolean) {
    setSavingClaudeSettings(true);
    try {
      const result = await api.put<{ enabled: boolean }>(
        '/admin/config/claude-project-settings-protection',
        { enabled: next },
      );
      setClaudeSettingsProtected(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update Claude project settings protection');
    } finally {
      setSavingClaudeSettings(false);
    }
  }

  async function setGeminiSettingsProtectionSwitch(next: boolean) {
    setSavingGeminiSettings(true);
    try {
      const result = await api.put<{ enabled: boolean }>(
        '/admin/config/gemini-project-settings-protection',
        { enabled: next },
      );
      setGeminiSettingsProtected(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update Gemini project settings protection');
    } finally {
      setSavingGeminiSettings(false);
    }
  }

  async function setGrokSettingsProtectionSwitch(next: boolean) {
    setSavingGrokSettings(true);
    try {
      const result = await api.put<{ enabled: boolean }>(
        '/admin/config/grok-project-settings-protection',
        { enabled: next },
      );
      setGrokSettingsProtected(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update Grok project settings protection');
    } finally {
      setSavingGrokSettings(false);
    }
  }

  async function setModelIdentityStrictSwitch(next: boolean) {
    setSavingModelIdentityStrict(true);
    try {
      const result = await api.put<{ enabled: boolean }>('/admin/config/model-identity-strict', {
        enabled: next,
      });
      setModelIdentityStrict(result.enabled);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to update strict model identity');
    } finally {
      setSavingModelIdentityStrict(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <FormError message={error} />
      <FormError
        message={
          loadFailures.length > 0
            ? `${loadFailures.length === 1 ? loadFailures[0]!.title : `${loadFailures.length} settings`} could not be loaded: ${loadFailures[0]!.message}`
            : null
        }
      />

      {/* Every card below carries its own `tab === '<key>'` guard, so a new setting is only
          reachable once it has been filed under one of these. */}
      <TabNav
        items={SETTINGS_TABS}
        active={tab}
        onSelect={(key) => setParam('tab', key)}
        variant="pill"
      />

      {loadFailures
        .filter((f) => f.tab === tab)
        .map((f) => (
          <Card key={f.title}>
            <CardHeader>
              <CardTitle>{f.title}</CardTitle>
            </CardHeader>
            <div className="flex flex-col items-start gap-2">
              <FormError message={f.message} />
              <Button size="sm" variant="secondary" onClick={() => void load([f.title])}>
                Retry
              </Button>
            </div>
          </Card>
        ))}

      {tab === 'overview' && health && (
        <section className="grid gap-3 md:grid-cols-5">
          <Link href="/admin/users" className="block">
            <Card className="h-full transition-colors hover:border-neutral-700">
              <CardHeader>
                <CardTitle>Users</CardTitle>
                <CardDescription>
                  {health.users.active} active / {health.users.deactivated} deactivated
                </CardDescription>
              </CardHeader>
              <p className="text-xs text-neutral-500">
                {health.users.admins} admin{health.users.admins === 1 ? '' : 's'} - manage
              </p>
            </Card>
          </Link>
          <Card>
            <CardHeader>
              <CardTitle>Tasks</CardTitle>
              <CardDescription>By status</CardDescription>
            </CardHeader>
            <div className="flex flex-wrap gap-1 text-xs">
              {Object.entries(health.tasks).map(([status, count]) => (
                <Badge key={status}>
                  {status}: {count}
                </Badge>
              ))}
              {Object.keys(health.tasks).length === 0 && (
                <span className="text-neutral-500">None</span>
              )}
            </div>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Containers</CardTitle>
              <CardDescription>By status</CardDescription>
            </CardHeader>
            <div className="flex flex-wrap gap-1 text-xs">
              {Object.entries(health.containers).map(([status, count]) => (
                <Badge key={status}>
                  {status}: {count}
                </Badge>
              ))}
              {Object.keys(health.containers).length === 0 && (
                <span className="text-neutral-500">None</span>
              )}
            </div>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Redis</CardTitle>
            </CardHeader>
            <Badge variant={health.redis === 'up' ? 'success' : 'error'}>{health.redis}</Badge>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Recent failures</CardTitle>
              <CardDescription>Last 24h</CardDescription>
            </CardHeader>
            <p className="text-lg font-semibold text-neutral-50">{health.recentFailures.length}</p>
          </Card>
        </section>
      )}

      {tab === 'overview' && health && health.recentFailures.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Recent failed tasks</CardTitle>
          </CardHeader>
          <ul className="flex flex-col gap-2 text-sm">
            {health.recentFailures.map((task) => (
              <li key={task.id} className="flex items-center justify-between gap-2">
                <span className="truncate text-neutral-100">{task.title}</span>
                <span className="text-xs text-neutral-500">
                  {new Date(task.updatedAt).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {tab === 'capacity' && maxParallel !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Performance</CardTitle>
            <CardDescription>
              Max parallel agents — caps concurrent CLI/agent invocations (cli-exec queue + DAG
              coders). <strong>0 = auto</strong>: sized from the host RAM budget the per-task
              runtimes are not holding, so agents use the headroom when no DDEV environment is up
              and fall back to the agent floor when the pool is full (see runtime resource limits).
              A positive value pins it to what your machine can handle. Applies immediately;
              persists across restarts.
            </CardDescription>
          </CardHeader>
          <div className="flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Max parallel agents (0=auto)
              <input
                type="number"
                min={0}
                value={maxParallelInput}
                onChange={(e) => setMaxParallelInput(e.target.value)}
                className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingConcurrency || maxParallelInput === String(maxParallel)}
              onClick={() => void saveConcurrency()}
            >
              {savingConcurrency ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'capacity' && maxPerTask !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Per-task agent cap</CardTitle>
            <CardDescription>
              Max CLI/agent invocations a single task may run at once. Bounds one task&apos;s share
              of the global pool above, so one task&apos;s fan-out can&apos;t seize every slot. Must
              be ≥ 1; only binds when set below the global max. Applies within ~30s; persists across
              restarts.
            </CardDescription>
          </CardHeader>
          <div className="flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Max agents per task
              <input
                type="number"
                min={1}
                value={maxPerTaskInput}
                onChange={(e) => setMaxPerTaskInput(e.target.value)}
                className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingPerTask || maxPerTaskInput === String(maxPerTask)}
              onClick={() => void savePerTask()}
            >
              {savingPerTask ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'capacity' && runtimeLimits !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Runtime resource limits</CardTitle>
            <CardDescription>
              Machine-aware limits on per-task DDEV/app runtimes so concurrent environments
              can&apos;t exhaust the host (thin WSL2 boxes especially). The master switch caps each
              runner&apos;s memory (swap disabled) and CPU, and admits new runtimes against a host
              RAM budget. <strong>Caps are ceilings; weights are what admission budgets.</strong> A
              weight is what a runner of that kind is assumed to occupy — lowering one is what buys
              concurrency, so calibrate from <code>docker stats</code> rather than guessing. The
              browser weight is charged only to tasks that run browser testing, because the VNC
              desktop (Xvfb + Chromium) runs inside that task&apos;s runner. Agents share the same
              budget: they use what the runtimes are not holding, never dropping below the agent
              floor. The reserve decides who gets those few slots: a task holding no live
              environment yields to one that does, because a primed DDEV sitting idle is holding
              gigabytes it can only release by <em>finishing</em> — held no longer than the max
              hold, so runner-less work (onboarding, early workflow steps) slows down rather than
              stopping. Each number is 0 = auto-derive from this host&apos;s RAM/CPU, except the max
              hold where 0 means strict (never release). Caps apply at the next runner start;
              weights and the reserve retune live. Persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={runtimeLimits.enabled}
              disabled={savingRuntimeLimits}
              onChange={(e) =>
                void saveRuntimeLimits({ ...runtimeLimits, enabled: e.target.checked })
              }
              className="h-4 w-4"
            />
            {runtimeLimits.enabled ? 'Enabled' : 'Disabled'}
            {savingRuntimeLimits && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
          <label className="mt-2 flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={runtimeLimits.agentReserveEnabled}
              disabled={savingRuntimeLimits || !runtimeLimits.enabled}
              onChange={(e) =>
                void saveRuntimeLimits({ ...runtimeLimits, agentReserveEnabled: e.target.checked })
              }
              className="h-4 w-4"
            />
            Reserve CLI slots for tasks with a live environment (an upvoted task overtakes)
          </label>
          {/* The planned budget is a difference of two peak-calibrated estimates, so it both
              over-charges idle runners and cannot see the base stack. This lets the host's own
              free memory answer instead, growing a couple of agents per evaluation. */}
          <label className="mt-2 flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={runtimeLimits.agentPoolMeasuredEnabled}
              disabled={savingRuntimeLimits || !runtimeLimits.enabled}
              onChange={(e) =>
                void saveRuntimeLimits({
                  ...runtimeLimits,
                  agentPoolMeasuredEnabled: e.target.checked,
                })
              }
              className="h-4 w-4"
            />
            Size the agent pool from measured free memory, not planned weights
          </label>
          {/* Preemption is the only lever that moves an ALREADY-RUNNING agent, so it is the one
              part of vote scoring that can destroy work — its own switch, not folded into the
              reserve above. */}
          <label className="mt-2 flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={runtimeLimits.agentPreemptionEnabled}
              disabled={savingRuntimeLimits || !runtimeLimits.enabled}
              onChange={(e) =>
                void saveRuntimeLimits({
                  ...runtimeLimits,
                  agentPreemptionEnabled: e.target.checked,
                })
              }
              className="h-4 w-4"
            />
            Let an up-voted task preempt a lower-voted task&apos;s running agent
          </label>
          {/* Separate switch from agent preemption: this one reclaims an ENVIRONMENT, and it is
              what stops "holding a DDEV" being a prerequisite for a vote to count at all. */}
          <label className="mt-2 flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={runtimeLimits.runtimePreemptionEnabled}
              disabled={savingRuntimeLimits || !runtimeLimits.enabled}
              onChange={(e) =>
                void saveRuntimeLimits({
                  ...runtimeLimits,
                  runtimePreemptionEnabled: e.target.checked,
                })
              }
              className="h-4 w-4"
            />
            Let an up-voted task reclaim a lower-voted task&apos;s environment
          </label>
          {runtimeLimits.runtimePreemptionEnabled && (
            <p className="mt-1 text-xs text-amber-400/80">
              Only ever takes an environment whose task has no CLI run in flight, so nothing is
              pulled out from under a running agent. The task that loses it re-queues for one.
            </p>
          )}
          {runtimeLimits.agentPreemptionEnabled && (
            <p className="mt-1 text-xs text-amber-400/80">
              A preempted run loses the tokens and partial work it had spent; the step re-runs from
              scratch. Environments are never torn down.
            </p>
          )}
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Memory per runner (MB, 0=auto)
              <input
                type="number"
                min={0}
                value={runtimeLimitsForm.memoryMb}
                onChange={(e) => setRuntimeLimitsForm((f) => ({ ...f, memoryMb: e.target.value }))}
                className="w-36 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              CPUs per runner (0=auto)
              <input
                type="number"
                min={0}
                value={runtimeLimitsForm.cpus}
                onChange={(e) => setRuntimeLimitsForm((f) => ({ ...f, cpus: e.target.value }))}
                className="w-28 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Max concurrent runtimes (0=auto)
              <input
                type="number"
                min={0}
                value={runtimeLimitsForm.maxConcurrent}
                onChange={(e) =>
                  setRuntimeLimitsForm((f) => ({ ...f, maxConcurrent: e.target.value }))
                }
                className="w-40 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Failed-runner reap (min, 0=off)
              <input
                type="number"
                min={0}
                value={runtimeLimitsForm.idleReapMinutes}
                onChange={(e) =>
                  setRuntimeLimitsForm((f) => ({ ...f, idleReapMinutes: e.target.value }))
                }
                className="w-36 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            {(
              [
                ['ddevWeightMb', 'DDEV weight (MB, 0=auto)'],
                ['appWeightMb', 'App-runner weight (MB, 0=auto)'],
                ['browserWeightMb', 'Browser desktop weight (MB, 0=auto)'],
                ['agentWeightMb', 'Agent weight (MB, 0=auto)'],
                ['agentFloor', 'Agent floor (0=auto)'],
                ['agentPoolSafetyMb', 'Agent safety reserve (MB, 0=auto)'],
                ['agentReserveMaxHoldMinutes', 'Reserve max hold (min, 0=strict)'],
                ['agentPreemptionMinRunMinutes', 'Preempt after (min, 0=immediate)'],
                ['runtimePreemptionMaxWaitMinutes', 'Force env handover after (min, 0=never)'],
              ] as const
            ).map(([field, label]) => (
              <label key={field} className="flex flex-col gap-1 text-xs text-neutral-400">
                {label}
                <input
                  type="number"
                  min={0}
                  value={runtimeLimitsForm[field]}
                  onChange={(e) => setRuntimeLimitsForm((f) => ({ ...f, [field]: e.target.value }))}
                  className="w-44 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
                />
              </label>
            ))}
            <Button
              size="sm"
              variant="secondary"
              disabled={savingRuntimeLimits}
              onClick={() => saveRuntimeNumbers()}
            >
              {savingRuntimeLimits ? 'Saving...' : 'Save'}
            </Button>
          </div>
          <p className="mt-3 text-xs text-neutral-400">
            At these settings: budget{' '}
            <span className="text-neutral-200">{runtimeLimits.capacity.budgetMb} MB</span> —{' '}
            <span className="text-neutral-200">{runtimeLimits.capacity.concurrentDdev}</span>{' '}
            concurrent DDEV ({runtimeLimits.capacity.ddevWeightMb} MB each), or{' '}
            <span className="text-neutral-200">
              {runtimeLimits.capacity.concurrentDdevWithBrowser}
            </span>{' '}
            with browser testing (+{runtimeLimits.capacity.browserWeightMb} MB), or{' '}
            <span className="text-neutral-200">{runtimeLimits.capacity.concurrentApp}</span>{' '}
            app-runners ({runtimeLimits.capacity.appWeightMb} MB each). Agents on an idle host:{' '}
            <span className="text-neutral-200">{runtimeLimits.capacity.agentsIdle}</span> (
            {runtimeLimits.capacity.agentWeightMb} MB each), shrinking toward the floor as runtimes
            come up.
            {runtimeLimits.capacity.agentsMeasured !== null && (
              <>
                {' '}
                Measured right now, this host holds{' '}
                <span className="text-neutral-200">
                  {runtimeLimits.capacity.agentsMeasured}
                </span>{' '}
                agents (keeping {runtimeLimits.capacity.agentSafetyMb} MB in reserve); the pool
                grows toward that a couple at a time and re-measures between steps.
              </>
            )}
          </p>
        </Card>
      )}

      {tab === 'data' && <AdminMailCard />}

      {tab === 'data' && attachmentMaxBytes !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Task attachment size</CardTitle>
            <CardDescription>
              Maximum size per uploaded task attachment. Users attach reference files (docs,
              screenshots, sample data) the AI agent reads while it works. Applies within ~30s;
              persists across restarts.
            </CardDescription>
          </CardHeader>
          <div className="flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Max size (MB)
              <input
                type="number"
                min={1}
                value={attachmentMaxMbInput}
                onChange={(e) => setAttachmentMaxMbInput(e.target.value)}
                className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingAttachmentMax}
              onClick={() => void saveAttachmentMax()}
            >
              {savingAttachmentMax ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'data' && (streamLogRetentionDays !== null || promptRetentionDays !== null) && (
        <Card>
          <CardHeader>
            <CardTitle>CLI text retention</CardTitle>
            <CardDescription>
              Age out the two large text columns on each CLI invocation. Nothing else ever deletes
              them, so they only accrue. Age counts from when the task finished (completed, failed
              or cancelled), never from the invocation, so a task still running past the window
              keeps the text of its earlier rounds. Every number the rest of the product reads —
              result, token usage, cost, model identity, timings — stays on the row, so a swept
              invocation still counts in full on the task pages and in statistics.{' '}
              <span className="text-amber-400">Neither sweep can be undone.</span> 0 keeps that
              column forever, and is the default for both. Applies within ~30s; persists across
              restarts.
            </CardDescription>
          </CardHeader>
          {retentionUsage && (
            <div className="mb-4 flex flex-wrap gap-x-6 gap-y-1 rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-xs">
              <span className="text-neutral-500">
                {retentionUsage.invocations.toLocaleString()} invocations
              </span>
              <span className="text-neutral-400">
                Transcripts{' '}
                <span className="font-mono text-neutral-200">
                  {formatBytes(retentionUsage.streamLogBytes)}
                </span>{' '}
                <span className="text-neutral-600">
                  across {retentionUsage.withStreamLog.toLocaleString()}
                </span>
              </span>
              <span className="text-neutral-400">
                Prompts{' '}
                <span className="font-mono text-neutral-200">
                  {formatBytes(retentionUsage.promptBytes)}
                </span>{' '}
                <span className="text-neutral-600">
                  across {retentionUsage.withPrompt.toLocaleString()}
                </span>
              </span>
              <span className="text-neutral-400">
                Agent prompts{' '}
                <span className="font-mono text-neutral-200">
                  {formatBytes(retentionUsage.dispatchPromptBytes)}
                </span>{' '}
                <span className="text-neutral-600">
                  across {retentionUsage.withDispatchPrompt.toLocaleString()} agents
                </span>
              </span>
            </div>
          )}
          <div className="flex flex-col gap-4">
            {streamLogRetentionDays !== null && (
              <div>
                <div className="flex items-end gap-2">
                  <label className="flex flex-col gap-1 text-xs text-neutral-400">
                    Transcripts (days, 0 = keep forever)
                    <input
                      type="number"
                      min={0}
                      max={3650}
                      value={streamLogRetentionInput}
                      onChange={(e) => setStreamLogRetentionInput(e.target.value)}
                      className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
                    />
                  </label>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={savingStreamLogRetention}
                    onClick={() => void saveStreamLogRetention()}
                  >
                    {savingStreamLogRetention ? 'Saving...' : 'Save'}
                  </Button>
                </div>
                <p className="mt-1 text-[11px] text-neutral-500">
                  The full CLI transcript behind each step&apos;s Raw terminal tab. Dropping it
                  leaves the Raw tab showing the parsed result instead.
                </p>
              </div>
            )}
            {promptRetentionDays !== null && (
              <div>
                <div className="flex items-end gap-2">
                  <label className="flex flex-col gap-1 text-xs text-neutral-400">
                    Prompts (days, 0 = keep forever)
                    <input
                      type="number"
                      min={0}
                      max={3650}
                      value={promptRetentionInput}
                      onChange={(e) => setPromptRetentionInput(e.target.value)}
                      className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
                    />
                  </label>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={savingPromptRetention}
                    onClick={() => void savePromptRetention()}
                  >
                    {savingPromptRetention ? 'Saving...' : 'Save'}
                  </Button>
                </div>
                <p className="mt-1 text-[11px] text-neutral-500">
                  The prompt each invocation was dispatched with, and the one each fan-out
                  agent&apos;s step wrote for it. Neither has a UI; their only reader re-dispatches
                  a fan-out agent when a finished task is retried or auto-resumed after a rate
                  limit. Dropping them means those agents cannot be re-run for tasks older than the
                  window — a separate window from transcripts for that reason.
                </p>
              </div>
            )}
          </div>
        </Card>
      )}

      {tab === 'execution' && museCodeEnabled !== null && museCodeUserIds !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Muse Code availability</CardTitle>
            <MarkdownView
              className="text-sm text-neutral-400"
              body="Keep general availability disabled and the acceptance list empty until offline acceptance and login checks pass. Rollback requires disabling availability and clearing the list."
            />
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={museCodeEnabled}
              disabled={savingMuseCode}
              onChange={(e) => void saveMuseCode(e.target.checked)}
              className="h-4 w-4"
            />
            General availability
          </label>
          <label htmlFor="muse-code-user-ids" className="text-sm text-neutral-200">
            Acceptance user IDs
          </label>
          <textarea
            id="muse-code-user-ids"
            value={museCodeUserIds}
            disabled={savingMuseCode}
            onChange={(e) => setMuseCodeUserIds(e.target.value)}
            rows={4}
            className="w-full rounded border border-neutral-700 bg-neutral-950 p-2 text-sm text-neutral-200"
            aria-describedby="muse-code-users-help"
          />
          <div id="muse-code-users-help">
            <MarkdownView
              className="text-sm text-neutral-400"
              body="One UUID per line. Acceptance users can create and select Muse Code while general availability is disabled."
            />
          </div>
          <Button type="button" disabled={savingMuseCode} onClick={() => void saveMuseCode()}>
            Save acceptance users
          </Button>
        </Card>
      )}

      {tab === 'execution' && steeringEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Mid-run steering</CardTitle>
            <CardDescription>
              Lets users inject a message into a running CLI step — the claude family, amp, and
              codex through its app-server (below) — applied at the CLI&apos;s next boundary, and
              mines those nudges into the knowledge base. Global kill-switch across every repo.
              Takes effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={steeringEnabled}
              disabled={savingSteering}
              onChange={(e) => void setSteering(e.target.checked)}
              className="h-4 w-4"
            />
            {steeringEnabled ? 'Enabled' : 'Disabled'}
            {savingSteering && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'execution' && codexAppServerEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Codex steering (app-server)</CardTitle>
            <CardDescription>
              Steers codex through its experimental <code>codex app-server</code> protocol, because{' '}
              <code>codex exec</code> cannot take a message mid-run. A task moves a codex provider
              onto it only after a zero-token check has verified that provider in that task, and a
              run that finds it broken sends the rest of its task back to <code>codex exec</code>.
              Turn this off to run every new codex call on <code>codex exec</code>, without
              steering, if a codex release breaks it in a way the check cannot see. Needs mid-run
              steering enabled. Takes effect within ~30s; a run already queued keeps its transport.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={codexAppServerEnabled}
              disabled={savingCodexAppServer}
              onChange={(e) => void setCodexAppServer(e.target.checked)}
              className="h-4 w-4"
            />
            {codexAppServerEnabled ? 'Enabled' : 'Disabled'}
            {savingCodexAppServer && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
          <div className="mt-4 space-y-2">
            <div className="text-xs font-medium text-neutral-400">
              Recorded failures, last 30 days
            </div>
            {codexAppServerFailures.length === 0 ? (
              <p className="text-xs text-neutral-500">
                None. A failure here after a codex update usually means Haive has to follow a
                protocol change.
              </p>
            ) : (
              <ul className="space-y-2">
                {codexAppServerFailures.map((f) => (
                  <li
                    key={`${f.taskId}:${f.providerId}`}
                    className="rounded border border-neutral-800 p-2 text-xs text-neutral-300"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge>
                        codex {f.binaryVersion ?? f.providerCliVersion ?? 'version unknown'}
                      </Badge>
                      <span>
                        failed at <code>{f.stage ?? 'unknown stage'}</code>
                      </span>
                      <span className="text-neutral-500">
                        {f.source === 'runtime' ? 'during a run' : 'in the pre-run check'}
                      </span>
                      <span className="text-neutral-500">{new Date(f.at).toLocaleString()}</span>
                    </div>
                    {f.detail && (
                      <div className="mt-1 break-words text-neutral-400">{f.detail}</div>
                    )}
                    <div className="mt-1 text-neutral-500">
                      {f.providerLabel ?? f.providerId} ·{' '}
                      <ModuleTaskTitle
                        task={{ id: f.taskId, title: f.taskTitle, ownerId: f.ownerId }}
                        viewerId={codexAppServerViewerId}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      )}

      {tab === 'execution' && agentIsolationEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Per-call agent isolation</CardTitle>
            <CardDescription>
              Hides the repository&apos;s agent definitions from a call that has no use for them,
              and pastes the one persona it does need straight into its prompt instead. Every CLI
              lists that directory on every call — names and descriptions — so for a reviewer or a
              miner it is context nobody asked for. A call is left alone whenever it could still
              need the files: if it writes to the project, may spawn native sub-agents, mentions an
              agent path itself, or the repository&apos;s own instruction file points at one. Turn
              this off to give every new call the whole directory back. Takes effect within ~30s; a
              run already queued keeps the decision it was dispatched with.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={agentIsolationEnabled}
              disabled={savingAgentIsolation}
              onChange={(e) => void setAgentIsolation(e.target.checked)}
              className="h-4 w-4"
            />
            {agentIsolationEnabled ? 'Enabled' : 'Disabled'}
            {savingAgentIsolation && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'execution' && agentRulesInjectionEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Agent rules in every prompt</CardTitle>
            <CardDescription>
              Opens every call&apos;s prompt with its CLI&apos;s effective agent rules (the ones set
              on the CLI provider), so a run follows them whatever AGENTS.md its checkout holds. A
              worktree is checked out from the last commit, so rules that were never committed
              otherwise never reach it. The step&apos;s own instructions still take precedence. Each
              run records which rules it was given. Turn this off to leave the rules to AGENTS.md
              alone. Takes effect within ~30s; a run already queued keeps its prompt.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={agentRulesInjectionEnabled}
              disabled={savingAgentRulesInjection}
              onChange={(e) => void setAgentRulesInjection(e.target.checked)}
              className="h-4 w-4"
            />
            {agentRulesInjectionEnabled ? 'Enabled' : 'Disabled'}
            {savingAgentRulesInjection && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'execution' && houseRulesEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>House rules in every prompt</CardTitle>
            <CardDescription>
              Puts the full text of each enforced global KB entry into the prompt of every agent it
              applies to, as an instruction. Turn this off to pause all of them at once: they stay
              approved, show as paused on the Global KB page, and resume when this is turned back
              on. Takes effect within ~30s; a run already queued keeps its prompt.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={houseRulesEnabled}
              disabled={savingHouseRules}
              onChange={(e) => void setHouseRules(e.target.checked)}
              className="h-4 w-4"
            />
            {houseRulesEnabled ? 'Enabled' : 'Disabled'}
            {savingHouseRules && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'workflow' && prWorkflowEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Pull-request close-out</CardTitle>
            <CardDescription>
              Master switch for the &quot;create a pull request&quot; close-out at task end. When
              on, a workflow task on a connected forge (GitHub, Gitea/Forgejo, GitLab, Bitbucket)
              can open a PR instead of merging locally, then wait for it to merge. The per-repo
              toggle sits under this switch; each repo also needs a credential with its forge
              provider set. Default off. Takes effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={prWorkflowEnabled}
              disabled={savingPrWorkflow}
              onChange={(e) => void setPrWorkflow(e.target.checked)}
              className="h-4 w-4"
            />
            {prWorkflowEnabled ? 'Enabled' : 'Disabled'}
            {savingPrWorkflow && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'workflow' && taskOutcomesEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Task outcomes</CardTitle>
            <CardDescription>
              Record merged and closed pull requests and check fetched history hourly for reverts,
              including direct pushes. Show counts in Statistics and give the learning step recent
              reversions and unmerged closures from the same owner and repository. Turning this off
              keeps past records.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={taskOutcomesEnabled}
              disabled={savingTaskOutcomes}
              onChange={(e) => void setTaskOutcomes(e.target.checked)}
              className="h-4 w-4"
            />
            {taskOutcomesEnabled ? 'Enabled' : 'Disabled'}
            {savingTaskOutcomes && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'data' && ragEmbedding !== null && (
        <Card>
          <CardHeader>
            <CardTitle>RAG embedding budgets</CardTitle>
            <CardDescription>
              Ingestion and interactive search share one embedding call but not one budget: measured
              on a CPU-only 8-core host, a batch of 8 code chunks takes 50-69s while a single search
              query takes 0.44s. Strict mode is what stops a failed batch from writing meaningless
              hash vectors into an index that already holds real ones — with it off, a slow host
              silently degrades search instead of reporting it. Lowering the batch size is usually a
              better fix for a slow host than raising the timeout. Read per invocation, so a change
              applies to the next embed.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={ragEmbedding.strictEnabled}
              disabled={savingRagEmbedding}
              onChange={(e) => void saveRagEmbedding(e.target.checked, ragEmbedInputs)}
              className="h-4 w-4"
            />
            {ragEmbedding.strictEnabled ? 'Strict — never hash-fallback' : 'Off — hash fallback'}
            {savingRagEmbedding && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            {(
              [
                ['embedTimeoutMs', 'Ingest batch (ms)', 5_000, 1_800_000],
                ['queryTimeoutMs', 'Query embed (ms)', 1_000, 300_000],
                ['warmupTimeoutMs', 'Model warm-up (ms)', 5_000, 1_800_000],
                ['batchSize', 'Batch size', 1, 64],
              ] as Array<[keyof typeof ragEmbedInputs, string, number, number]>
            ).map(([key, label, min, max]) => (
              <label key={key} className="flex flex-col gap-1 text-xs text-neutral-400">
                {label}
                <input
                  type="number"
                  min={min}
                  max={max}
                  value={ragEmbedInputs[key]}
                  onChange={(e) =>
                    setRagEmbedInputs((prev) => ({ ...prev, [key]: e.target.value }))
                  }
                  className="w-32 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
                />
              </label>
            ))}
            <Button
              size="sm"
              variant="secondary"
              disabled={savingRagEmbedding}
              onClick={() => void saveRagEmbedding(ragEmbedding.strictEnabled, ragEmbedInputs)}
            >
              {savingRagEmbedding ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'execution' && softTimeoutEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>CLI soft timeout</CardTitle>
            <CardDescription>
              A CLI that hits its timeout is SIGKILLed with no grace, so a reviewer that runs its
              full budget loses everything it found. At the percentage below, the worker steers the
              CLI to stop investigating and emit only the findings it has already verified.
              Delivered as a steering message, so it reaches only steerable runs — Claude-family
              CLIs, amp, and codex once its app-server is verified — and only while mid-run steering
              is enabled above. Read at invocation start; a change applies to the next invocation,
              not a running one.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={softTimeoutEnabled}
              disabled={savingSoftTimeout}
              onChange={(e) => void saveSoftTimeout(e.target.checked, softTimeoutPercentInput)}
              className="h-4 w-4"
            />
            {softTimeoutEnabled ? 'Enabled' : 'Disabled'}
            {savingSoftTimeout && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
          <div className="mt-3 flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Wind-down at (% of budget)
              <input
                type="number"
                min={1}
                max={99}
                value={softTimeoutPercentInput}
                onChange={(e) => setSoftTimeoutPercentInput(e.target.value)}
                className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingSoftTimeout}
              onClick={() => void saveSoftTimeout(softTimeoutEnabled, softTimeoutPercentInput)}
            >
              {savingSoftTimeout ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'execution' && timeoutRungs !== null && (
        <Card>
          <CardHeader>
            <CardTitle>CLI timeout ladder</CardTitle>
            <CardDescription>
              How long a CLI invocation may run before it is SIGKILLed. The base is a floor over
              each step&apos;s own declared timeout, never a replacement — a step that asks for more
              keeps its number. Each consecutive timeout on the same step re-dispatches one rung
              higher, so a pass that genuinely needs longer gets it instead of burning three
              identical attempts. Only timeouts advance the ladder; a worker-restart orphan retries
              at the same rung. Read at dispatch, so a change applies to the next invocation.
            </CardDescription>
          </CardHeader>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Base (minutes)
              <input
                type="number"
                min={5}
                max={480}
                value={timeoutBaseInput}
                onChange={(e) => setTimeoutBaseInput(e.target.value)}
                className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Rungs (multipliers)
              <input
                type="text"
                value={timeoutLadderInput}
                onChange={(e) => setTimeoutLadderInput(e.target.value)}
                className="w-40 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 font-mono text-sm text-neutral-100"
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingTimeoutLadder}
              onClick={() => void saveTimeoutLadder(timeoutBaseInput, timeoutLadderInput)}
            >
              {savingTimeoutLadder ? 'Saving...' : 'Save'}
            </Button>
          </div>
          <p className="mt-2 text-xs text-neutral-500">
            A 30-minute step would run for{' '}
            {timeoutRungs
              .map((r) => Math.max(1, Math.round((Number(timeoutBaseInput) || 0) * r)))
              .join(' → ')}{' '}
            minutes across its attempts, then fail.
          </p>
        </Card>
      )}

      {tab === 'cost' && usageWindowEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Subscription usage display</CardTitle>
            <CardDescription>
              Shows each logged-in CLI provider&apos;s subscription usage windows (5-hour, weekly or
              daily, as each plan has them) in the task header, following the active step&apos;s
              CLI. A gentle background poller reads each vendor&apos;s usage endpoint. Global
              kill-switch; takes effect within ~30s and persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={usageWindowEnabled}
              disabled={savingUsageWindow}
              onChange={(e) => void setUsageWindow(e.target.checked)}
              className="h-4 w-4"
            />
            {usageWindowEnabled ? 'Enabled' : 'Disabled'}
            {savingUsageWindow && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'cost' && usageAlertEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Subscription usage alerts</CardTitle>
            <CardDescription>
              Warns each user (toast in-app, browser notification when the tab is unfocused) once
              per provider per usage window as soon as that window&apos;s remaining allowance falls
              to or below the threshold, so a long task does not stop on a rate limit unannounced.
              Silent and informational &mdash; the notification is not clickable. Needs the usage
              display above to stay on: the alerts read the same poller-written snapshots, and a
              stale reading never fires. Users can opt out individually under Settings &rarr;
              Notifications. Takes effect within ~30s and persists across restarts.
            </CardDescription>
          </CardHeader>
          <div className="flex flex-col gap-3">
            <label className="flex items-center gap-2 text-sm text-neutral-200">
              <input
                type="checkbox"
                checked={usageAlertEnabled}
                disabled={savingUsageAlert}
                onChange={(e) => void saveUsageAlert(e.target.checked, usageAlertThresholdInput)}
                className="h-4 w-4"
              />
              {usageAlertEnabled ? 'Enabled' : 'Disabled'}
              {savingUsageAlert && <span className="text-xs text-neutral-500">saving…</span>}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-sm text-neutral-300">
                Alert when remaining drops to or below (%)
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={usageAlertThresholdInput}
                  onChange={(e) => setUsageAlertThresholdInput(e.target.value)}
                  className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
                />
              </label>
              <Button
                size="sm"
                variant="secondary"
                disabled={savingUsageAlert}
                onClick={() => void saveUsageAlert(usageAlertEnabled, usageAlertThresholdInput)}
              >
                {savingUsageAlert ? 'Saving...' : 'Save'}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {tab === 'cost' && usageScopeOnly !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Claude usage login scope</CardTitle>
            <CardDescription>
              Narrows what the Claude usage login can do. When on, connecting usage tracking asks
              only for user:profile, the one permission reading usage needs; when off it also asks
              to create API keys and run models. Applies to the next Connect or Reconnect: an
              existing connection keeps its permissions until then. If Connect fails with this on,
              switch it off and Connect again.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={usageScopeOnly}
              disabled={savingUsageScopeOnly}
              onChange={(e) => void setClaudeUsageScopeOnly(e.target.checked)}
              className="h-4 w-4"
            />
            Request only the usage scope (user:profile)
            {savingUsageScopeOnly && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'cost' && pricing !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Model pricing and spend</CardTitle>
            <CardDescription>
              Per-model token rates are synced twice daily from public feeds (OpenRouter for the
              gateway&apos;s own resale prices, LiteLLM for direct-vendor rates) and used to price
              each CLI invocation. This is what lets the claude-binary wrappers &mdash; zai, muse,
              openrouter &mdash; report real money instead of the Anthropic-priced figure their CLI
              emits, and it is the only cost codex and gemini have at all. Costs are stored in USD;
              the display currency converts at the ECB rate effective on each task&apos;s own date,
              so a finished task keeps reporting the same figure. Turn the sync off to freeze every
              rate where it is &mdash; the posture for an install running on negotiated prices it
              has entered itself.
            </CardDescription>
          </CardHeader>
          <div className="flex flex-wrap items-center gap-6">
            <label className="flex items-center gap-2 text-sm text-neutral-200">
              <input
                type="checkbox"
                checked={pricing.autoUpdateEnabled}
                disabled={savingPricing}
                onChange={(e) => void savePricing({ autoUpdateEnabled: e.target.checked })}
                className="h-4 w-4"
              />
              {pricing.autoUpdateEnabled ? 'Auto-update on' : 'Auto-update off'}
            </label>
            <label className="flex items-center gap-2 text-sm text-neutral-200">
              Display currency
              <select
                value={pricing.displayCurrency}
                disabled={savingPricing}
                onChange={(e) => void savePricing({ displayCurrency: e.target.value })}
                className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
              >
                {pricing.currencies.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <LinkButton href="/admin/pricing" variant="secondary" size="sm">
              Rates and overrides
            </LinkButton>
            {savingPricing && <span className="text-xs text-neutral-500">saving…</span>}
          </div>
        </Card>
      )}

      {tab === 'cost' && promptCaching1hEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>1-hour prompt cache (claude-family)</CardTitle>
            <CardDescription>
              Opts API-key / Bedrock / Vertex claude-family CLI steps into the 1-hour prompt-cache
              TTL (subscription auth already uses 1h). The 1h cache write costs 2x base input vs the
              5-min default&apos;s 1.25x, so enable this only when steps reuse the cached prefix
              within the hour &mdash; check the per-step token panel (cache read vs write). Default
              OFF; takes effect within ~30s, persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={promptCaching1hEnabled}
              disabled={savingPromptCaching1h}
              onChange={(e) => void setPromptCaching1h(e.target.checked)}
              className="h-4 w-4"
            />
            {promptCaching1hEnabled ? 'Enabled' : 'Disabled'}
            {savingPromptCaching1h && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'workflow' && tersenessLevel !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Output terseness</CardTitle>
            <CardDescription>
              Global style directive appended to every CLI step&apos;s main prompt, controlling how
              tersely the model words its REPLY. What it writes into files (code, comments, docs,
              knowledge base, skills), structured output (JSON, diffs, specs) and the reasoning
              channel are always left complete and untouched. off = inject nothing (for models
              already terse by default), lite = lightest, full = default, ultra = most aggressive.
              Takes effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <select
              value={tersenessLevel}
              disabled={savingTerseness}
              onChange={(e) => void setTerseness(e.target.value)}
              className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
            >
              <option value="off">off</option>
              <option value="lite">lite</option>
              <option value="full">full</option>
              <option value="ultra">ultra</option>
            </select>
            {savingTerseness && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'workflow' && specViewMode !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Spec sent to agents</CardTitle>
            <CardDescription>
              How much of the approved spec each post-implementation agent (implement, simplify,
              validate, browser verify, code review, audit, adversarial QA, insights triage, DAG
              coders) receives inline. Every CLI invocation is a fresh process and prompt caching
              can&apos;t dedup across them, so the same document is otherwise re-sent in full a
              dozen times per run. <strong>toc</strong> (default) sends the heading index plus a
              bounded lead of each section and points the agent at the on-disk{' '}
              <code>.haive/spec.md</code> artifact for anything omitted; <strong>full</strong>{' '}
              embeds the whole document. The steps that reason over the whole spec (audit, quality
              review, resolve warnings, run config, sprint planning) always get the full text either
              way, and so does any run whose on-disk artifact is missing. Takes effect within ~30s,
              persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <select
              value={specViewMode}
              disabled={savingSpecView}
              onChange={(e) => void setSpecView(e.target.value)}
              className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
            >
              <option value="toc">toc</option>
              <option value="full">full</option>
            </select>
            {savingSpecView && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'workflow' && gateSignals !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Gate 2 signals</CardTitle>
            <CardDescription>
              What the verification gate does with each signal. <strong>off</strong> (default)
              changes nothing; <strong>observe</strong> records what enforce would have blocked;{' '}
              <strong>enforce</strong> asks for a written reason before an approval while the signal
              stands.
            </CardDescription>
          </CardHeader>
          <div className="flex flex-col gap-2">
            {GATE_SIGNAL_NAMES.map((signal) => (
              <label key={signal} className="flex items-center gap-2 text-sm text-neutral-200">
                <span className="w-40">{GATE_SIGNALS[signal].label}</span>
                <select
                  id={`gate-signal-${signal}`}
                  value={gateSignals[signal]}
                  disabled={savingGateSignal}
                  onChange={(e) => void setGateSignal(signal, e.target.value)}
                  className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
                >
                  {GATE_SIGNAL_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {mode}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            {savingGateSignal && <span className="text-xs text-neutral-500">saving…</span>}
          </div>
        </Card>
      )}

      {tab === 'workflow' && stepGuidanceEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Learned step guidance</CardTitle>
            <CardDescription>
              Opt-in (default OFF). When on, the steps that can send a round back to implementation
              (validate, browser verify, code review, adversarial QA) may name an INSTRUCTION defect
              behind their rejection &mdash; a case where the wording Haive gave the agent, not the
              code, caused the round. A triage step at the end of the run asks you which of those to
              keep; kept items are APPENDED to that step&apos;s prompt on future runs, scoped to the
              repository or to the stack. No extra CLI calls: the agent that was already going to
              reject is the one that reports. Nothing here is statistically validated &mdash; a
              repeat count means the problem recurred, not that the guidance works. Turning this off
              stops injection entirely and every prompt returns to byte-identical. Also gated
              per-repository on the repo tooling page. Takes effect within ~30s; persists across
              restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={stepGuidanceEnabled}
              disabled={savingStepGuidance}
              onChange={(e) => void setStepGuidance(e.target.checked)}
              className="h-4 w-4"
            />
            {stepGuidanceEnabled ? 'Enabled' : 'Disabled'}
            {savingStepGuidance && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'workflow' && reviewRefuteEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Refute blocking review findings</CardTitle>
            <CardDescription>
              Default ON. A blocking code-review finding sends the change back through
              implementation and spends one of the capped fix rounds, so each one is first handed to
              a refuter agent that tries to disprove it against the code. A finding is dismissed
              only on positive evidence, cited at a file and line, that it is wrong; an uncertain,
              unreadable or failed refuter leaves it blocking. Dismissed findings stay visible at
              gate 2 as advisory. Takes effect on the next review; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={reviewRefuteEnabled}
              disabled={savingReviewRefute}
              onChange={(e) => void setReviewRefute(e.target.checked)}
              className="h-4 w-4"
            />
            {reviewRefuteEnabled ? 'Enabled' : 'Disabled'}
            {savingReviewRefute && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
          <label className="mt-3 flex items-start gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={reviewRefuteLenses >= 3}
              disabled={savingReviewRefute || !reviewRefuteEnabled}
              onChange={(e) => void setReviewRefute(reviewRefuteEnabled, e.target.checked ? 3 : 1)}
              className="mt-0.5 h-4 w-4"
            />
            <span>
              Attack each finding from three angles — reachability, impact, defenses
              <span className="block text-xs text-neutral-500">
                Default ON. Three refuters instead of one, and the finding is dismissed only if ALL
                of them disprove it with a citation — one silent or uncertain voter keeps it. Costs
                3 CLI invocations per blocking finding instead of 1; they queue behind the per-task
                agent cap rather than crowding other tasks, so the cost is elapsed time. Turn off to
                run a single general-purpose refuter.
              </span>
            </span>
          </label>
        </Card>
      )}

      {tab === 'workflow' && qaVerifyEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Verify adversarial QA proofs-of-concept</CardTitle>
            <CardDescription>
              Default ON. A blocking adversarial-QA finding sends the change back through
              implementation, and until this existed nothing ran its proof-of-concept &mdash; a PoC
              that does not execute, does not do what it claims, or blames code unconnected to the
              behaviour cost a developer an afternoon to discover by hand. Verifiers now EXECUTE the
              PoC against the running app. A finding no verifier can reproduce is downgraded to
              advisory and still shown at gate 1.5, never silently dismissed, so the call stays
              yours. Takes effect on the next QA round; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={qaVerifyEnabled}
              disabled={savingQaVerify}
              onChange={(e) => void setQaVerify(e.target.checked)}
              className="h-4 w-4"
            />
            {qaVerifyEnabled ? 'Enabled' : 'Disabled'}
            {savingQaVerify && <span className="text-xs text-neutral-500">saving&hellip;</span>}
          </label>
          <label className="mt-3 flex items-start gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={qaVerifyLenses >= 3}
              disabled={savingQaVerify || !qaVerifyEnabled}
              onChange={(e) => void setQaVerify(qaVerifyEnabled, e.target.checked ? 3 : 1)}
              className="mt-0.5 h-4 w-4"
            />
            <span>
              Verify each proof from three angles &mdash; it executes, the target is real, the code
              linkage holds
              <span className="block text-xs text-neutral-500">
                Default ON. These are the distinct ways a PoC can look right and be wrong: it never
                ran, it ran against something only this sandbox has, or it ran and succeeded for a
                reason unrelated to the code blamed. A finding is downgraded only if ALL of them
                fail to reproduce it AND each states what it observed &mdash; one silent,
                unevidenced or killed voter keeps it blocking. Costs 3 CLI invocations per blocking
                finding instead of 1; they queue behind the per-task agent cap, so the cost is
                elapsed time. Turn off to run a single general-purpose verifier.
              </span>
            </span>
          </label>
        </Card>
      )}

      {tab === 'environments' && ideEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>In-task editor (IDE)</CardTitle>
            <CardDescription>
              The Editor tab runs a browser VS Code (code-server) on each task&apos;s worktree.
              Global kill-switch: OFF hides the Editor tab and refuses new editor launches (the
              read-only Source viewer remains). Takes effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={ideEnabled}
              disabled={savingIde}
              onChange={(e) => void setIde(e.target.checked)}
              className="h-4 w-4"
            />
            {ideEnabled ? 'Enabled' : 'Disabled'}
            {savingIde && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'data' && registrationMode !== null && (
        <Card
          className={
            registrationMode === 'open' ? 'border-amber-500/60 bg-amber-500/10' : undefined
          }
        >
          <CardHeader>
            <CardTitle>Who may create an account</CardTitle>
            <CardDescription>
              Applies to everyone AFTER the administrator — the first account on a fresh install is
              always allowed, or nobody could ever get in. Takes effect within ~30s and is recorded
              in the audit log.
            </CardDescription>
          </CardHeader>
          <div className="flex flex-col gap-2">
            {(
              [
                ['closed', 'Closed', 'Nobody can register. Add people yourself.'],
                ['invite', 'By invitation', 'Only someone holding a valid invite link may join.'],
                ['open', 'Open', 'ANYONE who can reach this instance can create an account.'],
              ] as const
            ).map(([value, label, help]) => (
              <label
                key={value}
                className="flex cursor-pointer items-start gap-2 text-sm text-neutral-200"
              >
                <input
                  type="radio"
                  name="registrationMode"
                  className="mt-1 h-4 w-4"
                  checked={registrationMode === value}
                  disabled={savingRegistrationMode}
                  onChange={() => void saveRegistrationMode(value)}
                />
                <span>
                  <span className="font-medium">{label}</span>
                  <span className="block text-xs text-neutral-400">{help}</span>
                </span>
              </label>
            ))}
            {savingRegistrationMode && <span className="text-xs text-neutral-500">saving…</span>}
            {registrationMode === 'open' && (
              <p className="text-xs text-amber-300">
                Self-signup is on. Anyone who can reach this instance can create an account and
                start tasks on it.
              </p>
            )}
          </div>
        </Card>
      )}

      {tab === 'data' && ollamaAllowlist !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Ollama model allowlist</CardTitle>
            <CardDescription>
              Users can pull models named in their saved CLI providers or the Global KB embedding
              configuration from the default Ollama registry, plus the models listed here.
              Administrators can pull any model from any registry. Enter one model per line or
              comma-separated, at most 256 names and 16 KiB of text. Model names are
              case-insensitive; a registry host must be written exactly as users will type it,
              including any port. An omitted tag means :latest. Other tags need their own entry.
              Applies within about 30 seconds. Save a new provider before downloading its model if
              it is not already allowed.
            </CardDescription>
          </CardHeader>
          <textarea
            rows={6}
            aria-label="Ollama model allowlist"
            className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
            value={ollamaAllowlistInput}
            disabled={savingOllamaAllowlist}
            onChange={(e) => setOllamaAllowlistInput(e.target.value)}
          />
          <div className="mt-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={savingOllamaAllowlist}
              onClick={() => void saveOllamaAllowlist(ollamaAllowlistInput)}
            >
              {savingOllamaAllowlist ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'data' && privateAllowlist !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Private endpoint allowlist</CardTitle>
            <CardDescription>
              Endpoints a user can type in (an Ollama URL, an external RAG database, a forge host)
              are refused when they resolve to a private, loopback or link-local address, unless
              they are listed here. One entry per line or comma-separated: an IP address, a CIDR
              range (10.0.0.0/8) or a hostname. An address or range is checked against the address
              the name resolves to when the connection opens; a hostname entry trusts every address
              that name resolves to except link-local, unspecified, cloud metadata and IPv6 tunnel
              addresses (local NAT64, Teredo), which only an address or range entry can allow.
              Built-in services need no entry. A refused endpoint fails with a host-not-found error,
              and a name defined only in /etc/hosts needs a hostname entry. Applies within about 30
              seconds.
            </CardDescription>
          </CardHeader>
          <textarea
            rows={6}
            aria-label="Private endpoint allowlist"
            className="block w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100"
            value={privateAllowlistInput}
            disabled={savingPrivateAllowlist}
            onChange={(e) => setPrivateAllowlistInput(e.target.value)}
          />
          <div className="mt-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={savingPrivateAllowlist}
              onClick={() => void savePrivateAllowlist(privateAllowlistInput)}
            >
              {savingPrivateAllowlist ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'workflow' && claimsEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Cross-task claims</CardTitle>
          </CardHeader>
          <MarkdownView body="Observe overlapping files and shared components across workflow tasks. Enabled by default. Disabling stops claim writes, refreshes and overlap events, and hides the task panel. Tasks continue normally. Changes take effect within about 30 seconds." />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={claimsEnabled}
              disabled={savingClaims}
              onChange={(e) => void saveClaims(e.target.checked)}
            />
            {claimsEnabled ? 'Enabled' : 'Disabled'}
          </label>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={claimParkEnabled}
              disabled={!claimsEnabled || savingClaims}
              onChange={(e) => void saveClaims(claimsEnabled, { parkEnabled: e.target.checked })}
            />
            Wait for work another task claimed first
          </label>
          {!claimsEnabled && (
            <p className="text-xs text-neutral-400">Unavailable while claims are off.</p>
          )}
          <MarkdownView body='When on, a task that overlaps a task started before it waits for that work: it runs the parts that do not collide, then parks until the other task finishes. "Proceed anyway" on the task page releases it. Off by default. Changes take effect within about 30 seconds.' />
          <div className="mt-3 flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Minutes before a blocking task waiting on a person is flagged
              <input
                type="number"
                min={1}
                max={10080}
                value={holderIdleInput}
                onChange={(e) => setHolderIdleInput(e.target.value)}
                className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingClaims}
              onClick={() => saveHolderIdleMinutes(claimsEnabled)}
            >
              {savingClaims ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'workflow' && planCanvasEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Plan canvas</CardTitle>
            <CardDescription>
              A durable, per-repo tree of what each project is meant to be, drilling down to
              taskable leaves. Global kill-switch: OFF makes the onboarding plan-build step skip
              itself and refuses new plan build/chat/advisory tasks. Existing plans stay readable
              and editable — hiding a plan someone already made would look like data loss. Takes
              effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={planCanvasEnabled}
              disabled={savingPlanCanvas}
              onChange={(e) => void setPlanCanvas(e.target.checked)}
              className="h-4 w-4"
            />
            {planCanvasEnabled ? 'Enabled' : 'Disabled'}
            {savingPlanCanvas && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'workflow' && taskTypes !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Non-built-in task types</CardTitle>
            <CardDescription>
              Both switches are off by default. Creating the first task of a type that is not
              built-in cannot be rolled back by reverting the database type change, so turn a switch
              on only when you are ready to cross that line. Custom types are the ones an admin
              authored; module types are the ones a module seeded. Existing tasks are not affected.
              Takes effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-sm text-neutral-200">
              <input
                type="checkbox"
                checked={taskTypes.customEnabled}
                disabled={savingTaskTypes}
                onChange={(e) =>
                  void saveTaskTypes({ ...taskTypes, customEnabled: e.target.checked })
                }
                className="h-4 w-4"
              />
              Allow tasks of admin-authored types
            </label>
            <label className="flex items-center gap-2 text-sm text-neutral-200">
              <input
                type="checkbox"
                checked={taskTypes.moduleEnabled}
                disabled={savingTaskTypes}
                onChange={(e) =>
                  void saveTaskTypes({ ...taskTypes, moduleEnabled: e.target.checked })
                }
                className="h-4 w-4"
              />
              Allow tasks of module-seeded types
              {savingTaskTypes && <span className="text-xs text-neutral-500">saving…</span>}
            </label>
          </div>
        </Card>
      )}

      {tab === 'workflow' && customToolsEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Custom tools</CardTitle>
            <CardDescription>
              Lets a prompt step call the tools written for it in the task type editor. Off: a step
              that declares tools fails with a clear reason, and no tool call is answered. Takes
              effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={customToolsEnabled}
              disabled={savingCustomTools}
              onChange={(e) => void setCustomTools(e.target.checked)}
              className="h-4 w-4"
            />
            {customToolsEnabled ? 'Enabled' : 'Disabled'}
            {savingCustomTools && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'environments' && debugModeEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Step debugging</CardTitle>
            <CardDescription>
              Lets each task offer an on-demand debug toggle (the 01-debug-mode step) that wires
              step-debugging into the live runtime — PHP via Xdebug for DDEV apps, client-side
              JavaScript via the in-app (VNC) browser, and Node via --inspect — so breakpoints work
              from the Editor tab. Global kill-switch: OFF skips that step everywhere (tasks run
              with no debug overhead). Takes effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={debugModeEnabled}
              disabled={savingDebugMode}
              onChange={(e) => void setDebugMode(e.target.checked)}
              className="h-4 w-4"
            />
            {debugModeEnabled ? 'Enabled' : 'Disabled'}
            {savingDebugMode && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'environments' && browserAccessEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Direct browser access</CardTitle>
            <CardDescription>
              Lets a task publish its running app to a loopback host port so users can test it in
              their OWN browser (localhost + *.ddev.site URLs) instead of the in-app VNC stream.
              Ports bind 127.0.0.1 only. Global kill-switch across every repo; OFF reverts to
              VNC-only, and once nothing is using a running environment that still publishes its
              app, it is replaced, or removed when its task will not use it again. Switching it on
              takes effect when a task next needs the app.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={browserAccessEnabled}
              disabled={savingBrowserAccess}
              onChange={(e) => void setBrowserAccess(e.target.checked)}
              className="h-4 w-4"
            />
            {browserAccessEnabled ? 'Enabled' : 'Disabled'}
            {savingBrowserAccess && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'environments' && dbAccessEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Direct database access</CardTitle>
            <CardDescription>
              Lets a task expose its DDEV project database on a loopback host port so users can
              connect a local DB client (mysql/psql/DataGrip) to localhost on the published port
              while developing. Opt-in per task (default off); the port binds 127.0.0.1 only. Global
              kill-switch across every repo; OFF refuses the opt-in everywhere. Read at runner start
              — a mid-task flip needs Stop/Retry to take effect.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={dbAccessEnabled}
              disabled={savingDbAccess}
              onChange={(e) => void setDbAccess(e.target.checked)}
              className="h-4 w-4"
            />
            {dbAccessEnabled ? 'Enabled' : 'Disabled'}
            {savingDbAccess && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'environments' && ddevRegistryCacheEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>DDEV image cache</CardTitle>
            <CardDescription>
              Routes each task&apos;s DDEV runner Docker Hub pulls through a shared pull-through
              cache (a registry mirror on a persistent volume), so a repo&apos;s DDEV base images
              are pulled once and served locally to every later task instead of re-pulled per task.
              Global kill-switch across every repo; OFF makes runners pull direct from Docker Hub.
              Read at runner start — a mid-task flip needs Stop/Retry. To reclaim disk, remove the
              haive-ddev-registry container and haive_ddev_registry_cache volume (re-created on next
              worker boot).
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={ddevRegistryCacheEnabled}
              disabled={savingDdevRegistryCache}
              onChange={(e) => void setDdevRegistryCache(e.target.checked)}
              className="h-4 w-4"
            />
            {ddevRegistryCacheEnabled ? 'Enabled' : 'Disabled'}
            {savingDdevRegistryCache && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'execution' && allowanceWatchMode !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Provider-outage recovery</CardTitle>
            <CardDescription>
              What happens when a task fails because its CLI provider hit a session / rate limit or
              returned a server error, and that provider later recovers. <strong>off</strong> — do
              not monitor at all; nothing watches the provider and nothing notifies.{' '}
              <strong>notify</strong> (default) — watch, and send a browser notification naming the
              CLI once it is back, so you decide when to resume. <strong>auto</strong> — also resume
              the task automatically, preserving completed work (e.g. skills already generated).
              Auto is capped at a few consecutive auto-resumes per task to avoid thrashing, then
              falls back to notifying; any manual action or successful step resets the count. Rate
              limits resolve off the provider&apos;s usage window; server errors resolve off a
              cool-off plus, where readable, a fresh successful call to the provider. Takes effect
              within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <select
              value={allowanceWatchMode}
              disabled={savingAllowanceWatch}
              onChange={(e) => void setAllowanceWatchMode(e.target.value)}
              className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
            >
              <option value="off">off</option>
              <option value="notify">notify</option>
              <option value="auto">auto</option>
            </select>
            {savingAllowanceWatch && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'environments' && ddevControlEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>DDEV control (agent MCP)</CardTitle>
            <CardDescription>
              Gives a DDEV task&apos;s AI CLI a ddev-control MCP with ddev_status, ddev_logs, and
              ddev_restart tools, so the agent can inspect and recover its OWN per-task DDEV runner
              when the app 404s instead of guessing at a code bug. Global kill-switch across every
              repo; OFF stops injecting the server everywhere. Read at cli-exec build time (a
              mid-task flip applies to the next CLI invocation).
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={ddevControlEnabled}
              disabled={savingDdevControl}
              onChange={(e) => void setDdevControl(e.target.checked)}
              className="h-4 w-4"
            />
            {ddevControlEnabled ? 'Enabled' : 'Disabled'}
            {savingDdevControl && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'execution' && chromeMcpTimeoutMs !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Chrome MCP tool timeout</CardTitle>
            <CardDescription>
              Hard wall-clock cap on a single chrome-devtools MCP tool call. Without it the CLI
              default is ~28 hours and a hung browser tool burns the whole step budget (observed: a
              26-minute close_page). Progress from the server does not extend the cap. An expired
              call returns an error to the agent, which keeps working — it does not fail the step.
              The longest successful calls seen here were ~220s, so keep headroom above that. 0
              removes the cap. Read at cli-exec build time (a change applies to the next CLI
              invocation); persists across restarts.
            </CardDescription>
          </CardHeader>
          <div className="flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Timeout (ms, 0 = no cap)
              <input
                type="number"
                min={0}
                max={3600000}
                value={chromeMcpTimeoutInput}
                onChange={(e) => setChromeMcpTimeoutInput(e.target.value)}
                className="w-28 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingChromeMcpTimeout}
              onClick={() => void saveChromeMcpTimeout()}
            >
              {savingChromeMcpTimeout ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </Card>
      )}

      {tab === 'capacity' && fairEnabled !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Fair scheduling</CardTitle>
            <CardDescription>
              Shares the global CLI/agent concurrency fairly across users: each invocation is
              enqueued with a priority equal to the submitting user&apos;s in-flight backlog, so a
              freed slot goes to the most-starved user instead of one task&apos;s fan-out tail. Off
              = plain FIFO. Takes effect within ~30s; persists across restarts.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={fairEnabled}
              disabled={savingFair}
              onChange={(e) => void setFair(e.target.checked)}
              className="h-4 w-4"
            />
            {fairEnabled ? 'Enabled' : 'Disabled'}
            {savingFair && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}

      {tab === 'execution' &&
        (claudeSettingsProtected !== null ||
          geminiSettingsProtected !== null ||
          grokSettingsProtected !== null) && (
          <Card>
            <CardHeader>
              <CardTitle>CLI project settings protection</CardTitle>
              <CardDescription>
                Enabled by default. Managed Claude-family calls ignore the current directory’s
                .claude/settings.json and .claude/settings.local.json hooks, environment variables
                and permissions, and deny native file-tool edits to both settings files. Repository
                skills, agents and CLAUDE.md remain available. Skill/agent/command frontmatter
                hooks, plugin hooks and .mcp.json servers remain outside this protection. Haive
                supplies the RTK hook when the repository enables RTK and the sandbox image supports
                it. Turning this off restores repository settings on new calls within ~30s.
                Interactive terminals are outside this protection.
              </CardDescription>
            </CardHeader>
            {claudeSettingsProtected !== null && (
              <label className="flex items-center gap-2 text-sm text-neutral-200">
                <input
                  type="checkbox"
                  checked={claudeSettingsProtected}
                  disabled={savingClaudeSettings}
                  onChange={(e) => void setClaudeSettingsProtectionSwitch(e.target.checked)}
                  className="h-4 w-4"
                />
                Claude project settings protection:{' '}
                {claudeSettingsProtected ? 'Enabled' : 'Disabled'}
                {savingClaudeSettings && <span className="text-xs text-neutral-500">saving…</span>}
              </label>
            )}
            {geminiSettingsProtected !== null && (
              <div className="mt-4 space-y-2">
                <label className="flex items-center gap-2 text-sm text-neutral-200">
                  <input
                    type="checkbox"
                    checked={geminiSettingsProtected}
                    disabled={savingGeminiSettings}
                    onChange={(e) => void setGeminiSettingsProtectionSwitch(e.target.checked)}
                    className="h-4 w-4"
                  />
                  Gemini project settings protection:{' '}
                  {geminiSettingsProtected ? 'Enabled' : 'Disabled'}
                  {savingGeminiSettings && (
                    <span className="text-xs text-neutral-500">saving…</span>
                  )}
                </label>
                <CardDescription>
                  Enabled by default. Managed Gemini calls ignore the current directory’s
                  .gemini/settings.json and .gemini/.env and skip local .env loading. Haive keeps
                  its RTK hook in user settings. Repository context, skills and commands remain
                  available; agents follow the image’s settings. Turning this off restores previous
                  settings and dotenv loading. Interactive terminals are outside this protection.
                </CardDescription>
              </div>
            )}
            {grokSettingsProtected !== null && (
              <div className="mt-4 space-y-2">
                <label className="flex items-center gap-2 text-sm text-neutral-200">
                  <input
                    type="checkbox"
                    checked={grokSettingsProtected}
                    disabled={savingGrokSettings}
                    onChange={(e) => void setGrokSettingsProtectionSwitch(e.target.checked)}
                    className="h-4 w-4"
                  />
                  Grok project settings protection: {grokSettingsProtected ? 'Enabled' : 'Disabled'}
                  {savingGrokSettings && <span className="text-xs text-neutral-500">saving…</span>}
                </label>
                <CardDescription>
                  Enabled by default. Managed Grok calls mask repository settings, including hooks,
                  MCP, LSP and plugins, except for Grok command hooks the repository owner approved.
                  Turning protection off lets Grok load repository settings natively for new task
                  runs, including in task worktrees. Skills, agents and AGENTS.md stay available.
                  Agent frontmatter hooks remain outside this protection. Interactive terminals are
                  outside this protection.
                </CardDescription>
              </div>
            )}
          </Card>
        )}

      {tab === 'execution' && modelIdentityStrict !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Strict model identity</CardTitle>
            <CardDescription>
              The model-health step always records which model actually answered — read from the
              CLI&apos;s own output, not from what was configured. This decides what happens when
              those disagree. Off (default) = record it, show a warning on the task, keep running; a
              difference is often benign, since a model alias legitimately resolves to a dated
              snapshot. On = fail the task instead, for providers that must be pinned exactly
              (measured: a provider configured for glm-5.2[1m] was served glm-5.3). Never fires for
              CLIs that report no model at all, such as codex and amp. Takes effect within ~30s.
            </CardDescription>
          </CardHeader>
          <label className="flex items-center gap-2 text-sm text-neutral-200">
            <input
              type="checkbox"
              checked={modelIdentityStrict}
              disabled={savingModelIdentityStrict}
              onChange={(e) => void setModelIdentityStrictSwitch(e.target.checked)}
              className="h-4 w-4"
            />
            {modelIdentityStrict ? 'Enabled' : 'Disabled'}
            {savingModelIdentityStrict && <span className="text-xs text-neutral-500">saving…</span>}
          </label>
        </Card>
      )}
    </div>
  );
}
