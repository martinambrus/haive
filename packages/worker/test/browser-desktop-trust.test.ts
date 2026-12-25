import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../docker/ddev-runner/start-browser-desktop.sh',
);

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Runs the launcher with every daemon it starts faked. Chromium is the only one not already
 *  running, and each tool it may call records its arguments in one log, in order. */
async function launch(withMkcert: boolean) {
  const dir = await mkdtemp(path.join(tmpdir(), 'haive-desktop-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  const caroot = path.join(dir, 'ca');
  const log = path.join(dir, 'log');
  await Promise.all([bin, home, caroot].map((d) => mkdir(d, { recursive: true })));
  await writeFile(path.join(caroot, 'rootCA.pem'), 'fixture\n');
  await writeFile(log, '');
  for (const tool of ['bash', 'seq', 'sleep', 'grep', 'nohup', 'mkdir'])
    await symlink(
      execFileSync('bash', ['-c', `command -v ${tool}`])
        .toString()
        .trim(),
      path.join(bin, tool),
    );
  const fakes: Record<string, string> = {
    pgrep: 'case "$*" in *chromium*) exit 1;; esac',
    certutil: 'echo "certutil $*" >>"$LOG"',
    chromium: 'echo "chromium $*" >>"$LOG"',
    curl: 'for i in $(seq 50); do grep -q "^chromium" "$LOG" && exit 0; sleep 0.1; done; exit 1',
    ...(withMkcert ? { mkcert: `[ "$1" = -CAROOT ] && echo ${caroot}` } : {}),
  };
  for (const [name, body] of Object.entries(fakes)) {
    const file = path.join(bin, name);
    await writeFile(file, `#!/usr/bin/env bash\n${body}\n`);
    await chmod(file, 0o755);
  }
  // The launcher logs under /tmp; this copy logs under the test's own directory.
  const script = path.join(dir, 'start-browser-desktop.sh');
  await writeFile(script, (await readFile(SCRIPT, 'utf8')).replaceAll('/tmp/', `${dir}/`));
  await run(path.join(bin, 'bash'), [script], { env: { PATH: bin, HOME: home, LOG: log } });
  const lines = (await readFile(log, 'utf8')).split('\n').filter(Boolean);
  return { lines, home, caroot };
}

describe('the runner desktop checks certificates', () => {
  it("trusts mkcert's CA before chromium starts, and no other bad certificate", async () => {
    const { lines, home, caroot } = await launch(true);
    const db = `sql:${home}/.pki/nssdb`;
    expect(lines.slice(0, 2)).toEqual([
      `certutil -d ${db} -N --empty-password`,
      `certutil -d ${db} -A -t C,, -n haive-mkcert -i ${caroot}/rootCA.pem`,
    ]);
    expect(lines[2]).toMatch(/^chromium .* about:blank$/);
    expect(lines[2]).not.toContain('--ignore-certificate-errors');
    expect(lines[2]).toContain('--allow-insecure-localhost');
  });

  it('starts chromium in a container without mkcert', async () => {
    const { lines } = await launch(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^chromium /);
  });
});
