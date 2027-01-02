'use client';

import { useEffect, useRef, useState } from 'react';
import { usePlanPending, type PlanActivityReporter } from './plan-activity';
import Link from 'next/link';
import { startTaskWithAttachmentConfirmation } from '@/lib/start-task';
import { FolderUp, Paperclip, X } from 'lucide-react';
import {
  api,
  attachmentUploadName,
  buildPlan,
  getPlanBuildClis,
  uploadTaskAttachment,
  type CliProvider,
  type CliProvidersResponse,
  type Repository,
} from '@/lib/api-client';
import { attachmentUnavailableNote } from '@/lib/attachment-availability';
import { planBuildBody } from '@/lib/plan-build-request';
import { orderingConflictTaskId } from '@/lib/plan-ordering';
import { planOrigin, rememberTaskOrigin } from '@/lib/task-origin';
import {
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  FormError,
  Input,
} from '@/components/ui';

/**
 * The three ways a plan starts.
 *
 * Ordered by which one most people need, not by which shipped first. A repo with
 * a knowledge base can be mined; everything else — a blank repo, a project that
 * does not exist yet, a plan somebody already wrote down — goes through the
 * brief-and-files flow, and Markdown import is a case of it (attach one `.md`)
 * rather than its own control.
 *
 * All three are primary buttons: ORDER carries the ranking, the variant does
 * not. Each is the only route for the situation it serves, so styling two of
 * them as secondary read as "these are the lesser options" when what was meant
 * was "these apply to fewer repos". The knowledge-base one is the exception
 * that proves it — secondary while its precondition is merely unconfirmed.
 *
 * The interesting part is the ORDER of the create. Every other create-then-upload
 * flow in the app enqueues first and uploads afterwards, which is safe there
 * because nothing reads the files immediately. Here the worker picks the job up
 * at once and the first step reads the uploads directory, so the task is created
 * UNSTARTED, the files are streamed, and only then is it started. An upload that
 * fails therefore cannot start anything: the draft survives, its Attachments tab
 * is the repair surface, and Start finishes the job.
 */

type UploadState = 'pending' | 'uploading' | 'done' | 'failed';

interface Selected {
  file: File;
  description: string;
  state: UploadState;
  error: string | null;
}

