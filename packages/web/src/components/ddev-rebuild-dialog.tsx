'use client';

import type { FormSchema } from '@haive/shared';
import { FormRenderer, type FormValues } from './form-renderer';
import { useState } from 'react';
import { api } from '@/lib/api-client';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/dialog';
import { Button, FormError } from '@/components/ui';
import { MarkdownView } from '@/components/markdown/markdown-view';

/** Persisted step data proves DDEV exists even when its warm start failed. */
export function canRebuildDdev(
  steps: { stepId: string; status: string; detectOutput: unknown; output: unknown }[],
): boolean {
  if (steps.some((s) => s.status === 'running' || s.status === 'waiting_cli')) return false;
  return steps.some((s) => {
    const detected = s.detectOutput as {
      ddevConfigured?: boolean;
      ddevMode?: boolean;
      mode?: string;
    } | null;
    if (s.stepId === '01c-ddev-env')
      return (
        detected?.ddevConfigured === true ||
        (s.output as { started?: boolean } | null)?.started === true
      );
    if (s.stepId === '08a-browser-setup' || s.stepId === '08a-browser-verify')
      return detected?.ddevMode === true;
    return s.stepId === '99-run-app-ready' && detected?.mode === 'ddev';
  });
}

export interface DdevRecovery {
  eventId: string;
  obligationId?: string;
  snapshot: string | null;
  rename: boolean;
  canKeepLive?: boolean;
  started?: boolean;
  probeOnly?: boolean;
  detachedVolume?: string;
  discardOnly?: boolean;
  workspaceGone?: boolean;
  failed?: boolean;
}

function recoveryForm(recovery: DdevRecovery): FormSchema {
  const snapshot =
    recovery.probeOnly || !recovery.snapshot
      ? 'the task’s recovery snapshot'
      : `\`${recovery.snapshot}\``;
  if (recovery.discardOnly)
    return {
      title: 'Discard rename restore',
      fields: [
        {
          type: 'checkbox',
          id: 'discard',
          label: 'Discard rename restore',
          default: false,
          description: `Stop restoring ${snapshot}. ${recovery.workspaceGone ? 'The workspace is gone, so its backup is no longer available at the original path.' : 'The worktree and the backup inside it will be removed at cleanup.'} You will lose the pre-rename data.`,
        },
      ],
      submitLabel: 'Confirm choice',
    };
  return {
    title: 'Resolve database restore',
    description:
      'Restore checks for an empty database. If tables exist, back them up before using Rebuild DDEV. A failed step stays failed until you Retry or Skip it.',
    fields: [
      {
        type: 'radio',
        id: 'action',
        label: 'Recovery action',
        default: 'restore',
        required: true,
        options: [
          { value: 'restore', label: 'Restore' },
          ...(recovery.canKeepLive
            ? [{ value: 'keep_live', label: 'Keep the live database' }]
            : []),
          ...(recovery.rename
            ? [{ value: 'discard_rename', label: 'Discard rename restore' }]
            : []),
        ],
      },
      {
        type: 'checkbox',
        id: 'confirm',
        label: 'Confirm restore',
        default: false,
        visibleWhen: { field: 'action', equals: 'restore' },
        description: `Restore ${snapshot} only if the database is empty. Existing tables are protected.${recovery.rename ? ' A verified restore may remove this backup.' : ''}`,
      },
      ...(recovery.canKeepLive
        ? [
            {
              type: 'checkbox' as const,
              id: 'keep',
              label: 'Confirm keeping the live database',
              default: false,
              visibleWhen: { field: 'action', equals: 'keep_live' },
              description:
                (recovery.snapshot
                  ? `Stop restoring ${snapshot}. The backup stays until the task ends. `
                  : 'Haive could not name the backup, so nothing will be restored and nothing is deleted. ') +
                (recovery.started
                  ? 'The restore may not have finished, so the current tables may be incomplete. '
                  : 'The current tables may be incomplete. ') +
                'Keep them as they are. Haive must first save a new recovery snapshot.',
            },
          ]
        : []),
      ...(recovery.rename
        ? [
            {
              type: 'checkbox' as const,
              id: 'discard',
              label: 'Accept the current database',
              default: false,
              visibleWhen: { field: 'action', equals: 'discard_rename' },
              description: `Stop restoring ${snapshot}. The current database may be empty or incomplete. You give up recovery of the pre-rename data. This choice keeps the backup in the worktree.`,
            },
          ]
        : []),
    ],
    submitLabel: 'Confirm choice',
  };
}

