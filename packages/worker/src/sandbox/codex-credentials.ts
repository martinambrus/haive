import { logger } from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { CLI_AUTH_PROBE_UNKNOWN, CliAuthRetryableError } from './cli-auth-errors.js';
import {
  DEFAULT_RUN_TIMEOUT_MS,
  defaultDockerRunner,
  type DockerRunner,
  type DockerRunResult,
  type DockerRunOpts,
  type DockerVolumeMount,
} from './docker-runner.js';
import { SANDBOX_CORE_IMAGE } from './image-composer.js';
import { listSandboxesForInvocation } from './sandbox-kill.js';
import { shellQuote } from './shell-quote.js';

const log = logger.child({ module: 'codex-credentials' });

const HELPER_TIMEOUT_MS = 60_000;
export const CODEX_AUTH_MAX_BYTES = 256 * 1024;
export const CODEX_AUTH_MAX_DEPTH = 64;

// The permanent volume is mounted only behind a root-only parent. Neither
// the provider wrapper nor the agent gets a writable permanent CLI home.
const LOGIN = '/root/haive-login';
export interface CodexScope {
  volume: string;
  active?: readonly string[];
  taskId?: string;
  waitMs?: number;
  maxAuthBytes?: number;
  maxAuthDepth?: number;
  guard?: (taskId?: string, signal?: AbortSignal) => DockerRunOpts['guardCreate'];
  signal?: AbortSignal;
}
export interface CodexLogin {
  apiKey?: boolean;
  taskId: string;
  invocationId: string;
  sequence?: { timeoutMs: number; runner?: DockerRunner; admitted?: boolean };
  withLock<T>(
    run: (scope?: CodexScope) => Promise<T>,
    mode: 'check' | 'refresh' | 'mirror',
    signal?: AbortSignal,
  ): Promise<T>;
}

type Owner = Pick<CodexLogin, 'taskId' | 'invocationId'>;
export function codexHelperLabels(owner?: Owner) {
  // Stop, DAG cancellation and RAM accounting select haive.task.id or
  // haive.invocation.id. Only the boot reaper selects these labels.
  return {
    'haive.credential-helper': owner?.taskId ?? 'maintenance',
    ...(owner ? { 'haive.credential-invocation': owner.invocationId } : {}),
  };
}

// Docker can report no container both before create and after --rm.
// Cover the entire interval until publication finishes, including Stop
// and gaps between sequential steps. A crash leaves the durable claim.
const heldClaims = new Set<string>();

// A sequential invocation has one billed trace. Admission must happen
// before its first step or a late defer would replay completed side effects.
export async function withCodexSequence<T>(
  mounts: readonly DockerVolumeMount[],
  launches: number,
  timeoutMs: number | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const mount = mounts.find((m) => m.codexLogin);
  const login = mount?.codexLogin;
  if (!mount || !login) return run();
  login.sequence = {
    // Each process gets its own kill budget and launch allowance. The
    // decision already adds the last process's launch allowance.
    timeoutMs:
      launches * (timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS) + (launches - 1) * LAUNCH_ALLOWANCE_MS,
  };
  try {
    return await run();
  } finally {
    const runner = login.sequence.runner;
    delete login.sequence;
    if (runner) await releaseCodexClaim(mount, runner, login.invocationId);
  }
}

export async function releaseCodexClaim(
  mount: DockerVolumeMount,
  runner: DockerRunner,
  claim: string,
) {
  heldClaims.add(claim);
  if (mount.codexLogin?.sequence) return;
  await finishClaim(mount.source, runner, claim, mount.codexLogin);
}

async function finishClaim(
  volume: string,
  runner: DockerRunner,
  claim: string,
  login?: CodexLogin,
) {
  try {
    if (await runner.volumeExists(volume, { throwOnFailure: true })) {
      const published = await mirrorCodexCredentials(volume, runner, claim, login);
      if (login && published !== true)
        log.warn({ volume, claim }, 'Codex publication still owed on the next login check');
    }
  } catch (err) {
    log.warn({ err, volume }, 'failed to inspect Codex volume before mirror');
  } finally {
    heldClaims.delete(claim);
  }
}

export async function liveCodexClaims(
  rows: readonly { id: string; endedAt: Date | null; supersededAt: Date | null }[],
  list = listSandboxesForInvocation,
): Promise<string[]> {
  const live = await Promise.all(
    rows.map(async (row) => {
      if (row.endedAt || row.supersededAt) return [];
      if (heldClaims.has(row.id)) return [row.id];
      // An unavailable daemon is not proof of death. The deadline still applies.
      const containers = await list(row.id);
      return containers?.length === 0 && !heldClaims.has(row.id) ? [] : [row.id];
    }),
  );
  return live.flat();
}

function credentialMounts(volume: string, target: string, scope?: CodexScope): DockerVolumeMount[] {
  return [
    { source: volume, target, readOnly: false },
    ...(scope ? [{ source: scope.volume, target: LOGIN, readOnly: false }] : []),
  ];
}

