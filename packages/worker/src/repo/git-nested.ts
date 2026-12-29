import path from 'node:path';
import {
  decodeUtf8Strict,
  lstatNoFollow,
  readFileNoFollow,
  readdirNoFollow,
} from '@haive/shared/fs-safe';
import { gitSubcommandIndex } from '@haive/shared/git-args';
import type { gitRun, GitRunResult } from './git-exec.js';
import { nestedCheckoutDirty, type NestedCheckoutOptions } from './nested-repository.js';
import { workspaceAnchor } from './worktree-paths.js';

/**
 * Host git hardening for nested repositories. `git-args.ts` carries the part a flag or a `-c` can
 * express; this is the part that needs to know the tree.
 *
 * Paths are held as latin1 strings, one character per byte, and handed to git on stdin, so a name
 * that is not UTF-8 reaches it unchanged.
 */

/** A query of the planner's own: the caller's cwd, env, global options and signal, latin1 output. */
export type NestedQuery = (
  args: string[],
  env?: Record<string, string>,
  input?: Buffer,
) => Promise<GitRunResult>;

export interface NestedRequest {
  cwd: string;
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
  input: Buffer | undefined;
  allowFileTransport: boolean;
  /** How the caller's output is decoded. */
  encoding: BufferEncoding | undefined;
  query: NestedQuery;
  /** A run of its own in a directory of its own, never planned. */
  run: typeof gitRun;
}

export interface NestedPlan {
  args: string[];
  /** Added to the caller's env. */
  env: Record<string, string>;
  input: Buffer | undefined;
  /** What is owed after a successful run; a result it returns replaces the run's. */
  after?: (result: GitRunResult) => Promise<GitRunResult | null>;
}

/** A planning query git never answered, so the command itself must not run. */
export class NestedQueryFailed extends Error {
  constructor(readonly result: GitRunResult) {
    super(result.stderr);
    this.name = 'NestedQueryFailed';
  }
}

interface IndexEntry {
  tag: string;
  mode: string;
  sha: string;
  stage: string;
  path: string;
}

interface Submodule {
  name: string;
  path: string | undefined;
  /** The effective setting: the repository's own, else `.gitmodules`. */
  ignore: string | undefined;
  /** What `.gitmodules` says, which alone decides what `add` skips. */
  listedIgnore: string | undefined;
}

interface Context extends NestedRequest {
  globals: string[];
  name: string;
  rest: string[];
  literal: boolean;
}

const IGNORE_ENV = 'HAIVE_NESTED_IGNORE';

/** Fixed meanings for the remote helper names no git binary answers. */
const NO_HELPER_ALIASES = ['-c', 'alias.remote-ssh=!false', '-c', 'alias.remote-file=!false'];

/** The settings a caller's `-c` overrides in a nested checkout's own comparison too. */
const COMPARE_KEY = /^core\.(filemode|symlinks|ignorecase|autocrlf|eol|trustctime|checkstat)(=|$)/i;

/** git's regex skips a name holding bytes the locale cannot read; in this one it reads them all. */
const BYTES_LOCALE = { LC_ALL: 'C' };

/** Subcommands that look inside a nested repository on the say-so of its `ignore` setting. */
const PER_NAME_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'commit',
  'merge',
  'merge-tree',
  'pull',
  'cherry-pick',
  'revert',
  'rebase',
  'stash',
  'am',
]);

/** Subcommands that can fetch a missing object inside a nested repository. */
const FETCHING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'merge',
  'merge-tree',
  'pull',
  'cherry-pick',
  'revert',
  'rebase',
  'stash',
  'am',
]);

const PLANNED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'add',
  'rm',
  'diff',
  'diff-index',
  'diff-files',
  'status',
  ...PER_NAME_SUBCOMMANDS,
]);

const toLatin1 = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');
const fromLatin1 = (text: string): string => Buffer.from(text, 'latin1').toString('utf8');

const splitZ = (text: string): string[] => text.split('\0').filter((part) => part !== '');

const envValue = (request: NestedRequest, key: string): string | undefined =>
  request.env?.[key] ?? process.env[key];

const isTrue = (value: string | undefined): boolean => /^(1|true|yes|on)$/i.test(value ?? '');

async function ask(
  ctx: Context,
  args: string[],
  env?: Record<string, string>,
  globals: string[] = ctx.globals,
): Promise<GitRunResult> {
  const result = await ctx.query([...globals, ...args], env);
  // 124 and -1 are git-exec's "no answer" codes: nothing may be concluded from them.
  if (result.code === 124 || result.code === -1) throw new NestedQueryFailed(result);
  return result;
}

/** The index entries, or null when git cannot list them (the command then fails by itself). */
async function indexEntries(ctx: Context): Promise<IndexEntry[] | null> {
  const listed = await ask(
    ctx,
    ['ls-files', '-v', '-s', '-z', '--full-name', '--', ':/'],
    { GIT_LITERAL_PATHSPECS: '0' },
    magicGlobals(ctx.globals),
  );
  if (listed.code !== 0) return null;
  const entries: IndexEntry[] = [];
  for (const record of splitZ(listed.stdout)) {
    const match = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    const [, tag, mode, sha, stage, file] = match;
    entries.push({ tag: tag!, mode: mode!, sha: sha!, stage: stage!, path: file! });
  }
  return entries;
}