export function DdevRebuildDialog({
  taskId,
  recovery: currentRecovery,
  onClose,
  onQueued,
}: {
  recovery?: DdevRecovery;
  taskId: string | null;
  onClose: () => void;
  /** `forTaskId` is the task the request was for; the page may have moved on by the reply. */
  onQueued: (notice: string, forTaskId: string) => void;
}) {
  // The page can poll a new receipt (or even settlement) before the POST
  // returns. Keep that request's form mounted until its result is known.
  const [submitted, setSubmitted] = useState<DdevRecovery>();
  const recovery = submitted ?? currentRecovery;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  function close() {
    setError(null);
    onClose();
  }
  async function resolve(values: FormValues) {
    if (!taskId || !recovery || busy) return;
    const action = recovery.discardOnly ? 'discard_rename' : values.action;
    const checkbox =
      action === 'discard_rename' ? 'discard' : action === 'keep_live' ? 'keep' : 'confirm';
    if (values[checkbox] !== true) {
      setError('Tick the confirmation box for your choice.');
      return;
    }
    setSubmitted(recovery);
    setBusy(true);
    setError(null);
    try {
      const response = await api.post<{ pending?: boolean; outcome?: string }>(
        `/tasks/${taskId}/ddev/resolve-restore`,
        { action, confirm: true, eventId: recovery.eventId },
      );
      onQueued(
        response.pending
          ? 'Database recovery requested. Check Activity for the result before continuing.'
          : response.outcome === 'keep_live'
            ? 'Live database kept. Haive saved a new recovery snapshot.' +
              (recovery.failed
                ? ' Retry or Skip the failed step.'
                : ' Submit the waiting form to continue.')
            : response.outcome === 'discard_rename'
              ? 'Rename restore discarded. ' +
                (recovery.workspaceGone
                  ? 'The workspace is gone; its backup is no longer available at the original path.'
                  : 'The backup stays until worktree cleanup.') +
                (recovery.failed ? ' Retry or Skip the failed step.' : '')
              : response.outcome === 'cleared'
                ? 'No recovery snapshot was found. Check the database before continuing.'
                : 'Database restored. Retry the failed step or submit the waiting form.',
        taskId,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resolve the database restore.');
    } finally {
      setSubmitted(undefined);
      setBusy(false);
    }
  }
  async function confirm() {
    if (!taskId || busy) return;
    const forTaskId = taskId;
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<{ ok: boolean; pending?: boolean; removed?: boolean }>(
        `/tasks/${taskId}/ddev/rebuild`,
        {},
      );
      onQueued(
        result.pending
          ? 'DDEV rebuild is still pending; removal is not yet confirmed. See the task’s Activity tab for the request, and check again.'
          : result.removed === true
            ? 'DDEV runner removed; recovery is queued. A failed step stays failed; Retry it after the runtime is ready.'
            : 'DDEV recovery is queued for an already absent runner. A failed step stays failed; Retry it after the runtime is ready.',
        forTaskId,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue DDEV rebuild');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={taskId !== null || !!submitted} onOpenChange={(open) => !open && close()}>
      <DialogContent role="alertdialog" aria-labelledby="ddev-rebuild-title">
        {recovery ? (
          <>
            <DialogTitle id="ddev-rebuild-title">Resolve database restore</DialogTitle>
            <FormRenderer
              key={`${recovery.obligationId ?? recovery.eventId}-${!!recovery.discardOnly}-${recovery.canKeepLive ? recovery.eventId : ''}`}
              schema={recoveryForm(recovery)}
              hideTitle
              onSubmit={resolve}
              disabled={busy}
              submitting={busy}
              errorMessage={error}
            />
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle id="ddev-rebuild-title">Rebuild DDEV?</DialogTitle>
              <MarkdownView body="The DDEV runner will be removed. The database will be restored from the last snapshot, if one exists; otherwise it starts empty. Every change since that snapshot is lost. A failed step stays failed, so Retry it afterwards." />
            </DialogHeader>
            <FormError message={error} />
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="secondary" onClick={close}>
                Cancel
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
                {busy ? 'Queuing...' : 'Rebuild DDEV'}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
