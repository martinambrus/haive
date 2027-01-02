import { ToolOutputError } from '../../../tool-output-error.js';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  isLockNotAvailable,
  remoteRelinkKey,
  REPOSITORY_TASKS_LOCK_TIMEOUT_MS,
  schema,
} from '@haive/database';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../../../audit.js';
import type { FormSchema } from '@haive/shared';
import {
  gitRemoteIdentity,
  gitRemoteUrlSchema,
  gitTransportUrlSchema,
  hasAmbiguousGitUserinfo,
  parseScpLikeGitUrl,
  redactEditableGitUrl,
  redactGitUrl,
} from '@haive/shared/schemas';
import { code } from '../../markdown-literal.js';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import {
  OriginUrlError,
  buildCredentialHelper,
  taskRemoteUrl,
  ensureOrigin,
  getOriginIdentities,
  matchesOrigin,
  pushOriginSnapshot,
  type PushOriginSnapshot,
  gitRun,
  pushBranch,
} from '../../../repo/git-push.js';
import { readGitBinding, sealGitBinding } from '../../../repo/git-binding.js';
import { readCheckoutBranch, recordedBranch } from '../../../repo/checkout-head.js';
import { requireUsableGit } from '../../../repo/git-workspace.js';
import { putBackProjections, warnStep } from '../../../project-state/branch-revert.js';

const MANUAL_CREDENTIAL_VALUE = '';
const PUSH_MISMATCH =
  'Push skipped because the origin, saved remote or saved credential does not match what you approved. Every fetch and push address of origin must match the one shown: a separate push address, a push rewrite or a second address is refused. Remove it in the repository terminal, or use Change remote on the Repositories page (/repos), then choose Retry to review the current values before pushing.';

type PushOrigin = Awaited<ReturnType<typeof getOriginIdentities>>;
class AddedOriginMismatch extends Error {}

function readPushOrigin(workspace: string) {
  return boundedRemoteGit((signal) => getOriginIdentities(workspace, signal));
}

