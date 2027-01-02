import { ToolOutputError } from '../tool-output-error.js';
import {
  credentialFitsGitRemote,
  gitCredentialTarget,
  gitRemoteIdentity,
  hasAmbiguousGitUserinfo,
  isAllowedGitTransportUrl,
  redactGitUrl,
  redactGitText,
} from '@haive/shared/schemas';
import { logger, safeErrorDetails } from '@haive/shared/logger';
import { schema, type Database } from '@haive/database';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { readGitBinding, sealGitBinding } from './git-binding.js';
import { getDecryptedCredentials } from './credentials.js';
import { gitSubcommandIndex } from '@haive/shared/git-args';
import { workspaceAnchor } from './worktree-paths.js';
import { GIT_MAX_BUFFER, type GitRunResult, type GitRunIo, gitRun } from './git-exec.js';
import { gitRemoteGuardArgs, type GitRemoteOwner } from './git-remote-guard.js';

// Re-exported because the step modules and the merge core import them from here.
export { GIT_MAX_BUFFER, gitRun };
export type { GitRunResult };

/** Replace every occurrence of the secret in command output before it is logged
 *  or surfaced to the user. Defensive: git masks credential-helper passwords in
 *  most errors, but a misconfigured remote can echo them. */
export function scrubSecret(text: string, secret: string | null): string {
  return redactGitText(secret ? text.split(secret).join('***') : text);
}

/** True when the repo at cwd has an `origin` remote; throws when git could not say (see getOriginUrl). */
export async function detectOrigin(cwd: string): Promise<boolean> {
  return (await getOriginUrl(cwd)) !== null;
}

/** An origin address refused by the transport allowlist. */
export class OriginUrlError extends Error {
  constructor(
    url: string,
    direction: 'fetch' | 'push' = 'fetch',
    context: 'step' | 'clone' | 'refresh' | 'bundle' = 'step',
  ) {
    const safe = redactGitUrl(url);
    const text = safe.replace(/[\r\n]+/g, ' ');
    const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    const fence = '`'.repeat(longest + 1);
    const span = longest > 0 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
    const guidance = {
      step: 'Fix the git configuration and Retry this step.',
      clone: 'Update the repository remote URL and retry cloning.',
      refresh: 'Update the repository remote URL and retry refreshing.',
      bundle: 'Update the bundle Git URL and retry syncing.',
    }[context];
    const label =
      context === 'step' ? 'origin URL' : context === 'bundle' ? 'bundle Git URL' : 'clone URL';
    super(
      `${label} is not allowed (${direction} URL; expected https, http, ssh or an scp-style address): ${span}. ${guidance}`,
    );
    this.name = 'OriginUrlError';
  }
}

/** Read every effective fetch and push URL (including git's insteadOf rewrites). Exit 2 alone
 *  means no origin; a failed read is unknown, and an unsafe address fails the caller. */
async function readOriginUrls(cwd: string, signal?: AbortSignal) {
  const result: Record<'fetch' | 'push', string[]> = { fetch: [], push: [] };
  for (const direction of ['fetch', 'push'] as const) {
    const args = [
      'remote',
      'get-url',
      ...(direction === 'push' ? ['--push'] : []),
      '--all',
      'origin',
    ];
    const res = signal ? await gitRun(cwd, args, undefined, { signal }) : await gitRun(cwd, args);
    if (signal?.aborted) throw new Error('Git remote read timed out');
    if (direction === 'fetch' && res.code === 2) return null;
    if (res.code !== 0) {
      const output = redactGitText(res.stderr || res.stdout)
        .trim()
        .slice(0, 500);
      throw new ToolOutputError(`git remote get-url origin failed in ${cwd}: ${output}`);
    }
    const urls = res.stdout.trim().split('\n');
    for (const url of urls) {
      if (!isAllowedGitTransportUrl(url)) throw new OriginUrlError(url, direction);
    }
    result[direction] = urls;
  }
  return result;
}

async function originUrls(cwd: string, signal?: AbortSignal): Promise<string[] | null> {
  const urls = await readOriginUrls(cwd, signal);
  return urls && urls.fetch.concat(urls.push);
}

/** A push can reach more than the first fetch URL. Keep the display restriction
 *  from that URL because its identity can lose the suffix that hid the host. */
function originIdentities(urls: string[]) {
  return {
    identities: [...new Set(urls.map(gitRemoteIdentity))],
    withheld: hasAmbiguousGitUserinfo(urls[0]!),
  };
}