function attachedTitle(entry: Selected, draftTaskId: string | null): string | undefined {
  return draftTaskId !== null && entry.state === 'done'
    ? 'Already attached to the draft task'
    : undefined;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function PlanStarter({
  repositoryId,
  onboarded,
  onNavigate,
  onCreateRoot,
  reportActivity,
}: {
  repositoryId: string;
  /** null means "not known yet", which is treated as onboarded — the same
   *  reading the rest of the page uses. */
  onboarded: boolean | null;
  onNavigate: (taskId: string) => void;
  onCreateRoot: (title: string) => Promise<void>;
  reportActivity?: PlanActivityReporter;
}) {
  const [brief, setBrief] = useState('');
  const [files, setFiles] = useState<Selected[]>([]);
  const [rootTitle, setRootTitle] = useState('');
  const [busy, setBusy] = useState(false);
  usePlanPending(reportActivity, busy);
  const [error, setError] = useState<string | null>(null);
  const [blockingTaskId, setBlockingTaskId] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  /** The unstarted draft a failed upload or a refused start left behind. Its presence is what makes
   *  a retry reuse the SAME task: creating a second one would leave the user with
   *  two half-built plans and no way to tell which is which. */
  const [draftTaskId, setDraftTaskId] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const [providers, setProviders] = useState<CliProvider[]>([]);
  const [plannerId, setPlannerId] = useState('');
  const [questionerId, setQuestionerId] = useState('');
  const [askBrief, setAskBrief] = useState(true);
  const [askRepo, setAskRepo] = useState(false);
  const [attachNote, setAttachNote] = useState<string | null>(null);

  // Preselect what a build would run on: the server's planner fallback, and the questioner this
  // user picked last time. Without the list the pickers stay hidden and the server picks.
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      api.get<CliProvidersResponse>('/cli-providers'),
      getPlanBuildClis(repositoryId).catch(() => null),
    ])
      .then(([res, clis]) => {
        if (cancelled) return;
        const enabled = res.providers.filter((p) => p.enabled);
        const pick = (id: string | null | undefined) =>
          id && enabled.some((p) => p.id === id) ? id : (res.defaultProviderId ?? '');
        setProviders(enabled);
        setPlannerId(pick(clis?.plannerCliProviderId));
        setQuestionerId(pick(clis?.questionerCliProviderId));
      })
      .catch(() => {
        /* the pickers are optional */
      });
    return () => {
      cancelled = true;
    };
  }, [repositoryId]);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ repository: Repository }>(`/repos/${repositoryId}`)
      .then(({ repository }) => {
        if (!cancelled) setAttachNote(attachmentUnavailableNote(repository));
      })
      .catch(() => {
        /* fail open: the api still refuses a deferred build for a read-only repository */
      });
    return () => {
      cancelled = true;
    };
  }, [repositoryId]);

  function addFiles(picked: FileList | null) {
    if (!picked || picked.length === 0) return;
    setFiles((prev) => [
      ...prev,
      ...Array.from(picked)
        // Same PATH and size twice is a double-pick, not two documents. The path,
        // not the name: two folders' `README.md` are two documents.
        .filter(
          (f) =>
            !prev.some(
              (p) =>
                attachmentUploadName(p.file) === attachmentUploadName(f) && p.file.size === f.size,
            ),
        )
        .map((file) => ({ file, description: '', state: 'pending' as const, error: null })),
    ]);
  }

  function patch(index: number, over: Partial<Selected>) {
    setFiles((prev) => prev.map((f, i) => (i === index ? { ...f, ...over } : f)));
  }

  async function describeAndBuild() {
    const description = brief.trim();
    setBusy(true);
    setError(null);
    setBlockingTaskId(null);
    try {
      // With no files there is nothing to race, so the ordinary single-shot
      // create still applies and the user is not asked to wait for two calls.
      const deferStart = files.length > 0 || draftTaskId !== null;
      setProgress(deferStart ? (draftTaskId ? 'Retrying…' : 'Creating the task…') : null);
      // Reuse the draft a previous attempt left unstarted. The upload loop below
      // skips rows already marked done, so a retry re-sends only what failed.
      const taskId =
        draftTaskId ??
        (
          await buildPlan(
            repositoryId,
            planBuildBody('greenfield', {
              description,
              deferStart,
              expectedAttachmentCount: files.length,
              clarify: askBrief,
              plannerCliProviderId: plannerId,
              questionerCliProviderId: questionerId,
            }),
          )
        ).taskId;

      if (!deferStart) return onNavigate(`/tasks/${taskId}`);

      let failed = 0;
      for (const [index, entry] of files.entries()) {
        if (entry.state === 'done') continue;
        patch(index, { state: 'uploading', error: null });
        setProgress(
          `Uploading ${attachmentUploadName(entry.file)} (${index + 1} of ${files.length})…`,
        );
        try {
          await uploadTaskAttachment(taskId, entry.file, entry.description);
          patch(index, { state: 'done' });
        } catch (e) {
          failed += 1;
          patch(index, {
            state: 'failed',
            error: e instanceof Error ? e.message : 'Upload failed',
          });
        }
      }

      if (failed > 0) {
        // Deliberately NOT started, and deliberately NOT navigated away from.
        // The draft is intact and reachable, so nothing is lost — but this screen
        // is the only one showing WHICH file failed and why (each row carries its
        // own message), and navigating on failure threw all of that away the
        // instant it was written. The user stays here, reads it, and follows the
        // link when they are ready.
        setError(
          `${failed} of ${files.length} file(s) failed to upload, so the build was NOT started. Nothing was lost — the draft task is waiting. Fix the files listed above and press "Retry the failed uploads" (only those are re-sent), or open the draft and attach them there.`,
        );
        setProgress(null);
        setDraftTaskId(taskId);
        setBusy(false);
        return;
      }

      setProgress('Starting the build…');
      try {
        const started = await startTaskWithAttachmentConfirmation(taskId);
        if (!started) {
          setError(
            'The build was not started. Open the draft task’s Attachments tab to add the missing files.',
          );
          setDraftTaskId(taskId);
          setProgress(null);
          setBusy(false);
          return;
        }
      } catch (e) {
        setBlockingTaskId(orderingConflictTaskId(e));
        setError(
          `The task was created but could not be started (${e instanceof Error ? e.message : 'Failed to start the build'}). Nothing was lost — the draft task is waiting. Press "Retry starting the build", or open the draft and press Start.`,
        );
        setProgress(null);
        setDraftTaskId(taskId);
        setBusy(false);
        return;
      }
      onNavigate(`/tasks/${taskId}`);
    } catch (e) {
      setBlockingTaskId(orderingConflictTaskId(e));
      setError(e instanceof Error ? e.message : 'Failed to start the build');
      setProgress(null);
      // Only on failure: on success the page is navigating away, and re-enabling
      // the button mid-navigation invites a second build.
      setBusy(false);
    }
  }

  async function buildFromRepo() {
    setBusy(true);
    setError(null);
    setBlockingTaskId(null);
    try {
      const { taskId } = await buildPlan(
        repositoryId,
        planBuildBody('from_repo', {
          clarify: askRepo,
          plannerCliProviderId: plannerId,
          questionerCliProviderId: questionerId,
        }),
      );
      onNavigate(`/tasks/${taskId}`);
    } catch (e) {
      setBlockingTaskId(orderingConflictTaskId(e));
      setError(e instanceof Error ? e.message : 'Failed to start the build');
      setBusy(false);
    }
  }

  async function createRoot() {
    const title = rootTitle.trim();
    if (!title) return;
    setBusy(true);
    try {
      await onCreateRoot(title);
      setRootTitle('');
    } finally {
      setBusy(false);
    }
  }

  const canDescribe = brief.trim().length > 0 || files.length > 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>No plan yet</CardTitle>
        <CardDescription>
          A plan is a durable tree of what this project is meant to be, drilling down from the whole
          product to leaves you can turn into tasks. Describe what you want built (attaching
          whatever you have already written), derive one from this repository, or start it by hand.
        </CardDescription>
      </CardHeader>

      <div className="flex flex-col gap-4">
        <FormError message={error} />
        {blockingTaskId && (
          <Link
            href={`/tasks/${blockingTaskId}`}
            onClick={() => rememberTaskOrigin(`/tasks/${blockingTaskId}`, planOrigin(repositoryId))}
            className="text-xs text-indigo-300 underline hover:text-indigo-200"
          >
            Open the blocking task
          </Link>
        )}

        {providers.length > 0 && (
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {(
              [
                ['CLI for planning', plannerId, setPlannerId],
                ['CLI for questions', questionerId, setQuestionerId],
              ] as const
            ).map(([label, value, set]) => (
              <label
                key={label}
                className="flex min-w-0 items-center gap-2 text-xs text-neutral-400"
              >
                {label}
                <select
                  value={value}
                  // Saved on the draft with the brief: a retry starts the draft as it was created.
                  disabled={busy || draftTaskId !== null}
                  title={
                    draftTaskId
                      ? 'Already saved on the draft task. Open the draft to change it.'
                      : undefined
                  }
                  onChange={(e) => set(e.target.value)}
                  className="h-7 min-w-0 rounded-md border border-neutral-800 bg-neutral-950 px-2 text-xs text-neutral-100 disabled:opacity-50"
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        )}

        {/* Primary. Works on a repository created empty, which is the case none
            of the other two serve. */}
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium text-neutral-200">Describe a new project</p>
          <textarea
            aria-label="Project description"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            rows={3}
            // Already written to the draft. Editing it here would change nothing,
            // so the field says so rather than quietly discarding the edit.
            disabled={draftTaskId !== null}
            title={
              draftTaskId
                ? 'Already saved on the draft task. Edit it there if it needs changing.'
                : undefined
            }
            placeholder="A content management system for small clubs: pages, members, a mailing list…"
            className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-sm text-neutral-100"
          />

          {attachNote ? (
            <p className="text-xs text-neutral-500">{attachNote}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label="Attach files"
                ref={fileInput}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  addFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              {/* A SECOND input, not a mode on the first: a picker is either a file
                  picker or a folder picker, and the two questions are different
                  enough that a toggle would just hide one of them. */}
              <input
                aria-label="Attach folder"
                ref={folderInput}
                type="file"
                multiple
                webkitdirectory=""
                directory=""
                className="hidden"
                onChange={(e) => {
                  addFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => fileInput.current?.click()}
              >
                <Paperclip className="mr-1 h-3.5 w-3.5" />
                Attach files
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => folderInput.current?.click()}
              >
                <FolderUp className="mr-1 h-3.5 w-3.5" />
                Attach folder
              </Button>
              <span className="text-xs text-neutral-500">
                A written plan, requirements (.docx), a spreadsheet, a PDF, wireframes. Word, Excel
                and PDF are converted to text the agent can read; images need a model that can see
                them. A folder keeps its structure, and a .zip is expanded into its own.
              </span>
            </div>
          )}

          {files.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {files.map((entry, index) => (
                <li
                  key={`${attachmentUploadName(entry.file)}:${entry.file.size}`}
                  className="flex flex-wrap items-center gap-2 rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5"
                >
                  <span className="text-xs text-neutral-200">
                    {attachmentUploadName(entry.file)}
                  </span>
                  <span className="text-[11px] text-neutral-500">
                    {formatBytes(entry.file.size)}
                  </span>
                  <Input
                    aria-label={`Description for ${attachmentUploadName(entry.file)}`}
                    value={entry.description}
                    onChange={(e) => patch(index, { description: e.target.value })}
                    placeholder="What is this? (optional)"
                    className="h-7 min-w-40 flex-1 text-xs"
                    disabled={busy || (draftTaskId !== null && entry.state === 'done')}
                    title={attachedTitle(entry, draftTaskId)}
                  />
                  {/* The state is on the row that has it, so a single failure in
                      a batch of eight is visible rather than summarised away. */}
                  <span role="status" aria-live="polite" aria-atomic="true">
                    {entry.state === 'uploading' && (
                      <span className="text-[11px] text-indigo-300">Uploading…</span>
                    )}
                    {entry.state === 'done' && (
                      <span className="text-[11px] text-emerald-400">Uploaded</span>
                    )}
                    {entry.state === 'failed' && (
                      <span className="text-[11px] text-rose-400">{entry.error ?? 'Failed'}</span>
                    )}
                  </span>
                  <button
                    type="button"
                    disabled={busy || (draftTaskId !== null && entry.state === 'done')}
                    title={attachedTitle(entry, draftTaskId)}
                    aria-label={`Remove ${attachmentUploadName(entry.file)}`}
                    onClick={() => setFiles((prev) => prev.filter((_, i) => i !== index))}
                    className="text-neutral-500 hover:text-neutral-200 disabled:opacity-40"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <label className="flex items-start gap-2 text-xs text-neutral-300">
            <input
              type="checkbox"
              checked={askBrief}
              disabled={busy || draftTaskId !== null}
              onChange={(e) => setAskBrief(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              Ask me clarifying questions first. The planner drafts an outline from what you wrote,
              then asks about what it leaves open, until you choose to build the full plan.
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={busy || !canDescribe}
              onClick={() => void describeAndBuild()}
            >
              {draftTaskId
                ? files.some((f) => f.state === 'failed' || f.state === 'uploading')
                  ? 'Retry the failed uploads'
                  : files.some((f) => f.state === 'pending')
                    ? 'Retry starting the build with the new files'
                    : 'Retry starting the build'
                : 'Draft a plan from this'}
            </Button>
            {/* The draft a failed upload or a refused start left behind. An escape hatch, not the
                main route: pressing Retry above is the shorter path, and this is
                for someone who would rather finish on the task page. A client-side
                Link rather than a plain anchor: a full document load would drop the
                remembered origin and land the task on "Back to tasks". */}
            {draftTaskId && (
              <Link
                href={`/tasks/${draftTaskId}`}
                onClick={() =>
                  rememberTaskOrigin(`/tasks/${draftTaskId}`, planOrigin(repositoryId))
                }
                className="text-xs text-indigo-300 underline hover:text-indigo-200"
              >
                Open the draft task instead
              </Link>
            )}
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="text-xs text-indigo-300"
            >
              {progress}
            </span>
          </div>
        </div>

        {/* A repo that was never onboarded has no knowledge base to mine. */}
        {onboarded !== false && (
          <div className="flex flex-col gap-1.5 border-t border-neutral-800 pt-3">
            <p className="text-xs font-medium text-neutral-400">Or build from this repository</p>
            <label className="flex items-start gap-2 text-xs text-neutral-300">
              <input
                type="checkbox"
                checked={askRepo}
                disabled={busy}
                onChange={(e) => setAskRepo(e.target.checked)}
                className="mt-0.5"
              />
              <span>Ask me clarifying questions first</span>
            </label>
            <div>
              {/* Primary only when the KB is KNOWN to exist. `null` means the
                  check has not answered; the offer still renders (fail-open),
                  but emphasising a route that may have nothing to mine is a
                  different promise from showing it. */}
              <Button
                size="sm"
                variant={onboarded === true ? 'primary' : 'secondary'}
                disabled={busy}
                onClick={() => void buildFromRepo()}
              >
                Build from the knowledge base
              </Button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-2 border-t border-neutral-800 pt-3">
          <Input
            aria-label="Root title"
            value={rootTitle}
            onChange={(e) => setRootTitle(e.target.value)}
            placeholder="Or name the project to start by hand"
            className="w-72"
          />
          <Button size="sm" disabled={busy || !rootTitle.trim()} onClick={() => void createRoot()}>
            Create
          </Button>
        </div>
      </div>
    </Card>
  );
}