/** An fs-safe read of `rel` under the work tree at `top`, anchored above a task worktree. */
function lstatInTop(top: string, rel: string) {
  const { anchor, prefix } = workspaceAnchor(top);
  return lstatNoFollow(anchor, `${prefix}${rel}`);
}

/** Whether a directory above `link` is a symlink: git enters nothing there, and refuses a pathspec
 *  that names it. */
async function beyondLink(top: string, link: string): Promise<boolean> {
  const parts = decodeUtf8Strict(Buffer.from(link, 'latin1'))?.split('/') ?? [];
  for (let i = 1; i < parts.length; i++) {
    const found = await lstatInTop(top, parts.slice(0, i).join('/'));
    if (found?.kind === 'symlink') return true;
    if (found?.kind !== 'directory') return false;
  }
  return false;
}

/** The gitlinks git can reach, so the ones a pathspec may name. */
async function reachable(top: string, links: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const link of links) if (!(await beyondLink(top, link))) found.push(link);
  return found;
}

const gitlinksOf = (entries: IndexEntry[]): IndexEntry[] =>
  entries.filter((entry) => entry.mode === '160000');

const uniquePaths = (entries: IndexEntry[]): string[] => [
  ...new Set(entries.map((entry) => entry.path)),
];

async function toplevel(ctx: Context): Promise<string | null> {
  const res = await ask(ctx, ['rev-parse', '--show-toplevel']);
  return res.code === 0 ? fromLatin1(res.stdout.replace(/\n$/, '')) : null;
}

/** The top level for a step the command cannot go without. */
async function requiredToplevel(ctx: Context): Promise<string> {
  const res = await ask(ctx, ['rev-parse', '--show-toplevel']);
  if (res.code !== 0) throw new NestedQueryFailed(res);
  return fromLatin1(res.stdout.replace(/\n$/, ''));
}

function configRecords(stdout: string): [string, string][] {
  return splitZ(stdout).map((record) => {
    const eol = record.indexOf('\n');
    return eol === -1 ? [record, 'true'] : [record.slice(0, eol), record.slice(eol + 1)];
  });
}

/** Every submodule git would configure: names and paths from `.gitmodules` (working file, else the
 *  index, else HEAD), with the repository's own `ignore` setting over the file's. */
async function submodules(ctx: Context, top: string): Promise<Submodule[]> {
  const byName = new Map<string, Submodule>();
  const take = (stdout: string, listed: boolean) => {
    for (const [key, value] of configRecords(stdout)) {
      const dot = key.lastIndexOf('.');
      const name = key.slice('submodule.'.length, dot);
      const field = key.slice(dot + 1);
      const found = byName.get(name) ?? {
        name,
        path: undefined,
        ignore: undefined,
        listedIgnore: undefined,
      };
      if (field === 'path') found.path = value;
      if (field === 'ignore') found.ignore = value;
      if (field === 'ignore' && listed) found.listedIgnore = value;
      byName.set(name, found);
    }
  };
  const pattern = '^submodule\\..*\\.(path|ignore)$';
  const working = await lstatInTop(top, '.gitmodules');
  // git reads whatever stands at the path, a link's target included, so this reads it too.
  const sources = working
    ? [['--file', `${top}/.gitmodules`]]
    : [
        ['--blob', ':.gitmodules'],
        ['--blob', 'HEAD:.gitmodules'],
      ];
  for (const source of sources) {
    const res = await ask(ctx, ['config', ...source, '-z', '--get-regexp', pattern], BYTES_LOCALE);
    if (res.code !== 0) continue;
    take(res.stdout, true);
    break;
  }
  const own = await ask(
    ctx,
    ['config', '-z', '--get-regexp', '^submodule\\..*\\.ignore$'],
    BYTES_LOCALE,
  );
  if (own.code === 0) take(own.stdout, false);
  return [...byName.values()];
}

/** Each gitlink path's setting. */
const ignoreByPath = (
  configured: Submodule[],
  setting: 'ignore' | 'listedIgnore',
): Map<string, string> =>
  new Map(configured.flatMap((s) => (s.path && s[setting] ? [[s.path, s[setting]!]] : [])));

/** The repository's `diff.ignoreSubmodules`, which holds where a name has no setting. */
async function localIgnore(ctx: Context): Promise<string | undefined> {
  const res = await ask(ctx, ['config', '--local', '--get', 'diff.ignoreSubmodules']);
  return res.code === 0 ? res.stdout.replace(/\n$/, '') : undefined;
}

async function partialClone(ctx: Context): Promise<boolean> {
  const res = await ask(ctx, [
    'config',
    '-z',
    '--get-regexp',
    '^(extensions\\.partialclone|remote\\..*\\.promisor)$',
  ]);
  if (res.code !== 0) return false;
  return configRecords(res.stdout).some(
    ([key, value]) => key === 'extensions.partialclone' || !/^(false|no|off|0)$/i.test(value),
  );
}

// --- pathspecs ------------------------------------------------------------------------------

