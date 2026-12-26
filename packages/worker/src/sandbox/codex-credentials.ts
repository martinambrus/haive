import { logger } from '@haive/shared';
import { defaultDockerRunner, type DockerRunner, type DockerRunOpts } from './docker-runner.js';
import { SANDBOX_CORE_IMAGE } from './image-composer.js';
import { shellQuote } from './shell-quote.js';

const log = logger.child({ module: 'codex-credentials' });

// A sibling can hold the volume lock for four minutes waiting for Codex to accept
// a refresh, plus the refresh itself. Allow that wait even for an ordinary seed.
export const CODEX_LOCK_WAIT_MS = 5 * 60_000;

/** Runs only over a Docker auth volume, never over repository paths. */
function lockCredentials(root: string): string {
  return `set -eu
root=${shellQuote(root)}
regular_or_absent() { [ ! -L "$1" ] && { [ ! -e "$1" ] || [ -f "$1" ]; }; }
regular_or_absent "$root/.auth-mirror.lock" || exit 91
exec 9>>"$root/.auth-mirror.lock"
flock -x 9
rm -f -- "$root"/.auth-seed-* "$root"/.auth-mirror-*
cred="$root/.haive-cred"
[ ! -L "$cred" ] || exit 91
if [ -e "$cred" ]; then [ -d "$cred" ] || exit 91; fi
regular_or_absent "$root/auth.json" || exit 91
`;
}

const seed = `
mkdir -p "$cred"
for file in "$cred/auth.json" "$cred/auth.lock"; do
  if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then rm -rf -- "$file"; fi
done
chown -h 1000:1000 "$cred"
if [ -f "$root/auth.json" ] && { [ -L "$cred/auth.json" ] || [ ! -e "$cred/auth.json" ] || [ "$root/auth.json" -nt "$cred/auth.json" ]; }; then
  tmp=$(mktemp "$root/.auth-seed-XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  cp -p "$root/auth.json" "$tmp"
  chown -h 1000:1000 "$tmp"
  if [ -e "$cred/auth.json" ] || [ -L "$cred/auth.json" ]; then
    if [ -L "$cred/auth.json" ] || [ "$tmp" -nt "$cred/auth.json" ]; then mv -fT -- "$tmp" "$cred/auth.json"; fi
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
cp -a "$cred/auth.json" "$tmp"
[ -f "$tmp" ] && [ ! -L "$tmp" ] || exit 91
chown -h 1000:1000 "$tmp"
chmod 600 "$tmp"
if [ ! -e "$root/auth.json" ] || [ "$tmp" -nt "$root/auth.json" ]; then
  mv -f -- "$tmp" "$root/auth.json"
fi
`;

// Codex can exit successfully without refreshing. Check the persisted access
// token inside the helper, keeping even parse errors and CLI diagnostics private.
const refresh = `
regular_or_absent "$cred/auth.json" || exit 91
[ -f "$cred/auth.json" ] || exit 0
verdict=$(node - "$cred" <<'NODE'
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const cred = process.argv[2];
const file = cred + '/auth.json';
const dueMs = 60_000;

function expiry() {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) process.exit(91);
    const raw = fs.readFileSync(fd, 'utf8');
    try {
      const token = JSON.parse(raw)?.tokens?.access_token;
      if (typeof token !== 'string') return null;
      const parts = token.split('.');
      if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return null;
      const exp = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))?.exp;
      return Number.isFinite(exp) ? exp * 1000 : null;
    } catch { return null; }
  } finally { fs.closeSync(fd); }
}

async function refresh() {
  if (process.getuid() === 0) {
    process.setgroups([]);
    process.setgid(1000);
    process.setuid(1000);
  }
  const exp = expiry();
  if (exp === null || exp - Date.now() > 300_000) return 'skip';
  const dueAt = exp - dueMs;
  if (dueAt > Date.now()) {
    while (dueAt > Date.now()) await new Promise(resolve => setTimeout(resolve, dueAt - Date.now()));
    // An already running agent does not take our lock and may have refreshed.
    const current = expiry();
    if (current === null) process.exit(91);
    if (current - Date.now() > dueMs) return 'refreshed';
  }
  const home = fs.mkdtempSync(require('node:os').tmpdir() + '/codex-refresh-');
  try {
    for (const name of ['auth.json', 'auth.lock']) {
      const path = cred + '/' + name;
      const stat = fs.lstatSync(path, { throwIfNoEntry: false });
      if (stat ? !stat.isFile() : name !== 'auth.lock') throw Error();
      fs.symlinkSync(path, home + '/' + name);
    }
    const result = spawnSync('codex', ['mcp', 'list'], {
      env: { ...process.env, HOME: home, CODEX_HOME: home },
      cwd: home, stdio: 'ignore', timeout: 30_000, killSignal: 'SIGKILL',
    });
    if (result.error || result.status !== 0) throw Error();
    const next = expiry();
    if (next === null || next === exp || next - Date.now() <= dueMs) throw Error();
    return 'refreshed';
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
refresh().then(verdict => process.stdout.write(verdict)).catch(() => { process.exitCode = 1; });
NODE
)
[ "$verdict" != skip ] || exit 0
[ "$verdict" = refreshed ] || exit 1
`;

