import { randomBytes } from 'node:crypto';
import {
  lstatNoFollow,
  readFileNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { ensureGitExcludeEntry } from '../../../repo/git-init.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import {
  ddevExec,
  ddevRunnerLife,
  type DdevRunnerHandle,
  type RunnerLife,
} from '../../../sandbox/ddev-runner.js';
import { shellQuote } from '../../../sandbox/shell-quote.js';
import { runStepCommandInSandbox } from '../../../sandbox/step-command.js';
import type { StepContext } from '../../step-definition.js';
import { hasWorkspaceEntry } from '../../workspace-probe.js';
import { buildInstallCommand, detectPackageManager } from './01a-app-boot.js';
import { withDdevProgress } from './_app-runtime.js';
import { checkOutputExcerpt } from './_fix-loop.js';
import { codeBlock } from './_plan-ops.js';

/** A resolved command for one verify slot. `host` runs in the task's sandbox, in the
 *  workspace; `ddev` runs via ddevExec inside the runner (argv is the ddev
 *  subcommand, without the leading `ddev`). null = nothing detected for the slot. */
export interface SlotCommand {
  kind: 'host' | 'ddev';
  label: string;
  argv: string[];
  /** Extra environment, applied to a host run only. */
  env?: Record<string, string>;
  /** Set when the repository declared this command; `label` is then the declared text. */
  source?: 'declared';
}

/** Exit of the guard below; DDEV ships npm but pnpm and yarn only with `corepack_enable: true`. */
const PM_MISSING_EXIT = 199;

/** `ddev exec` re-parses its words in the container, so `$` is escaped once more than quotes. */
export const DDEV_PM_GUARD = shellQuote(
  `command -v "\\$1" >/dev/null 2>&1 || exit ${PM_MISSING_EXIT}; exec "\\$@"`,
);

/** The guard run in its place: it prints `marker` before its exit, so a script's own 199 never reads as a missing tool. */
function markedPmGuard(marker: string): string {
  return shellQuote(
    `command -v "\\$1" >/dev/null 2>&1 || { echo ${marker}; exit ${PM_MISSING_EXIT}; }; exec "\\$@"`,
  );
}

export interface CommandExit {
  exitCode: number;
  timedOut?: boolean;
  signal?: NodeJS.Signals;
}

export function commandPassed(run: CommandExit): boolean {
  return run.exitCode === 0 && !run.timedOut && !run.signal;
}

export interface SlotRun extends CommandExit {
  ran: boolean;
  output: string;
  /** Why a command did not run. */
  note?: string;
  /** The whole output, for a classifier; never stored. */
  raw: string;
}

export const SLOT_TIMEOUT_MS = 600_000;

/** Whether the runner went away or started again during a run; unknown either side says no. */
function runnerLost(before: RunnerLife, after: RunnerLife): boolean {
  if (after === null) return false;
  if (after.state !== 'up') return true;
  return before !== null && before.state === 'up' && before.startedAt !== after.startedAt;
}

