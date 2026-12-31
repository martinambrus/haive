import { ToolOutputError } from '../../tool-output-error.js';
// Content hash over the AUTHORED `.ddev/` input set — everything under `.ddev/`
// that git does not ignore. Shared by 01c-ddev-env (baseline) and 07c-ddev-reconcile
// (target) to decide whether the post-implementation DDEV inputs drifted from the
// booted env. Lives in its own module (not `_ddev-config.ts`, which is intentionally
// dependency-free) because it shells out to git + reads files.
import { createHash } from 'node:crypto';
import { readFileNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../../repo/worktree-paths.js';
import { gitRun } from '../../repo/git-push.js';
import { gitGaveNoAnswer } from '../../repo/git-exec.js';

export interface DdevInputEntry {
  /** workspace-relative path, e.g. `.ddev/php/extra.ini`. */
  rel: string;
  content: Buffer;
}

/** Pure hash over the authored `.ddev/` input set. The path is folded into the
 *  digest (a rename with identical content still changes the hash) and entries are
 *  sorted, so git's listing order is irrelevant. Split out from the IO below so it
 *  is unit-testable without git/fs (mirrors how `classifyDrift` is pure + tested). */
export function hashDdevEntries(entries: DdevInputEntry[]): string {
  const sorted = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = createHash('sha256');
  for (const { rel, content } of sorted) {
    h.update(rel);
    h.update('\0');
    h.update(content);
    h.update('\0');
  }
  return h.digest('hex');
}

/** Hash the authored DDEV input files: everything under `.ddev/` that git does NOT
 *  ignore (`ls-files --cached --others --exclude-standard`). DDEV writes generated
 *  files into `.ddev/` at start (`.ddev-docker-compose-*.yaml`, `db_snapshots/`,
 *  `.global_commands/`, `traefik/`), all listed in DDEV's own `.ddev/.gitignore`, so
 *  they are excluded — the hash is stable across DDEV restarts and changes ONLY when
 *  an authored input is edited: `config.yaml`, `config.*.yaml`, `docker-compose.*.yaml`,
 *  `web-build/Dockerfile`, `php/*.ini`, `nginx_full/*`, `apache/*`, `mysql/*.cnf`, ….
 *  Returns null when `workspace` is not a git repo (git exits non-zero) so callers can
 *  fall back to a `config.yaml`-only hash and stay comparable on both sides of the diff.
 *  Throws when git gave no answer (no exit status, or the time bound), so a caller cannot take
 *  that for "not a repo". */
export async function hashDdevInputs(workspace: string): Promise<string | null> {
  const ls = await gitRun(workspace, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    '.ddev',
  ]);
  if (gitGaveNoAnswer(ls)) {
    throw new ToolOutputError(
      `git ls-files .ddev gave no answer in ${workspace}: ${(ls.stderr || ls.stdout).trim()}`,
    );
  }
  if (ls.code !== 0) return null;

  // The workspace is a WORKTREE, which sits under `.haive/` and so can never be the anchor;
  // `workspaceAnchor` splits it at the repository root and falls back to the path itself in root
  // mode. The rels come from git's own listing, and every component of them is walked.
  const { anchor, prefix } = workspaceAnchor(workspace);
  const rels = ls.stdout.split('\0').filter(Boolean);
  const entries: DdevInputEntry[] = [];
  for (const rel of rels) {
    // Listed-but-unreadable (a delete racing the listing) — skip; its absence still
    // changes the hash versus the baseline that included it. A refused path reads the same way,
    // and the lenient read folds both into null.
    //
    // BYTES, not text: `hashDdevEntries` feeds `content` straight into the digest, so decoding
    // here would change the hash of every binary input under `.ddev/`.
    const read = await readFileNoFollow(anchor, `${prefix}${rel}`);
    if (read === null) continue;
    entries.push({ rel, content: read.data });
  }
  return hashDdevEntries(entries);
}
