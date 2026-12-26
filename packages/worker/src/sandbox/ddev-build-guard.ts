import path from 'node:path';
import { readTextNoFollow, readdirNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../repo/worktree-paths.js';
import { AdvisedStepError } from '../step-engine/step-definition.js';
import { DDEV_NGINX_INCLUDE_PREFIX } from './ddev-nginx-include-guard.js';
import { DDEV_ENTRYPOINT_PREFIX } from './ddev-entrypoint-guard.js';
import { DDEV_CONFIG_YAML_PREFIX } from './ddev-config-yaml-guard.js';
import { scanFences } from '@haive/shared/markdown-fences';

/**
 * Pre-flight check that the project's own DDEV image-build inputs can build at all, plus
 * the classifier that decides whether a build failure is the implementing agent's to fix.
 *
 * DDEV splices `.ddev/web-build/Dockerfile*` and `.ddev/db-build/Dockerfile*` verbatim into
 * the Dockerfiles it generates (`### From user Dockerfile <path>:`), so ONE bad line there
 * makes every later `ddev start`/`ddev restart` die in the image build — permanently, because
 * a retry re-runs the same build against the same file.
 *
 * The line that reached production was `RUN docker-php-ext-install mysql`, written by an
 * implementing agent that reasoned "compiled route, not apt". `docker-php-ext-install` ships
 * with the official `php:*` Docker images; `ddev/ddev-webserver` is Debian plus ondrej
 * packages and has never carried it, so the build died with exit 127 six minutes into a
 * three-hour task (task 4fad0c4f). The extension was already there — `php -m` on that very
 * image lists mysql, mysqli, mysqlnd and pdo_mysql.
 *
 * Two file reads turn that into an instant failure. The message is also what the "Retry with
 * AI" fix agent receives as its prior error, so it has to read as an instruction naming the
 * DDEV-native mechanism, not as a diagnosis.
 *
 * Deliberately lenient, for the same reason as the healthcheck guard: a false "broken"
 * verdict blocks a working environment, while a false "fine" only returns us to the build
 * failure we already had. So only commands verified absent from the image are flagged, and
 * a line that cannot fail the build (`|| true`) is ignored.
 */

/** Prefix on every message this module produces. Ours, not DDEV's or BuildKit's, so the
 *  fix-loop classifier below can key on it without depending on anyone else's wording. */
export const DDEV_BUILD_INPUT_PREFIX = 'DDEV image-build inputs are invalid:';

/** `advice` is Haive's own text and never holds a value read from the repository or from DDEV. */
export interface DdevGuardFinding {
  problem: string;
  advice: string;
  /** Access panels cap the first line. Keep the fix intact even for a long file name. */
  bootSummary?: string | { file: string; at: string; cause: string; hint: string };
}

/** `message` is the whole text, `diagnosis` the same without the `advice` written into it. */
export function ddevGuardFailure({
  problem,
  advice,
  bootSummary,
}: DdevGuardFinding): AdvisedStepError {
  const diagnosis = `DDEV cannot start: ${problem}`;
  const error = new AdvisedStepError(`${diagnosis} ${advice}`, diagnosis, advice);
  if (!bootSummary) return error;
  if (typeof bootSummary === 'string') return Object.assign(error, { bootSummary });
  const { file, at, cause, hint } = bootSummary;
  return Object.assign(error, {
    bootSummary: `${file}${at}: ${cause}. ${hint}`,
    bootLocation: at,
    bootHint: hint,
  });
}

const PHP_EXTENSION_ADVICE =
  'DDEV builds the web container from `ddev/ddev-webserver` — Debian with ondrej PHP ' +
  'packages, not an official `php:*` image — so the `docker-php-ext-*` helpers and `pecl` ' +
  'are not installed there. Most standard extensions (mysql, mysqli, pdo_mysql, gd, curl, ' +
  'intl, …) are already compiled in, so check whether you need to add anything at all. To ' +
  'add a real one, set `webimage_extra_packages: ["php${DDEV_PHP_VERSION}-<ext>"]` in ' +
  '.ddev/config.yaml, or run `apt-get update && apt-get install -y ' +
  'php${DDEV_PHP_VERSION}-<ext>` from the build Dockerfile.';

const DEBIAN_ADVICE =
  "DDEV's images are Debian-based, so Alpine's `apk` does not exist in them. Install " +
  'packages with `webimage_extra_packages` / `dbimage_extra_packages` in .ddev/config.yaml, ' +
  'or `apt-get update && apt-get install -y <package>`.';

/** Commands verified absent from `ddev/ddev-webserver` (probed on v1.25.3: every one of
 *  these answers `command not found`, while `apt-get` is present). These are stable facts
 *  about which base image DDEV builds from, not version-bound trivia — the `docker-php-*`
 *  family belongs to the official `php:*` images and `apk` to Alpine, and DDEV has never
 *  been either. A command missing from this map is simply not caught; the build failure it
 *  causes is then classified by {@link isDdevBuildInputFailure} instead. */
const ABSENT_COMMANDS = new Map<string, string>([
  ['docker-php-ext-install', PHP_EXTENSION_ADVICE],
  ['docker-php-ext-enable', PHP_EXTENSION_ADVICE],
  ['docker-php-ext-configure', PHP_EXTENSION_ADVICE],
  ['docker-php-source', PHP_EXTENSION_ADVICE],
  ['pecl', PHP_EXTENSION_ADVICE],
  ['apk', DEBIAN_ADVICE],
]);

/** The directories DDEV splices into its generated image Dockerfiles. Exported because the
 *  runner-side pin repair rewrites exactly the set this module reads. */
export const BUILD_DIRS = ['web-build', 'db-build'];

/** `Dockerfile` and `Dockerfile.<suffix>` are included in the build; `Dockerfile.example`
 *  is DDEV's own inert sample — the generated `.ddev/.gitignore` excludes every `*.example`
 *  and DDEV never splices one into the image. */
export function isBuildDockerfile(name: string): boolean {
  return name === 'Dockerfile' || (name.startsWith('Dockerfile.') && !name.endsWith('.example'));
}

/** First real command word of one shell segment, or null when the segment has none.
 *  Skips `VAR=value` prefixes and the wrappers that put the actual command later
 *  (`sudo apt-get …`), and reduces a path to its basename so `/usr/local/bin/pecl` is
 *  recognised as `pecl`. */
function firstCommandToken(segment: string): string | null {
  for (const raw of segment.trim().split(/\s+/)) {
    const word = raw.replace(/^["']|["']$/g, '');
    if (!word) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
    if (word === 'sudo' || word === 'command' || word === 'exec') continue;
    return path.posix.basename(word);
  }
  return null;
}

/**
 * Every command a Dockerfile's `RUN` lines will actually execute, in order.
 *
 * Handles `\` continuations, `&&`/`||`/`;`/`|` chains, `VAR=value` prefixes and the JSON
 * exec form. Comment lines are dropped, and so is any `RUN` ending in `|| true` / `|| :` —
 * that line cannot fail the build, so flagging it would block a working environment.
 */
export function dockerfileRunCommands(text: string): string[] {
  const logical: string[] = [];
  let buffer = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (buffer === '' && /^\s*#/.test(line)) continue;
    const continued = /\\\s*$/.test(line);
    const piece = line.replace(/\\\s*$/, '').trim();
    buffer = buffer ? `${buffer} ${piece}` : piece;
    if (continued) continue;
    if (buffer) logical.push(buffer);
    buffer = '';
  }
  if (buffer) logical.push(buffer);

  const commands: string[] = [];
  for (const line of logical) {
    const run = /^run\s+(.*)$/i.exec(line);
    if (!run) continue;
    const body = run[1]!.trim();
    if (/\|\|\s*(true|:)\s*$/.test(body)) continue;
    if (body.startsWith('[')) {
      // JSON exec form: RUN ["executable", "arg"]. A malformed array is not ours to report.
      try {
        const parsed: unknown = JSON.parse(body);
        if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
          commands.push(path.posix.basename(parsed[0]));
        }
      } catch {
        /* not our error to raise */
      }
      continue;
    }
    for (const segment of body.split(/&&|\|\||;|\|/)) {
      const token = firstCommandToken(segment);
      if (token) commands.push(token);
    }
  }
  return commands;
}

export interface DdevBuildFile {
  /** Repo-relative path, e.g. `.ddev/web-build/Dockerfile` — quoted back to the agent. */
  name: string;
  content: string;
}

/** First command in these Dockerfile contents that the image does not have, with its advice.
 *  The single place the ABSENT_COMMANDS map is consulted, so the pre-flight check and the
 *  spec check below can never disagree about what counts as broken. */
function findAbsentCommand(content: string): { command: string; advice: string } | null {
  for (const command of dockerfileRunCommands(content)) {
    const advice = ABSENT_COMMANDS.get(command);
    if (advice) return { command, advice };
  }
  return null;
}

/** Reason the next image build will fail with "command not found", or null when none of
 *  the build inputs reaches for a command the image does not have. */
export function findDdevBuildBreakage(files: DdevBuildFile[]): DdevGuardFinding | null {
  for (const file of files) {
    const hit = findAbsentCommand(file.content);
    if (hit) {
      return {
        problem:
          `${DDEV_BUILD_INPUT_PREFIX} ${file.name} runs \`${hit.command}\`, which is not installed ` +
          `in the image DDEV builds from, so the build fails with "command not found" ` +
          `(exit 127) on every start.`,
        advice: hit.advice,
        bootSummary:
          `DDEV cannot run ${hit.command}. ` +
          (hit.command === 'apk'
            ? 'Use apt-get to install Debian packages.'
            : 'Check which PHP extensions are installed and add missing ones with webimage_extra_packages.') +
          ` Check ${file.name}.`,
      };
    }
  }
  return null;
}

/**
 * A spec that PRESCRIBES a command the DDEV web image does not have, or null when it does not.
 *
 * Same parser as the pre-flight check, applied to each fenced code block, so the test is "this
 * document contains a RUN line calling an absent command" — not "this document mentions the
 * command". That distinction is the entire point. The corrected spec for the failure that
 * motivated this check names `docker-php-ext-install` three times, in prose and as a deliberately
 * wrong quiz answer, precisely to warn against it; flagging that would punish the fix.
 *
 * Deliberately partial: it catches the fenced Dockerfile snippet an implementing agent copies,
 * not the same command inside a mermaid diagram or a prose checklist, neither of which is a RUN
 * line. One finding is enough to route the spec to the corrector, which then fixes the rest.
 *
 * Reported with its own wording rather than DDEV_BUILD_INPUT_PREFIX: that prefix is what
 * isDdevBuildInputFailure classifies as an agent-fixable RUNTIME failure, and a spec finding is
 * not a bring-up failure.
 */
export function findDdevSpecBreakage(specText: string): string | null {
  for (const fence of scanFences(specText.split('\n'))) {
    const hit = findAbsentCommand(fence.content.join('\n'));
    if (hit) {
      return (
        `The spec prescribes \`${hit.command}\` in a build Dockerfile, which does not exist in ` +
        `the image DDEV builds from — following it fails the image build with "command not ` +
        `found" (exit 127) on every \`ddev start\`, and no later step can undo a spec. ` +
        `${hit.advice} Amend the spec so it does not prescribe this command.`
      );
    }
  }
  return null;
}

/**
 * Read the workspace and apply {@link findDdevBuildBreakage}.
 *
 * Returns null when nothing is wrong, when there are no build directories, or when the tree
 * cannot be read — an unreadable workspace is the boot's problem to report, not this check's.
 */
export async function checkDdevBuildInputs(workspace: string): Promise<DdevGuardFinding | null> {
  // The workspace is a WORKTREE, which sits under `.haive/` and so can never be the anchor;
  // `workspaceAnchor` splits it at the repository root and falls back to the path itself in root
  // mode. Every read stays lenient, which is what the `.catch(() => null)` pairs already meant:
  // an unreadable workspace is the boot's problem to report, not this check's — and now a link
  // standing anywhere in the path reads the same way instead of being followed.
  const { anchor, prefix } = workspaceAnchor(workspace);
  const files: DdevBuildFile[] = [];
  for (const dir of BUILD_DIRS) {
    const relDir = `${prefix}.ddev/${dir}`;
    const entries = await readdirNoFollow(anchor, relDir);
    if (entries === null) continue;
    for (const name of entries
      .map((e) => e.name)
      .filter(isBuildDockerfile)
      .sort()) {
      const content = await readTextNoFollow(anchor, `${relDir}/${name}`);
      if (content !== null) files.push({ name: `.ddev/${dir}/${name}`, content });
    }
  }
  return findDdevBuildBreakage(files);
}

/** An apt version pin the package repo no longer offers, as apt itself reported it. */
export interface UnresolvableAptPin {
  /** Package name exactly as apt named it, which is how the Dockerfile spelled it. */
  package: string;
  /** Version spec that no longer resolves, e.g. `0.8.1*`. */
  version: string;
}

/** apt's own error for a pinned version its index does not carry. A fixed format string in
 *  apt's source, so this is a stable error ID — the same class of invariant as nginx's
 *  `[emerg]` and apache's AH00526 above, and unlike BuildKit's wrapper wording, which a
 *  truncated DDEV output does not reliably carry. Task 75d8cbab is where that mattered: the
 *  stored failure was 618 chars of BuildKit detail with no `failed to solve` line anywhere in
 *  it, so isDdevBuildInputFailure returned false and a rolled-off pin hard-failed the task.
 *
 *  Deliberately NOT joined by apt's other resolution errors. `Unable to locate package` and
 *  `has no installation candidate` are also what a FAILED `apt-get update` produces, so they
 *  would route a host network problem to the implementing agent — the expensive direction.
 *  This one is unambiguous: apt found the package and only the pinned version is missing, so
 *  the index was fetched and the pin is the project's own.
 *
 *  Anchored on a WHITESPACE boundary rather than line start: BuildKit prefixes every line of
 *  a build step's output with its elapsed seconds, so the line reaching us reads
 *  `5.482 E: Version '0.8.1*' for '…' was not found` and a `^E:` anchor matches none of them. */
const APT_MISSING_VERSION_RE = /(?:^|\s)E: Version '([^']*)' for '([^']*)' was not found/gm;

/** Every version pin in a build failure that the package repo no longer offers, de-duplicated
 *  by package. Empty when apt reported no such error, which is the normal path. */
export function parseUnresolvableAptPins(output: string): UnresolvableAptPin[] {
  const pins = new Map<string, UnresolvableAptPin>();
  for (const match of output.matchAll(APT_MISSING_VERSION_RE)) {
    const pkg = match[2] ?? '';
    if (pkg) pins.set(pkg, { package: pkg, version: match[1] ?? '' });
  }
  return [...pins.values()];
}

/** True when a DDEV bring-up died on an apt version pin the repo has rolled off. */
export function isDdevAptPinFailure(errorMessage: string): boolean {
  return parseUnresolvableAptPins(errorMessage).length > 0;
}

/** Regex-safe form of one apt package name. `+` and `.` are both legal in a Debian package
 *  name (`libstdc++6`, `python3.12-venv`) and both are regex metacharacters. */
function escapeForRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `content` with the `=<version>` pin dropped from each named package, or null when none of
 * them is pinned in it.
 *
 * Only the packages apt NAMED are touched, and unpinning is the whole repair — there is no
 * version to bump TO. The pin breaks precisely because its repo does not archive: MEASURED on
 * task 75d8cbab, pgdg's trixie index offers pgvector 0.8.6/0.8.5/0.8.4 and nothing older, so
 * `postgresql-17-pgvector=0.8.1*` resolved when it was written and cannot now, and any
 * replacement pin rolls off the same way. Pins against archival sources — npm, PyPI, git tags,
 * Microsoft's Edge apt repo (184 debs across 39 majors) — are correct and durable, and are
 * never reached here because apt never complains about them.
 */
export function unpinAptPackages(content: string, packages: string[]): string | null {
  let out = content;
  for (const pkg of packages) {
    // The version spec runs to the next shell boundary: whitespace, or the backslash that
    // continues a Dockerfile line.
    out = out.replace(new RegExp(`(^|\\s)${escapeForRegex(pkg)}=[^\\s\\\\]+`, 'g'), `$1${pkg}`);
  }
  return out === content ? null : out;
}

/** VOLATILE: BuildKit's failure wording, not a contract. A miss only costs us today's
 *  behaviour (the step fails outright instead of looping back), never correctness, so it
 *  degrades gracefully — same trade as isDdevVersionConstraintFailure in ddev-runner. */
const BUILDKIT_FAILURE_RE = /did not complete successfully: exit code:|failed to solve/i;

/**
 * True when a DDEV bring-up failed inside the container image BUILD.
 *
 * That is the one class of DDEV failure the implementing agent can fix on its own, which is
 * why 07c-ddev-reconcile routes it back to implementation instead of failing the task: the
 * only mutable build inputs are the project's own `web-build`/`db-build` Dockerfiles and the
 * `*image_extra_packages` lists, all of them agent-authored. DDEV's own generated Dockerfile
 * carries `#ddev-generated` and is mounted read-only, so it cannot be the culprit.
 *
 * Host-level failures — an unsatisfiable `ddev_version_constraint`, a port collision, a
 * healthcheck timeout, a reaped container — never produce a BuildKit error and so keep the
 * hard-fail path that exposes Retry / Retry with AI. Our own pre-flight prefix counts too:
 * it is raised for exactly the same agent-authored files, before the build is even attempted.
 *
 * Caveat: callers truncate DDEV's output (07c keeps the last 1500 chars), so a build error
 * buried under a long tail can fall outside the text this sees. It then classifies as
 * host-level and hard-fails, which is the pre-existing behaviour rather than a new one.
 */
export function isDdevBuildInputFailure(errorMessage: string): boolean {
  return (
    errorMessage.includes(DDEV_BUILD_INPUT_PREFIX) ||
    BUILDKIT_FAILURE_RE.test(errorMessage) ||
    isDdevAptPinFailure(errorMessage)
  );
}

/** Fatal, config-caused errors from the daemons inside the web/db containers, keyed on ERROR
 *  IDs and fatal-level tags rather than on prose: nginx's `[emerg]` level, apache's AH00526,
 *  php-fpm's configuration-load failure and its pool-fatal form. Each one means a file the
 *  implementation authored under `.ddev/` is wrong. They only ever appear here because
 *  `ddevFailureMessage` captures the container logs into the error — DDEV's own output never
 *  contains them. */
const CONTAINER_CONFIG_ERROR_RE =
  /nginx: \[emerg\]|AH00526|Syntax error on line \d+ of|failed to load configuration file|\[pool [^\]]*\] cannot/i;

/** The `[emerg]` shapes nginx raises for HOST problems rather than for the project's config:
 *  a port already bound, a privilege it lacks. Editing `.ddev/` cannot fix those, so they
 *  keep the hard-fail path. This exclusion is deliberately the conservative direction — a
 *  wrong "agent-fixable" burns a whole fix round, while a wrong "host-level" only returns us
 *  to the behaviour we already had. */
const CONTAINER_HOST_LEVEL_RE = /bind\(\) to |Address already in use|Permission denied/i;

/**
 * True when a DDEV bring-up failed because a webserver/PHP config the implementation wrote
 * was rejected by the container, as proven by the captured container logs.
 *
 * Both patterns are applied PER LINE, not to the whole message. Every host-level shape above
 * is emitted by the same daemon on the same line as the `[emerg]` that carries it
 * (`nginx: [emerg] bind() to 0.0.0.0:80 failed (98: Address already in use)`), so line
 * scoping costs the exclusion nothing — while testing the whole blob let an unrelated
 * "Permission denied" veto a real config error from anywhere in the message. Task f33d410a
 * is where that mattered: the captured web log carried `touch: cannot touch …: Permission
 * denied` from the project's own entrypoint, forty lines away from anything nginx said.
 */
export function isDdevContainerConfigFailure(errorMessage: string): boolean {
  return errorMessage
    .split('\n')
    .some((line) => CONTAINER_CONFIG_ERROR_RE.test(line) && !CONTAINER_HOST_LEVEL_RE.test(line));
}

/** DDEV's report that a container's PID 1 RETURNED, as opposed to one that stayed unhealthy
 *  or timed out waiting — the discriminator for "/start.sh aborted" rather than "the app
 *  inside is unwell". */
const CONTAINER_EXITED_RE = /\bcontainer exited\b/i;

/** DDEV's own name for the directory it sources into the web container's entrypoint. It
 *  appears in a captured log because `/start.sh` runs under `set -x` and traces the path of
 *  every script it sources, so its presence proves the project's OWN hook ran — the one
 *  piece of agent-authored code on that path. Same constant the entrypoint guard keys on. */
const ENTRYPOINT_TRACE_RE = /web-entrypoint\.d\//;

/** A command that FAILED inside the container's start-up trace. Kept to the three strerror
 *  texts a wrong entrypoint actually produces; a container killed for a host reason (OOM,
 *  a reaped runner) prints none of them, which is what stops this classifying those as the
 *  agent's to fix. */
const ENTRYPOINT_COMMAND_FAILURE_RE =
  /: (Permission denied|Operation not permitted|command not found)\b/i;

/**
 * True when the project's own `web-entrypoint.d` hook aborted the web container at RUNTIME —
 * as opposed to the static breakage {@link findDdevEntrypointBreakage} catches before boot.
 *
 * The entrypoint guard only sees what a script cannot do unprivileged; it cannot see what a
 * script did to the workspace on an EARLIER boot. Task f33d410a is the shape it misses: a hook
 * that `sudo chown`s a file to www-data and then bare-`touch`es it succeeds the first time and
 * dies with EACCES on every start after that. All three conditions are required because any
 * one alone over-reaches — "container exited" also covers an OOM kill, and the trace line
 * alone only proves the hook ran, not that it failed.
 */
export function isDdevEntrypointRuntimeFailure(errorMessage: string): boolean {
  return (
    CONTAINER_EXITED_RE.test(errorMessage) &&
    ENTRYPOINT_TRACE_RE.test(errorMessage) &&
    ENTRYPOINT_COMMAND_FAILURE_RE.test(errorMessage)
  );
}

/** DDEV's own report of a `hooks:` task that failed, both halves on one line: the task
 *  DESCRIPTION (`Exec command '<cmd>' in container/service '<svc>'` for an `exec`,
 *  `Exec command '<cmd>' on the host` for an `exec-host`) under the `task failed` its runner
 *  wraps a non-zero one in. Both format strings read out of the shipped `ddev` binary
 *  (v1.25.3): `Task failed: %v: %v`, `task failed: %v`, `Exec command '%s' in
 *  container/service '%s'`, `Exec command '%s' on the host (%s)`.
 *
 *  VOLATILE wording, same trade as BUILDKIT_FAILURE_RE: a miss only returns us to today's
 *  hard-fail path, never to a wrong answer. Matched per line so the description and the
 *  failure verdict have to belong to the same event — a healthy hook DDEV merely narrates
 *  cannot borrow a failure word from somewhere else in the blob. */
const DDEV_HOOK_FAILURE_RE =
  /task failed:.*\bExec command '[^']*' (?:in container\/service '[^']*'|on the host\b)/i;