// Harvest has already released the task mirror's flock. A bad permanent path must
// retain the task copy, so it cannot share the exit for invalid task credentials.
export function lockCodexLoginForPublication(volume: string): string {
  return lockCredentials('/dst', { volume }, true, false, 92).trimEnd();
}

// One order everywhere: cliAuthScope advisory lock, permanent login flock
// (8), task flock (9). Task-only repair, ensure and harvest mirror need
// only the last flock and never acquire an earlier lock from inside it.
/** Runs only over a Docker auth volume, never over repository paths. */
function lockCredentials(
  root: string,
  scope?: CodexScope,
  checkLogin = false,
  repair = false,
  invalidPathExit = 91,
): string {
  const acquire = (dir: 'root' | 'login', fd: 8 | 9) => `
regular_or_absent "$${dir}/.auth-mirror.lock" || exit ${invalidPathExit}
exec ${fd}>>"$${dir}/.auth-mirror.lock"
flock -x ${scope?.waitMs ? '-w ' + scope.waitMs / 1000 : '-n'} -E ${CODEX_LOGIN_BUSY} ${fd} || {
  status=$?
  trap - EXIT
  [ "$status" = ${CODEX_LOGIN_BUSY} ] && exit ${CODEX_LOGIN_BUSY}
  exit 92
}
regular_or_absent "$${dir}/auth.json" || exit ${invalidPathExit}
for orphan in "$${dir}"/.auth-mirror-*; do
  [ ! -L "$orphan" ] && [ -f "$orphan" ] || continue
  rm -f -- "$orphan"
done
`;
  const start =
    `set -eu
root=${shellQuote(root)}
regular_or_absent() { [ ! -L "$1" ] && { [ ! -e "$1" ] || [ -f "$1" ]; }; }
login=${scope && !checkLogin ? shellQuote(LOGIN) : '"$root"'}
` + (scope ? acquire('login', 8) : '');
  if (checkLogin) return start + 'cred="$login"\n';
  return (
    start +
    acquire('root', 9) +
    `
rm -f -- "$root"/.auth-seed-*
cred="$root/.haive-cred"
[ ! -L "$cred" ] || exit 91
if [ -e "$cred" ]; then [ -d "$cred" ] || exit 91; fi
refuse_copy() {
  ${
    repair
      ? `# A concurrent rotation belongs to the next attempt.
  [ ! "$cred/auth.json" -nt "$1" ] || exit 92
  # A live file refused by size is removed only while it is still the file that was measured;
  # a rotation renamed over it after the stat has another inode.
  if [ -n "\${2:-}" ] && [ "$(stat -c '%s %i %Y' -- "$1" 2>/dev/null)" != "$2" ]; then exit 92; fi
  rm -f -- "$cred/auth.json" "$root/auth.json" || exit 92`
      : ''
  }
  exit "\${3:-91}"
}
# Reject a large source before even the first snapshot. A failed stat is retryable.
check_size() {
  meta=$(stat -c '%s %i %Y' -- "$1") || exit 92
  [ "\${meta%% *}" -le ${scope?.maxAuthBytes ?? CODEX_AUTH_MAX_BYTES} ] || refuse_copy "$1" "$meta"
}
`
  );
}

const seed = `
# A reconciled task root can have the same timestamp as a spent copy.
# Ordinary task-only ensure still requires a strictly newer root.
seed_needed() {
  [ -L "$cred/auth.json" ] || [ ! -e "$cred/auth.json" ] ||
    [ "$1" -nt "$cred/auth.json" ] ||
    { [ "\${prefer_root:-0}" = 1 ] && [ ! "$cred/auth.json" -nt "$1" ]; }
}
mkdir -p "$cred"
for file in "$cred/auth.json" "$cred/auth.lock"; do
  if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then rm -rf -- "$file"; fi
done
chown -h 1000:1000 "$cred"
if [ -f "$root/auth.json" ] && seed_needed "$root/auth.json"; then
  tmp=$(mktemp "$root/.auth-seed-XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  check_size "$root/auth.json"
  cp -p "$root/auth.json" "$tmp"
  chown -h 1000:1000 "$tmp"
  if [ -e "$cred/auth.json" ] || [ -L "$cred/auth.json" ]; then
    if seed_needed "$tmp"; then mv -fT -- "$tmp" "$cred/auth.json"; fi
  else
    ln -T "$tmp" "$cred/auth.json" 2>/dev/null || true
  fi
  rm -f -- "$tmp"
fi
for file in "$cred/auth.json" "$cred/auth.lock"; do
  if [ -f "$file" ]; then chown -h 1000:1000 "$file"; fi
done
`;

const mirror = `
regular_or_absent "$cred/auth.json" || exit 91
[ -f "$cred/auth.json" ] || exit 0
if [ -e "$root/auth.json" ] && [ ! "$cred/auth.json" -nt "$root/auth.json" ]; then exit 0; fi
tmp=$(mktemp "$root/.auth-mirror-XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
check_size "$cred/auth.json"
cp -a "$cred/auth.json" "$tmp"
[ -f "$tmp" ] && [ ! -L "$tmp" ] || exit 91
chown -h 1000:1000 "$tmp"
chmod 600 "$tmp"
if [ ! -e "$root/auth.json" ] || [ "$tmp" -nt "$root/auth.json" ]; then
  mv -f -- "$tmp" "$root/auth.json"
fi
`;