export async function getOriginIdentities(cwd: string, signal?: AbortSignal) {
  const urls = await originUrls(cwd, signal);
  return urls && originIdentities(urls);
}

export const PUSH_MISMATCH =
  'Push skipped because the origin, saved remote or saved credential does not match what you approved. Every fetch and push address of origin must match the one shown: a separate push address, a push rewrite or a second address is refused. Remove it in the repository terminal, or use Change remote on the Repositories page (/repos), then choose Retry to review the current values before pushing.';

export async function approvedOrigin(
  snapshot: Partial<OriginSnapshot> | null | undefined,
): Promise<string | null> {
  const url = snapshot?.originBinding
    ? await readGitBinding(snapshot.originBinding)
    : snapshot?.originUrl;
  return url ? gitRemoteIdentity(url) : null;
}

export function matchesOrigin(
  origin: ReturnType<typeof originIdentities> | null,
  identity: string | null,
) {
  return origin?.identities.length === 1 && origin.identities[0] === identity;
}

export async function getOriginUrl(
  cwd: string,
  options: {
    signal?: AbortSignal;
    onWithheld?: (identity: string) => void;
    /** The repository's saved remote, as written. Reconciliation can leave only its
     *  binding in Git, which no longer shows that a display must hide the host. */
    saved?: string | null;
  } = {},
): Promise<string | null> {
  const urls = await originUrls(cwd, options.signal);
  if (urls === null) return null;
  const { identity, hidden } = originAddress(urls[0]!, options.saved);
  if (!hidden) return identity;
  options.onWithheld?.(identity);
  return redactGitUrl(hidden);
}

function originAddress(current: string, saved?: string | null) {
  // The binding loses the query or fragment that tells a display to hide the host.
  const identity = gitRemoteIdentity(current);
  const hidden = hasAmbiguousGitUserinfo(current)
    ? current
    : saved && hasAmbiguousGitUserinfo(saved) && gitRemoteIdentity(saved) === identity
      ? saved
      : null;
  return { identity, hidden };
}

export interface OriginSnapshot {
  originUrl: string | null;
  originWithheld?: boolean;
  originBinding?: string;
}

/** Keep the display value separate from the destination approved for later Git operations. */
export async function originSnapshot(cwd: string, saved?: string | null): Promise<OriginSnapshot> {
  const urls = await originUrls(cwd);
  return urls ? snapshotAddress(originAddress(urls[0]!, saved)) : { originUrl: null };
}

async function snapshotAddress({
  identity,
  hidden,
}: ReturnType<typeof originAddress>): Promise<OriginSnapshot> {
  return hidden
    ? {
        originUrl: redactGitUrl(hidden),
        originWithheld: true,
        originBinding: await sealGitBinding(identity),
      }
    : { originUrl: identity };
}

export interface PushOriginSnapshot extends OriginSnapshot {
  addresses?: { fetch: string[]; push: string[]; pushDiffers: boolean; mismatch: boolean };
}

/** Git resolves push rewrites. Keep the preview and approval binding on the same read,
 *  and compare identities before display redaction can make different addresses look alike. */
export async function pushOriginSnapshot(
  cwd: string,
  saved?: string | null,
): Promise<PushOriginSnapshot> {
  const urls = await readOriginUrls(cwd);
  if (!urls) return { originUrl: null };
  const first = urls.fetch[0]!;

  // A second URL can repeat the binding without the suffix that made it unsafe to show.
  const all = urls.fetch.concat(urls.push);
  const redacted = (url: string) => redactGitUrl(gitRemoteIdentity(url));
  // Display-only: fold the spellings git treats as one address (letter case, a trailing
  // slash, ssh's explicit default port, which the URL parser keeps) so a withheld value
  // cannot reappear under another spelling. The approved identity is never normalized.
  const key = (address: string) =>
    address
      .toLowerCase()
      .replace(/^(ssh:\/\/[^/]*?):22(?=\/|$)/, '$1')
      .replace(/\/$/, '');
  const hidden = new Map<string, string>();
  for (const url of saved ? [...all, saved] : all) {
    if (hasAmbiguousGitUserinfo(url)) hidden.set(key(redacted(url)), url);
  }
  const display = (url: string) => {
    const address = redacted(url);
    return hidden.has(key(address)) ? 'address withheld' : address;
  };
  const origin = originIdentities(all);
  const approved = origin.identities[0]!;
  const snapshot = await snapshotAddress({
    identity: approved,
    hidden: hidden.get(key(redacted(first))) ?? null,
  });
  if (urls.fetch.length === 1 && urls.push.length === 1 && urls.push[0] === first) return snapshot;
  return {
    ...snapshot,
    addresses: {
      fetch: urls.fetch.map(display),
      push: urls.push.map(display),
      pushDiffers: urls.push.some((url) => url !== first),
      mismatch: !matchesOrigin(origin, approved),
    },
  };
}