interface ParsedPaths {
  /** Options the caller passed, pathspec-file options aside. */
  options: string[];
  /** Operands and everything after `--`, or the pathspec file's list. */
  specs: string[];
  fromFile: string | undefined;
  nul: boolean;
  operands: number;
}

/** Options of `add` and `rm` whose value is the next token. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set(['--chmod', '--pathspec-from-file']);

function parsePaths(rest: string[]): ParsedPaths {
  const out: ParsedPaths = {
    options: [],
    specs: [],
    fromFile: undefined,
    nul: false,
    operands: 0,
  };
  let literalTail = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!literalTail && (arg === '--' || arg === '--end-of-options')) literalTail = true;
    else if (!literalTail && arg.startsWith('--pathspec-from-file=')) {
      out.fromFile = arg.slice(arg.indexOf('=') + 1);
    } else if (!literalTail && arg === '--pathspec-file-nul') out.nul = true;
    else if (!literalTail && arg.length > 1 && arg.startsWith('-')) {
      if (VALUE_OPTIONS.has(arg)) {
        const value = rest[++i] ?? '';
        if (arg === '--pathspec-from-file') out.fromFile = value;
        else out.options.push(arg, value);
      } else out.options.push(arg);
    } else {
      out.specs.push(toLatin1(arg));
      out.operands++;
    }
  }
  return out;
}

const hasFlag = (options: string[], short: string, ...long: string[]): boolean =>
  options.some((o) =>
    o.startsWith('--') ? long.includes(o) : short !== '' && o.startsWith('-') && o.includes(short),
  );

const C_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};

/** A line of a pathspec file as git reads it: C-quoted when it starts with a quote. */
function unquote(line: string): string {
  if (!(line.length > 1 && line.startsWith('"') && line.endsWith('"'))) return line;
  return line
    .slice(1, -1)
    .replace(/\\([0-7]{3}|[\s\S])/g, (_, seq: string) =>
      seq.length === 3 ? String.fromCharCode(parseInt(seq, 8)) : (C_ESCAPES[seq] ?? seq),
    );
}

/** The specs of a `--pathspec-from-file`, or null when there is none to read. A file inside the
 *  repository is reached from the repository's root, so a link in any part of its path is refused. */
async function specsFromFile(ctx: Context, parsed: ParsedPaths): Promise<string[] | null> {
  let data = ctx.input;
  if (parsed.fromFile !== '-') {
    const top = await requiredToplevel(ctx);
    const prefix = await ask(ctx, ['rev-parse', '--show-prefix']);
    const from = fromLatin1(prefix.stdout.replace(/\n$/, ''));
    const file = path.resolve(top, from, parsed.fromFile!);
    const { anchor } = workspaceAnchor(top);
    const rel = path.relative(anchor, file);
    // Outside the repository the file is the caller's own, and so is the directory holding it.
    const read =
      rel === '..' || rel.startsWith('../')
        ? await readFileNoFollow(path.dirname(file), path.basename(file), { strict: true })
        : await readFileNoFollow(anchor, rel, { strict: true });
    data = read?.data;
  }
  if (!data) return null;
  const parts = data.toString('latin1').split(parsed.nul ? '\0' : '\n');
  if (parts.at(-1) === '') parts.pop();
  return parsed.nul ? parts : parts.map((line) => unquote(line.replace(/\r$/, '')));
}

/** Which of `paths` the caller's pathspecs cover. */
async function coveredPaths(ctx: Context, specs: string[], paths: string[]): Promise<string[]> {
  if (ctx.literal) {
    const prefix = await ask(ctx, ['rev-parse', '--show-prefix']);
    const top = await toplevel(ctx);
    const wanted = specs.map((spec) => {
      const full = spec.startsWith('/')
        ? path.posix.relative(toLatin1(top ?? '/'), spec)
        : path.posix.normalize(`${prefix.stdout.replace(/\n$/, '')}${spec}`);
      const trimmed = full.replace(/\/+$/, '');
      return trimmed === '.' ? '' : trimmed;
    });
    return paths.filter((file) =>
      wanted.some((spec) => spec === '' || file === spec || file.startsWith(`${spec}/`)),
    );
  }
  // Excluding specs apply to every chunk, or a chunk would list what the whole set leaves out.
  const excluding = specs.filter((spec) => /^:(\([^)]*\bexclude\b|[!^])/.test(spec));
  const including = specs.filter((spec) => !excluding.includes(spec));
  const listed = new Set<string>();
  let at = 0;
  do {
    const chunk: string[] = [];
    for (let size = 0; at < including.length && size < 64 * 1024; at++) {
      chunk.push(including[at]!);
      size += including[at]!.length;
    }
    const res = await ask(ctx, [
      'ls-files',
      '-z',
      '--full-name',
      '--',
      ...[...chunk, ...excluding].map(fromLatin1),
    ]);
    if (res.code !== 0) throw new NestedQueryFailed(res);
    for (const file of splitZ(res.stdout)) listed.add(file);
  } while (at < including.length);
  return paths.filter((file) => listed.has(file));
}

/** The caller's global options without literal mode, which would read our magic as file names. */
const magicGlobals = (globals: string[]): string[] =>
  globals.filter((g) => g !== '--literal-pathspecs');

const excludeSpec = (link: string): string => `:(top,exclude,literal)${link}`;