export type CodexAuthLimits = Pick<CodexScope, 'maxAuthBytes' | 'maxAuthDepth'>;

// Keep this self-contained. The worker and the offline helper run this same
// scanner before JSON.parse, including when a string contains braces or escapes.
export function withinCodexAuthDepth(raw: string, limit: number): boolean {
  let depth = 0,
    quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '[' || c === '{')) {
      if (++depth > limit) return false;
    } else if (!quoted && (c === ']' || c === '}')) depth--;
  }
  return true;
}

// Exit 92 also covers transient I/O failures. Only a verdict on the permanent
// bytes calls for a new login. The reserve helper suppresses stderr.
export const CODEX_INVALID_LOGIN = 'codex_invalid_permanent_login';
export const CODEX_LOGIN_REQUIRED =
  'The permanent Codex auth.json is invalid. This account needs a new login.';
export function invalidPermanentLogin(result: DockerRunResult): boolean {
  return !result.timedOut && result.exitCode === 92 && result.stdout === CODEX_INVALID_LOGIN;
}

// Bound the read itself too: an agent may grow its file after the size check.
function authReader(scope?: CodexAuthLimits) {
  return String.raw`
const withinDepth = (raw) => (${withinCodexAuthDepth.toString()})(raw, ${scope?.maxAuthDepth ?? CODEX_AUTH_MAX_DEPTH});
function invalidAuth(code) {
  if (code === 92) fs.writeSync(1, "${CODEX_INVALID_LOGIN}");
  process.exit(code);
}
function readAuth(fd, invalid = 91) {
  const bytes = Buffer.alloc(${scope?.maxAuthBytes ?? CODEX_AUTH_MAX_BYTES} + 1);
  let length = 0;
  while (length < bytes.length) {
    const n = fs.readSync(fd, bytes, length, bytes.length - length);
    if (!n) break;
    length += n;
  }
  if (length === bytes.length) invalidAuth(invalid);
  const raw = bytes.toString("utf8", 0, length);
  if (!withinDepth(raw)) invalidAuth(invalid);
  return raw;
}
`;
}

export const CODEX_ACCOUNT_CHANGED = 95;

// Both publication paths validate the actual temp beside the permanent auth.json.
// Reading the task file earlier does not protect against a replacement before cp.
// Only bytes we could read get a structural verdict. An unreadable destination
// says nothing about the task copy, so keep it and retry.
export function codexPublicationCheck(requireLogin: boolean, scope?: CodexAuthLimits): string {
  return `node -e ${shellQuote(`
    const fs = require("node:fs");
    ${authReader(scope)}
    function tokens(path, destination) {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      try {
        const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        if (!fs.fstatSync(fd).isFile()) process.exit(92);
        return JSON.parse(readAuth(fd, destination ? 92 : 91))?.tokens;
      } catch (error) {
        if (destination && error.code === "ENOENT") return;
        if (error instanceof SyntaxError) invalidAuth(destination ? 92 : 91);
        process.exit(92);
      }
    }
    // Same nonempty tokens.account_id as CODEX_CREDENTIAL_FILE.extract.
    function account(t) {
      return typeof t?.account_id === "string" && t.account_id ? t.account_id : null;
    }
    // Decode locally for continuity only. No signature verification or network lookup.
    function claim(jwt, invalid) {
      if (jwt === undefined) return null;
      try {
        const parts = jwt.split(".");
        if (parts.length !== 3) invalidAuth(invalid);
        const bytes = parts.map(part => {
          const decoded = Buffer.from(part, "base64url");
          if (!part || decoded.toString("base64url") !== part) invalidAuth(invalid);
          return decoded;
        });
        const decoder = new TextDecoder("utf-8", { fatal: true });
        function object(data) {
          const raw = decoder.decode(data);
          if (!withinDepth(raw)) invalidAuth(invalid);
          const value = JSON.parse(raw);
          if (!value || typeof value !== "object" || Array.isArray(value)) invalidAuth(invalid);
          return value;
        }
        object(bytes[0]);
        const id = object(bytes[1])["https://api.openai.com/auth"]?.chatgpt_account_id;
        if (id === undefined) return null;
        if (typeof id !== "string" || !id) invalidAuth(invalid);
        return id;
      } catch {
        // Never allow a decoder or parser diagnostic to include credential bytes.
        invalidAuth(invalid);
      }
    }
    const copy = tokens(process.argv[1], false);
    if (typeof copy?.access_token !== "string" || !copy.access_token)
      process.exit(${requireLogin ? 91 : 3});
    const path = require("node:path");
    const login = tokens(path.join(path.dirname(process.argv[1]), "auth.json"), true);
    if (account(copy) !== account(login)) process.exit(${CODEX_ACCOUNT_CHANGED});
    for (const field of ["access_token", "id_token"]) {
      if (claim(copy[field], 91) !== claim(login?.[field], 92)) process.exit(${CODEX_ACCOUNT_CHANGED});
    }
  `)}`;
}