/** The task repository's saved remote as written, for `getOriginUrl`'s `saved`. */
export async function savedTaskRemote(ctx: {
  db: Database;
  taskId: string;
  userId: string;
}): Promise<string | null> {
  const task = await ctx.db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, ctx.taskId), eq(schema.tasks.userId, ctx.userId)),
    columns: { repositoryId: true },
  });
  if (!task?.repositoryId) return null;
  const repo = await ctx.db.query.repositories.findFirst({
    where: and(
      eq(schema.repositories.id, task.repositoryId),
      eq(schema.repositories.userId, ctx.userId),
    ),
    columns: { remoteUrl: true },
  });
  return repo?.remoteUrl ?? null;
}

async function gitTransportConfigError(
  cwd: string,
  env?: Parameters<typeof gitRun>[2],
): Promise<Error | undefined> {
  // URL-scoped HTTP settings and remote proxies outrank the generic transport pins, and a resolve
  // entry is multi-valued, so a repository's own one still maps an IP literal that gets no pin.
  const config = await gitRun(
    cwd,
    [
      'config',
      '--get-regexp',
      '^(http\\..*\\..*|http\\.curloptresolve|remote\\..*\\.(proxy|proxyauthmethod))$',
    ],
    env,
    { guardedRemote: {} },
  );
  if (config.code === 1) return;
  return new Error(
    config.code === 0
      ? "Git transport config is not allowed: remove URL-specific http.*, http.curloptResolve and remote.*.proxy / remote.*.proxyauthmethod settings from the repository's git config."
      : 'Could not read the repository git transport config. Repair the git config and retry.',
  );
}

// A landing poll yields to any existing fetch, including 00a or a pre-push
// fetch from a linked worktree. Only an exclusive fetch delays ordinary calls.
const fetches = new Map<string, { count: number; exclusive?: Promise<void> }>();
export class OriginFetchBusyError extends Error {}

export async function originGitRun(
  cwd: string,
  args: string[],
  owner: GitRemoteOwner,
  env?: Parameters<typeof gitRun>[2],
  options?: GitRunIo & { exclusiveFetch?: boolean; approvedOrigin?: string | null },
): Promise<GitRunResult> {
  const { exclusiveFetch, approvedOrigin, ...io } = options ?? {};
  if (args[gitSubcommandIndex(args)] !== 'fetch')
    return runOrigin(cwd, args, owner, env, io, approvedOrigin);
  const { anchor } = workspaceAnchor(cwd);
  if (exclusiveFetch && fetches.has(anchor)) throw new OriginFetchBusyError();
  while (fetches.get(anchor)?.exclusive) await fetches.get(anchor)!.exclusive;
  const active = fetches.get(anchor) ?? { count: 0 };
  const gate = exclusiveFetch ? Promise.withResolvers<void>() : undefined;
  active.count++;
  active.exclusive = gate?.promise;
  fetches.set(anchor, active);
  try {
    return await runOrigin(cwd, args, owner, env, io);
  } finally {
    if (--active.count === 0) fetches.delete(anchor);
    gate?.resolve();
  }
}

