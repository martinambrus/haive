import { fullCommitSha } from '@haive/shared/forge';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  buildCredentialHelper,
  originGitRun,
  OriginUrlError,
  scrubSecret,
} from '../repo/git-push.js';
import { checkoutHoldingTasks } from '../repo/refresh.js';
import { otherLiveClaim, type DbHandle } from './merge-dir-claim.js';
import type { StepContext } from './step-definition.js';

export const LANDING_FETCH_TIMEOUT_MS = 30_000;

export async function baseCheckoutHolders(conn: DbHandle, ctx: StepContext, repositoryId: string) {
  return (
    (await checkoutHoldingTasks(conn, repositoryId, {
      excludeTaskId: ctx.taskId,
      rootOnly: true,
    })) + ((await otherLiveClaim(conn, ctx.repoPath, ctx.taskId)) ? 1 : 0)
  );
}

/** Best-effort `git fetch origin <base>` with the repo's bound credential. Network
 *  failures and refused origins warn-and-continue. */
export async function fetchOrigin(
  ctx: StepContext,
  base: string,
  repositoryId: string | null,
  landing?: { timeoutMs?: number },
): Promise<{ ok: boolean; error: string | null; tip?: string }> {
  // Bound credential for a private origin (same lookup 12-worktree-cleanup uses).
  const repo = repositoryId
    ? await ctx.db.query.repositories.findFirst({
        where: eq(schema.repositories.id, repositoryId),
        columns: { credentialsSecretId: true, remoteUrl: true },
      })
    : null;
  const credentialId = repo?.credentialsSecretId;
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  const argv: string[] = [];
  let secret: string | null = null;
  if (credentialId) {
    try {
      const helper = await buildCredentialHelper(ctx.db, credentialId, ctx.userId, repo.remoteUrl);
      secret = helper.secret;
      Object.assign(env, helper.env);
      argv.push(...helper.argv);
    } catch (err) {
      return { ok: false, error: `credential load failed: ${(err as Error).message}` };
    }
  }
  argv.push('fetch');
  // A polling fetch must neither follow a configured refmap into a local branch
  // nor mistake a stale tracking ref for the branch it just fetched.
  if (landing)
    argv.push(
      '--no-write-fetch-head',
      '--no-tags',
      '--no-prune',
      '--no-recurse-submodules',
      '--refmap=',
      '--porcelain',
      '--verbose',
    );
  argv.push(
    '--end-of-options',
    'origin',
    `refs/heads/${base}` + (landing ? `:refs/remotes/origin/${base}` : ''),
  );

  let res;
  try {
    res = await originGitRun(
      ctx.repoPath,
      argv,
      { db: ctx.db, userId: ctx.userId },
      env,
      landing
        ? {
            exclusiveFetch: true,
            timeout: landing.timeoutMs ?? LANDING_FETCH_TIMEOUT_MS,
            signal: ctx.signal,
          }
        : undefined,
    );
  } catch (err) {
    if (!(err instanceof OriginUrlError)) throw err;
    if (!landing) ctx.logger.warn({ err: err.message }, 'base sync skipped: origin refused');
    return { ok: false, error: err.message };
  }
  if (res.code !== 0) {
    return {
      ok: false,
      error: scrubSecret(res.stderr || res.stdout, secret)
        .trim()
        .slice(0, 500),
    };
  }
  if (landing) {
    // --verbose includes an already current tracking ref. Bind the proof to
    // this fetch's result even if another writer replaces that ref afterwards.
    const fields = res.stdout.trim().split(/\s+/);
    const tip = fullCommitSha(fields.at(-2));
    if (!tip || fields.at(-1) !== `refs/remotes/origin/${base}`)
      return { ok: false, error: 'Git did not identify the fetched base.' };
    return { ok: true, error: null, tip };
  }
  return { ok: true, error: null };
}