/**
 * True when a DDEV bring-up died on one of the project's own `hooks:` entries.
 *
 * `hooks:` exist only in agent-authored `.ddev/*.yaml` — DDEV generates none — so a failed
 * hook task is by construction the implementation's to fix, and no retry clears it: the hook,
 * its script and `fail_on_hook_fail` are all still there on the next attempt. Nothing else
 * catches this. The pre-flight guards read the build Dockerfiles, the webserver confs and
 * `.ddev/web-entrypoint.d/`; a hook script lives wherever the agent put it (task 4ce9b4e1:
 * `.ddev/scripts/`) and runs in whichever service the hook names (there: `db`).
 *
 * Task 4ce9b4e1 is the shape: a `post-start` hook on the db service exited 1 because the
 * mariadb init file it depends on could not `LOAD_FILE('/proc/self/environ')` and recorded a
 * failure outcome the hook then refused to start on. With `fail_on_hook_fail: true` that
 * failed every `ddev restart`, and 07c hard-failed the task at round 2 of 5.
 */
export function isDdevHookFailure(errorMessage: string): boolean {
  return errorMessage.split('\n').some((line) => DDEV_HOOK_FAILURE_RE.test(line));
}

/**
 * Every DDEV failure the implementing agent can fix on its own, and therefore the whole of
 * what 07c-ddev-reconcile routes back to implementation: a bad image-build input, a
 * webserver/PHP config the container refused to load, a `.ddev/` YAML file that does not
 * parse, the nginx include guard's verdict, a web-entrypoint script that cannot run
 * unprivileged, one that aborted at runtime, or a `hooks:` task that failed the boot.
 *
 * Everything else — an unsatisfiable version constraint, a port collision, a reaped runner,
 * an OOM — keeps the hard-fail path that exposes Retry / Retry with AI, because looping the
 * implementation step would burn a round to arrive at exactly the same failure.
 */
export function isDdevAgentFixableFailure(errorMessage: string): boolean {
  return (
    isDdevBuildInputFailure(errorMessage) ||
    isDdevContainerConfigFailure(errorMessage) ||
    isDdevEntrypointRuntimeFailure(errorMessage) ||
    isDdevHookFailure(errorMessage) ||
    errorMessage.includes(DDEV_NGINX_INCLUDE_PREFIX) ||
    errorMessage.includes(DDEV_ENTRYPOINT_PREFIX) ||
    errorMessage.includes(DDEV_CONFIG_YAML_PREFIX)
  );
}