// --- per subcommand -------------------------------------------------------------------------

const unchanged = (ctx: Context): NestedPlan => ({ args: ctx.args, env: {}, input: ctx.input });

/** Whether `add` leaves a removed path in the index: the last of `-A`, `--no-all` and
 *  `--ignore-removal` decides, and `-u` stages removals whatever they say. */
function keepsRemoved(options: string[]): boolean {
  const off = ['--no-all', '--ignore-removal'];
  const last = options
    .filter((o) => off.includes(o) || hasFlag([o], 'A', '--all', '--no-ignore-removal'))
    .at(-1);
  return (
    last !== undefined && off.includes(last) && !hasFlag(options, 'u', '--update', '--renormalize')
  );
}

/** `add` enters every populated gitlink whatever it is configured to ignore, so it runs with all of
 *  them excluded, and `update-index`, which enters none, then records the ones the caller covered. */
async function planAdd(ctx: Context): Promise<NestedPlan> {
  const parsed = parsePaths(ctx.rest);
  const { options } = parsed;
  if (hasFlag(options, 'i', '--interactive') || hasFlag(options, 'p', '--patch', '--edit')) {
    return unchanged(ctx);
  }
  if (hasFlag(options, 'e')) return unchanged(ctx);
  // Each of these is an argument error git reports before it reads the tree.
  if (parsed.fromFile !== undefined ? parsed.operands > 0 : parsed.nul) return unchanged(ctx);
  const entries = await indexEntries(ctx);
  if (!entries) return unchanged(ctx);
  const gitlinks = gitlinksOf(entries);
  if (gitlinks.length === 0) return unchanged(ctx);

  let specs = parsed.specs;
  if (parsed.fromFile !== undefined) {
    const read = await specsFromFile(ctx, parsed);
    if (!read || read.length === 0) return unchanged(ctx);
    specs = read;
  }
  // git refuses an empty pathspec; prefixed for literal mode it would match everything.
  if (specs.includes('')) return unchanged(ctx);
  const whole =
    hasFlag(options, 'A', '--all') || hasFlag(options, 'u', '--update', '--renormalize');
  const added = specs.length === 0;
  if (added) {
    if (!whole) return unchanged(ctx);
    specs = [':/'];
  }
  // One beyond a symlink is left to git, which drops it as plain `add` does.
  const links = await reachable(await requiredToplevel(ctx), uniquePaths(gitlinks));
  if (links.length === 0) return unchanged(ctx);
  const sent = [
    ...specs.map((spec) => (ctx.literal && !added ? `:(literal)${spec}` : spec)),
    ...links.map(excludeSpec),
  ];
  const plan: NestedPlan = {
    args: [
      ...magicGlobals(ctx.globals),
      ctx.name,
      ...options,
      '--pathspec-from-file=-',
      '--pathspec-file-nul',
    ],
    env: ctx.literal ? { GIT_LITERAL_PATHSPECS: '0' } : {},
    input: Buffer.from(sent.join('\0'), 'latin1'),
  };
  if (hasFlag(options, 'n', '--dry-run', '--refresh')) return plan;

  const force = hasFlag(options, 'f', '--force');
  const keep = keepsRemoved(options);
  plan.after = async () => {
    const covered = added ? links : await coveredPaths(ctx, specs, links);
    const top = await requiredToplevel(ctx);
    // git 2.56 skips a moved gitlink for the `.gitmodules` setting, not for the repository's own.
    const listedIgnore = force
      ? new Map<string, string>()
      : ignoreByPath(await submodules(ctx, top), 'listedIgnore');
    const stage: string[] = [];
    for (const link of covered) {
      const own = gitlinks.filter((entry) => entry.path === link);
      // Skip-worktree and assume-unchanged entries are left as git leaves them.
      if (own.some((entry) => entry.tag === 'S' || entry.tag !== entry.tag.toUpperCase())) continue;
      const unmerged = own.some((entry) => entry.stage !== '0');
      const hidden = listedIgnore.get(link) === 'all';
      if (!unmerged && hidden && (await lstatInTop(top, fromLatin1(link)))) continue;
      if (keep && !(await lstatInTop(top, fromLatin1(link)))) continue;
      stage.push(link);
    }
    if (stage.length === 0) return null;
    // At the top, where the index paths are relative to; a caller's `-C` would move us off it.
    const globals = magicGlobals(ctx.globals).filter(
      (g, i, all) => g !== '-C' && all[i - 1] !== '-C',
    );
    const res = await ctx.query(
      [
        ...globals,
        '-C',
        top,
        'update-index',
        '--add',
        ...(keep ? [] : ['--remove']),
        '--ignore-skip-worktree-entries',
        '-z',
        '--stdin',
      ],
      undefined,
      Buffer.from(stage.map((link) => `${link}\0`).join(''), 'latin1'),
    );
    return res.code === 0 ? null : res;
  };
  return plan;
}