/** Origin transports always re-read the checkout immediately before git talks to the remote. */
async function runOrigin(
  cwd: string,
  args: string[],
  owner: GitRemoteOwner,
  env?: Parameters<typeof gitRun>[2],
  io?: Parameters<typeof gitRun>[3],
  approvedOrigin?: string | null,
): Promise<GitRunResult> {
  const urls = await originUrls(cwd);
  if (urls === null) throw new Error('origin remote is not configured');
  // Check the same effective addresses the transport guard pins, after credential lookup
  // and any merge or projection work that could outlive the original approval.
  if (approvedOrigin !== undefined && !matchesOrigin(originIdentities(urls), approvedOrigin))
    throw new Error(PUSH_MISMATCH);
  let guard: Awaited<ReturnType<typeof gitRemoteGuardArgs>>;
  let configError: Error | undefined;
  try {
    guard = await gitRemoteGuardArgs(owner, urls, async () => {
      configError = await gitTransportConfigError(cwd, env);
      if (configError) throw configError;
    });
  } catch (err) {
    if (err !== configError && (err as NodeJS.ErrnoException)?.code !== 'ENOTFOUND') throw err;
    return { code: 128, stdout: '', stderr: `${(err as Error).message}\n` };
  }
  if (guard.argv.length > 0) {
    // Recheck after DNS, the URLs last since they pick the host; writable .git in the repo Terminal
    // still leaves the time until git's own config read (a few process starts).
    let unchanged = false;
    try {
      const currentConfigError = await gitTransportConfigError(cwd, env);
      const currentUrls = await originUrls(cwd);
      unchanged =
        !currentConfigError &&
        currentUrls !== null &&
        currentUrls.length === urls.length &&
        currentUrls.every((url, index) => url === urls[index]);
    } catch {
      unchanged = false;
    }
    if (!unchanged) {
      const error = new Error(
        "The repository's remote or git transport config changed while Haive was checking it. Retry the operation.",
      );
      return { code: 128, stdout: '', stderr: `${error.message}\n` };
    }
  }
  const result = await gitRun(cwd, [...guard.argv, ...args], env, {
    ...io,
    guardedRemote: guard.argv.length > 0 ? guard.env : undefined,
  });
  // Git can echo a hostname or path on its own, without a URL for redactGitText to find.
  if (!urls.some(hasAmbiguousGitUserinfo)) return result;
  return {
    ...result,
    // Only an empty ls-remote exit 2 proves a missing ref.
    stdout: result.code === 0 || !result.stdout ? result.stdout : '[withheld]',
    stderr: result.code === 0 ? '' : 'Git could not use the withheld remote address.',
  };
}

/** Add `origin` pointing at url, or replace all its URLs when it already exists. Idempotent.
 *  Does NOT persist to the repositories row — that stays in the caller. */
export async function ensureOrigin(
  cwd: string,
  url: string,
  options: {
    /** Refuse an origin added meanwhile rather than replacing its URLs. */
    addOnly?: boolean;
    signal?: AbortSignal;
    /** Also called for a potentially partial add, so its owner can undo a failed attempt. */
    onAdded?: () => void;
  } = {},
): Promise<{ added: boolean; updated: boolean }> {
  url = redactGitUrl(url, true);
  const addArgs = ['remote', 'add', 'origin', url];
  const add = options.signal
    ? await gitRun(cwd, addArgs, undefined, { signal: options.signal })
    : await gitRun(cwd, addArgs);
  // Exit 3 proves an existing remote was left alone. Any other failed add can be partial.
  if (add.code === 0 || (options.addOnly && add.code !== 3)) options.onAdded?.();
  if (options.signal?.aborted) throw new Error('Git remote add timed out');
  if (options.addOnly && add.code !== 0) {
    throw new Error(
      add.code === 3
        ? 'Origin was added while this push was waiting; retry'
        : 'Git remote add failed',
    );
  }
  if (add.code === 0) return { added: true, updated: false };
  if (add.code === 3) {
    const cleared = await gitRun(cwd, [
      'config',
      '--local',
      '--unset-all',
      'remote.origin.pushurl',
    ]);
    // Exit 5 means the key did not exist. Every other failure leaves the relink incomplete.
    if (cleared.code !== 0 && cleared.code !== 5) {
      throw new ToolOutputError(
        `git config clear origin push URLs failed: ${cleared.stderr || cleared.stdout}`,
      );
    }
    const updated = await gitRun(cwd, [
      'config',
      '--local',
      '--replace-all',
      'remote.origin.url',
      url,
    ]);
    if (updated.code !== 0) {
      throw new ToolOutputError(
        `git config origin URL failed: ${hasAmbiguousGitUserinfo(url) ? 'address withheld' : updated.stderr || updated.stdout}`,
      );
    }
    return { added: false, updated: true };
  }
  throw new ToolOutputError(
    `git remote add origin failed: ${hasAmbiguousGitUserinfo(url) ? 'address withheld' : add.stderr || add.stdout}`,
  );
}

/** Build the one-shot inline credential-helper argv + env from a decrypted
 *  credential. The token rides in env (not argv, not .git/config), so it never
 *  persists and isn't visible via `ps`. The leading empty `credential.helper=`
 *  clears any inherited global helper. */