export async function execSlot(
  cmd: SlotCommand,
  ctx: StepContext,
  handle: DdevRunnerHandle | null,
  extraArgs: string[] = [],
): Promise<SlotRun> {
  if (cmd.kind === 'ddev') {
    if (!handle)
      return {
        ran: false,
        exitCode: 1,
        output: 'DDEV runner unavailable — skipped',
        raw: 'DDEV runner unavailable — skipped',
      };
    // A full suite is minutes of silence, and a fixed status line is indistinguishable from a
    // stuck task. Same live status every long DDEV op already uses: latest line + an elapsed
    // counter that ticks through silent phases.
    const guardAt = cmd.argv.indexOf(DDEV_PM_GUARD);
    const marker = `pm-missing-${randomBytes(8).toString('hex')}`;
    const argv = cmd.argv.map((word, i) => (i === guardAt ? markedPmGuard(marker) : word));
    const before = await ddevRunnerLife(handle);
    const startedAt = performance.now();
    const res = await withDdevProgress(
      ctx,
      `Running ${cmd.label}`,
      (onLine) =>
        ddevExec(handle, [...argv, ...extraArgs].join(' '), {
          timeoutMs: SLOT_TIMEOUT_MS,
          onLine,
        }),
      { initialLine: cmd.argv.join(' ') },
    );
    // A runner lost mid-run (Docker restart, OOM, an external rm) is no failure an agent can fix.
    if (res.exitCode !== 0 && runnerLost(before, await ddevRunnerLife(handle))) {
      const note = `the DDEV runner stopped during ${cmd.label} — not run`;
      return { ran: false, note, exitCode: res.exitCode, output: note, raw: res.output };
    }
    if (guardAt >= 0 && res.exitCode === PM_MISSING_EXIT && res.output.includes(marker)) {
      const tool = cmd.argv[guardAt + 2];
      // corepack does not provide Bun.
      const hint = tool === 'bun' ? '' : ' (set corepack_enable: true in .ddev/config.yaml)';
      const note = `${tool} is not available in the DDEV web container${hint}`;
      return { ran: false, note, exitCode: res.exitCode, output: note, raw: res.output };
    }
    if (
      res.exitCode === ABORTED_EXIT ||
      (res.exitCode === KILLED_EXIT && !isDeadlineKill(performance.now() - startedAt))
    ) {
      return killedRun(cmd.label, res.output, res.exitCode);
    }
    return {
      ran: true,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      signal: res.signal,
      output: checkOutputExcerpt(res.output),
      raw: res.output,
    };
  }
  const res = await withDdevProgress(
    ctx,
    `Running ${cmd.label}`,
    (onLine) =>
      runStepCommandInSandbox(ctx, {
        argv: [...cmd.argv, ...extraArgs],
        ...(cmd.env ? { env: cmd.env } : {}),
        timeoutMs: SLOT_TIMEOUT_MS,
        onWait: (busy, cap) => onLine(`waiting for an agent slot (${busy} of ${cap} busy)`),
      }),
    { initialLine: cmd.argv.join(' ') },
  );
  if (!res.ran) return { ran: false, exitCode: 1, output: res.note, raw: res.note, note: res.note };
  if (res.exitCode === KILLED_EXIT || res.exitCode === ABORTED_EXIT) {
    return killedRun(cmd.label, res.output, res.exitCode);
  }
  return {
    ran: true,
    exitCode: res.exitCode,
    output: checkOutputExcerpt(res.output),
    raw: res.output,
  };
}

/** What a shell reports for a SIGKILL, the kernel's out-of-memory kill among them. */
export const KILLED_EXIT = 137;

/** What a shell reports for a SIGABRT: Node aborts this way when it reaches its heap limit. */
export const ABORTED_EXIT = 134;

/** ddevExec's own `timeout` ends 10s before the budget, so a KILL that late is our deadline's. */
export const isDeadlineKill = (elapsedMs: number): boolean => elapsedMs >= SLOT_TIMEOUT_MS - 10_000;

export const killedNote = (label: string, exitCode: number = KILLED_EXIT): string =>
  exitCode === ABORTED_EXIT
    ? `${label} aborted (exit ${ABORTED_EXIT}, usually Node's heap limit) — not run`
    : `${label} was killed (exit ${KILLED_EXIT}, usually out of memory) — not run`;

function killedRun(label: string, raw: string, exitCode: number): SlotRun {
  const note = killedNote(label, exitCode);
  return { ran: false, note, exitCode, output: checkOutputExcerpt(raw) || note, raw };
}

const NODE_TOOLS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'bun']);

export const argvNeedsNode = (argv: string[]): boolean => argv.some((a) => NODE_TOOLS.has(a));

/** A verify slot that runs a package script, or a command the repository declared. */
export const slotNeedsNode = (cmd: SlotCommand): boolean =>
  cmd.source === 'declared' ||
  cmd.argv.some((a, i) => NODE_TOOLS.has(a) && cmd.argv[i + 1] === 'run');

/** Files an install may rewrite, none of which the task asked to change. */
const TREE_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'yarn.lock',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-workspace.yaml',
];
const MAX_TREE_FILE_BYTES = 64 * 1024 * 1024;
const OUTPUT_TAIL = 1500;
const PNP_LOADERS = ['.pnp.cjs', '.pnp.js', '.pnp.loader.mjs'];
const YARN_EXCLUDES = [
  '.yarn/cache',
  '.yarn/unplugged',
  '.yarn/install-state.gz',
  '.pnp.cjs',
  '.pnp.loader.mjs',
];

/** The package manager whose install the workspace still needs, or null. */
export async function missingNodeDeps(workspace: string) {
  if (!(await hasWorkspaceEntry(workspace, 'package.json'))) return null;
  const pm = await detectPackageManager(workspace);
  if (pm === 'none') return null;
  const { anchor, prefix } = workspaceAnchor(workspace);
  for (const name of ['node_modules', '.pnp.cjs', '.pnp.js']) {
    if ((await lstatNoFollow(anchor, `${prefix}${name}`)) !== null) return null;
  }
  return pm;
}

type Snapshot = null | 'keep' | { data: Buffer; mode: number; uid: number; gid: number };