/** `rm --cached` of a gitlink checks the nested work tree first, which `-f` skips. */
async function planRm(ctx: Context): Promise<NestedPlan> {
  const parsed = parsePaths(ctx.rest);
  if (!parsed.options.includes('--cached') || hasFlag(parsed.options, 'f', '--force')) {
    return unchanged(ctx);
  }
  const entries = await indexEntries(ctx);
  if (!entries) return unchanged(ctx);
  const links = uniquePaths(gitlinksOf(entries));
  if (links.length === 0) return unchanged(ctx);
  const specs =
    parsed.fromFile === undefined ? parsed.specs : ((await specsFromFile(ctx, parsed)) ?? []);
  if (specs.length === 0 || specs.includes('')) return unchanged(ctx);
  const covered = new Set(await coveredPaths(ctx, specs, uniquePaths(entries)));
  if (!links.some((link) => covered.has(link))) return unchanged(ctx);
  // `-f` keeps git out of the gitlinks but drops its check of every path, so that check runs first.
  await refuseStagedAndChanged(
    ctx,
    entries.filter((entry) => covered.has(entry.path)),
  );
  return { args: [...ctx.globals, ctx.name, '-f', ...ctx.rest], env: {}, input: ctx.input };
}

/** Whether the checkout at a gitlink differs from what is staged there, as `rm` judges it. */
async function gitlinkChanged(ctx: Context, top: string, entry: IndexEntry): Promise<boolean> {
  const { anchor, prefix } = workspaceAnchor(top);
  const file = decodeUtf8Strict(Buffer.from(entry.path, 'latin1'));
  if (file === null) return true;
  const rel = `${prefix}${file}`;
  const found = await lstatNoFollow(anchor, rel);
  if (!found) return false;
  if (found.kind !== 'directory') return true;
  const dotGit = await lstatNoFollow(anchor, `${rel}/.git`);
  // Without a `.git` any file there counts, and so does a `.git` directory of its own.
  if (!dotGit) return ((await readdirNoFollow(anchor, rel))?.length ?? 0) > 0;
  if (dotGit.kind === 'directory') return true;
  const options = { run: ctx.run, callerConfig: compareConfig(ctx) };
  return (await nestedCheckoutDirty(anchor, rel, entry.sha, options)) !== false;
}

/** What `rm --cached` refuses unforced: a path whose staged content is in neither HEAD nor the work
 *  tree. Fails the command as git does. */
async function refuseStagedAndChanged(ctx: Context, entries: IndexEntry[]): Promise<void> {
  const read = async (args: string[]) => {
    const res = await ask(ctx, args);
    if (res.code !== 0) throw new NestedQueryFailed(res);
    return splitZ(res.stdout);
  };
  // Before the first commit everything is staged.
  const head = await ask(ctx, ['rev-parse', '-q', '--verify', 'HEAD']);
  const staged =
    head.code === 0
      ? new Set(
          await read([
            'diff-index',
            '--cached',
            '--name-only',
            '--no-renames',
            '--ignore-submodules=none',
            '-z',
            'HEAD',
            '--',
          ]),
        )
      : null;
  // `A` is a file `add -N` only announced and `D` one already gone; git removes both.
  const local = await read(['diff', '--name-status', '--no-renames', '-z', '--']);
  const modified = new Set(local.filter((_, i) => i % 2 === 1 && /^[MT]/.test(local[i - 1]!)));
  const top = await requiredToplevel(ctx);
  const refused: string[] = [];
  for (const entry of entries) {
    if (entry.stage !== '0' || (staged && !staged.has(entry.path))) continue;
    const changed =
      entry.mode === '160000' ? await gitlinkChanged(ctx, top, entry) : modified.has(entry.path);
    if (changed) refused.push(entry.path);
  }
  if (refused.length === 0) return;
  const what = refused.length > 1 ? 'files have' : 'file has';
  throw new NestedQueryFailed({
    code: 1,
    stdout: '',
    stderr:
      `error: the following ${what} staged content different from both the\nfile and the HEAD:\n` +
      `${refused.map((file) => `    ${fromLatin1(file)}\n`).join('')}(use -f to force removal)\n`,
  });
}

/** `status` and a work tree `diff` now carry `--ignore-submodules=dirty`, which would bring back the
 *  moved gitlinks an `ignore = all` hides, so those are excluded by path. */