/** Establish the approved remote while the repository row and its audit move together. */
async function persistPushOrigin(
  ctx: StepContext,
  repositoryId: string,
  workspace: string,
  remoteUrl: string,
  credentialId: string | undefined,
  liveOrigin: PushOrigin,
  snapshot: PushGateDetect,
  snapshotFallbacks: { remoteUrl: boolean; credentialId: boolean },
): Promise<boolean | 'conflict'> {
  const addOrigin = liveOrigin === null;
  // The common, already-bound push needs no repository write or row lock.
  const readStored = (db: Pick<StepContext['db'], 'select'>) =>
    db
      .select({
        remoteUrl: schema.repositories.remoteUrl,
        credentialsSecretId: schema.repositories.credentialsSecretId,
      })
      .from(schema.repositories)
      .where(
        and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, ctx.userId)),
      );
  const [initial] = await readStored(ctx.db);
  if (!initial) throw new Error('Repository no longer exists');
  // The checkbox names the detected origin. When the form offered to add one,
  // both the new origin and the new binding must match the note or typed address.
  const approved = snapshot.hasOrigin ? snapshot.originUrl : remoteUrl;
  const identity = approved ? gitRemoteIdentity(approved) : null;
  const matchesDestination = (url: string | null) =>
    url !== null && gitRemoteIdentity(url) === identity;
  const requireSavedRemote = snapshotFallbacks.remoteUrl || (!snapshot.hasOrigin && !addOrigin);
  // Snapshot fallbacks mean use the saved value, never restore a cleared slot.
  // Even a one-off push needs fresh approval if a value shown as a note changed.
  const matchesSnapshot = (stored: typeof initial) =>
    (!requireSavedRemote || matchesDestination(stored.remoteUrl)) &&
    (!snapshotFallbacks.credentialId || stored.credentialsSecretId === credentialId);
  if (!addOrigin && !matchesOrigin(liveOrigin, identity)) return false;
  if (!addOrigin && initial.remoteUrl !== null) return matchesSnapshot(initial);

  let accepted: boolean | 'conflict' = true;
  let skippedBinding = false;
  let addedOrigin = false;
  let restoreFailure: Error | undefined;
  let event: AuditEvent | undefined;
  let callbackSettled: Promise<void> | undefined;
  const restore = async (err: unknown): Promise<never> => {
    if (restoreFailure) throw restoreFailure;
    if (addedOrigin) {
      addedOrigin = false;
      try {
        const removed = await boundedRemoteGit((signal) =>
          gitRun(workspace, ['remote', 'remove', 'origin'], undefined, { signal }),
        );
        // Exit 2: an interrupted add left no origin to remove.
        if (removed.code !== 0 && removed.code !== 2) throw new Error('Origin removal failed');
      } catch (restoreError) {
        restoreFailure = new AggregateError(
          [restoreError],
          'Remote update failed and the added origin could not be removed',
          { cause: err },
        );
        throw restoreFailure;
      }
    }
    throw err;
  };
  try {
    accepted = await ctx.db.transaction(async (tx) => {
      let settle!: () => void;
      callbackSettled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      try {
        await tx.execute(
          sql.raw(`SET LOCAL lock_timeout = '${REPOSITORY_TASKS_LOCK_TIMEOUT_MS}ms'`),
        );
        // Relink holds KEY SHARE during Git, so the row alone cannot exclude its config writes.
        // Match its order: remote advisory key first, then repository row.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${remoteRelinkKey(repositoryId)}, 0))`,
        );
        const [stored] = await readStored(tx).for('no key update');
        await tx.execute(sql.raw('SET LOCAL lock_timeout = DEFAULT'));
        if (!stored) throw new Error('Repository no longer exists');
        if (!matchesSnapshot(stored)) return false;
        const current = addOrigin ? null : await readPushOrigin(workspace);
        if (!addOrigin && !matchesOrigin(current, identity)) return false;
        // An existing binding makes this a one-off push. Only an empty row needs Retry repair.
        if (current && stored.remoteUrl !== null) return true;
        // Decide under the lock before credentials, audit, git or either saved slot.
        if (
          (stored.remoteUrl !== null && stored.remoteUrl !== remoteUrl) ||
          (credentialId &&
            stored.credentialsSecretId !== null &&
            stored.credentialsSecretId !== credentialId)
        )
          return 'conflict' as const;
        let approvedUrl = remoteUrl;
        let withholdHost = snapshot.originWithheld || hasAmbiguousGitUserinfo(remoteUrl);
        if (current) {
          if (current.withheld) withholdHost = true;
          const parsed = gitTransportUrlSchema.safeParse(current.identities[0]);
          if (!parsed.success) throw new Error('Origin is not a valid Git remote');
          const detected = gitTransportUrlSchema.safeParse(snapshot.originUrl);
          if (!detected.success) return false;
          approvedUrl = detected.data;
          // A checkout origin can still be used for this push. Its approval identity
          // may already have lost the suffix that made the original unsafe to save.
          if (withholdHost || hasAmbiguousGitUserinfo(approvedUrl)) {
            skippedBinding = true;
            return true;
          }
        }
        if (credentialId) await buildCredentialHelper(tx, credentialId, ctx.userId, approvedUrl);
        const patch = {
          remoteUrl: approvedUrl,
          ...(credentialId ? { credentialsSecretId: credentialId } : {}),
        };
        const fields = (Object.keys(patch) as (keyof typeof patch)[]).filter(
          (field) => patch[field] !== stored[field],
        );
        if (fields.length) {
          event = {
            actorUserId: ctx.userId,
            action: 'repository.remote.update',
            targetType: 'repository',
            targetId: repositoryId,
            metadata: {
              source: 'gate4_push',
              actorKind: 'task_user',
              fields,
              host: withholdHost
                ? '[withheld]'
                : (parseScpLikeGitUrl(approvedUrl)?.host ?? new URL(approvedUrl).hostname),
              credentialsChanged:
                patch.credentialsSecretId !== undefined &&
                patch.credentialsSecretId !== stored.credentialsSecretId,
              branchChanged: false,
            },
          };
          await insertAuditEvent(tx, event);
        }
        try {
          if (addOrigin) {
            await boundedRemoteGit((signal) =>
              ensureOrigin(workspace, approvedUrl, {
                addOnly: true,
                signal,
                onAdded: () => {
                  addedOrigin = true;
                },
              }),
            );
            // Git can rewrite even a newly added URL. Roll back the audit and
            // remove our origin before reporting stale approval.
            if (!matchesOrigin(await readPushOrigin(workspace), identity))
              throw new AddedOriginMismatch();
          }
          if (fields.length)
            await tx
              .update(schema.repositories)
              .set({ ...patch, updatedAt: new Date() })
              .where(eq(schema.repositories.id, repositoryId));
        } catch (err) {
          // Restore while the remote advisory key still excludes a queued relink's Git.
          await restore(err);
        }
        return true;
      } finally {
        settle();
      }
    });
  } catch (err) {
    // A connection can reject the transaction while its callback is still doing git work.
    await callbackSettled;
    if (err instanceof AddedOriginMismatch) return false;
    if (isLockNotAvailable(err)) {
      ctx.logger.warn({ err, repositoryId }, 'repository lock unavailable during push');
      // A bound-query cause would make the runner replace this sentence with generic DB text.
      await restore(new Error('Repository is busy. Retry this step in a moment.'));
    }
    await restore(err);
  }
  if (skippedBinding) {
    await warnStep(ctx, [
      'Haive did not save the origin address or credential because the address may contain a credential Haive cannot show. Use Change remote on the Repositories page to save a corrected address.',
    ]);
  }
  if (event) logAuditEvent(event);
  return accepted;
}

