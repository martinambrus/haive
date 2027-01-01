/**
 * Host-side git runs as root over trees a repository, a person or a sandboxed agent can write, and
 * git executes what its own configuration names — hooks, a filesystem monitor, a diff helper, a
 * transport command. These overrides stop that. The original overrides below were MEASURED on git
 * 2.54.0 against a repository whose own config named a command for each key:
 *
 * - `core.hooksPath=/dev/null` — no hook of any kind is found, and a hook that exits non-zero no
 *   longer fails the commit. A nonexistent path and an empty directory behave identically, so
 *   nothing has to exist on disk.
 * - `core.fsmonitor=false` — the repository's monitor command is not run by status, diff or add.
 * - `credential.helper=` FIRST — an empty value resets the list, and a caller's own helper still
 *   appends after it, which is why these are PREPENDED and a caller's argv is passed verbatim.
 * - `core.sshCommand=ssh` — overrides a repository's while leaving ssh working. An EMPTY value
 *   breaks ssh outright (`error: cannot run : No such file or directory`).
 * - `commit.gpgsign=false` / `tag.gpgsign=false` — a repository asking to sign invokes
 *   `gpg.program`.
 * - `core.pager=cat` — a pager is a command too.
 *
 * The later overrides (askPass, ext and git protocols, alternate refs, signature switches, auto
 * maintenance, editors, submodule recursion) were MEASURED the same way;
 * docs/architecture/sandbox-masking.md has each one.
 *
 * Host git hardening for nested repositories: `diff.ignoreSubmodules=dirty`, `diff.submodule=short`
 * and `status.submoduleSummary=false` keep git's description of a nested repository the same
 * whatever the repository's own config says, so Haive's status and diff reads see one format.
 *
 * Three keys do NOT yield to `-c`, which is what the per-subcommand flags are for:
 *
 * - `remote.<name>.uploadpack` and `remote.<name>.receivepack` — MEASURED, the repository's command
 *   still ran with `-c` naming the default binary, and only `--upload-pack` / `--receive-pack`
 *   replaced it.
 * - `diff.external` — an EMPTY `-c diff.external=` does not disable it, it makes git run the empty
 *   string: `error: cannot run : No such file or directory` / `fatal: external diff died`, exit 128
 *   on every patch diff. `--no-ext-diff` is the lever, and a `diff.<driver>.textconv` has no config
 *   lever either, so both ride the diff subcommands.
 *
 * Host git hardening: merge driver selection
 * (MEASURED on git 2.43.0 (host) and 2.56.1 (worker image)). For paths without a
 * merge attribute, `merge.default` can select a command from the repository config alone. Even
 * `text` and the empty name can have a driver. A literal LF is valid in a value but forbidden in
 * a config subsection name, so git finds no such driver and falls back to its built-in text merge.
 * The LF breaks every host git argv and its `execFile` error text after `merge.default=`, so
 * logs and test shims that record one line per call must join the lines.
 * `core.attributesFile=/dev/null` stops a repository pointing git at a file that selects a driver
 * even with that default in place. Neither host image configures a global attributes file.
 *
 * - `attr.tree=` — ignores a tree named by the repository config while preserving working-tree
 *   attributes and an explicit `GIT_ATTR_SOURCE`.
 * - `gpg.format=openpgp` — keeps a repository from selecting its SSH or X.509 signing program.
 * - `gpg.program=false` — fails signing if `branch.<name>.mergeOptions=-S` requests it despite
 *   `commit.gpgsign=false`. Haive never signs.
 * - `gpg.x509.program=false` / `gpg.ssh.program=false` — verification picks its program from the
 *   signature's armour, not from `gpg.format`, so `branch.<name>.mergeOptions=--verify-signatures`
 *   (which beats `merge.verifySignatures=false`) still ran a repository's X.509 or SSH program.
 *   MEASURED on git 2.43.0 and 2.56.1: both ran without these, neither ran with them, and the
 *   merge is refused either way. It exits 128, except that `false` reads no payload, so git can
 *   die of SIGPIPE writing it during an SSH check (MEASURED on git 2.43.0: 2 of 600). Haive never
 *   verifies signatures.
 *
 * A `filter` or `merge` driver selected by `.gitattributes` or `.git/info/attributes` has no
 * blanket override. Driver names are open-ended, so the config defining them still needs the
 * import checks and the read-only git-data mounts.
 */
export const GIT_CONFIG_SAFETY_ARGS: readonly string[] = [
  '-c',
  'credential.helper=',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.sshCommand=ssh',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'tag.gpgsign=false',
  '-c',
  'core.pager=cat',
  '-c',
  'core.askPass=',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'protocol.git.allow=never',
  '-c',
  'core.alternateRefsCommand=',
  '-c',
  'log.showSignature=false',
  '-c',
  'merge.verifySignatures=false',
  '-c',
  'merge.default=\n',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'attr.tree=',
  '-c',
  'gpg.format=openpgp',
  '-c',
  'gpg.program=false',
  '-c',
  'gpg.x509.program=false',
  '-c',
  'gpg.ssh.program=false',
  '-c',
  'push.gpgSign=false',
  '-c',
  'tag.forceSignAnnotated=false',
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.editor=:',
  '-c',
  'sequence.editor=:',
  '-c',
  'submodule.recurse=false',
  '-c',
  'diff.ignoreSubmodules=dirty',
  '-c',
  'diff.submodule=short',
  '-c',
  'status.submoduleSummary=false',
];

/** git's own options, which sit before the subcommand. A value rides the next token for these. */
const GLOBAL_OPTS_TAKING_VALUE: ReadonlySet<string> = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
]);

