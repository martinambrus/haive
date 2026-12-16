'use client';
import { LinkButton } from '@/components/ui';

import Link from 'next/link';
import { startTaskWithAttachmentConfirmation } from '@/lib/start-task';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock, Unlock } from 'lucide-react';
import { usePageTitle } from '@/lib/use-page-title';
import { taskOrigin, rememberTaskOrigin } from '@/lib/task-origin';
import {
  resolveCliChoiceValue,
  resolveSummaryChoiceValue,
  SUMMARY_CLI_OFF,
  type LastCliChoice,
  type LastSummaryCliChoice,
} from '@/lib/last-cli-choice';
import type {
  TaskIntegrationChoice,
  TaskIntegrationPreview,
  PlanNodeTaskRole,
  PlanTaskProposal,
} from '@haive/shared';
import type { PublicTaskType } from '@haive/shared/modularity';
import { describePlanNodesForTask } from '@haive/shared/plan-describe';
import { taskProposal } from '@/components/plan/plan-chat-turn';
import { attachmentUnavailableNote } from '@/lib/attachment-availability';
import { stepCliProviderIds } from '@/lib/step-cli-providers';
import { TaskIntegrationPicker } from '@/components/task-integration-picker';
import {
  TaskBudgetFields,
  budgetDraft,
  parseBudgetDraft,
  type BudgetDraft,
} from '@/components/task-budget';
import type { TaskBudgetLimits } from '@/lib/api-client';
import { HoursMinutesInput } from '@/components/hours-minutes-input';
import { UploadFailureList } from '@/components/attachments/upload-failure-list';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import {
  buildNewTaskBody,
  buildNewTaskTypeOptions,
  cliMemoryRepositoryId,
  newTaskFields,
} from '@/lib/new-task-type';
import {
  api,
  API_BASE_URL,
  getPlanMessages,
  getPlanNode,
  listTaskTypes,
  getSavedStepClis,
  getTaskIntegrationPreview,
  attachmentUploadName,
  uploadTaskAttachment,
  type CliProvider,
  type PlanBlocker,
  type OnboardingStatus,
  type UpcomingCliStep,
  type Repository,
  type Task,
  type TaskListResponse,
  type WorkflowType,
} from '@/lib/api-client';
import {
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  FormError,
  Input,
  Label,
} from '@/components/ui';

const DUMP_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB

// Chunked upload of a DB dump (mirrors the repo archive upload). Returns the
// dbUploadId to attach to the task; the dump is imported + deleted later by the
// task's env-boot/import step.
async function chunkedUploadDbDump(opts: {
  file: File;
  onProgress: (pct: number) => void;
}): Promise<string> {
  const { file, onProgress } = opts;
  const initRes = await fetch(`${API_BASE_URL}/db-dumps/upload/init`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: file.name, totalSize: file.size, chunkSize: DUMP_CHUNK_SIZE }),
  });
  if (!initRes.ok) {
    const b = (await initRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(b.error ?? `Failed to start dump upload (HTTP ${initRes.status})`);
  }
  const { session: initial } = (await initRes.json()) as {
    session: { id: string; bytesReceived: number };
  };
  let offset = initial.bytesReceived;
  onProgress(file.size === 0 ? 100 : Math.floor((offset / file.size) * 100));
  while (offset < file.size) {
    const end = Math.min(offset + DUMP_CHUNK_SIZE, file.size);
    const slice = file.slice(offset, end);
    const res = await fetch(`${API_BASE_URL}/db-dumps/upload/${initial.id}/chunk`, {
      method: 'PUT',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${offset}-${end - 1}/${file.size}`,
      },
      body: slice,
    });
    if (!res.ok) {
      const b = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(b.error ?? `Dump chunk failed (HTTP ${res.status})`);
    }
    const { session } = (await res.json()) as { session: { bytesReceived: number } };
    offset = session.bytesReceived;
    onProgress(Math.floor((offset / file.size) * 100));
  }
  const completeRes = await fetch(`${API_BASE_URL}/db-dumps/upload/${initial.id}/complete`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!completeRes.ok) {
    const b = (await completeRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(b.error ?? `Failed to finalize dump upload (HTTP ${completeRes.status})`);
  }
  return initial.id;
}

interface AttachmentOutcome {
  taskId: string;
  /** The start action's answer, or null when the call itself failed. */
  start: { started: boolean; status: string } | null;
  /** The api's words for that failure. */
  startError: string | null;
  total: number;
  failed: { name: string; message: string }[];
}

function DefaultCliNote({
  providerId,
  providers,
}: {
  providerId: string | null;
  providers: CliProvider[];
}) {
  const p = providers.find((x) => x.id === providerId);
  if (!p) return null;
  return (
    <p className="text-xs text-neutral-400">{`Steps with no saved CLI will use ${p.label} (${p.name}).`}</p>
  );
}

function SavedStepClis({
  steps,
  providers,
}: {
  steps: UpcomingCliStep[];
  providers: CliProvider[];
}) {
  const listedProviderIds = new Set(providers.map((p) => p.id));
  const rows = steps.flatMap((step) => {
    const ids = stepCliProviderIds({ step, taskCliProviderId: null, listedProviderIds });
    return ids.length > 0 ? [{ step, ids }] : [];
  });
  if (rows.length === 0) return null;
  return (
    <div className="rounded-md border border-neutral-800 bg-neutral-900/40 px-3 py-2 text-xs">
      <p className="text-neutral-400">
        With no default CLI, a step that has a saved CLI of its own still uses it:
      </p>
      <ul className="mt-1 flex flex-col gap-0.5 text-neutral-300">
        {rows.map(({ step, ids }) => (
          <li key={step.stepId} className="break-words">
            {step.title}{' '}
            <span className="font-mono text-[11px] text-neutral-600">{step.stepId}</span>
            {' — '}
            {ids
              .map((id) => providers.find((p) => p.id === id))
              .filter((p): p is CliProvider => p !== undefined)
              .map((p) => `${p.label} (${p.name})`)
              .join(', ')}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function NewTaskPage() {
  usePageTitle('New task');
  const router = useRouter();
  // Where this form was opened from — a plan node, the repositories list. The
  // form is a waypoint, not a destination: Cancel returns there, and the task it
  // creates inherits the same origin so the whole chain leads back to one place.
  const origin = taskOrigin('/tasks/new');
  const searchParams = useSearchParams();
  const queryRepoId = searchParams.get('repositoryId');
  // run_app: a deterministic "run this repository" task (no implementation pipeline).
  // Preset from the repo card's "Run app" button (?mode=run_app); also selectable
  // here via the task-type select below.
  const [taskType, setTaskType] = useState(
    searchParams.get('mode') === 'run_app' ? 'run_app' : 'workflow',
  );
  const [taskTypeRows, setTaskTypeRows] = useState<PublicTaskType[]>([]);
  const typeOptions = useMemo(() => buildNewTaskTypeOptions(taskTypeRows), [taskTypeRows]);
  const selectedType = typeOptions.find((o) => o.value === taskType) ?? typeOptions[0]!;
  const isRunApp = selectedType.kind === 'run_app';
  /** Set by the plan canvas's "Create a task from this" button. Recorded on the
   *  task so its completion greens the plan node; carried in the query rather
   *  than picked here, because the node is chosen ON the canvas where its
   *  context is visible. */
  const planNodeIdParam = searchParams.get('planNodeId');
  /** The whole node set this task serves. `planNodeId` is the older single-node
   *  spelling and still arrives from bookmarked canvas links, so both are folded
   *  here exactly as `resolvePlanNodeLinks` folds them server-side. */
  const planNodeIds = useMemo(() => {
    const fromList = (searchParams.get('planNodeIds') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    return [...new Set([...fromList, ...(planNodeIdParam ? [planNodeIdParam] : [])])];
  }, [searchParams, planNodeIdParam]);
  /** A plan chat's own proposal, addressed rather than copied: the turn that made
   *  it holds it durably in `patch_json`, so the link names the turn and this
   *  form reads it back. Both halves or neither. */
  const proposalNode = searchParams.get('proposalNode');
  const proposalMessage = searchParams.get('proposalMessage');
  const fromPlanChat = searchParams.get('fromPlanChat') === '1';
  /** Whether finishing this task finishes those nodes. Defaults the way the API
   *  does — one node completes it, several deliver a slice of each — so the form
   *  and the server never disagree about an unanswered question. */
  const [planNodeRole, setPlanNodeRole] = useState<PlanNodeTaskRole>(() => {
    const p = searchParams.get('planNodeRole');
    if (p === 'implements' || p === 'touched') return p;
    return planNodeIds.length === 1 ? 'implements' : 'touched';
  });
  /** The nodes as the plan describes them, so the form can name what it is about
   *  to link rather than print uuids. */
  const [planNodes, setPlanNodes] = useState<{ id: string; title: string }[]>([]);
  /** What those nodes are waiting on, if anything. Fetched rather than passed in
   *  the query: the canvas link can be typed by hand or bookmarked, and the API
   *  refuses a blocked node either way — so this page has to be able to explain
   *  the refusal rather than surface it as a bare 409. */
  const [planBlockers, setPlanBlockers] = useState<PlanBlocker[] | null>(null);
  const [overrideBlocked, setOverrideBlocked] = useState(false);
  const presetAppliedRef = useRef(false);
  const [repos, setRepos] = useState<Repository[] | null>(null);
  const [providers, setProviders] = useState<CliProvider[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // The draft wins over `?title=`: it is the richer of the two and only exists
  // when something deliberately handed this form a task to create.
  const [taskBudget, setTaskBudget] = useState<BudgetDraft>({ tokenLimit: '', costLimitUsd: '' });
  const budgetPrefill = useRef<BudgetDraft>({ tokenLimit: '', costLimitUsd: '' });
  const budgetEdited = useRef({ tokenLimit: false, costLimitUsd: false });
  const budgetDefaultsLoaded = useRef(false);
  const [budgetLoadError, setBudgetLoadError] = useState(false);
  const [title, setTitle] = useState(searchParams.get('title') ?? '');
  const [description, setDescription] = useState('');
  /** Whether the person has edited these themselves. The plan fill below writes
   *  only into fields nobody has touched — a derived description is a starting
   *  point, and silently restoring it over an edit would be the worse failure. */
  const titleTouched = useRef(false);
  const descriptionTouched = useRef(false);
  const [estimatedTime, setEstimatedTime] = useState<number | ''>('');
  const [repositoryId, setRepositoryId] = useState<string>('');
  const [cliProviderId, setCliProviderId] = useState<string>('');
  const [ignoreSavedStepClis, setIgnoreSavedStepClis] = useState(false);
  // '' = inherit the step's CLI, a uuid = use it for recaps, SUMMARY_CLI_OFF = no recap.
  const [summaryCliProviderId, setSummaryCliProviderId] = useState<string>('');
  // The repository each CLI dropdown was last picked for, so a remembered choice that answers
  // after a pick for the same repository never replaces it.
  const cliPickedFor = useRef<string | null>(null);
  const summaryCliPickedFor = useRef<string | null>(null);
  const [isBugFix, setIsBugFix] = useState(false);
  const [feature, setFeature] = useState('');
  const [featureSuggestions, setFeatureSuggestions] = useState<string[]>([]);
  const [showFeatureSuggestions, setShowFeatureSuggestions] = useState(false);
  const [affectedClients, setAffectedClients] = useState('');
  const [parentTaskId, setParentTaskId] = useState('');
  const [parentOptions, setParentOptions] = useState<Task[] | null>(null);

  const [onboardingStatus, setOnboardingStatus] = useState<OnboardingStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  // Only a Workflow choice is inferred from the repository; a custom type is exactly what was picked.
  const inferredType: WorkflowType | null = isRunApp
    ? 'run_app'
    : selectedType.kind !== 'workflow'
      ? null
      : onboardingStatus
        ? onboardingStatus.onboarded || onboardingStatus.nothingToOnboard
          ? 'workflow'
          : 'onboarding'
        : null;
  const fields = newTaskFields(selectedType, inferredType);
  const savedStepsSlug = selectedType.kind === 'custom' ? selectedType.value : inferredType;
  const [savedSteps, setSavedSteps] = useState<{
    slug: string;
    steps: UpcomingCliStep[];
    defaultProviderId: string | null;
  } | null>(null);

  const integrationSelection = JSON.stringify([savedStepsSlug, repositoryId]);
  const [integrationPicks, setIntegrationPicks] = useState<{
    selection: string;
    choices: TaskIntegrationChoice[];
  }>({ selection: '', choices: [] });
  const integrationChoices =
    integrationPicks.selection === integrationSelection ? integrationPicks.choices : [];
  const integrationKey = JSON.stringify([integrationSelection, integrationChoices]);
  const integrationKeyRef = useRef(integrationKey);
  integrationKeyRef.current = integrationKey;
  const [integrationRetry, setIntegrationRetry] = useState(0);
  const [integrationState, setIntegrationState] = useState<{
    key: string;
    preview: TaskIntegrationPreview | null;
    error: string | null;
  } | null>(null);
  const integrationCurrent = integrationState?.key === integrationKey ? integrationState : null;
  const integrationPending = !!savedStepsSlug && integrationCurrent === null;
  const integrationAdmitted = integrationCurrent?.preview?.admitted === true;
  useEffect(() => {
    if (!savedStepsSlug) return;
    let cancelled = false;
    setIntegrationState(null);
    void getTaskIntegrationPreview({
      type: savedStepsSlug,
      repositoryId: repositoryId || undefined,
      choices: integrationChoices,
    })
      .then((preview) => {
        if (!cancelled && integrationKeyRef.current === integrationKey)
          setIntegrationState({ key: integrationKey, preview, error: null });
      })
      .catch((err: unknown) => {
        if (!cancelled && integrationKeyRef.current === integrationKey)
          setIntegrationState({
            key: integrationKey,
            preview: null,
            error: err instanceof Error ? err.message : 'Failed to check integration accounts',
          });
      });
    return () => {
      cancelled = true;
    };
  }, [integrationKey, integrationRetry]);

  const lockOn = ignoreSavedStepClis && cliProviderId !== '';

  const [resetting, setResetting] = useState(false);
  const [resetNote, setResetNote] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dumpFile, setDumpFile] = useState<File | null>(null);
  const [dumpProgress, setDumpProgress] = useState(0);
  const [dumpUploading, setDumpUploading] = useState(false);
  const dumpInputRef = useRef<HTMLInputElement>(null);
  const [attachmentFiles, setAttachmentFiles] = useState<File[]>([]);
  const [attachmentUploading, setAttachmentUploading] = useState(false);
  const [attachmentOutcome, setAttachmentOutcome] = useState<AttachmentOutcome | null>(null);

  /** The file and folder pickers ADD to one list. Replacing it would mean picking
   *  a folder silently discards the files picked a moment earlier. */
  function addAttachments(picked: FileList | null) {
    if (!picked || picked.length === 0) return;
    setAttachmentFiles((prev) => [
      ...prev,
      ...Array.from(picked).filter(
        (f) =>
          !prev.some(
            (p) => attachmentUploadName(p) === attachmentUploadName(f) && p.size === f.size,
          ),
      ),
    ]);
  }

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [repoRes, providerRes] = await Promise.all([
          api.get<{ repositories: Repository[] }>('/repos'),
          api.get<{ providers: CliProvider[] }>('/cli-providers').catch(() => ({
            providers: [],
          })),
        ]);
        if (cancelled) return;
        setRepos(repoRes.repositories);
        setProviders(providerRes.providers);
      } catch (err) {
        if (cancelled) return;
        setLoadError((err as Error).message ?? 'Failed to load repositories');
      }
    }
    void load();
    void api
      .get<TaskBudgetLimits>('/user-settings/task-budget')
      .then((limits) => {
        if (cancelled) return;
        const prefill = budgetDraft(limits);
        budgetPrefill.current = prefill;
        budgetDefaultsLoaded.current = true;
        setTaskBudget((current) => ({
          tokenLimit: budgetEdited.current.tokenLimit ? current.tokenLimit : prefill.tokenLimit,
          costLimitUsd: budgetEdited.current.costLimitUsd
            ? current.costLimitUsd
            : prefill.costLimitUsd,
        }));
      })
      .catch(() => {
        if (!cancelled) setBudgetLoadError(true);
      });
    void listTaskTypes()
      .then((res) => {
        if (!cancelled) setTaskTypeRows(res.taskTypes);
      })
      .catch(() => {
        /* non-fatal: Workflow and Run the app need no list */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The repository the status shows and the newest question asked about it: any other answer is stale.
  const statusRepoId = useRef('');
  const statusRequest = useRef(0);

  const refreshStatus = useCallback(async (repoId: string) => {
    if (repoId !== statusRepoId.current) return;
    const request = ++statusRequest.current;
    const stale = () => request !== statusRequest.current;
    if (!repoId) {
      setOnboardingStatus(null);
      setStatusError(null);
      setStatusLoading(false);
      return;
    }
    setStatusLoading(true);
    setStatusError(null);
    try {
      const res = await api.get<OnboardingStatus>(`/repos/${repoId}/onboarding-status`);
      if (!stale()) setOnboardingStatus(res);
    } catch (err) {
      if (!stale()) {
        setOnboardingStatus(null);
        setStatusError((err as Error).message ?? 'Failed to check onboarding status');
      }
    } finally {
      if (!stale()) setStatusLoading(false);
    }
  }, []);

  function selectRepository(id: string) {
    setRepositoryId(id);
    setOnboardingStatus(null);
    setStatusError(null);
    setResetError(null);
    setResetNote(null);
    setParentTaskId('');
    setParentOptions(null);
    if (attachmentUnavailableNote(repos?.find((r) => r.id === id)) !== null) setAttachmentFiles([]);
  }

  useEffect(() => {
    if (presetAppliedRef.current || !queryRepoId || !repos) return;
    presetAppliedRef.current = true;
    if (repos.some((r) => r.id === queryRepoId && r.status === 'ready')) {
      setRepositoryId(queryRepoId);
    }
  }, [queryRepoId, repos]);

  useEffect(() => {
    statusRepoId.current = fields.onboardingStatus ? repositoryId : '';
    void refreshStatus(statusRepoId.current);
  }, [repositoryId, refreshStatus, fields.onboardingStatus]);

  /**
   * The proposal a plan chat made, read back from the turn that made it.
   *
   * Addressed, never copied: `patch_json` already holds it durably, so a link
   * that names the turn survives a reload, a new tab and being shared, none of
   * which a copy in browser storage does. Null whenever the link carries no
   * proposal, the turn has gone, or its payload is not one — every case falls
   * through to the description derived from the nodes themselves.
   */
  const loadChatProposal = useCallback(async (): Promise<PlanTaskProposal | null> => {
    if (!proposalNode || !proposalMessage || !repositoryId) return null;
    try {
      const { messages } = await getPlanMessages(repositoryId, proposalNode);
      return taskProposal(messages.find((m) => m.id === proposalMessage)?.patch);
    } catch {
      return null;
    }
  }, [proposalNode, proposalMessage, repositoryId]);

  useEffect(() => {
    if (planNodeIds.length === 0 || !repositoryId) return;
    let cancelled = false;
    void (async () => {
      const details = await Promise.all(
        planNodeIds.map((id) => getPlanNode(repositoryId, id).catch(() => null)),
      );
      if (cancelled) return;
      setPlanNodes(
        details.flatMap((d, i) =>
          d
            ? [{ id: d.node.id, title: d.node.title }]
            : [{ id: planNodeIds[i]!, title: planNodeIds[i]! }],
        ),
      );
      // Blockers INSIDE the set are satisfied by this task, which is the same
      // rule the API applies — showing them would offer an override for
      // something nothing is refusing.
      const inSet = new Set(planNodeIds);
      const outside = details.flatMap((d) =>
        d ? d.node.blockedBy.filter((b) => !inSet.has(b.nodeId)) : [],
      );
      // A node that cannot be read is not a node that is blocked. Say nothing
      // about it and let the API's own refusal be the authority.
      setPlanBlockers([...new Map(outside.map((b) => [b.nodeId, b])).values()]);

      // Write the description FROM the plan. Nobody arriving from a canvas
      // should have to paraphrase nodes they are looking at, and an empty
      // description is not merely inconvenient: it is what 00-triage classifies
      // on, what 03-phase-0a searches against, and what the create endpoint
      // refuses a workflow task without.
      const loaded = details.flatMap((d) => (d ? [d] : []));
      const proposal = await loadChatProposal();
      if (cancelled) return;
      const composed =
        proposal?.description ||
        describePlanNodesForTask(
          loaded.map((d) => ({
            id: d.node.id,
            title: d.node.title,
            body: d.node.body,
            ancestry: d.ancestry.map((c) => c.title),
          })),
          // `blockedBy` is each node's own unmet prerequisites; the renderer
          // keeps only the ones inside the set, which is exactly the order this
          // one task has to build in.
          loaded.flatMap((d) =>
            d.node.blockedBy.map((b) => ({ fromNodeId: d.node.id, toNodeId: b.nodeId })),
          ),
        );
      if (!descriptionTouched.current && composed) setDescription(composed);
      if (!titleTouched.current && proposal?.title) setTitle(proposal.title);
    })();
    return () => {
      cancelled = true;
    };
  }, [planNodeIds, repositoryId, loadChatProposal]);

  // QOL: preselect both CLI dropdowns from what this repo's last task CHOSE (any repo's with none picked).
  // Includes the choices a NULL fk cannot express — "(none)" on the main dropdown
  // and "(inherit)"/"(off)" on the summary one — which is what the server's
  // cli_choice_recorded / summary_cli_choice_recorded flags are for. A repo with no
  // recorded choice resolves to the default, so switching repositories never carries
  // the previous one's pick over. Waits for `providers` so a provider deleted or disabled since
  // that task falls back instead of selecting a dead option.
  const memoryRepositoryId = cliMemoryRepositoryId(fields, repositoryId);
  useEffect(() => {
    if (memoryRepositoryId === null || !providers) return;
    let cancelled = false;
    const query = memoryRepositoryId
      ? `?repositoryId=${encodeURIComponent(memoryRepositoryId)}`
      : '';
    void api
      .get<{ cliChoice: LastCliChoice; summaryChoice: LastSummaryCliChoice }>(
        `/tasks/last-cli${query}`,
      )
      .then((res) => {
        if (cancelled) return;
        const ids = providers.filter((p) => p.enabled).map((p) => p.id);
        if (cliPickedFor.current !== memoryRepositoryId) {
          cliPickedFor.current = null;
          setCliProviderId(resolveCliChoiceValue(res.cliChoice, ids));
        }
        if (summaryCliPickedFor.current !== memoryRepositoryId) {
          summaryCliPickedFor.current = null;
          setSummaryCliProviderId(resolveSummaryChoiceValue(res.summaryChoice, ids));
        }
      })
      .catch(() => {
        /* non-fatal: leave the current selection */
      });
    return () => {
      cancelled = true;
    };
  }, [memoryRepositoryId, providers]);

  useEffect(() => {
    if (!fields.cliPickers || !savedStepsSlug) return;
    let cancelled = false;
    getSavedStepClis(savedStepsSlug)
      .then((res) => {
        if (!cancelled)
          setSavedSteps({
            slug: savedStepsSlug,
            steps: res.steps,
            defaultProviderId: res.defaultProviderId,
          });
      })
      .catch(() => {
        /* non-fatal: no list */
      });
    return () => {
      cancelled = true;
    };
  }, [fields.cliPickers, savedStepsSlug]);

  // Feature/area autocomplete: once >=2 chars are typed and a repo is selected,
  // fetch prior feature names for that repo (substring match) so the user reuses
  // an existing name instead of inventing a near-duplicate. Debounced so each
  // keystroke doesn't hit the API; `cancelled` drops a stale response if the
  // inputs change (or the component unmounts) before it resolves.
  useEffect(() => {
    const term = feature.trim();
    if (term.length < 2 || !repositoryId) {
      setFeatureSuggestions([]);
      return;
    }
    let cancelled = false;
    const handle = setTimeout(() => {
      void api
        .get<{ suggestions: string[] }>(
          `/tasks/feature-suggestions?repositoryId=${encodeURIComponent(
            repositoryId,
          )}&q=${encodeURIComponent(term)}`,
        )
        .then((res) => {
          if (!cancelled) setFeatureSuggestions(res.suggestions);
        })
        .catch(() => {
          if (!cancelled) setFeatureSuggestions([]);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [feature, repositoryId]);

  async function handleResetOnboarding() {
    if (!repositoryId) return;
    const confirmed = window.confirm(
      'This will permanently remove onboarding artifacts from the repository root so onboarding can run again:\n' +
        '  • delete the agents and skills directory of every CLI Haive wrote to here (.codex, .gemini,\n' +
        '    .grok, .agents) — a CLI directory it has no record of writing is kept and listed instead\n' +
        '  • move anything in those directories that Haive did not write into the <dir>-legacy sibling\n' +
        '    first, so nothing of yours is deleted\n' +
        '  • delete from .claude/ only what Haive has a record of writing, and leave the rest\n' +
        '  • delete the knowledge base and learnings, .ripgreprc, .haive/install.json and the\n' +
        '    project-state record in .haive-data/state/\n' +
        '  • strip haive-managed blocks from AGENTS.md, CLAUDE.md, and GEMINI.md (file removed if empty after)\n\n' +
        'Kept and listed afterwards: your own files in .claude/, mcp_settings.json, any *-legacy directory,\n' +
        'and a settings.json that does not match what Haive wrote. Nested directories inside subfolders are\n' +
        'untouched, and so is content outside the marker blocks. This cannot be undone. Continue?',
    );
    if (!confirmed) return;
    setResetting(true);
    setResetError(null);
    setResetNote(null);
    try {
      const res = await api.delete<{
        ok: boolean;
        removed: string[];
        cleaned: string[];
        skipped?: { path: string; reason: string }[];
        quarantined?: { from: string; to: string; reason?: 'edited' }[];
      }>(`/repos/${repositoryId}/onboarding-artifacts`);
      // A reset that could not touch one of the rules files has to SAY so. The run afterwards
      // re-generates its own markers, so a file the strip skipped silently keeps whatever the
      // previous run left in it — and this is not an error: everything else was reset.
      // A file MOVED out of a directory Haive then deleted has to be said out loud too, or the
      // user looks for it where it was and concludes the reset ate it.
      const notes: string[] = [];
      if (res.quarantined?.length) {
        // `reason` is present only where it says something. Most quarantines are the expected
        // case — a definition the person wrote by hand — and labelling those adds nothing; a file
        // Haive GENERATED and then found changed is the one worth naming, because it is the
        // difference between "this was always yours" and "you edited ours". The wording is web's
        // rather than the API's: the field is a structural value, matching the rule that display
        // copy is never state.
        notes.push(
          `Moved out of the way: ${res.quarantined
            .map(
              (q) =>
                `${q.from} → ${q.to}${q.reason === 'edited' ? ' (edited since Haive wrote it)' : ''}`,
            )
            .join(', ')}.`,
        );
      }
      if (res.skipped?.length) {
        notes.push(`Left alone: ${res.skipped.map((s) => `${s.path} (${s.reason})`).join(', ')}.`);
      }
      if (notes.length && statusRepoId.current === repositoryId) setResetNote(notes.join(' '));
      await refreshStatus(repositoryId);
    } catch (err) {
      if (statusRepoId.current === repositoryId) {
        setResetError((err as Error).message ?? 'Failed to reset onboarding');
        // Files may have been removed before the reset failed. Only a fresh answer can
        // vouch for readiness; keep the reset diagnosis beside that independent read.
        await refreshStatus(repositoryId);
      }
    } finally {
      setResetting(false);
    }
  }

  /** Accept a repository whose onboarding artifacts are all there but whose run never
   *  reached `completed` — a failure at a late step leaves a finished knowledge base and no
   *  verdict, and the only other way back would be wiping it all and starting again. */
  async function handleMarkOnboarded() {
    if (!repositoryId) return;
    setMarking(true);
    try {
      await api.post<{ ok: boolean; onboardedAt: string }>(
        `/repos/${repositoryId}/mark-onboarded`,
        {},
      );
      await refreshStatus(repositoryId);
    } catch (err) {
      if (statusRepoId.current === repositoryId) {
        setStatusError((err as Error).message ?? 'Failed to mark the repository onboarded');
      }
    } finally {
      setMarking(false);
    }
  }

  // Parent-task picker options: completed workflow tasks in the selected repo,
  // fetched only when this is a bug fix and a repo is chosen (cleared otherwise).
  // Filtered to type==='workflow' to keep the dropdown to real features; the API
  // re-checks the same constraints on submit, so this is a UX filter only.
  useEffect(() => {
    if (!isBugFix || !repositoryId) {
      setParentOptions(null);
      setParentTaskId('');
      return;
    }
    let cancelled = false;
    api
      .get<TaskListResponse>(`/tasks?repositoryId=${repositoryId}&status=completed&pageSize=100`)
      .then((r) => {
        if (!cancelled) setParentOptions(r.tasks.filter((t) => t.type === 'workflow'));
      })
      .catch(() => {
        if (!cancelled) setParentOptions(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isBugFix, repositoryId]);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (selectedType.disabled) {
      setError(`${selectedType.label} is unavailable: ${selectedType.reason}`);
      return;
    }
    if (fields.repository === 'required' && !repositoryId) {
      setError('Repository is required');
      return;
    }
    if (fields.onboardingGate && (!onboardingStatus || statusLoading)) {
      setError('Waiting for onboarding status check');
      return;
    }
    // The inferred type here is `onboarding`, and the API refuses a second run on a repo
    // that already has one in flight — so say why instead of posting into a 409.
    if (fields.onboardingGate && onboardingStatus?.onboardingTaskId) {
      setError('Onboarding is still running on this repository. Open that task or wait for it.');
      return;
    }
    if (!integrationAdmitted) {
      setError(
        'Wait for the integration check and choose an available account for each required integration',
      );
      return;
    }
    // `nothingToOnboard` counts as onboarded HERE and only here: without it a
    // repository created empty can never run a workflow task, because a missing
    // knowledge base forces the first task to be an onboarding pass over a tree
    // with nothing in it.
    const type: string =
      selectedType.kind === 'custom'
        ? selectedType.value
        : isRunApp
          ? 'run_app'
          : onboardingStatus?.onboarded || onboardingStatus?.nothingToOnboard
            ? 'workflow'
            : 'onboarding';
    const repoName = repos?.find((r) => r.id === repositoryId)?.name;
    const finalTitle =
      title.trim() || (isRunApp ? (repoName ? `run ${repoName} app` : 'Run app') : '');
    if (!finalTitle) {
      setError('Title is required');
      return;
    }
    if (type === 'workflow' && !description.trim()) {
      setError('Description is required for workflow tasks');
      return;
    }
    if (fields.planNodeLink && planBlockers && planBlockers.length > 0 && !overrideBlocked) {
      setError('This plan node is waiting on other work. Tick "start it anyway" to go ahead.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const body = buildNewTaskBody({
        type,
        fields: newTaskFields(selectedType, type),
        title: finalTitle,
        repositoryId,
        description,
        estimatedTime,
        cliProviderId,
        ignoreSavedStepClis: lockOn,
        summaryCliProviderId,
        planNodeIds,
        planNodeRole,
        overrideBlocked,
        fromPlanChat,
        isBugFix,
        feature,
        affectedClients,
        parentTaskId,
      });

      const budgetChanged = (Object.keys(taskBudget) as (keyof BudgetDraft)[]).some(
        (field) =>
          budgetEdited.current[field] &&
          (!budgetDefaultsLoaded.current || taskBudget[field] !== budgetPrefill.current[field]),
      );
      if (budgetChanged) {
        // Create overrides replace both dimensions; the API does not accept a partial budget.
        if (
          !budgetDefaultsLoaded.current &&
          (!budgetEdited.current.tokenLimit || !budgetEdited.current.costLimitUsd)
        )
          throw new Error(
            'Budget defaults are unavailable. Set or clear both budget fields before creating a task with an override.',
          );
        body.budget = parseBudgetDraft(taskBudget);
      }
      if (integrationChoices.length > 0) body.integrationChoices = integrationChoices;
      const submittingIntegrationKey = integrationKey;

      if (newTaskFields(selectedType, type).dumpUpload && dumpFile) {
        setDumpUploading(true);
        try {
          body.dbUploadId = await chunkedUploadDbDump({
            file: dumpFile,
            onProgress: setDumpProgress,
          });
        } catch (err) {
          setError((err as Error).message ?? 'DB dump upload failed');
          setDumpUploading(false);
          setSubmitting(false);
          return;
        }
        setDumpUploading(false);
      }

      const deferStart = attachmentFiles.length > 0;
      if (deferStart) {
        body.deferStart = true;
        body.expectedAttachmentCount = attachmentFiles.length;
      }
      if (integrationKeyRef.current !== submittingIntegrationKey)
        throw new Error('The task selection changed; check integration accounts again');
      const data = await api.post<{ task: Task }>('/tasks', body);
      const failed: AttachmentOutcome['failed'] = [];
      let start: AttachmentOutcome['start'] = null;
      let startError: AttachmentOutcome['startError'] = null;
      if (deferStart) {
        setAttachmentUploading(true);
        for (const f of attachmentFiles) {
          try {
            await uploadTaskAttachment(data.task.id, f);
          } catch (e) {
            failed.push({
              name: attachmentUploadName(f),
              message: e instanceof Error ? e.message : 'Upload failed',
            });
          }
        }
        setAttachmentUploading(false);
        // The server checks the original uploads before starting; the task page is the repair surface.
        try {
          const result = await startTaskWithAttachmentConfirmation(data.task.id);
          if (result) start = { started: result.started, status: result.status };
          else startError = 'Start cancelled. Add the missing files in the task’s Attachments tab';
        } catch (e) {
          startError = e instanceof Error ? e.message : 'Failed to start the task';
        }
      }
      if (origin) rememberTaskOrigin(`/tasks/${data.task.id}`, origin);
      if (failed.length > 0 || startError !== null) {
        setAttachmentOutcome({
          taskId: data.task.id,
          start,
          startError,
          total: attachmentFiles.length,
          failed,
        });
        return;
      }
      router.push(`/tasks/${data.task.id}`);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to create task');
      if (
        (err as { code?: string }).code === 'integration-admission-required' &&
        integrationKeyRef.current === integrationKey
      ) {
        // A definition may have changed since preview. Refresh its picker, without resending creation.
        setIntegrationState(null);
        setIntegrationRetry((n) => n + 1);
      }
      setSubmitting(false);
    }
  }

  const readyRepos = repos?.filter((r) => r.status === 'ready') ?? [];
  const attachNote = attachmentUnavailableNote(repos?.find((r) => r.id === repositoryId));

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-neutral-50">
            {isRunApp ? 'Run app' : 'New task'}
          </h1>
          {!isRunApp && selectedType.kind === 'custom' && selectedType.description ? (
            <InlineMarkdown body={selectedType.description} className="text-sm text-neutral-400" />
          ) : (
            <p className="text-sm text-neutral-400">
              {isRunApp
                ? 'Bring this repository’s app up so you can browse, test, and edit it live. Optionally restore a database dump. Nothing in your repo changes unless you commit at the end.'
                : selectedType.kind === 'custom'
                  ? `Create a ${selectedType.label} task.`
                  : 'Workflow type is auto-detected from the selected repository. Onboarded repos run the autonomous workflow; fresh repos run onboarding.'}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {fields.onboardingStatus && onboardingStatus?.onboarded && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={resetting}
              onClick={handleResetOnboarding}
            >
              {resetting ? 'Resetting...' : 'Re-run onboarding'}
            </Button>
          )}
          {fields.onboardingStatus && onboardingStatus?.canMarkOnboarded && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={marking}
              onClick={handleMarkOnboarded}
            >
              {marking ? 'Marking...' : 'Mark as onboarded'}
            </Button>
          )}
          <LinkButton href={origin?.href ?? '/tasks'} variant="secondary" size="sm">
            Cancel
          </LinkButton>
        </div>
      </div>

      {loadError && (
        <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {loadError}
        </div>
      )}

      {/* autoComplete=off stops Firefox persisting the button's dynamic disabled
          state across a soft reload (Firefox bug 654072), which stripped the
          attribute before hydration and tripped a hydration mismatch. */}
      <form onSubmit={handleSubmit} autoComplete="off" className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="taskType">Task type</Label>
          <select
            id="taskType"
            value={selectedType.value}
            onChange={(e) => setTaskType(e.target.value)}
            className="h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
          >
            {typeOptions.map((o) => (
              <option key={o.value} value={o.value} disabled={o.disabled}>
                {o.disabled ? `${o.label} (unavailable: ${o.reason})` : o.label}
              </option>
            ))}
          </select>
          {selectedType.kind !== 'custom' && (
            <p className="text-xs text-neutral-500">{selectedType.description}</p>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="repositoryId">
            Repository{fields.repository === 'optional' ? ' (optional)' : ''}
          </Label>
          <select
            id="repositoryId"
            value={repositoryId}
            onChange={(e) => selectRepository(e.target.value)}
            className="h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
            required={fields.repository === 'required'}
          >
            <option value="">
              {fields.repository === 'required' ? '(select a repository)' : '(no repository)'}
            </option>
            {readyRepos.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.name} {repo.detectedFramework ? `(${repo.detectedFramework})` : ''}
              </option>
            ))}
          </select>
          {repos && readyRepos.length === 0 && fields.repository === 'required' && (
            <p className="text-xs text-neutral-500">
              No ready repositories.{' '}
              <Link href="/repos/new" className="underline">
                Add one
              </Link>{' '}
              first.
            </p>
          )}
          {repositoryId && fields.onboardingStatus && (
            <div className="mt-1 rounded-md border border-neutral-800 bg-neutral-900/40 px-3 py-2 text-xs">
              {statusLoading && <span className="text-neutral-400">Checking onboarding...</span>}
              {(resetError || statusError) && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-red-400">
                    {[resetError, statusError].filter(Boolean).join(' ')}
                  </span>
                  {/* A failed check leaves no verdict; a fresh verdict restores its own actions. */}
                  {!onboardingStatus && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={statusLoading}
                      onClick={() => void refreshStatus(repositoryId)}
                    >
                      Retry
                    </Button>
                  )}
                </div>
              )}
              {resetNote && <p className="text-amber-300">{resetNote}</p>}
              {!statusLoading && onboardingStatus && (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <span
                      className={
                        onboardingStatus.onboardingTaskId
                          ? 'rounded bg-sky-950/50 px-2 py-0.5 text-sky-300'
                          : onboardingStatus.onboarded
                            ? 'rounded bg-green-950/50 px-2 py-0.5 text-green-300'
                            : onboardingStatus.nothingToOnboard
                              ? 'rounded bg-neutral-800 px-2 py-0.5 text-neutral-300'
                              : 'rounded bg-amber-950/50 px-2 py-0.5 text-amber-300'
                      }
                    >
                      {/* Neutral, not amber: an empty project is not a repo in a
                          bad state, and an amber "Not onboarded" sitting beside
                          "Will run: workflow" reads as a contradiction. */}
                      {onboardingStatus.onboardingTaskId
                        ? 'Onboarding in progress'
                        : onboardingStatus.onboarded
                          ? 'Onboarded'
                          : onboardingStatus.nothingToOnboard
                            ? 'Empty project'
                            : 'Not onboarded'}
                    </span>
                    {onboardingStatus.onboardingTaskId ? (
                      <Link
                        href={`/tasks/${onboardingStatus.onboardingTaskId}`}
                        className="text-indigo-300 underline"
                      >
                        Open the running task
                      </Link>
                    ) : (
                      <span className="text-neutral-400">
                        Will run: <strong>{inferredType}</strong>
                      </span>
                    )}
                  </div>
                  {onboardingStatus.onboardingTaskId && (
                    <p className="text-neutral-500">
                      This repository is being onboarded right now. A second onboarding run would
                      write the same files, so it is refused until this one finishes or is
                      cancelled.
                    </p>
                  )}
                  {onboardingStatus.nothingToOnboard && (
                    <p className="text-neutral-500">
                      Nothing to onboard yet — this project has no source to build a knowledge base
                      from. Onboarding becomes available once it has code.
                    </p>
                  )}
                  {!onboardingStatus.onboarded &&
                    !onboardingStatus.nothingToOnboard &&
                    onboardingStatus.missing.length > 0 && (
                      <p className="text-neutral-500">
                        Missing: {onboardingStatus.missing.join(', ')}
                      </p>
                    )}
                  {onboardingStatus.canMarkOnboarded && (
                    <p className="text-neutral-500">
                      Every onboarding artifact is on disk, but no onboarding run ever finished here
                      — the last one was cancelled or failed. Run onboarding again, or use
                      &quot;Mark as onboarded&quot; above if the earlier run had already done the
                      work.
                    </p>
                  )}
                  {onboardingStatus.onboarded && (
                    <p className="text-neutral-500">
                      Use &quot;Re-run onboarding&quot; above to wipe the generated workflow files
                      and start fresh.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {fields.planNodeLink && planNodeIds.length > 0 && (
          <div className="flex flex-col gap-2 rounded border border-indigo-900 bg-indigo-950/30 px-3 py-2 text-xs text-indigo-200">
            <p className="font-medium">
              Linked to {planNodeIds.length} plan node{planNodeIds.length === 1 ? '' : 's'}
            </p>
            <ul className="flex flex-col gap-0.5 text-indigo-200/90">
              {(planNodes.length > 0
                ? planNodes
                : planNodeIds.map((id) => ({ id, title: id }))
              ).map((n) => (
                <li key={n.id} className="truncate">
                  • {n.title}
                </li>
              ))}
            </ul>
            {/* The consequential question, asked plainly rather than implied by
                a link count. Greening five form nodes because one task added a
                checkbox to each is a claim the plan then repeats to everyone
                who reads it, so the safe answer is the default for a set. */}
            <fieldset className="flex flex-col gap-1 border-t border-indigo-900/60 pt-2">
              <legend className="sr-only">What this task does to those nodes</legend>
              <label className="flex items-start gap-2">
                <input
                  type="radio"
                  name="planNodeRole"
                  checked={planNodeRole === 'implements'}
                  onChange={() => setPlanNodeRole('implements')}
                  className="mt-0.5"
                />
                <span>
                  This task <strong>completes</strong> {planNodeIds.length === 1 ? 'it' : 'them'} —
                  {planNodeIds.length === 1 ? ' the node goes' : ' all of them go'} green when it
                  finishes.
                </span>
              </label>
              <label className="flex items-start gap-2">
                <input
                  type="radio"
                  name="planNodeRole"
                  checked={planNodeRole === 'touched'}
                  onChange={() => setPlanNodeRole('touched')}
                  className="mt-0.5"
                />
                <span>
                  This task delivers <strong>part</strong> of{' '}
                  {planNodeIds.length === 1 ? 'it' : 'them'} — nothing is marked done; the plan
                  reconcile step proposes what changed at the end.
                </span>
              </label>
            </fieldset>
          </div>
        )}

        {fields.planNodeLink &&
          planNodeIds.length > 0 &&
          planNodeRole === 'implements' &&
          planBlockers &&
          planBlockers.length > 0 && (
            // An override rather than a wall: a plan can contain a dependency that
            // is unsatisfiable by construction (a cycle, or a node depending on
            // its own ancestor), and without a way past it a bad edge would wedge
            // that branch permanently.
            <div className="flex flex-col gap-2 rounded border border-neutral-800 bg-neutral-900/60 px-3 py-2 text-xs text-neutral-300">
              <p>
                {planNodeIds.length === 1 ? 'That plan node is' : 'Those plan nodes are'} waiting on{' '}
                {planBlockers.map((b) => `#${b.sequence} ${b.title}`).join(', ')}.
              </p>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={overrideBlocked}
                  onChange={(e) => setOverrideBlocked(e.target.checked)}
                />
                Start it anyway, before those are done
              </label>
            </div>
          )}

        {!isRunApp && (
          <>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="title">Title</Label>
              <Input
                id="title"
                type="text"
                value={title}
                onChange={(e) => {
                  titleTouched.current = true;
                  setTitle(e.target.value);
                }}
                placeholder={
                  selectedType.kind === 'custom'
                    ? selectedType.label
                    : inferredType === 'run_app'
                      ? 'Run app'
                      : inferredType === 'workflow'
                        ? 'Implement feature X'
                        : 'Onboard repo'
                }
                required={!isRunApp}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="description">
                Description{inferredType === 'workflow' ? '' : ' (optional)'}
              </Label>
              <textarea
                id="description"
                rows={3}
                value={description}
                onChange={(e) => {
                  descriptionTouched.current = true;
                  setDescription(e.target.value);
                }}
                placeholder="What should the workflow accomplish? Be specific — this drives knowledge mining and planning."
                required={inferredType === 'workflow'}
                className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="estimatedTime">Estimated time (optional)</Label>
              <HoursMinutesInput
                id="estimatedTime"
                label="Estimated time"
                max={1000}
                value={estimatedTime}
                onChange={setEstimatedTime}
              />
              <InlineMarkdown
                body="Enter hours and minutes. Compared against the actual effort spent."
                className="text-xs text-neutral-500"
              />
            </div>
          </>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Task budget (optional)</CardTitle>
          </CardHeader>
          <TaskBudgetFields
            value={taskBudget}
            onChange={(value, field) => {
              budgetEdited.current[field] = true;
              setTaskBudget(value);
            }}
          />
          {budgetLoadError && (
            <InlineMarkdown
              body="Budget defaults could not be loaded. You can still create the task or set limits here."
              className="mt-2 text-xs text-neutral-400"
            />
          )}
        </Card>

        {fields.cliPickers && (
          <>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="cliProviderId">CLI provider (optional)</Label>
                <LinkButton href="/cli-providers" variant="primary" size="sm">
                  Add a CLI
                </LinkButton>
              </div>
              <div className="flex items-center gap-2">
                <select
                  id="cliProviderId"
                  value={cliProviderId}
                  onChange={(e) => {
                    cliPickedFor.current = repositoryId;
                    setCliProviderId(e.target.value);
                  }}
                  className="h-10 min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
                >
                  <option value="">(none — no default CLI)</option>
                  {(providers ?? [])
                    .filter((p) => p.enabled)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label} ({p.name})
                      </option>
                    ))}
                </select>
                {/* Two-state lock: on = force this CLI on every step for this task
                only (ignoreSavedStepClis). Styled HTML tooltip (not the native
                title attr) mirrors InfoTooltip in form-renderer; anchored right-0
                so it stays inside the form. */}
                <span className="group/lock relative inline-flex shrink-0">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={lockOn}
                    disabled={cliProviderId === ''}
                    aria-label="Use this CLI for every step (this task only)"
                    onClick={() => setIgnoreSavedStepClis((v) => !v)}
                    className={`inline-flex h-10 w-10 items-center justify-center rounded-md border transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 ${
                      lockOn
                        ? 'border-amber-600 bg-amber-950/30 text-amber-300'
                        : 'border-indigo-500 bg-indigo-950/40 text-indigo-300 hover:border-indigo-400 hover:bg-indigo-950/60 hover:text-indigo-200'
                    }`}
                  >
                    {lockOn ? <Lock className="h-4 w-4" /> : <Unlock className="h-4 w-4" />}
                  </button>
                  <span
                    role="tooltip"
                    className="pointer-events-none absolute right-0 top-full z-30 mt-2 w-64 whitespace-pre-line rounded-md border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs font-normal leading-relaxed text-neutral-200 opacity-0 shadow-xl transition-opacity duration-150 group-hover/lock:opacity-100"
                  >
                    {cliProviderId === ''
                      ? 'Pick a CLI first: the lock uses it for every step (this task only).'
                      : lockOn
                        ? 'Locked: using this CLI for every step (this task only). Click to unlock.'
                        : 'Unlocked: use this CLI for every step (this task only). Click to lock.'}
                  </span>
                </span>
              </div>
              <p className="text-xs text-neutral-500">
                With the lock on, your saved per-step CLI choices are ignored and every step
                defaults to the CLI above, for this task only — your saved choices are left
                untouched. A step you change during the task runs on its new CLI.
              </p>
              {cliProviderId === '' &&
                savedSteps !== null &&
                savedSteps.slug === savedStepsSlug && (
                  <>
                    <SavedStepClis steps={savedSteps.steps} providers={providers ?? []} />
                    <DefaultCliNote
                      providerId={savedSteps.defaultProviderId}
                      providers={providers ?? []}
                    />
                  </>
                )}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="summaryCliProviderId">Summary CLI (optional)</Label>
              <select
                id="summaryCliProviderId"
                value={summaryCliProviderId}
                onChange={(e) => {
                  summaryCliPickedFor.current = repositoryId;
                  setSummaryCliProviderId(e.target.value);
                }}
                className="h-10 min-w-0 rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
              >
                <option value="">(inherit — same CLI as the step)</option>
                {(providers ?? [])
                  .filter((p) => p.enabled)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label} ({p.name})
                    </option>
                  ))}
                <option value={SUMMARY_CLI_OFF}>(off — no AI summary)</option>
              </select>
              <p className="text-xs text-neutral-500">
                Writes only the short &ldquo;What the agent did&rdquo; recap on each step — never
                any of the work. Steps that already produce their own recap never call it. Left on
                inherit it uses the step&rsquo;s own CLI, so a coding model writes three sentences;
                a small fast model does the job for a fraction of the cost. Its tokens and cost
                count toward this task&rsquo;s totals either way.
              </p>
            </div>
          </>
        )}

        {fields.dumpUpload && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="dbDump">Database dump (optional)</Label>
            <input
              ref={dumpInputRef}
              id="dbDump"
              type="file"
              accept=".sql,.sql.gz,.dump,.backup"
              onChange={(e) => {
                setDumpFile(e.target.files?.[0] ?? null);
                setDumpProgress(0);
              }}
              className="block w-full text-sm text-neutral-300 file:mr-3 file:rounded-md file:border-0 file:bg-neutral-800 file:px-3 file:py-1.5 file:text-sm file:text-neutral-100 hover:file:bg-neutral-700"
            />
            <p className="text-xs text-neutral-500">
              Uploaded before the task runs and imported into the temporary environment, so
              migrations run against your real data. Accepts .sql, .sql.gz, .dump, .backup and any
              other database dump file — the import validates it. Deleted immediately after import.
            </p>
            {dumpUploading && (
              <p className="text-xs text-indigo-300">Uploading dump… {dumpProgress}%</p>
            )}
            <div className="text-xs text-neutral-500">
              <InlineMarkdown body="After DDEV starts, the Restore project database step lets you choose a saved checkpoint when one is available. An uploaded dump takes precedence. At the end of the task, you choose whether to save its database for the next task. Snapshots are stored locally outside Git; unused snapshots are deleted automatically." />
            </div>
          </div>
        )}

        {attachNote !== null && <p className="text-xs text-neutral-500">{attachNote}</p>}

        {repositoryId && attachNote === null && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="attachments">Attachments (optional)</Label>
            <input
              id="attachments"
              type="file"
              multiple
              onChange={(e) => addAttachments(e.target.files)}
              className="block w-full text-sm text-neutral-300 file:mr-3 file:rounded-md file:border-0 file:bg-neutral-800 file:px-3 file:py-1.5 file:text-sm file:text-neutral-100 hover:file:bg-neutral-700"
            />
            <Label htmlFor="attachment-folder">Or a whole folder</Label>
            <input
              id="attachment-folder"
              type="file"
              multiple
              webkitdirectory=""
              directory=""
              onChange={(e) => addAttachments(e.target.files)}
              className="block w-full text-sm text-neutral-300 file:mr-3 file:rounded-md file:border-0 file:bg-neutral-800 file:px-3 file:py-1.5 file:text-sm file:text-neutral-100 hover:file:bg-neutral-700"
            />
            <p className="text-xs text-neutral-500">
              Reference files (docs, screenshots, sample data) the AI agent can read while it works.
              A folder keeps its structure. Stored with the task; you can add or remove more later
              on the task page.
            </p>
            {attachmentFiles.length > 0 && (
              <p className="text-xs text-neutral-400">
                {attachmentFiles.length} file(s) selected
                {attachmentUploading ? ' — uploading…' : ''}
                <button
                  type="button"
                  onClick={() => setAttachmentFiles([])}
                  className="ml-2 text-neutral-500 underline hover:text-neutral-300"
                >
                  clear
                </button>
              </p>
            )}
          </div>
        )}

        {fields.workflowFields && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="feature">Feature / area (optional)</Label>
            <div className="relative">
              <Input
                id="feature"
                type="text"
                value={feature}
                onChange={(e) => {
                  setFeature(e.target.value);
                  setShowFeatureSuggestions(true);
                }}
                onFocus={() => setShowFeatureSuggestions(true)}
                onBlur={() => setShowFeatureSuggestions(false)}
                placeholder="e.g. checkout, user-import"
                maxLength={120}
                autoComplete="off"
              />
              {showFeatureSuggestions && featureSuggestions.length > 0 && (
                <ul className="absolute z-10 mt-1 max-h-48 w-full overflow-auto rounded-md border border-neutral-800 bg-neutral-950 py-1 shadow-lg">
                  {featureSuggestions.map((s) => (
                    <li key={s}>
                      <button
                        type="button"
                        // onMouseDown + preventDefault (not onClick): fires before the
                        // input's onBlur, so focus is kept and the value is set before
                        // the dropdown would otherwise close.
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setFeature(s);
                          setShowFeatureSuggestions(false);
                        }}
                        className="block w-full px-3 py-1.5 text-left text-sm text-neutral-200 hover:bg-neutral-800"
                      >
                        {s}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <p className="text-xs text-neutral-500">
              Recorded with the task and baked into any bug investigation, so knowledge discovery
              can find past fixes for the same feature.
            </p>
          </div>
        )}

        {fields.workflowFields && (
          <div className="flex flex-col gap-1.5">
            <label className="flex items-center gap-2 text-sm text-neutral-100">
              <input
                type="checkbox"
                checked={isBugFix}
                onChange={(e) => setIsBugFix(e.target.checked)}
                className="h-4 w-4 rounded border-neutral-700 bg-neutral-950"
              />
              This is a bug fix
            </label>
            <p className="text-xs text-neutral-500">
              At the learning step, an agent also writes a durable investigation (root cause + the
              lesson) into the knowledge base, so future runs find it via search. You review the
              draft before it is written.
            </p>
            {isBugFix && (
              <div className="mt-2 flex flex-col gap-1.5">
                <Label htmlFor="affectedClients">Affected clients (optional)</Label>
                <Input
                  id="affectedClients"
                  type="text"
                  value={affectedClients}
                  onChange={(e) => setAffectedClients(e.target.value)}
                  placeholder="Comma-separated, e.g. acme, globex"
                />
                <p className="text-xs text-neutral-500">
                  Comma-separated. Recorded in the task and the local investigation only — never
                  sent to the cross-repo knowledge base.
                </p>
              </div>
            )}
            {isBugFix && (
              <div className="mt-2 flex flex-col gap-1.5">
                <Label htmlFor="parentTask">Parent task (optional)</Label>
                {parentOptions && parentOptions.length > 0 ? (
                  <>
                    <select
                      id="parentTask"
                      value={parentTaskId}
                      onChange={(e) => setParentTaskId(e.target.value)}
                      className="h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
                    >
                      <option value="">None (no parent)</option>
                      {parentOptions.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.title}
                        </option>
                      ))}
                    </select>
                    <p className="text-xs text-neutral-500">
                      The completed task this bug fix belongs to. Pick another bug fix and it links
                      to that bug fix&apos;s parent instead, so a feature keeps a single level of
                      fixes.
                    </p>
                  </>
                ) : (
                  <p className="text-xs text-neutral-500">
                    {parentOptions === null
                      ? 'Loading previous tasks…'
                      : 'No completed tasks in this repository yet — nothing to link this bug fix to.'}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {attachmentOutcome && (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
          >
            <p>
              {attachmentOutcome.start?.started
                ? 'The task was created and started.'
                : attachmentOutcome.start
                  ? `The task was created but not started: it is ${attachmentOutcome.start.status} now.`
                  : `The task was created but could not be started${attachmentOutcome.startError ? ` (${attachmentOutcome.startError})` : ''}. Open it and press Start.`}
            </p>
            {attachmentOutcome.failed.length > 0 && (
              <UploadFailureList
                total={attachmentOutcome.total}
                failed={attachmentOutcome.failed}
              />
            )}
            <p>
              <Link
                href={`/tasks/${attachmentOutcome.taskId}`}
                className="text-indigo-300 underline"
              >
                Open the task
              </Link>
              {attachmentOutcome.failed.length > 0 &&
                ' and add them again from its Attachments tab.'}
            </p>
          </div>
        )}

        <TaskIntegrationPicker
          preview={integrationCurrent?.preview ?? null}
          pending={integrationPending}
          error={integrationCurrent?.error ?? null}
          choices={integrationChoices}
          onChange={(choices) => setIntegrationPicks({ selection: integrationSelection, choices })}
          onRetry={() => {
            setIntegrationState(null);
            setIntegrationRetry((n) => n + 1);
          }}
        />
        <FormError message={error} />

        <div>
          <Button
            type="submit"
            disabled={
              submitting ||
              !integrationAdmitted ||
              selectedType.disabled ||
              (fields.onboardingGate && (!onboardingStatus || statusLoading)) ||
              (fields.onboardingGate && !!onboardingStatus?.onboardingTaskId)
            }
          >
            {attachmentOutcome
              ? 'Created'
              : submitting
                ? isRunApp
                  ? 'Starting...'
                  : 'Creating...'
                : isRunApp
                  ? 'Start app'
                  : 'Create task'}
          </Button>
        </div>
      </form>

      {repos === null && (
        <Card>
          <CardHeader>
            <CardTitle>Loading...</CardTitle>
            <CardDescription>Fetching repositories.</CardDescription>
          </CardHeader>
        </Card>
      )}
    </div>
  );
}
