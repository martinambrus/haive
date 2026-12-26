import { logger } from '@haive/shared';
import { defaultDockerRunner, type DockerRunner } from './docker-runner.js';
import { SANDBOX_CORE_IMAGE } from './image-composer.js';
import { shellQuote } from './shell-quote.js';

const log = logger.child({ module: 'codex-credentials' });

/** Runs only over a Docker auth volume, never over repository paths. */
export function codexCredentialScript(mode: 'ensure' | 'mirror', root = '/auth'): string {
  const common = `set -eu
root=${shellQuote(root)}
${mode === 'mirror' ? 'exec 9>"$root/.auth-mirror.lock"\nflock -x 9\nrm -f -- "$root"/.auth-mirror-*' : ''}
cred="$root/.haive-cred"
[ ! -L "$cred" ] || exit 91
if [ -e "$cred" ]; then [ -d "$cred" ] || exit 91; fi
regular_or_absent() { [ ! -L "$1" ] && { [ ! -e "$1" ] || [ -f "$1" ]; }; }
regular_or_absent "$root/auth.json" || exit 91
${mode === 'mirror' ? 'regular_or_absent "$cred/auth.json" || exit 91' : 'if [ -e "$cred/auth.json" ] && [ ! -L "$cred/auth.json" ]; then [ -f "$cred/auth.json" ] || exit 91; fi'}
${mode === 'ensure' ? 'regular_or_absent "$cred/auth.lock" || exit 91' : ''}
`;
  if (mode === 'ensure')
    return (
      common +
      `
mkdir -p "$cred"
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
`
    );
  return (
    common +
    `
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
`
  );
}

export async function ensureCodexCredentials(volume: string, runner: DockerRunner): Promise<void> {
  const result = await runner.run({
    image: process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
    entrypoint: '',
    user: 'root',
    cmd: ['sh', '-c', codexCredentialScript('ensure')],
    mounts: [{ source: volume, target: '/auth', readOnly: false }],
    timeoutMs: 30_000,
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
      timeoutMs: 30_000,
    });
    if (result.exitCode === 91 && !result.timedOut) return 'structural';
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
      return false;
    }
    return true;
  } catch (err) {
    log.warn({ err, volume }, 'failed to mirror Codex credentials');
    return false;
  }
}