/** A remote edit must release the row promptly, including a child that ignores SIGTERM. */
async function boundedRemoteGit<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 10_000);
  try {
    const result = await run(controller.signal);
    if (controller.signal.aborted) throw new Error('Git remote operation timed out');
    return result;
  } finally {
    clearTimeout(deadline);
  }
}

interface CredentialOption {
  id: string;
  label: string;
  host: string;
}

interface PushGateDetect extends PushOriginSnapshot {
  hasGit: boolean;
  workspacePath: string;
  branch: string | null;
  hasOrigin: boolean;
  originError?: string | null;
  /** Preset intent survives the display-only origin-error form; absent in older snapshots. */
  presetPushRequested?: boolean;
  recentCommits: string;
  repositoryId: string | null;
  boundCredentialId: string | null;
  /** Optional for detection snapshots persisted before saved remotes were shown. */
  savedRemoteUrl?: string | null;
  savedRemoteBinding?: string;
  credentials: CredentialOption[];
  /** The branch 01 forked the worktree from; absent where 01 did not run or the output predates it. */
  baseBranch?: string | null;
}

interface PushGateApply {
  pushed: boolean;
  remote: string | null;
  branch: string | null;
  message: string;
}

export const gate4PushStep: StepDefinition<PushGateDetect, PushGateApply> = {
  metadata: {
    id: '11a-gate-4-push',
    workflowType: 'workflow',
    index: 12,
    title: 'Gate 4: Push',
    description:
      'Presents the branch and pending commits and offers to push to origin once the user confirms. Nothing is pushed automatically. If the repo has no origin yet, lets the user add one and pick a credential.',
    requiresCli: false,
    // Local-only projects have no remote to push to; allow the user to Skip
    // this gate so the task can still finish. Keep in sync with
    // SKIPPABLE_STEP_IDS in @haive/shared.
    allowSkip: true,
  },

  async detect(ctx: StepContext): Promise<PushGateDetect> {
    const prev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
    const worktreeOutput = prev?.output as { worktreePath?: string; baseBranch?: string } | null;
    const workspacePath = worktreeOutput?.worktreePath ?? ctx.workspacePath;
    const baseBranch = worktreeOutput?.baseBranch ?? null;

    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { repositoryId: true, preAnswers: true },
    });
    const presetPushRequested = task?.preAnswers?.['11a-gate-4-push']?.push === true;
    const repositoryId = task?.repositoryId ?? null;
    const repo = repositoryId
      ? await ctx.db.query.repositories.findFirst({
          where: eq(schema.repositories.id, repositoryId),
          columns: { credentialsSecretId: true, remoteUrl: true },
        })
      : null;

    const savedRemoteUrl = repo?.remoteUrl ? redactEditableGitUrl(repo.remoteUrl) : null;
    const saved = {
      savedRemoteUrl,
      ...(repo?.remoteUrl && savedRemoteUrl !== repo.remoteUrl
        ? { savedRemoteBinding: await sealGitBinding(redactGitUrl(repo.remoteUrl, true)) }
        : {}),
    };

    const credentialRows = await ctx.db.query.repoCredentials.findMany({
      where: eq(schema.repoCredentials.userId, ctx.userId),
      columns: { id: true, label: true, host: true },
      orderBy: [desc(schema.repoCredentials.createdAt)],
    });
    const credentials: CredentialOption[] = credentialRows.map((r) => ({
      id: r.id,
      label: r.label,
      host: r.host,
    }));

    // Throws on a corrupt repo: silently offering "(no git)" would hide the branch
    // the user asked to push.
    if (!(await requireUsableGit(workspacePath))) {
      return {
        hasGit: false,
        workspacePath,
        branch: null,
        hasOrigin: false,
        originUrl: null,
        recentCommits: '(no git)',
        repositoryId,
        boundCredentialId: repo?.credentialsSecretId ?? null,
        ...saved,
        credentials,
        baseBranch,
      };
    }

    const { branch, error } = await readCheckoutBranch(workspacePath);
    if (error) throw new ToolOutputError(`could not read the checkout's current branch: ${error}`);

    let origin: PushOriginSnapshot = { originUrl: null };
    let originError: string | null = null;
    try {
      origin = await pushOriginSnapshot(workspacePath, repo?.remoteUrl);
    } catch (err) {
      if (!(err instanceof OriginUrlError)) throw err;
      originError = err.message;
    }
    const hasOrigin = origin.originUrl !== null;

    const logRes =
      branch === null ? null : await gitRun(workspacePath, ['log', '--oneline', '-10']);
    if (logRes && logRes.code !== 0) {
      throw new ToolOutputError(
        `git log failed in ${workspacePath}: ${(logRes.stderr || logRes.stdout).trim()}`,
      );
    }
    const recentCommits =
      logRes?.stdout.trim().slice(0, 3000) || 'No commits found on this branch.';

    return {
      hasGit: true,
      workspacePath,
      branch,
      hasOrigin,
      ...origin,
      originError,
      presetPushRequested,
      recentCommits,
      repositoryId,
      boundCredentialId: repo?.credentialsSecretId ?? null,
      ...saved,
      credentials,
      baseBranch,
    };
  },

  form(_ctx, detected): FormSchema {
    const credentialOptions = [
      ...detected.credentials.map((c) => ({ value: c.id, label: `${c.label} (${c.host})` })),
      { value: MANUAL_CREDENTIAL_VALUE, label: 'Authenticate manually (no stored credential)' },
    ];
    const defaultCredential =
      detected.boundCredentialId &&
      detected.credentials.some((c) => c.id === detected.boundCredentialId)
        ? detected.boundCredentialId
        : MANUAL_CREDENTIAL_VALUE;

    const savedCredentialBody = `${credentialOptions.find((c) => c.value === detected.boundCredentialId)?.label ?? 'Repository credential'}\n\nTo change the saved credential, use Change remote on the [Repositories page](/repos).`;

    const descriptionLines = [
      `Workspace: ${detected.workspacePath}`,
      `Branch: ${detected.branch ?? 'unknown'}`,
      '',
      'Recent commits:',
      detected.recentCommits,
    ];

    if (!detected.hasGit) {
      return {
        title: 'Gate 4: Push',
        description: 'No git repository detected at the workspace. Nothing to push.',
        fields: [
          {
            type: 'checkbox',
            id: 'push',
            label: 'Push to origin',
            default: false,
          },
        ],
        submitLabel: 'Finalise',
      };
    }

    if (detected.originError) {
      return {
        title: 'Gate 4: Push',
        description: descriptionLines.join('\n'),
        fields: [
          {
            type: 'note',
            id: 'originError',
            label: 'Push unavailable',
            body: detected.originError,
            variant: 'warning',
          },
        ],
        submitLabel: 'Finalise',
      };
    }

    if (detected.hasOrigin) {
      const { addresses } = detected;
      const notes: FormSchema['fields'] = [];
      if (addresses) {
        const refused = detected.repositoryId !== null && addresses.mismatch;
        const lines = [
          `Fetch: ${addresses.fetch.map(code).join(', ')}`,
          `Push: ${addresses.push.map(code).join(', ')}`,
        ];
        if (addresses.pushDiffers)
          lines.push('The push address differs from the first fetch address.');
        if (
          (refused || addresses.pushDiffers) &&
          addresses.fetch[0] !== 'address withheld' &&
          addresses.fetch.concat(addresses.push).every((url) => url === addresses.fetch[0])
        )
          lines.push(
            'The addresses differ only in a hidden part (a login, query or fragment) or in spelling, such as an explicit port or letter case.',
          );
        if (refused) lines.push(PUSH_MISMATCH);
        notes.push({
          type: 'note',
          id: 'originAddresses',
          label: refused ? 'Push will be refused' : 'Origin addresses',
          variant: refused ? 'warning' : 'info',
          body: lines.join('\n\n'),
        });
      }
      const pushLabel = `Push ${detected.branch ?? 'HEAD'} to origin`;
      return {
        title: 'Gate 4: Push',
        description: descriptionLines.join('\n'),
        fields: [
          ...notes,
          {
            type: 'checkbox',
            id: 'push',
            label: addresses
              ? pushLabel
              : `${pushLabel} (${detected.originWithheld ? 'address withheld' : detected.originUrl ? redactGitUrl(detected.originUrl) : 'origin'})`,
            default: false,
          },
          detected.savedRemoteUrl === null && detected.boundCredentialId != null
            ? {
                type: 'note',
                id: 'credentialId',
                label: 'Saved credential',
                body: savedCredentialBody,
              }
            : {
                type: 'select',
                id: 'credentialId',
                label: 'Credential to push with',
                description:
                  detected.originWithheld && detected.savedRemoteUrl == null
                    ? 'Used for this push only. Haive will not save the withheld address or credential. Use Change remote on the [Repositories page](/repos) to save a corrected address.'
                    : 'Used for this push. If the repository has no remote saved yet and the address can be shown, this push also saves its address and fills an empty credential slot. To change a saved remote or credential, use Change remote on the [Repositories page](/repos). The token is never written to git config. Choose "manually" for SSH or public remotes.',
                options: credentialOptions,
                default: defaultCredential,
              },
          {
            type: 'checkbox',
            id: 'setUpstream',
            label: 'Set upstream (-u) so future pushes default to origin',
            default: true,
          },
        ],
        submitLabel: 'Push',
      };
    }

    return {
      title: 'Gate 4: Push',
      description: [
        ...descriptionLines,
        '',
        'No origin remote is configured. Add one to push this branch.',
      ].join('\n'),
      fields: [
        // The checkbox leads: everything below it only applies once the user opts in,
        // and a field revealed by a control BELOW it reads backwards.
        {
          type: 'checkbox',
          id: 'push',
          label: 'Add origin and push',
          default: false,
        },
        detected.savedRemoteUrl != null
          ? {
              type: 'note',
              id: 'remoteUrl',
              label: 'Saved origin remote URL',
              body: `${redactGitUrl(detected.savedRemoteUrl)}\n\nTo change the saved remote, use Change remote on the [Repositories page](/repos).`,
              visibleWhen: { field: 'push', equals: true },
            }
          : {
              type: 'text',
              id: 'remoteUrl',
              label: 'Origin remote URL',
              placeholder: 'https://github.com/owner/repo.git',
              required: true,
              // Required only once the user asks to push. Without this gate the form
              // demanded a URL even to DECLINE the push — an input apply() explicitly
              // handles (`if (!values.push) ... 'push skipped'`) — so a repo with no origin
              // had no valid submission and the step failed the whole task.
              visibleWhen: { field: 'push', equals: true },
            },
        detected.boundCredentialId != null
          ? {
              type: 'note',
              id: 'credentialId',
              label: 'Saved credential',
              body: savedCredentialBody,
              visibleWhen: { field: 'push', equals: true },
            }
          : {
              type: 'select',
              id: 'credentialId',
              label: 'Credential to push with',
              description:
                'When Haive adds the origin, it saves the address above and this credential in empty repository slots for later tasks. To change a saved remote or credential, use Change remote on the [Repositories page](/repos). The token is never written to git config. Choose "manually" for SSH or public remotes.',
              options: credentialOptions,
              default: defaultCredential,
              visibleWhen: { field: 'push', equals: true },
            },
      ],
      submitLabel: 'Add origin & push',
    };
  },

  async apply(ctx, args): Promise<PushGateApply> {
    const values = args.formValues as {
      push?: boolean;
      credentialId?: string;
      setUpstream?: boolean;
      remoteUrl?: string;
    };
    const detected = args.detected;

    if (detected.originError) {
      if (values.push || detected.presetPushRequested) throw new Error(detected.originError);
      return {
        pushed: false,
        remote: null,
        branch: detected.branch,
        message: detected.originError,
      };
    }
    if (!values.push) {
      return { pushed: false, remote: null, branch: detected.branch, message: 'push skipped' };
    }
    if (!detected.hasGit) {
      return { pushed: false, remote: null, branch: null, message: 'no git repo' };
    }
    const branch = await recordedBranch(detected.workspacePath, detected.branch);
    if (!branch) {
      throw new Error('could not resolve current branch to push');
    }
    const workspace = detected.workspacePath;

    // Establish origin. For the no-origin path the user supplies a clean URL
    // (no embedded token); we persist that, never the credentialed URL.
    const liveOrigin = await readPushOrigin(workspace);
    const hasOrigin = liveOrigin !== null;
    // A newly configured origin cannot supply the address the person approved.
    const useFormRemote = !hasOrigin || (detected.repositoryId !== null && !detected.hasOrigin);
    let remoteUrl = liveOrigin?.identities[0] ?? null;
    if (useFormRemote) {
      const suppliedUrl = (
        values.remoteUrl ??
        (detected.savedRemoteBinding
          ? await readGitBinding(detected.savedRemoteBinding)
          : detected.savedRemoteUrl) ??
        ''
      ).trim();
      if (!suppliedUrl) {
        throw new Error('origin remote URL is required to push');
      }
      const remoteSchema = values.remoteUrl == null ? gitTransportUrlSchema : gitRemoteUrlSchema;
      const parsed = remoteSchema.safeParse(suppliedUrl);
      if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
      remoteUrl = parsed.data;
    }
    // The form showed the saved credential as a note (no select) exactly when detect saw
    // no origin or no saved remote. Key on that snapshot, not the live origin: an origin
    // that appeared since must not drop the credential the user saw and approved.
    const credentialId =
      values.credentialId ??
      (!detected.hasOrigin || detected.savedRemoteUrl === null
        ? (detected.boundCredentialId ?? undefined)
        : undefined);
    if (detected.repositoryId) {
      const accepted = await persistPushOrigin(
        ctx,
        detected.repositoryId,
        workspace,
        remoteUrl!,
        credentialId,
        liveOrigin,
        {
          ...detected,
          originUrl: detected.originBinding
            ? await readGitBinding(detected.originBinding)
            : detected.originUrl,
        },
        {
          remoteUrl: useFormRemote && values.remoteUrl == null,
          credentialId: values.credentialId == null && credentialId !== undefined,
        },
      );
      if (accepted !== true)
        throw new Error(
          accepted === 'conflict'
            ? 'Push skipped: use Change remote on the Repositories page (/repos) to change the saved remote or credential, then retry this step.'
            : PUSH_MISMATCH,
        );
    } else if (!hasOrigin) {
      if (credentialId) await buildCredentialHelper(ctx.db, credentialId, ctx.userId, remoteUrl);
      await ensureOrigin(workspace, remoteUrl!);
    }

    if (detected.baseBranch) {
      const target = await recordedBranch(workspace, detected.baseBranch);
      await warnStep(ctx, await putBackProjections({ ctx, worktree: workspace, branch, target }));
    }

    const setUpstream = hasOrigin ? values.setUpstream !== false : true;
    await pushBranch({
      cwd: workspace,
      branch,
      setUpstream,
      credentialId: credentialId || undefined,
      remoteUrl: credentialId ? await taskRemoteUrl(ctx) : null,
      db: ctx.db,
      userId: ctx.userId,
    });
    ctx.logger.info({ branch, remote: 'origin' }, 'workflow push finalised');
    return { pushed: true, remote: 'origin', branch, message: `pushed ${branch} to origin` };
  },
};
