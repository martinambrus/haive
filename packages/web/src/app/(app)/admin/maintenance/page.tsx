'use client';
import { TaskActionNotice } from '@/components/task-action-notice';
import type { TaskActionNotice as ActionNotice } from '@/lib/task-state';

import Link from 'next/link';
import { parseUpgradeInstant } from '@/lib/upgrade-time';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  maintenanceApi,
  type BlockingJob,
  type BlockingResponse,
  type BlockingTask,
  type MaintenanceState,
  type UpgradeRun,
  type UpgradeStatusResponse,
} from '@/lib/api-client';
import { BlockingTaskTitle } from '@/components/blocking-task-title';
import { isBudgetHeld } from '@/lib/task-state';
import { Badge, Button, Card, FormError, Input, Label } from '@/components/ui';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/dialog';
import { usePageTitle } from '@/lib/use-page-title';
import { taskCanStop, stopResultNotice } from '@/lib/task-state';
import { upgradeAttemptBanner } from '@/lib/step-banners';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';

/** The three states, in the order an operator walks them, each with what it actually does. Copy
 *  lives here rather than in the API because the API's job is to enforce them, not describe them. */
const STATES: { value: MaintenanceState; label: string; help: string }[] = [
  {
    value: 'normal',
    label: 'Normal',
    help: 'Everything runs. New tasks are accepted.',
  },
  {
    value: 'draining',
    label: 'Draining',
    help: 'No new work is started (no new tasks, retries or resumes, no repository imports, bundle syncs or image builds); work already running is left to finish. This is where you wait.',
  },
  {
    value: 'maintenance',
    label: 'Maintenance',
    help: 'Everyone except administrators is locked out. Use it once the list below is empty — or once you have decided not to wait for it.',
  },
];

const JOB_KIND_LABEL: Record<BlockingJob['kind'], string> = {
  repository: 'Repository',
  bundle: 'Bundle',
  cli_provider: 'CLI provider',
};

const RUN_STATUS_VARIANT: Record<string, 'success' | 'warning' | 'error' | 'info'> = {
  done: 'success',
  running: 'info',
  rolled_back: 'warning',
  failed: 'error',
  refused: 'warning',
};

function shortTime(iso: string | null): string {
  if (!iso) return '—';
  const instant = parseUpgradeInstant(iso);
  return Number.isFinite(instant) ? new Date(instant).toLocaleString() : '—';
}

function TaskRow({
  t,
  viewerId,
  busy,
  act,
}: {
  t: BlockingTask;
  viewerId: string;
  busy: boolean;
  act: (task: BlockingTask, action: 'pause' | 'resume' | 'stop') => Promise<void>;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-800 p-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <BlockingTaskTitle task={t} viewerId={viewerId} />
          <Badge>{t.status}</Badge>
          {/* The distinction that decides whether to wait or to act. */}
          {t.hasLiveCli ? <Badge variant="info">CLI running</Badge> : null}
          {t.pausedAt ? (
            <Badge variant="warning">
              {t.pausedByAdmin ? 'paused by admin' : 'paused by owner'}
            </Badge>
          ) : null}
          {isBudgetHeld(t) ? <Badge variant="warning">held at its budget</Badge> : null}
        </div>
        <div className="mt-1 text-xs text-neutral-500">
          {t.ownerName ??
            t.ownerEmail ??
            (t.ownerEmailReadable === false ? (
              <Link
                href={t.ownerId ? `/admin/users#user-${t.ownerId}` : '/admin/users#users'}
                className="text-indigo-300 underline"
              >
                unreadable, needs relink
              </Link>
            ) : (
              'unknown owner'
            ))}
          {t.currentStepId ? ` · ${t.currentStepId}` : ''} · {shortTime(t.updatedAt)}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {t.pausedAt ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void act(t, 'resume')}
            >
              Resume
            </Button>
            {t.pausedByAdmin ? null : (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                title="Keep it paused and make the pause an administrator's, so only an administrator can resume it."
                onClick={() => void act(t, 'pause')}
              >
                Take over pause
              </Button>
            )}
          </>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void act(t, 'pause')}
          >
            Pause
          </Button>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={
            busy ||
            !taskCanStop(t, { stepRunning: t.hasLiveCli, currentStepStatus: t.currentStepStatus })
          }
          title="Stop the current step. Keeps the environment and allows a retry."
          data-action="stop"
          onClick={() => void act(t, 'stop')}
        >
          Stop step
        </Button>
      </div>
    </div>
  );
}