// Both endpoints are volume roots. Snapshot the task file without following
// links and apply the harvest's parse and mtime guards inside the container.
// On equal mtimes the permanent copy wins, including a coarse-clock recopy.
const carry = (requireLogin = false, scope?: CodexScope) => `
carry() (
  set -eu
  from=$1
  to=$2
  regular_or_absent "$from/auth.json" && regular_or_absent "$to/auth.json" || exit 91
  [ -f "$from/auth.json" ] || exit ${requireLogin ? 91 : 0}
  if [ -e "$to/auth.json" ] && [ ! "$from/auth.json" -nt "$to/auth.json" ]; then
    [ "$from" = "$login" ] && [ ! "$to/auth.json" -nt "$from/auth.json" ] || exit 0
    cmp -s "$from/auth.json" "$to/auth.json" && exit 0
  fi
  tmp=$(mktemp "$to/.auth-mirror-XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  check_size "$from/auth.json"
  cp -a "$from/auth.json" "$tmp"
  [ ! -L "$tmp" ] && [ -f "$tmp" ] || exit 91
  if [ "$to" = "$login" ]; then
    ${codexPublicationCheck(requireLogin, scope)} "$tmp" || {
      s=$?
      ${requireLogin ? '' : '[ "$s" = 3 ] && exit 0'}
      [ "$s" = 91 ] || [ "$s" = ${CODEX_ACCOUNT_CHANGED} ] || exit 92
      refuse_copy "$tmp" "" "$s"
    }
  fi
  chown -h 1000:1000 "$tmp"
  chmod 600 "$tmp"
  if [ ! -e "$to/auth.json" ] || [ "$tmp" -nt "$to/auth.json" ] ||
     { [ "$from" = "$login" ] && [ ! "$to/auth.json" -nt "$tmp" ]; }; then
    mv -fT -- "$tmp" "$to/auth.json"
  fi
)
`;
const mirrorTask = `(
${mirror}
)
`;
const publish = 'carry "$root" "$login"\n';
const reconcile =
  carry() +
  mirrorTask +
  publish +
  `carry "$login" "$root"
(
prefer_root=1
${seed}
)
`;

// docker create, network connect and teardown have separate budgets. Codex
// itself can rotate 60 s *before* exp, so include both in the overlap test.
const LAUNCH_ALLOWANCE_MS = 60_000;
export const CODEX_LOGIN_BUSY = 93;
const CODEX_NOT_DUE = 94;
export class CodexLoginBusyError extends CliAuthRetryableError {
  constructor(
    readonly retryAfterMs?: number,
    readonly reason: 'renewal' | 'checking' = retryAfterMs ? 'renewal' : 'checking',
  ) {
    super('cli_auth_busy');
    this.name = 'CodexLoginBusyError';
  }
}