async function planCompare(ctx: Context): Promise<NestedPlan> {
  const stop = ctx.rest.indexOf('--');
  const options = stop === -1 ? ctx.rest : ctx.rest.slice(0, stop);
  if (options.some((o) => o.startsWith('--ignore-submodules') || o === '--no-index')) {
    return unchanged(ctx);
  }
  const cached = options.includes('--cached');
  if (ctx.name === 'diff' && (cached || options.includes('--staged'))) return unchanged(ctx);
  if (ctx.name === 'diff-index' && cached) return unchanged(ctx);
  // Plumbing does not read `diff.ignoreSubmodules`.
  const plumbing = ctx.name === 'diff-index' || ctx.name === 'diff-files';
  const fallback = plumbing ? undefined : await localIgnore(ctx);
  const top = await toplevel(ctx);
  if (top === null) return unchanged(ctx);
  if (fallback !== 'all' && !(await lstatInTop(top, '.gitmodules'))) return unchanged(ctx);
  const operands = options.some((o) => !o.startsWith('-'));
  // Without `--`, an operand may be a path that literal mode reads differently from our magic.
  if (ctx.literal && stop === -1 && operands) return unchanged(ctx);
  const entries = await indexEntries(ctx);
  if (!entries) return unchanged(ctx);
  const links = uniquePaths(gitlinksOf(entries));
  if (links.length === 0) return unchanged(ctx);
  const configured = ignoreByPath(await submodules(ctx, top), 'ignore');
  let excluded = links.filter((link) => (configured.get(link) ?? fallback) === 'all');
  if (excluded.length > 0 && ctx.name === 'status') {
    // status lists a staged gitlink change whatever `ignore` says; diff does not.
    const staged = await ask(ctx, [
      'diff-index',
      '--cached',
      '--name-only',
      '-z',
      '--ignore-submodules=none',
      'HEAD',
      '--',
    ]);
    const listed = new Set(staged.code === 0 ? splitZ(staged.stdout) : []);
    excluded = excluded.filter((link) => !listed.has(link));
  }
  // argv cannot carry a name that is not UTF-8; such a gitlink stays listed.
  const specs = (await reachable(top, excluded)).map((link) => excludeSpec(fromLatin1(link)));
  if (specs.length === 0) return unchanged(ctx);
  const head = stop === -1 ? options : ctx.rest.slice(0, stop + 1);
  let tail = stop === -1 ? [] : ctx.rest.slice(stop + 1);
  if (ctx.literal) tail = tail.map((spec) => `:(literal)${spec}`);
  const separator = stop === -1 && !operands ? ['--'] : [];
  return {
    args: [...magicGlobals(ctx.globals), ctx.name, ...head, ...separator, ...tail, ...specs],
    env: ctx.literal ? { GIT_LITERAL_PATHSPECS: '0' } : {},
    input: ctx.input,
  };
}

// --- status listing -------------------------------------------------------------------------

/** How `status` should treat the changes a gitlink holds of its own; null lists none of them. */
type Inside = { untracked: boolean } | null;

const insideFor = (setting: string | undefined): Inside =>
  setting === 'all' || setting === 'dirty' ? null : { untracked: setting !== 'untracked' };