export function codexCredentialScript(
  mode: 'ensure' | 'mirror' | 'refresh',
  root = '/auth',
): string {
  const body = { ensure: seed, mirror, refresh: refresh + mirror };
  const quiet = mode === 'refresh' ? 'exec >/dev/null 2>&1\n' : '';
  return quiet + lockCredentials(root) + body[mode];
}

// Reserve a distinct result for a best-effort MCP failure. Any other nonzero
// status (including a failed copy, lock or Docker launch) must block dispatch.
export const CODEX_MCP_FAILED = 1;
export const CODEX_RESEED_FAILED = 92;

export function lockedCodexMcpScript(root: string, commands: string): string {
  // Subshells keep the mirror's early exits, the MCP exit status and each
  // temp-file trap local. The parent holds fd 9 until the reseed finishes.
  return (
    // A shell or copy error can itself exit 1. Only a completed credential
    // carry may return that status to the existing MCP diagnostics path.
    "trap 'exit 91' EXIT\n" +
    lockCredentials(root) +
    `
(
${mirror}
)
trap - EXIT
set +e
(
${commands}
)
mcp_status=$?
(
set -e
regular_or_absent "$root/auth.json" || exit 91
${seed}
)
[ "$?" = 0 ] || exit ${CODEX_RESEED_FAILED}
[ "$mcp_status" = 0 ] || exit ${CODEX_MCP_FAILED}
`
  );
}

export async function refreshCodexCredentials(
  volume: string,
  runner: DockerRunner,
  options: Pick<DockerRunOpts, 'image' | 'network' | 'env'>,
): Promise<void> {
  const result = await runner
    .run({
      ...options,
      entrypoint: '',
      user: 'root',
      cmd: ['sh', '-c', codexCredentialScript('refresh')],
      mounts: [{ source: volume, target: '/auth', readOnly: false }],
      timeoutMs: CODEX_LOCK_WAIT_MS,
    })
    .catch(() => null);
  if (!result || result.exitCode !== 0 || result.timedOut) {
    log.warn(
      { volume, exitCode: result?.exitCode, timedOut: result?.timedOut },
      'failed to refresh Codex credentials',
    );
    throw new Error('Codex credential refresh failed');
  }
}

export async function ensureCodexCredentials(volume: string, runner: DockerRunner): Promise<void> {
  const result = await runner.run({
    image: process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
    entrypoint: '',
    user: 'root',
    cmd: ['sh', '-c', codexCredentialScript('ensure')],
    mounts: [{ source: volume, target: '/auth', readOnly: false }],
    timeoutMs: CODEX_LOCK_WAIT_MS + 30_000,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    log.warn(
      {
        volume,
        exitCode: result.exitCode,
        stderr: result.stderr.slice(-500),
        timedOut: result.timedOut,
      },
      'failed to prepare Codex credentials',
    );
    throw new Error('Codex credential directory preparation failed');
  }
}

export async function mirrorCodexCredentials(
  volume: string,
  runner: DockerRunner = defaultDockerRunner,
): Promise<boolean | 'structural'> {
  try {
    const result = await runner.run({
      image: process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
      entrypoint: '',
      user: 'root',
      cmd: ['sh', '-c', codexCredentialScript('mirror')],
      mounts: [{ source: volume, target: '/auth', readOnly: false }],
      timeoutMs: CODEX_LOCK_WAIT_MS + 30_000,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      log.warn(
        {
          volume,
          exitCode: result.exitCode,
          stderr: result.stderr.slice(-500),
          timedOut: result.timedOut,
        },
        'failed to mirror Codex credentials',
      );
      return result.exitCode === 91 && !result.timedOut ? 'structural' : false;
    }
    return true;
  } catch (err) {
    log.warn({ err, volume }, 'failed to mirror Codex credentials');
    return false;
  }
}