async function snapshotFile(anchor: string, rel: string): Promise<Snapshot> {
  const entry = await lstatNoFollow(anchor, rel, { strict: true });
  if (entry === null) return null;
  if (entry.kind !== 'file') return 'keep';
  const read = await readFileNoFollow(anchor, rel, { maxBytes: MAX_TREE_FILE_BYTES });
  if (!read || read.truncated || read.data.length !== read.size) return 'keep';
  const { mode, uid, gid } = entry.stats;
  return { data: read.data, mode: mode & 0o777, uid, gid };
}

async function restoreFile(anchor: string, rel: string, before: Snapshot): Promise<void> {
  if (before === 'keep') return;
  const now = await lstatNoFollow(anchor, rel, { strict: true });
  if (now !== null && now.kind !== 'file') return;
  if (before === null) {
    if (now !== null) await removeNoFollow(anchor, rel);
    return;
  }
  if (now !== null) {
    const read = await readFileNoFollow(anchor, rel, { maxBytes: MAX_TREE_FILE_BYTES });
    if (read && !read.truncated && read.data.equals(before.data)) return;
    await writeFileNoFollow(anchor, rel, before.data);
    return;
  }
  await writeFileNoFollow(anchor, rel, before.data, {
    fileMode: before.mode,
    owner: { uid: before.uid, gid: before.gid },
  });
}

export interface NodeDepsFailure {
  /** One line, the same for every check it stops. */
  note: string;
  output: string;
  command: string;
  block: string;
}

/** Install the workspace's Node dependencies when it has none, leaving the committed tree as it
 *  was. Null when there was nothing to install or the install succeeded. */
export async function installNodeDeps(
  ctx: StepContext,
  workspace: string,
  kind: 'host' | 'ddev',
  handle: DdevRunnerHandle | null,
): Promise<NodeDepsFailure | null> {
  if (kind === 'ddev' && !handle) return null;
  const pm = await missingNodeDeps(workspace);
  if (pm === null) return null;
  const noFramework = {
    artisan: false,
    managePy: false,
    rails: false,
    goMod: false,
    phpPublicIndex: false,
    phpRootIndex: false,
    composerJson: false,
  };
  const label = buildInstallCommand(pm, noFramework, true);
  // No --store-dir: a later `pnpm add` or `pnpm install` by an agent must find the same store.
  const words = label.split(' ');
  // Yarn PnP's global cache is under HOME, which is gone with the host install's container.
  const env = kind === 'host' && pm === 'yarn' ? { YARN_ENABLE_GLOBAL_CACHE: 'false' } : undefined;
  const argv =
    kind === 'host'
      ? words
      : pm === 'npm'
        ? ['exec', ...words]
        : ['exec', 'sh', '-c', DDEV_PM_GUARD, 'sh', ...words];

  const { anchor, prefix } = workspaceAnchor(workspace);
  // Commits stage with `git add -A`, and the commit gate refuses untracked node_modules.
  if ((await lstatNoFollow(anchor, '.git'))?.kind === 'directory') {
    const excludes = ['node_modules', '.pnpm-store', ...(pm === 'yarn' ? YARN_EXCLUDES : [])];
    await ensureGitExcludeEntry(anchor, excludes).catch((err) => {
      ctx.logger.warn({ err }, 'could not exclude the installed dependencies from git');
    });
  }
  const before: [string, Snapshot][] = [];
  for (const name of TREE_FILES) {
    before.push([`${prefix}${name}`, await snapshotFile(anchor, `${prefix}${name}`)]);
  }
  const newLoaders: string[] = [];
  for (const name of PNP_LOADERS) {
    const rel = `${prefix}${name}`;
    if ((await lstatNoFollow(anchor, rel, { strict: true })) === null) newLoaders.push(rel);
  }
  let installed = false;
  try {
    const run = await execSlot({ kind, label, argv, ...(env ? { env } : {}) }, ctx, handle);
    installed = run.ran && run.exitCode === 0;
    if (installed) return null;
    const how =
      run.ran || run.exitCode === KILLED_EXIT || run.exitCode === ABORTED_EXIT
        ? `exit ${run.exitCode}`
        : run.note!;
    const tail = run.raw.slice(-OUTPUT_TAIL).trim();
    return {
      note: `dependency install failed (${label}, ${how}), so this check was not run`,
      output: run.output,
      command: label,
      block: [`Dependency install failed: \`${label}\` (${how}).`, tail ? codeBlock(tail) : '']
        .filter(Boolean)
        .join('\n\n'),
    };
  } finally {
    for (const [rel, snapshot] of before) await restoreFile(anchor, rel, snapshot);
    // A partial node_modules or PnP loader would read as installed on the next pass.
    if (!installed) {
      await removeNoFollow(anchor, `${prefix}node_modules`, { recursive: true });
      for (const rel of newLoaders) await removeNoFollow(anchor, rel);
    }
  }
}