/** A path as `status --porcelain` prints it without `-z`. */
function quotePath(file: string): string {
  if (!/[ "\\]|[^\x20-\x7e]/.test(file)) return file;
  const body = file.replace(/["\\]|[^\x20-\x7e]/g, (char) => {
    if (char === '"' || char === '\\') return `\\${char}`;
    const named = Object.entries(C_ESCAPES).find(([, value]) => value === char);
    return `\\${named ? named[0] : char.charCodeAt(0).toString(8).padStart(3, '0')}`;
  });
  return `"${body}"`;
}

interface StatusRecord {
  /** The record as printed, a rename's second path included. */
  parts: string[];
  paths: string[];
  /** A `??` or `!!` record, which git prints after every tracked one. */
  trailing: boolean;
}

/** The records of a porcelain listing, their paths as latin1 bytes. */
function statusRecords(stdout: string, z: boolean, encoding: BufferEncoding): StatusRecord[] {
  const parts = stdout.split(z ? '\0' : '\n');
  if (parts.at(-1) === '') parts.pop();
  const bytes = (text: string) => Buffer.from(text, encoding).toString('latin1');
  const records: StatusRecord[] = [];
  for (let i = 0; i < parts.length; i++) {
    const line = bytes(parts[i]!);
    const record: StatusRecord = {
      parts: [parts[i]!],
      paths: [],
      trailing: line.startsWith('??') || line.startsWith('!!'),
    };
    records.push(record);
    if (line.startsWith('## ')) continue;
    const renamed = /^.?[RC]/.test(line.slice(0, 2));
    if (z) {
      record.paths.push(line.slice(3));
      if (renamed && i + 1 < parts.length) {
        record.parts.push(parts[++i]!);
        record.paths.push(bytes(parts[i]!));
      }
    } else {
      const text = line.slice(3);
      // `from -> to`, either side quoted: the new path, which git sorts by, goes first.
      const arrow = renamed ? /^("(?:\\[\s\S]|[^"\\])*"|[\s\S]*?) -> ([\s\S]*)$/.exec(text) : null;
      record.paths.push(...(arrow ? [arrow[2]!, arrow[1]!] : [text]).map(unquote));
    }
  }
  return records;
}

/** The caller's `-c` pairs that decide how a work tree compares with its index. */
const compareConfig = (ctx: Context): string[] =>
  ctx.globals.filter((pair, i) => ctx.globals[i - 1] === '-c' && COMPARE_KEY.test(pair));

const SWITCHED_OFF = /^(no|false|off|0)$/i;

/** Where untracked files are switched off for nested checkouts. git hands `-u` or the configuration
 *  down only where nothing states that checkout's ignore mode; a `-c` reaches it either way. */
async function untrackedOff(
  ctx: Context,
  options: string[],
): Promise<{ handedDown: boolean; always: boolean }> {
  let mode: string | undefined;
  for (const option of options) {
    if (option.startsWith('--')) {
      const [name = '', value] = option.slice(2).split('=', 2);
      if (name === 'no-untracked-files') mode = undefined;
      else if (name !== '' && 'untracked-files'.startsWith(name)) mode = value ?? 'all';
    } else if (option.startsWith('-') && option.includes('u')) {
      mode = option.slice(option.indexOf('u') + 1) || 'all';
    }
  }
  const configured = await ask(ctx, ['config', '--get', 'status.showUntrackedFiles']);
  const setting = configured.code === 0 ? configured.stdout.replace(/\n$/, '') : undefined;
  const commandLine = ctx.globals
    .filter((pair, i) => ctx.globals[i - 1] === '-c' && /^status\.showuntrackedfiles=/i.test(pair))
    .at(-1)
    ?.split('=')[1];
  const off = (value: string | undefined) => value !== undefined && SWITCHED_OFF.test(value);
  return { handedDown: off(mode ?? setting), always: off(commandLine) };
}

/** `nestedCheckoutDirty` of the gitlink at `link`: false where nothing is checked out, null where it
 *  cannot be read. */
async function nestedState(
  anchor: string,
  prefix: string,
  link: string,
  sha: string,
  options: NestedCheckoutOptions,
): Promise<boolean | null> {
  const file = decodeUtf8Strict(Buffer.from(link, 'latin1'));
  if (file === null) return null;
  const rel = `${prefix}${file}`;
  try {
    if (!(await lstatNoFollow(anchor, `${rel}/.git`, { strict: true }))) return false;
  } catch {
    return null;
  }
  return nestedCheckoutDirty(anchor, rel, sha, options);
}

/** git compares a gitlink's commit id only, so the ones holding changes of their own are marked in
 *  a porcelain listing here, as plain git would print them. */
function listNestedChanges(ctx: Context): NonNullable<NestedPlan['after']> {
  const stop = ctx.rest.indexOf('--');
  const options = stop === -1 ? ctx.rest : ctx.rest.slice(0, stop);
  return async (result) => {
    const flag = options.filter((o) => o.startsWith('--ignore-submodules')).at(-1);
    const asked = flag === undefined ? undefined : flag.split('=')[1] || 'all';
    if (asked === 'all' || asked === 'dirty') return null;
    const entries = await indexEntries(ctx);
    if (!entries) return null;
    const gitlinks = gitlinksOf(entries).filter(
      (e) => e.stage === '0' && e.tag !== 'S' && e.tag === e.tag.toUpperCase(),
    );
    if (gitlinks.length === 0) return null;
    const parsed = parsePaths(ctx.rest);
    let covered = uniquePaths(gitlinks);
    if (parsed.specs.length > 0) covered = await coveredPaths(ctx, parsed.specs, covered);
    const encoding = ctx.encoding ?? 'utf8';
    const z = hasFlag(options, 'z', '--null');
    const records = statusRecords(result.stdout, z, encoding);
    // A record with an empty work tree column, a staged change only, still needs the comparison.
    const staged = new Map(
      records.flatMap((r) => (r.parts[0]![1] === ' ' ? [[r.paths[0]!, r] as const] : [])),
    );
    const listed = new Set(records.flatMap((record) => record.paths));
    covered = covered.filter((link) => staged.has(link) || !listed.has(link));
    if (covered.length === 0) return null;

    const top = await requiredToplevel(ctx);
    const { anchor, prefix } = workspaceAnchor(top);
    let configured = new Map<string, string>();
    let fallback: string | undefined;
    if (asked === undefined) {
      configured = ignoreByPath(await submodules(ctx, top), 'ignore');
      fallback = await localIgnore(ctx);
    }
    const callerConfig = compareConfig(ctx);
    const off = await untrackedOff(ctx, options);
    let added = false;
    for (const link of covered.sort()) {
      const stated = asked ?? configured.get(link);
      const inside = insideFor(stated ?? fallback);
      if (!inside) continue;
      const sha = gitlinks.find((e) => e.path === link)!.sha;
      const state = await nestedState(anchor, prefix, link, sha, {
        run: ctx.run,
        callerConfig,
        passFlagged: true,
        untracked: inside.untracked && !off.always && (stated !== undefined || !off.handedDown),
      });
      // Left out, one that cannot be read would pass for clean.
      if (state === null) {
        throw new NestedQueryFailed({
          code: 128,
          stdout: '',
          stderr: `fatal: could not check the nested repository '${fromLatin1(link)}' for changes\n`,
        });
      }
      if (!state) continue;
      added = true;
      const record = staged.get(link);
      if (record) {
        record.parts[0] = `${record.parts[0]![0]}M${record.parts[0]!.slice(2)}`;
        continue;
      }
      const after = records.findIndex(
        (r) => r.trailing || (r.paths[0] !== undefined && r.paths[0] > link),
      );
      const shown = Buffer.from(z ? link : quotePath(link), 'latin1').toString(encoding);
      records.splice(after === -1 ? records.length : after, 0, {
        parts: [` M ${shown}`],
        paths: [link],
        trailing: false,
      });
    }
    if (!added) return null;
    const separator = z ? '\0' : '\n';
    const stdout = records.flatMap((r) => r.parts).map((part) => `${part}${separator}`);
    return { ...result, stdout: stdout.join('') };
  };
}

const PORCELAIN_V1: ReadonlySet<string> = new Set([
  '--porcelain',
  '--porcelain=v1',
  '--porcelain=1',
]);

async function planStatus(ctx: Context): Promise<NestedPlan> {
  const plan = await planCompare(ctx);
  const stop = ctx.rest.indexOf('--');
  const options = stop === -1 ? ctx.rest : ctx.rest.slice(0, stop);
  if (options.some((o) => PORCELAIN_V1.has(o))) plan.after = listNestedChanges(ctx);
  return plan;
}

/** Both merge and pull take options from the receiving branch. A same-named tag can make
 *  symbolic-ref --short return heads/<branch>, so strip the full prefix ourselves. */
async function mergeOverrides(ctx: Context, env: Record<string, string>): Promise<string[]> {
  const overrides = ['-c', 'pull.twohead=ort'];
  const head = await ask(ctx, ['symbolic-ref', '-q', 'HEAD']);
  if (head.code === 1) return overrides; // Detached HEAD.
  if (head.code !== 0) throw new NestedQueryFailed(head);
  const ref = decodeUtf8Strict(Buffer.from(head.stdout.replace(/\n$/, ''), 'latin1'));
  if (!ref?.startsWith('refs/heads/')) {
    throw new NestedQueryFailed({
      code: 128,
      stdout: '',
      stderr: 'fatal: cannot identify the current branch to override its merge options\n',
    });
  }
  const key = `branch.${ref.slice('refs/heads/'.length)}.mergeoptions`;
  // -c splits at the first '='. --config-env splits at the last, even for a branch like work=A.
  if (key.includes('=')) {
    env.HAIVE_MERGE_OPTIONS = '';
    overrides.push(`--config-env=${key}=HAIVE_MERGE_OPTIONS`);
  } else overrides.push('-c', `${key}=`);
  return overrides;
}

/** A per-name `ignore` beats both the config key and, for these subcommands, has no flag, so each
 *  name that asks for a look inside is overridden. Commands that can fetch also get the transport
 *  limits. */
async function planHistory(ctx: Context): Promise<NestedPlan> {
  const env: Record<string, string> = {};
  const overrides: string[] = [];
  const top = await toplevel(ctx);
  if (top !== null) {
    for (const { name, ignore } of await submodules(ctx, top)) {
      if (ignore !== 'none' && ignore !== 'untracked') continue;
      const decoded = decodeUtf8Strict(Buffer.from(name, 'latin1'));
      if (decoded === null) {
        throw new NestedQueryFailed({
          code: 128,
          stdout: '',
          stderr:
            'fatal: a submodule name is not valid UTF-8, so its ignore setting cannot be overridden\n',
        });
      }
      overrides.push(`--config-env=submodule.${decoded}.ignore=${IGNORE_ENV}`);
    }
  }
  if (overrides.length > 0) env[IGNORE_ENV] = 'dirty';
  if (FETCHING_SUBCOMMANDS.has(ctx.name)) {
    overrides.push(...NO_HELPER_ALIASES);
    const partial = await partialClone(ctx);
    if (envValue(ctx, 'GIT_ALLOW_PROTOCOL') === undefined) {
      // A partial clone fetches lazily inside a nested repository too, so no file there.
      const file = ctx.allowFileTransport && !partial ? ':file' : '';
      env.GIT_ALLOW_PROTOCOL = `http:https:ssh${file}`;
    }
    if (envValue(ctx, 'GIT_NO_LAZY_FETCH') === undefined && !partial) env.GIT_NO_LAZY_FETCH = '1';
  }
  if (ctx.name === 'pull' || ctx.name === 'merge') {
    // git also parses the branch's merge options on --abort, so an unparseable value the override
    // let a merge open would otherwise keep it open. An abort still runs when the branch is unknown.
    const abort = ctx.name === 'merge' && ctx.rest[0] === '--abort';
    try {
      overrides.push(...(await mergeOverrides(ctx, env)));
    } catch (err) {
      if (!abort || !(err instanceof NestedQueryFailed)) throw err;
    }
  }
  return { args: [...overrides, ...ctx.args], env, input: ctx.input };
}

/** Whether a command needs a plan at all; the rest start at once, as given. */
export function needsNestedPlan(args: readonly string[]): boolean {
  const at = gitSubcommandIndex(args);
  return at !== -1 && PLANNED_SUBCOMMANDS.has(args[at]!);
}

/** What to run in place of a caller's git command so that it keeps to nested commit ids. */
export async function planNestedGit(request: NestedRequest): Promise<NestedPlan> {
  const at = gitSubcommandIndex(request.args);
  const name = at === -1 ? '' : request.args[at]!;
  const globals = request.args.slice(0, Math.max(at, 0));
  const ctx: Context = {
    ...request,
    globals,
    name,
    rest: request.args.slice(at + 1),
    literal:
      globals.includes('--literal-pathspecs') || isTrue(envValue(request, 'GIT_LITERAL_PATHSPECS')),
  };
  if (name === 'add') return planAdd(ctx);
  if (name === 'rm') return planRm(ctx);
  if (name === 'status') return planStatus(ctx);
  if (name === 'diff' || name === 'diff-index' || name === 'diff-files') return planCompare(ctx);
  if (PER_NAME_SUBCOMMANDS.has(name)) return planHistory(ctx);
  return unchanged(ctx);
}