export async function buildCredentialHelper(
  db: Pick<Database, 'query'>,
  credentialId: string,
  userId: string,
  remoteUrl: string | null | undefined,
): Promise<{ argv: string[]; env: Record<string, string>; secret: string }> {
  const creds = await getDecryptedCredentials(db, credentialId, userId);
  if (!credentialFitsGitRemote(creds, remoteUrl)) {
    throw new Error(
      'The Git credential does not fit the bound remote. Link a matching credential and retry.',
    );
  }
  const target = gitCredentialTarget(remoteUrl);
  if (!target) {
    // SSH authenticates with a key outside Haive. Its child process needs no token environment.
    return { argv: [], env: { GIT_ALLOW_PROTOCOL: 'http:https:ssh' }, secret: creds.secret };
  }
  const env: Record<string, string> = {
    GIT_HAIVE_USER: creds.username,
    GIT_HAIVE_PASS: creds.secret,
    GIT_HAIVE_HOST: target?.host ?? '',
    GIT_HAIVE_PROTOCOL: target?.protocol ?? '',
    // A repository's remote.origin.vcs can name an executable that would inherit this env.
    GIT_ALLOW_PROTOCOL: 'http:https:ssh',
  };
  const argv = [
    '-c',
    'credential.helper=',
    '-c',
    `credential.helper=!f() { test "$1" = get || return 0; protocol=; host=; while IFS= read -r line && test -n "$line"; do case "$line" in protocol=*) protocol=\${line#protocol=} ;; host=*) host=\${line#host=} ;; esac; done; host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]'); if test -n "$GIT_HAIVE_HOST" && test "$host" = "$GIT_HAIVE_HOST" && test "$protocol" = "$GIT_HAIVE_PROTOCOL"; then printf 'username=%s\\npassword=%s\\n' "$GIT_HAIVE_USER" "$GIT_HAIVE_PASS"; fi; }; f`,
  ];
  return { argv, env, secret: creds.secret };
}

/** The stored repo binding wins. For local_path repos without one, an explicit push approval
 *  binds to the URL Haive persisted on the form the user saw, never a fresh config read. */
export async function taskRemoteUrl(ctx: {
  db: Database;
  taskId: string;
  userId: string;
}): Promise<string | null> {
  const task = await ctx.db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, ctx.taskId), eq(schema.tasks.userId, ctx.userId)),
    columns: { repositoryId: true },
  });
  if (!task?.repositoryId) return null;
  const repo = await ctx.db.query.repositories.findFirst({
    where: and(
      eq(schema.repositories.id, task.repositoryId),
      eq(schema.repositories.userId, ctx.userId),
    ),
    columns: { remoteUrl: true },
  });
  if (repo?.remoteUrl) return gitRemoteIdentity(repo.remoteUrl);
  const steps = await ctx.db.query.taskSteps.findMany({
    where: and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      inArray(schema.taskSteps.stepId, [
        '11a-gate-4-push',
        '12-worktree-cleanup',
        '12-post-onboarding',
      ]),
    ),
    orderBy: [desc(schema.taskSteps.createdAt)],
    columns: { stepId: true, formValues: true, detectOutput: true },
  });
  for (const step of steps) {
    const values = step.formValues;
    const approved =
      step.stepId === '11a-gate-4-push'
        ? values?.push === true
        : step.stepId === '12-post-onboarding'
          ? values?.pushToOrigin === true
          : values?.pushBase === true || values?.action === 'create_pr';
    const detected = step.detectOutput as Partial<OriginSnapshot> | null;
    if (!approved || typeof detected?.originUrl !== 'string') continue;
    const binding = detected.originBinding
      ? await readGitBinding(detected.originBinding)
      : detected.originUrl;
    if (isAllowedGitTransportUrl(binding)) return gitRemoteIdentity(binding);
  }
  return null;
}

class GitUpstreamError extends Error {
  constructor(readonly code: number) {
    super('Git could not set the upstream');
  }
}