export default function MaintenancePage() {
  usePageTitle('Maintenance');

  const [state, setState] = useState<MaintenanceState | null>(null);
  const [blocking, setBlocking] = useState<BlockingResponse | null>(null);
  const [upgrade, setUpgrade] = useState<UpgradeStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const [busy, setBusy] = useState(false);

  const [targetVersion, setTargetVersion] = useState('');
  const [force, setForce] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [launched, setLaunched] = useState<{ container: string; startedAt: number } | null>(null);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    // A poll read can answer after an action's own re-read; only the newest read lands.
    const seq = ++loadSeq.current;
    try {
      const [s, b, u] = await Promise.all([
        maintenanceApi.get(),
        maintenanceApi.blocking(),
        maintenanceApi.upgradeStatus(),
      ]);
      if (seq !== loadSeq.current) return;
      setState(s.state);
      setBlocking(b);
      setUpgrade(u);
      setError(null);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      // Expected, and not a bug, once an upgrade reaches its verify phase: this api is one of the
      // containers being replaced. Say that rather than showing a bare fetch failure.
      setError(err instanceof Error ? err.message : 'could not read the maintenance state');
    }
  }, []);

  useEffect(() => {
    void load();
    // A drain is a waiting game and an upgrade moves through phases on its own, so both halves of
    // this page go stale on their own. 5s is cheap against three small reads.
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  async function changeState(next: MaintenanceState) {
    setNotice(null);
    setBusy(true);
    try {
      await maintenanceApi.set(next);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not change the maintenance state');
    } finally {
      setBusy(false);
    }
  }

  async function act(task: BlockingTask, action: 'pause' | 'resume' | 'stop') {
    setNotice(null);
    setBusy(true);
    try {
      const result = await maintenanceApi.taskAction(task.id, action);
      if (action === 'stop') setNotice(stopResultNotice(result));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : `could not ${action} that task`);
    } finally {
      setBusy(false);
    }
  }

  async function startUpgrade() {
    setNotice(null);
    setConfirming(false);
    setBusy(true);
    try {
      const startedAt = Date.now();
      const res = await maintenanceApi.startUpgrade({ version: targetVersion.trim(), force });
      setLaunched({
        container: res.container,
        startedAt: res.startedAt ? Date.parse(res.startedAt) : startedAt,
      });
      setError(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not start the upgrade');
    } finally {
      setBusy(false);
    }
  }

  const liveRun = upgrade?.runs.find((r) => r.status === 'running') ?? null;
  const attemptBanner = upgradeAttemptBanner(upgrade?.lastAttempt, launched?.startedAt);

  const parked = blocking?.parked ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-neutral-50">Maintenance &amp; upgrade</h2>
        <p className="max-w-3xl text-sm text-neutral-400">
          Hold the system, see whose work is holding it open, and install a new release. An upgrade
          drains, snapshots the database, migrates, and only keeps the new version once the new
          containers report it — anything that fails before that point rolls back.
        </p>
      </div>

      <FormError message={error} />
      <TaskActionNotice notice={notice} />

      <Card className="space-y-4 p-5">
        <div className="flex items-center gap-3">
          <h3 className="text-base font-semibold text-neutral-100">System state</h3>
          {state ? (
            <Badge variant={state === 'normal' ? 'success' : 'warning'}>{state}</Badge>
          ) : null}
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          {STATES.map((s) => (
            <button
              key={s.value}
              type="button"
              disabled={busy || liveRun !== null || state === s.value}
              onClick={() => void changeState(s.value)}
              className={`rounded-lg border p-3 text-left transition ${
                state === s.value
                  ? 'border-indigo-500 bg-indigo-950/30'
                  : 'border-neutral-800 enabled:hover:border-neutral-700 disabled:opacity-60'
              } disabled:cursor-default`}
            >
              <div className="text-sm font-medium text-neutral-100">{s.label}</div>
              <div className="mt-1 text-xs text-neutral-400">{s.help}</div>
            </button>
          ))}
        </div>
        {liveRun ? (
          <p className="text-xs text-amber-400">
            An upgrade to {liveRun.to_version} is running (phase {liveRun.phase}), so the system
            state is held by the updater and cannot be changed here. If the updater has stopped, run{' '}
            <code className="text-amber-300">./haive upgrade --version {liveRun.to_version}</code>{' '}
            in the install directory to finish or undo it.
          </p>
        ) : null}
      </Card>

      <Card className="space-y-4 p-5">
        <div className="flex items-center gap-3">
          <h3 className="text-base font-semibold text-neutral-100">Work still running</h3>
          <Badge variant={blocking && blocking.total > 0 ? 'warning' : 'success'}>
            {blocking ? blocking.total : '—'}
          </Badge>
        </div>
        {blocking?.capped ? (
          <p className="text-xs text-amber-400">
            Showing the first {blocking.tasks.length + blocking.jobs.length}. There is more behind
            this list — it is not the whole picture.
          </p>
        ) : null}
        {blocking && blocking.tasks.length === 0 && blocking.jobs.length === 0 ? (
          <p className="text-sm text-neutral-400">Nothing is running. It is safe to upgrade.</p>
        ) : null}
        <div className="space-y-2">
          {blocking?.tasks.map((t) => (
            <TaskRow key={t.id} t={t} viewerId={blocking.viewerId} busy={busy} act={act} />
          ))}
        </div>
        {blocking && parked.length > 0 ? (
          <div className="space-y-2">
            <h3 className="text-sm font-medium text-neutral-300">Parked</h3>
            <p className="text-xs text-neutral-500">
              These do not hold the drain. They wait on their owner, who is locked out while the
              state is maintenance, or failed under an administrator&apos;s pause that only an
              administrator can lift.
            </p>
            {blocking.parkedCapped ? (
              <p className="text-xs text-amber-400">
                Showing the first {parked.length} parked tasks. There are more.
              </p>
            ) : null}
            {parked.map((t) => (
              <TaskRow key={t.id} t={t} viewerId={blocking.viewerId} busy={busy} act={act} />
            ))}
          </div>
        ) : null}
        {blocking && blocking.jobs.length > 0 ? (
          <div className="space-y-2">
            <h3 className="text-sm font-medium text-neutral-300">Background jobs</h3>
            <p className="text-xs text-neutral-500">
              Repository imports and file operations, bundle syncs, sandbox image builds and model
              downloads. They end on their own and cannot be paused here.
            </p>
            {blocking.jobs.map((j) => (
              <div
                key={`${j.kind}-${j.id}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-800 p-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-neutral-100">{j.name}</span>
                    <Badge>{JOB_KIND_LABEL[j.kind]}</Badge>
                    <Badge variant="info">{j.status}</Badge>
                  </div>
                  <div className="mt-1 text-xs text-neutral-500">
                    {j.ownerName ??
                      j.ownerEmail ??
                      (j.ownerEmailReadable === false ? (
                        <Link
                          href={j.ownerId ? `/admin/users#user-${j.ownerId}` : '/admin/users#users'}
                          className="text-indigo-300 underline"
                        >
                          unreadable, needs relink
                        </Link>
                      ) : (
                        'unknown owner'
                      ))}{' '}
                    · {shortTime(j.updatedAt)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </Card>

      <Card className="space-y-4 p-5">
        <div className="flex items-center gap-3">
          <h3 className="text-base font-semibold text-neutral-100">Upgrade</h3>
          {upgrade ? <Badge>current {upgrade.version}</Badge> : null}
        </div>

        {upgrade && !upgrade.canUpgrade ? (
          <div className="rounded-md border border-neutral-800 bg-neutral-950 p-3 text-sm text-neutral-400">
            {upgrade.devBuild ? (
              <>
                This is a development build. It builds its images from the source tree, so there is
                no published release to swap to — upgrade by pulling the branch and rebuilding.
              </>
            ) : (
              <>
                This install cannot upgrade itself from here:{' '}
                <code className="text-neutral-300">HAIVE_INSTALL_DIR_HOST</code> is not set, so the
                updater cannot be told where the install lives on the host. Add it to the{' '}
                <code className="text-neutral-300">.env</code> beside{' '}
                <code className="text-neutral-300">docker-compose.yml</code> and recreate the api,
                or run <code className="text-neutral-300">haive upgrade</code> on the host.
              </>
            )}
          </div>
        ) : null}

        {upgrade?.canUpgrade ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <Label htmlFor="target-version">Version to install</Label>
                <Input
                  id="target-version"
                  className="w-40"
                  placeholder="0.2.0"
                  value={targetVersion}
                  onChange={(e) => setTargetVersion(e.target.value)}
                  disabled={busy || liveRun !== null}
                />
              </div>
              <label className="flex items-center gap-2 pb-2 text-sm text-neutral-300">
                <input
                  type="checkbox"
                  checked={force}
                  onChange={(e) => setForce(e.target.checked)}
                  disabled={busy || liveRun !== null}
                />
                Stop running work if it has not finished draining
              </label>
              <Button
                className="mb-1"
                disabled={busy || liveRun !== null || targetVersion.trim().length === 0}
                onClick={() => setConfirming(true)}
              >
                Start upgrade
              </Button>
            </div>
            <p className="text-xs text-neutral-500">
              Releases are listed on GitHub. The version is the release tag, with or without its
              leading <code>v</code>.
            </p>
          </div>
        ) : null}

        {attemptBanner ? (
          <Card
            role="alert"
            className={`px-3 py-2 text-sm ${attemptBanner.kind === 'refused' ? 'border-amber-900 bg-amber-950/40 text-amber-300' : 'border-red-900 bg-red-950/40 text-red-300'}`}
          >
            <InlineMarkdown body={attemptBanner.text} />
          </Card>
        ) : null}

        {launched && !attemptBanner ? (
          <div className="rounded-md border border-sky-900 bg-sky-950/40 px-3 py-2 text-sm text-sky-300">
            The updater is running as container{' '}
            <code className="text-sky-200">{launched.container.slice(0, 12)}</code>. This page will
            stop responding while the api is replaced — that is the upgrade working. Reload once it
            comes back; <code className="text-sky-200">docker logs</code> on that container is the
            full narrative either way.
          </div>
        ) : null}

        <div className="space-y-2">
          <h3 className="text-sm font-medium text-neutral-300">History</h3>
          {upgrade && upgrade.runs.length === 0 ? (
            <p className="text-sm text-neutral-500">This install has never been upgraded.</p>
          ) : null}
          {upgrade?.runs.map((r: UpgradeRun) => (
            <div
              key={r.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neutral-800 p-3 text-sm"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={RUN_STATUS_VARIANT[r.status] ?? 'default'}>{r.status}</Badge>
                <span className="text-neutral-200">
                  {r.from_version} → {r.to_version}
                </span>
                <span className="text-neutral-500">phase {r.phase}</span>
              </div>
              <div className="text-xs text-neutral-500">
                {shortTime(r.started_at)}
                {r.ended_at ? ` → ${shortTime(r.ended_at)}` : ''}
              </div>
              {r.error ? (
                <div
                  className={`w-full text-xs ${r.status === 'refused' ? 'text-amber-400' : 'text-red-400'}`}
                >
                  <InlineMarkdown body={r.error} />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </Card>

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Upgrade to {targetVersion.trim()}?</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm text-neutral-300">
            <p>
              The system will be put into maintenance, the database snapshotted, and the new release
              installed. Everyone is locked out until it finishes.
            </p>
            <p className="text-neutral-400">
              {force
                ? 'Work still running when the drain deadline passes will be stopped.'
                : 'If work is still running when the drain deadline passes, the upgrade fails and undoes itself rather than stopping anyone.'}
            </p>
            <p className="text-neutral-400">
              Anything that fails before the new containers report {targetVersion.trim()} rolls back
              to {upgrade?.version}.
            </p>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button onClick={() => void startUpgrade()}>Upgrade</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