/** Where the subcommand sits in an argv that may open with git's own options. */
export function gitSubcommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) return i;
    if (!arg.includes('=') && GLOBAL_OPTS_TAKING_VALUE.has(arg)) i++;
  }
  return -1;
}

/** The subcommands whose transport command a repository's config can name. */
const PACK_COMMAND_FLAG: Readonly<Record<string, string>> = {
  fetch: '--upload-pack=git-upload-pack',
  pull: '--upload-pack=git-upload-pack',
  'ls-remote': '--upload-pack=git-upload-pack',
  push: '--receive-pack=git-receive-pack',
};

/** The subcommands that read a diff, where an external helper or a textconv driver runs. `status`
 *  rejects the flags outright (exit 129), so this list is named rather than inferred. */
const DIFF_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'diff',
  'log',
  'show',
  'diff-index',
  'diff-tree',
]);

/** The subcommands that compare a work tree and so would look inside a nested repository. */
const WORKTREE_COMPARE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'diff',
  'status',
  'diff-files',
  'diff-index',
]);

/** Keep these comparisons to a nested repository's commit id. The flag, unlike the config key,
 *  also wins over `.gitmodules`. A caller's own bare or `=all` setting already does so, and an
 *  index-only diff never reads a work tree. */
function withoutNestedWorktrees(
  name: string,
  rest: readonly string[],
): { flags: string[]; rest: string[] } {
  const stop = rest.indexOf('--');
  const options = stop === -1 ? rest : rest.slice(0, stop);
  const keep = { flags: [], rest: [...rest] };
  if (options.some((a) => a === '--ignore-submodules' || a === '--ignore-submodules=all')) {
    return keep;
  }
  const cached = options.includes('--cached');
  if (name === 'diff' && (cached || options.includes('--staged'))) return keep;
  if (name === 'diff-index' && cached) return keep;
  const dropped = new Set(['--ignore-submodules=none', '--ignore-submodules=untracked']);
  return {
    flags: ['--ignore-submodules=dirty'],
    rest: rest.filter((a, i) => (stop !== -1 && i >= stop) || !dropped.has(a)),
  };
}

/**
 * The argv Haive actually runs: the safety config first, then the caller's own argv, with the
 * per-subcommand flags `-c` cannot express inserted right after the subcommand. Only a caller's
 * `--ignore-submodules=none|untracked` is taken out.
 *
 * A flag already present is left alone, so a caller that names its own `--upload-pack` keeps it.
 * Every verb refuses the file transport (a local path, a `file://` URL, a bundle file), because
 * git starts a transport under commands that are not transport verbs. Three callers opt in through
 * the second argument: host-folder refresh, fixed held-bundle fetch and scan fetch.
 */
export function hardenGitArgs(
  args: readonly string[],
  options: { allowFileTransport?: boolean } = {},
): string[] {
  const at = gitSubcommandIndex(args);
  const transportSafety = options.allowFileTransport ? [] : ['-c', 'protocol.file.allow=never'];
  const prefix = [...GIT_CONFIG_SAFETY_ARGS, ...transportSafety];
  if (at === -1) return [...prefix, ...args];
  const name = args[at]!;
  let rest = args.slice(at + 1);
  const extra: string[] = [];
  const pack = PACK_COMMAND_FLAG[name];
  if (pack && !args.some((a) => a.startsWith(pack.split('=')[0]!))) extra.push(pack);
  if (DIFF_SUBCOMMANDS.has(name)) {
    if (!args.includes('--no-ext-diff')) extra.push('--no-ext-diff');
    if (!args.includes('--no-textconv')) extra.push('--no-textconv');
  }
  if (WORKTREE_COMPARE_SUBCOMMANDS.has(name)) {
    const compared = withoutNestedWorktrees(name, rest);
    extra.push(...compared.flags);
    rest = compared.rest;
  }
  // Without -q, checkout and switch end by listing local changes, which looks inside them too.
  if (name === 'checkout' || name === 'switch') extra.push('-q');
  return [...prefix, ...args.slice(0, at + 1), ...extra, ...rest];
}

// A control character, a space or one of ~^:?*[\ — the characters git's ref-name rules refuse.
const REF_NAME_FORBIDDEN = /[\u0000- \u007f~^:?*[\\]/;

/** Whether git accepts `name` as a branch name (`git check-ref-format --branch`), the bar a name a
 *  person typed must clear before any git argv carries it. One starting with `-` would be read as
 *  an option, and some options name a command to run. `@` alone is refused too: git reads it as
 *  HEAD rather than as a branch. */
export function isBranchName(name: string): boolean {
  if (name === '' || name === '@' || name === 'HEAD' || name.startsWith('-')) return false;
  if (REF_NAME_FORBIDDEN.test(name) || name.includes('..') || name.includes('@{')) return false;
  if (name.endsWith('.')) return false;
  return name
    .split('/')
    .every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** The entries of a git dir that exist while a merge, rebase, cherry-pick or revert is open, in the
 *  order they are read. Each is located with `git rev-parse --git-path <entry>` and looked up
 *  directly: `rev-parse --verify` would also resolve a branch or tag of the same name. A live rebase
 *  always has `rebase-merge` or `rebase-apply`, one stopped at an `exec` included, so REBASE_HEAD is
 *  not read: git leaves it behind after a finished rebase. `sequencer` covers a multi-commit cherry-pick
 *  or revert between its commits, where no *_HEAD entry exists. The worker's check and the api's Haive
 *  data status both read this list, so they cannot disagree about what counts as open. */
export const GIT_OPERATION_STATE_ENTRIES: readonly string[] = [
  'MERGE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'sequencer',
];