// A tracking ref from the pre-push sync may have no fetch mapping, or
// origin/main may even track a different source branch. Only ask Git to
// infer the upstream when this mapping identifies the branch we pushed.
async function setPinnedUpstream(cwd: string, branch: string): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const tracking = `refs/remotes/origin/${branch}`;
  const failed = (
    code: number,
    message = 'Git could not set the upstream. Check the local branch and repository configuration.',
  ) => {
    logger.warn(safeErrorDetails(new GitUpstreamError(code)), 'upstream setup failed after push');
    return message;
  };
  const fetch = await gitRun(cwd, ['config', '--null', '--get-all', 'remote.origin.fetch']);
  if (fetch.code !== 0 && fetch.code !== 1) return failed(fetch.code);
  const specs = fetch.stdout.split('\0').filter(Boolean);
  // The wildcard in a fetch destination must expand to the same part of
  // the ref as the wildcard in its source. A negative source vetoes the pair.
  // Git allows at most one wildcard in a refspec side; a pattern with more maps nothing.
  const matchSource = (pattern: string) => {
    const parts = pattern.split('*');
    if (parts.length > 2) return null;
    const [prefix = '', suffix] = parts;
    if (suffix === undefined) return pattern === ref ? '' : null;
    if (
      ref.length < prefix.length + suffix.length ||
      !ref.startsWith(prefix) ||
      !ref.endsWith(suffix)
    )
      return null;
    return ref.slice(prefix.length, ref.length - suffix.length);
  };
  const excluded = specs.some(
    (spec) => spec.startsWith('^') && matchSource(spec.slice(1)) !== null,
  );
  const mapped = specs.some((spec) => {
    const [source, destination] = spec.replace(/^\+/, '').split(':');
    if (!source || !destination) return false;
    const match = matchSource(source);
    const parts = destination.split('*');
    if (match === null || parts.length > 2) return false;
    return parts.join(match) === tracking;
  });
  if (mapped && !excluded) {
    const result = await gitRun(cwd, ['branch', `--set-upstream-to=${tracking}`, '--', branch]);
    return result.code === 0 ? undefined : failed(result.code);
  }

  // A branch deleted during the push must not leave orphan configuration.
  const local = await gitRun(cwd, ['show-ref', '--verify', '--quiet', ref]);
  if (local.code !== 0) return failed(local.code);
  // Match push -u without changing which branches a future fetch will update.
  for (const [key, value] of [
    ['remote', 'origin'],
    ['merge', ref],
  ] as const) {
    const write = await gitRun(cwd, [
      'config',
      '--local',
      '--replace-all',
      `branch.${branch}.${key}`,
      value,
    ]);
    if (write.code !== 0)
      return failed(
        write.code,
        key === 'merge'
          ? 'Git saved the upstream remote as origin but could not save the merge ref. Check the branch tracking settings.'
          : 'No tracking was set because the fetch mapping excludes this branch and Git could not save the upstream settings.',
      );
  }
}

/** Push `branch` to origin, optionally with a stored credential and upstream.
 *  Throws with a scrubbed message on non-zero exit. An empty/undefined
 *  credentialId means no helper (SSH / public / manual). With `sha` it pushes that commit to the
 *  branch, whatever the local ref has moved to since. A failed upstream setup after a successful
 *  push is reported as `upstreamError`, not thrown. */
export async function pushBranch(args: {
  approvedOrigin?: string | null;
  cwd: string;
  branch: string;
  sha?: string;
  setUpstream: boolean;
  credentialId?: string;
  remoteUrl?: string | null;
  db: Database;
  userId: string;
}): Promise<{ pushed: true; remote: 'origin'; branch: string; upstreamError?: string }> {
  const { cwd, branch, sha, setUpstream, credentialId, db, userId } = args;
  if (args.approvedOrigin === null) throw new Error(PUSH_MISMATCH);
  const pushArgs: string[] = [];
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  let secret: string | null = null;

  if (credentialId) {
    const helper = await buildCredentialHelper(db, credentialId, userId, args.remoteUrl);
    secret = helper.secret;
    Object.assign(env, helper.env);
    pushArgs.push(...helper.argv);
  }

  pushArgs.push('push');
  if (setUpstream && !sha) pushArgs.push('-u');
  // A short source matches both the branch and a tag with the same name.
  const ref = `refs/heads/${branch}`;
  // A branch source without a destination lets Git apply the checkout's push mapping.
  const source = branch === 'HEAD' ? branch : ref;
  pushArgs.push('origin', sha ? `${sha}:${ref}` : source);

  const res = await originGitRun(cwd, pushArgs, { db, userId }, env, {
    approvedOrigin: args.approvedOrigin,
  });
  if (res.code !== 0) {
    throw new ToolOutputError(`git push failed: ${scrubSecret(res.stderr || res.stdout, secret)}`);
  }
  // `-u` sets nothing for a commit that is not a branch name.
  if (setUpstream && sha) {
    const upstreamError = await setPinnedUpstream(cwd, branch);
    if (upstreamError) return { pushed: true, remote: 'origin', branch, upstreamError };
  }
  return { pushed: true, remote: 'origin', branch };
}