// Codex can exit successfully without refreshing. Check the persisted access
// token inside the helper, keeping even parse errors and CLI diagnostics private.
function credentialDecision(
  checkOnly: boolean,
  timeoutMs: number,
  claim = '',
  command = 'codex',
  scope?: CodexScope,
): string {
  return `
regular_or_absent "$cred/auth.json" || exit 91
verdict=skip
if [ -f "$cred/auth.json" ]; then
verdict=$(node - "$cred" "$login" ${shellQuote(claim)} ${shellQuote(String(timeoutMs))} <<'NODE'
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const [cred, root, claim, budget] = process.argv.slice(2);
const checkOnly = ${checkOnly};
const live = ${JSON.stringify(scope?.active ?? null)};
const lifetime = Number(budget) + ${LAUNCH_ALLOWANCE_MS};
const file = cred + '/auth.json';
const dueMs = 60_000;

${authReader(scope)}
function expiry() {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) process.exit(91);
    const raw = readAuth(fd);
    try {
      const token = JSON.parse(raw)?.tokens?.access_token;
      if (typeof token !== 'string') return null;
      const parts = token.split('.');
      if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return null;
      const exp = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))?.exp;
      return Number.isFinite(exp) && Number.isSafeInteger(Math.floor(exp * 1000)) ? exp * 1000 : null;
    } catch { return null; }
  } finally { fs.closeSync(fd); }
}

// A worker death may lose the mirror,
// so put the deadline in the name and never read the marker's contents.
function hasActiveRun() {
  let active = false;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    // A publish obligation outlives both the invocation row and its deadline.
    // The core drain retires it after publication or a refused copy.
    if (/^[.]haive-codex-run-[a-f0-9-]{36}-owed-/.test(name)) {
      active = true;
      continue;
    }
    const match = /^[.]haive-codex-run-([a-f0-9-]{36})-([0-9]+)$/.exec(name);
    if (!match) continue;
    const deadline = Number(match[2]);
    if (match[1] !== claim && (!live || live.includes(match[1])) &&
        Number.isSafeInteger(deadline) && deadline > Date.now()) active = true;
    else fs.unlinkSync(root + '/' + name);
  }
  return active;
}

async function refresh() {
  const active = hasActiveRun();
  if (process.getuid() === 0 && !checkOnly && ${!scope}) {
    process.setgroups([]);
    process.setgid(1000);
    process.setuid(1000);
  }
  if (!Number.isSafeInteger(lifetime) || lifetime < 0) throw Error();
  const exp = expiry();
  if (exp === null) return { action: 'skip' };
  const remaining = exp - Date.now();
  const seconds = Math.floor(remaining / 1000);
  if (active && remaining < lifetime + dueMs) return { action: 'wait', seconds };
  // A short, safe sibling must not wait into an active agent's refresh window.
  if (checkOnly || active || remaining > 300_000) return { action: 'skip', seconds };
  // BullMQ owns the wait. Release both locks and the lane, then read
  // the login again on pickup: it may have rotated in the meantime.
  if (remaining > dueMs) return { action:'due',seconds: Math.ceil(remaining / 1000) };
  ${
    scope || checkOnly
      ? "return { action:'rotate', seconds };"
      : `
  const home = fs.mkdtempSync(require('node:os').tmpdir() + '/codex-refresh-');
  try {
    for (const name of ['auth.json', 'auth.lock']) {
      const path = cred + '/' + name;
      const stat = fs.lstatSync(path, { throwIfNoEntry: false });
      if (stat ? !stat.isFile() : name !== 'auth.lock') throw Error();
      fs.symlinkSync(path, home + '/' + name);
    }
    const { HAIVE_CODEX_ENV, ...base } = process.env;
    const result = spawnSync(${JSON.stringify(command)}, ['mcp', 'list'], {
      env: { ...base, ...JSON.parse(HAIVE_CODEX_ENV ?? '{}'), HOME: home, CODEX_HOME: home },
      cwd: home, stdio: 'ignore', timeout: 30_000, killSignal: 'SIGKILL',
    });
    if (result.error || result.status !== 0) throw Error();
    const next = expiry();
    if (next === null || next === exp || next - Date.now() <= dueMs) throw Error();
    return { action: 'refreshed', seconds };
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  `
  }
}
refresh().then(({ action, seconds }) => {
  // Still under fd 9. Even a far run counts if a longer sibling arrives.
  if (claim && seconds !== undefined && (action==='skip'||action==='refreshed'||action==='rotate')) {
    process.stdout.write(String(Date.now() + lifetime) + ':');
  }
  process.stdout.write(seconds === undefined ? action : action + ' ' + seconds);
}).catch(() => { process.exitCode = 1; });
NODE
) || exit 91
# Only the parent can reach the permanent volume after the uid drop.
case "$verdict" in
  *:*)
    deadline=\${verdict%%:*}
    verdict=\${verdict#*:}
    case "$deadline" in ''|*[!0-9]*) exit 91 ;; esac
    (set -C; : > "$login/.haive-codex-run-"${shellQuote(claim + (scope?.taskId ? '-owed-' + scope.taskId : ''))}-"$deadline")
    ;;
esac
fi
`;
}

export function codexCredentialScript(
  mode: 'ensure' | 'mirror' | 'refresh' | 'check' | 'reserve',
  root = '/auth',
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  claim = '',
  command = 'codex',
  scope?: CodexScope,
  // Only the owed-publication drain demands a login: its marker says a rotation exists. A
  // mirror at release has nothing to publish for a signed-out login.
  requireLogin = false,
): string {
  if (claim && !/^[a-f0-9-]{36}$/.test(claim)) throw new Error('Invalid Codex run id');
  const lock = lockCredentials(
    root,
    scope,
    mode === 'check' && !!scope,
    mode === 'mirror' && !!scope && requireLogin,
  );
  if (mode === 'ensure') return lock + seed;
  if (mode === 'mirror') {
    const release = claim ? `rm -f -- "$login"/.haive-codex-run-${shellQuote(claim)}-*\n` : '';
    return (
      lock + (scope ? carry(requireLogin, scope) + mirrorTask + publish : mirrorTask) + release
    );
  }
  const decision =
    'exec 2>/dev/null\n' +
    lock +
    (scope && mode !== 'check' ? reconcile : '') +
    credentialDecision(mode === 'check', timeoutMs, claim, command, scope) +
    `printf '%s' "$verdict"\n`;
  if (mode === 'check' || mode === 'reserve') return decision;
  return (
    decision +
    `case "$verdict" in
  "wait "*) exit ${CODEX_LOGIN_BUSY} ;;
  "due "*) exit ${CODEX_NOT_DUE} ;;
  "refreshed "*) ;;
  skip|"skip "*) exit 0 ;;
  *) exit 91 ;;
esac
` +
    mirror
  );
}

// Write the obligation into the claim name at admission. If even the advisory
// lock is unavailable at release, no second write is needed to make it durable.
// The permanent volume supplies ids only. The caller derives the task volume
// and verifies its provenance before allowing a carry.
export async function drainCodexPublications(
  scope: CodexScope,
  runner: DockerRunner,
  verify: (taskId: string) => Promise<string | null>,
  live: () => Promise<string[]>,
  owner?: Owner,
) {
  const list = await runner
    .run({
      image: SANDBOX_CORE_IMAGE,
      entrypoint: '',
      user: 'root',
      network: 'none',
      labels: codexHelperLabels(owner),
      signal: scope.signal,
      guardCreate: scope.guard?.(undefined, scope.signal),
      mounts: [{ source: scope.volume, target: '/auth', readOnly: false }],
      cmd: [
        'sh',
        '-c',
        lockCredentials('/auth', scope, true) +
          `
for f in "$login"/.haive-codex-run-*-owed-*; do
  [ ! -L "$f" ] && [ -f "$f" ] || continue
  printf '%s\\n' "\${f##*/}"
done
`,
      ],
      timeoutMs: HELPER_TIMEOUT_MS,
    })
    .catch((err) => {
      if (err instanceof CodexLoginBusyError) throw err;
      log.warn({ err, volume: scope.volume }, 'Failed to list pending Codex publications');
      return null;
    });
  scope.signal?.throwIfAborted();
  if (list?.exitCode === CODEX_LOGIN_BUSY) throw new CodexLoginBusyError();
  if (!list || list.exitCode !== 0 || list.timedOut) return false;
  let busy = false;
  for (const name of list.stdout.trim().split('\n')) {
    const match = /^[.]haive-codex-run-([a-f0-9-]{36})-owed-([a-f0-9-]{36})-([0-9]+)$/.exec(name);
    if (!match) continue;
    const id = match[1]!,
      taskId = match[2]!,
      deadline = match[3]!;
    scope.active ??= await live();
    if (heldClaims.has(id) || (scope.active.includes(id) && Number(deadline) > Date.now()))
      continue;
    const helper = {
      image: SANDBOX_CORE_IMAGE,
      entrypoint: '',
      user: 'root',
      network: 'none',
      labels: codexHelperLabels({ taskId, invocationId: id }),
      signal: scope.signal,
      timeoutMs: HELPER_TIMEOUT_MS,
    } as const;
    // Only a definite verdict on the copy clears the marker. A Docker, disk or database fault
    // keeps it owed: clearing it would admit the next run on the spent refresh token.
    let reason: string;
    let result: DockerRunResult | undefined;
    try {
      const volume = await verify(taskId);
      scope.signal?.throwIfAborted();
      if (volume) {
        result = await runner.run({
          ...helper,
          guardCreate: scope.guard?.(taskId, scope.signal),
          mounts: credentialMounts(volume, '/auth', scope),
          cmd: [
            'sh',
            '-c',
            codexCredentialScript('mirror', '/auth', undefined, id, undefined, scope, true),
          ],
        });
        scope.signal?.throwIfAborted();
        if (
          (result.exitCode !== 91 && result.exitCode !== CODEX_ACCOUNT_CHANGED) ||
          result.timedOut
        ) {
          checkCredentialResult(result);
          continue;
        }
        reason =
          result.exitCode === CODEX_ACCOUNT_CHANGED
            ? 'codex_account_changed'
            : 'invalid login copy';
      } else reason = 'volume gone';
    } catch (err) {
      scope.signal?.throwIfAborted();
      if (err instanceof CodexLoginBusyError) {
        busy = true;
        continue;
      }
      // verify's own refusal: the copy's provider row is gone or changed, or its history is refused.
      if (!(err instanceof CliAuthRetryableError) || err.code !== CLI_AUTH_PROBE_UNKNOWN) {
        log.warn(
          { taskId, invocationId: id, err, ...(result && helperDiagnostics(result)) },
          'Codex login publication failed; marker kept',
        );
        busy = true;
        continue;
      }
      reason = 'verification refused';
    }
    // Only the verified mirror may repair task bytes. This helper touches the marker alone.
    result = undefined;
    try {
      result = await runner.run({
        ...helper,
        guardCreate: scope.guard?.(undefined, scope.signal),
        mounts: [{ source: scope.volume, target: '/auth', readOnly: false }],
        cmd: [
          'sh',
          '-c',
          lockCredentials('/auth', scope, true) + 'rm -f -- "$login"/' + shellQuote(name),
        ],
      });
      scope.signal?.throwIfAborted();
      checkCredentialResult(result);
    } catch (err) {
      scope.signal?.throwIfAborted();
      if (!(err instanceof CodexLoginBusyError))
        log.warn(
          { taskId, invocationId: id, err, ...(result && helperDiagnostics(result)) },
          'Codex marker removal failed; marker kept',
        );
      busy = true;
      continue;
    }
    if (reason === 'volume gone')
      log.warn({ taskId, invocationId: id }, 'Codex task volume gone before publication');
    else log.error({ taskId, reason }, 'Cleared unpublished Codex login marker');
  }
  if (busy) throw new CodexLoginBusyError();
  return true;
}

export async function codexLoginBusy(...args: Parameters<typeof codexLoginWait>): Promise<boolean> {
  return !!(await codexLoginWait(...args));
}

export async function codexLoginWait(
  volume: string,
  timeoutMs: number | undefined,
  runner: DockerRunner = defaultDockerRunner,
  login?: CodexLogin,
): Promise<false | 'checking' | 'renewal'> {
  if (login?.apiKey) return false;
  const check = async (scope?: CodexScope) => {
    // A pickup can precede volume creation or repair. The check in the actual
    // launch helper below remains authoritative even if this hint is unavailable.
    if (login && !scope) return false;
    const source = scope?.volume ?? volume;
    if (!(await runner.volumeExists(source))) return false;
    const result = await runner.run({
      image: SANDBOX_CORE_IMAGE,
      entrypoint: '',
      user: 'root',
      network: 'none',
      pull: 'never',
      signal: scope?.signal,
      guardCreate: scope?.guard?.(undefined, scope.signal),
      labels: codexHelperLabels(login),
      cmd: ['sh', '-c', codexCredentialScript('check', '/auth', timeoutMs, '', undefined, scope)],
      mounts: [{ source, target: '/auth', readOnly: false }],
      timeoutMs: HELPER_TIMEOUT_MS,
    });
    if (result.exitCode === CODEX_LOGIN_BUSY) return 'checking' as const;
    if (result.exitCode === 0 && result.stdout.startsWith('wait ')) return 'renewal' as const;
    return false as const;
  };
  try {
    return await (login ? login.withLock(check, 'check') : check());
  } catch (err) {
    if (err instanceof CodexLoginBusyError) return err.reason;
    throw err;
  }
}

// The advisory guard pins both volumes at create. Only trusted, offline
// core helpers reconcile, claim and publish. The worker's login lock spans
// those helpers and the task-only command, which holds fd 9 throughout.
async function coreCredentials(
  runner: DockerRunner,
  volume: string,
  scope: CodexScope,
  owner: Owner,
  mode: 'reserve' | 'mirror',
  claim: string,
  timeoutMs?: number,
) {
  const result = await runner.run({
    image: SANDBOX_CORE_IMAGE,
    network: 'none',
    entrypoint: '',
    user: 'root',
    labels: codexHelperLabels(owner),
    signal: mode !== 'mirror' ? scope.signal : undefined,
    guardCreate: scope.guard?.(scope.taskId, mode !== 'mirror' ? scope.signal : undefined),
    mounts: credentialMounts(volume, '/auth', scope),
    cmd: ['sh', '-c', codexCredentialScript(mode, '/auth', timeoutMs, claim, undefined, scope)],
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (mode !== 'mirror') scope.signal?.throwIfAborted();
  checkCredentialResult(result);
  return result.stdout.trim();
}

function helperDiagnostics(result: DockerRunResult) {
  return {
    ...(result.exitCode === CODEX_ACCOUNT_CHANGED ? { reason: 'codex_account_changed' } : {}),
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    // Redact before slicing so a long value cannot lose its key. Withhold
    // bearer values and bare JWTs even outside an authorization header.
    stderr: redactCredentialText(result.stderr)
      .replace(/\bBearer[ \t]+\S+|(?<![\w-])[\w-]{8,}\.[\w-]+\.[\w-]+/gi, '[redacted]')
      .slice(-500),
  };
}

function checkCredentialResult(result: DockerRunResult) {
  if (result.timedOut) throw new Error('Codex credential refresh failed');
  if (invalidPermanentLogin(result)) log.warn({ exitCode: result.exitCode }, CODEX_LOGIN_REQUIRED);
  if (result.exitCode === CODEX_ACCOUNT_CHANGED)
    log.warn({ reason: 'codex_account_changed' }, 'Codex publication refused');
  if (
    result.exitCode === CODEX_LOGIN_BUSY ||
    (result.exitCode === 0 && result.stdout.startsWith('wait '))
  )
    throw new CodexLoginBusyError(
      undefined,
      result.stdout.startsWith('wait ') ? 'renewal' : 'checking',
    );
  if (
    result.exitCode === CODEX_NOT_DUE ||
    (result.exitCode === 0 && result.stdout.startsWith('due '))
  ) {
    const seconds = Number(/^due (\d+)$/.exec(result.stdout.trim())?.[1]);
    if (seconds > 60 && seconds <= 300) throw new CodexLoginBusyError((seconds - 60) * 1000);
  }
  if (result.exitCode !== 0) throw new Error('Codex credential refresh failed');
}

export async function refreshCodexCredentials(
  volume: string,
  runner: DockerRunner,
  options: Pick<
    DockerRunOpts,
    'image' | 'network' | 'env' | 'mounts' | 'addHosts' | 'connectNetworks' | 'signal'
  > & { command: string },
  timeoutMs: number | undefined,
  claim: string,
  login?: CodexLogin,
): Promise<boolean> {
  let attempted = false;
  let reserved = false;
  const refresh = async (scope?: CodexScope) => {
    // Never apply provider PATH, loader or Node options to the privileged
    // credential helper. Only the sandbox uid gets the run's environment.
    options.signal?.throwIfAborted();
    // A pre-label copy without a verified scope cannot publish a rotation.
    if (login && !scope) return false;
    attempted = true;
    if (login) heldClaims.add(claim);
    if (scope && login) {
      const verdict = await coreCredentials(
        runner,
        volume,
        scope,
        login,
        'reserve',
        claim,
        timeoutMs,
      );
      reserved = true;
      options.signal?.throwIfAborted();
      if (verdict === 'skip' || verdict.startsWith('skip ')) return true;
      if (!verdict.startsWith('rotate ')) throw new Error('Codex credential refresh failed');
    }
    // From here through publication the refresh token may be spent.
    // Stop prevents launch, but only the helper timeout may interrupt I/O.
    const { command, env, mounts, signal, ...runtime } = options;
    signal?.throwIfAborted();
    const result = await runner
      .run({
        ...runtime,
        labels: codexHelperLabels(login),
        env: { HAIVE_CODEX_ENV: JSON.stringify(env ?? {}) },
        privateEnvNames: ['HAIVE_CODEX_ENV'],
        entrypoint: '',
        user: 'root',
        cmd: [
          'sh',
          '-c',
          codexCredentialScript('refresh', '/auth', timeoutMs, scope ? '' : claim, command),
        ],
        mounts: [...credentialMounts(volume, '/auth'), ...(mounts ?? [])],
        timeoutMs: HELPER_TIMEOUT_MS,
      })
      .catch(() => null);
    if (!result) {
      options.signal?.throwIfAborted();
      throw new Error('Codex credential refresh failed');
    }
    checkCredentialResult(result);
    if (scope && login) await coreCredentials(runner, volume, scope, login, 'mirror', '');
    options.signal?.throwIfAborted();
    return true;
  };
  if (!login) return refresh();
  try {
    return await login.withLock(refresh, 'refresh', options.signal);
  } catch (error) {
    // Stop can land after the helper rotated or claimed but before Docker
    // reported success. Only a refusal before reservation wrote no claim.
    if (reserved || (attempted && !(error instanceof CodexLoginBusyError)))
      await finishClaim(volume, runner, claim, login);
    else if (attempted) heldClaims.delete(claim);
    throw error;
  }
}

export async function ensureCodexCredentials(
  volume: string,
  runner: DockerRunner,
  owner?: Owner,
): Promise<void> {
  const result = await runner.run({
    image: process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
    entrypoint: '',
    user: 'root',
    labels: codexHelperLabels(owner),
    cmd: ['sh', '-c', codexCredentialScript('ensure')],
    mounts: [{ source: volume, target: '/auth', readOnly: false }],
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (result.exitCode === CODEX_LOGIN_BUSY && !result.timedOut) throw new CodexLoginBusyError();
  if (result.exitCode !== 0 || result.timedOut) {
    log.warn(
      {
        volume,
        ...helperDiagnostics(result),
      },
      'failed to prepare Codex credentials',
    );
    throw new Error('Codex credential directory preparation failed');
  }
}

export async function mirrorCodexCredentials(
  volume: string,
  runner: DockerRunner = defaultDockerRunner,
  claim?: string,
  login?: CodexLogin,
  signal?: AbortSignal,
): Promise<boolean | 'structural'> {
  try {
    // A stopped run may already have spent the login. Give the lock and
    // drain their own deadline, independent of Stop and of publication.
    const lockSignal = signal ?? (login ? AbortSignal.timeout(HELPER_TIMEOUT_MS) : undefined);
    const run = async (scope?: CodexScope) => {
      lockSignal?.throwIfAborted();
      const publication = signal ?? (claim ? AbortSignal.timeout(HELPER_TIMEOUT_MS) : undefined);
      const result = await runner.run({
        image: SANDBOX_CORE_IMAGE,
        network: 'none',
        guardCreate: scope?.guard?.(scope.taskId, publication),
        signal: publication,
        labels: codexHelperLabels(login),
        entrypoint: '',
        user: 'root',
        cmd: [
          'sh',
          '-c',
          codexCredentialScript('mirror', '/auth', undefined, claim, undefined, scope),
        ],
        mounts: credentialMounts(volume, '/auth', scope),
        timeoutMs: HELPER_TIMEOUT_MS,
      });
      // An aborted Docker attach can still report exit zero.
      publication?.throwIfAborted();
      return result;
    };
    const result = await (login ? login.withLock(run, 'mirror', lockSignal) : run());
    if (result.exitCode !== 0 || result.timedOut) {
      log.warn(
        {
          volume,
          ...helperDiagnostics(result),
        },
        invalidPermanentLogin(result) ? CODEX_LOGIN_REQUIRED : 'failed to mirror Codex credentials',
      );
      return (result.exitCode === 91 || result.exitCode === CODEX_ACCOUNT_CHANGED) &&
        !result.timedOut
        ? 'structural'
        : false;
    }
    return true;
  } catch (err) {
    log.warn({ err, volume }, 'failed to mirror Codex credentials');
    return false;
  }
}
