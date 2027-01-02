// The oracle for the static scripts in install/static: today's installers, run under stubs, write the
// legacy `haive`/`uninstall.sh`/`haive.ps1`/`uninstall.ps1` and their `.env`. Nothing is installed.
// `node scripts/test/static-legacy.mjs <dir>` writes the public, no-overlay legacy scripts to <dir>.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const repo = resolve(import.meta.dirname, '../..');
export const ID = 'unit';
export const candidatePath = (name) =>
  join(process.env.HAIVE_TEST_STATIC_DIR || join(repo, 'install', 'static'), name);

export const IMAGE = 'mcr.microsoft.com/powershell:lts-7.4-alpine-3.20';
const IMAGE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const succeeds = (command, args) => spawnSync(command, args, { encoding: 'utf8' }).status === 0;
export const HOST_PWSH = succeeds('pwsh', ['-NoProfile', '-Command', 'exit 0']);
export const HAS_PWSH =
  process.platform !== 'win32' && (HOST_PWSH || succeeds('docker', ['image', 'inspect', IMAGE]));
// util-linux `script`, which gives a command a terminal on stdin.
export const HAS_PTY = succeeds('script', ['-qec', 'true', '/dev/null']);

// Appended by a stub to $STUB_REC: what ran it, where, with which argv and which environment.
export const RECORD = `{ printf '@call\\0%s\\0%s\\0' "\${0##*/}" "$(pwd -P)"
  for a in "$@"; do printf 'a%s\\0' "$a"; done
  printf '@env\\0'; cat "/proc/$$/environ"; printf '@end\\0'; } >> "$STUB_REC"`;

// Set by the shells themselves or by the harness, not by the script under test.
const IGNORED_ENV = /^(_|SHLVL|PWD|OLDPWD|STUB_.*|HOSTNAME)$/;

export function records(file) {
  if (!existsSync(file)) return [];
  const tokens = readFileSync(file, 'utf8').split('\0');
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '@rest') out.push({ tool: 'Invoke-RestMethod', argv: [tokens[++i]] });
    if (tokens[i] !== '@call') continue;
    const call = { tool: tokens[++i], cwd: tokens[++i], argv: [], env: {} };
    while (tokens[++i] !== '@env') call.argv.push(tokens[i].slice(1));
    const env = [];
    while (tokens[++i] !== '@end') {
      const at = tokens[i].indexOf('=');
      const key = tokens[i].slice(0, at);
      if (!IGNORED_ENV.test(key)) env.push([key, tokens[i].slice(at + 1)]);
    }
    call.env = Object.fromEntries(env.sort(([a], [b]) => (a < b ? -1 : 1)));
    out.push(call);
  }
  return out;
}

export const shellQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

let containers = 0;

// PowerShell on this machine, else the pinned image. `tty` gives it a terminal on stdin.
export function runPwsh({ root, bin, file, command, args = [], env = {}, cwd = root, tty, input }) {
  const argv = [
    'pwsh',
    '-NoProfile',
    ...(command === undefined
      ? ['-File', file, ...args]
      : ['-NonInteractive', '-Command', command]),
  ];
  const io = { encoding: 'utf8', timeout: 240_000, maxBuffer: 1 << 26 };
  const stdio = input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] } : { input };
  if (HOST_PWSH) {
    const childEnv = {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      HOME: root,
      SHELL: '/bin/sh',
      ...env,
    };
    return tty
      ? spawnSync('script', ['-qec', argv.map(shellQuote).join(' '), '/dev/null'], {
          ...io,
          ...stdio,
          cwd,
          env: childEnv,
        })
      : spawnSync(argv[0], argv.slice(1), { ...io, ...stdio, cwd, env: childEnv });
  }
  const name = `haive-static-${process.pid}-${++containers}-${randomBytes(3).toString('hex')}`;
  const flags = Object.entries({ PATH: `${bin}:${IMAGE_PATH}`, HOME: '/tmp', ...env }).flatMap(
    ([key, value]) => ['-e', `${key}=${value}`],
  );
  const out = spawnSync(
    'docker',
    [
      ...['run', '--rm', '--pull', 'never', '--network', 'none', '--name', name],
      ...(tty ? ['-t'] : input === undefined ? [] : ['-i']),
      ...['--user', `${process.getuid()}:${process.getgid()}`, '-v', `${root}:${root}`],
      ...['-w', cwd, '-e', 'POWERSHELL_TELEMETRY_OPTOUT=1', '-e', 'POWERSHELL_UPDATECHECK=Off'],
      ...['-e', 'PSModuleAnalysisCachePath=/tmp/psmodulecache', ...flags, IMAGE, ...argv],
    ],
    { ...io, ...stdio },
  );
  if (out.error) spawnSync('docker', ['rm', '-f', name]);
  return out;
}

const REGISTRY = '127.0.0.1:54321/vendor';
const channelManifest = {
  channel: 'customer',
  version: '9.9.9',
  images: Object.fromEntries(
    ['api', 'worker', 'web', 'builder'].map((host) => [
      host,
      `${REGISTRY}/haive-customer-${host}@sha256:${'a'.repeat(64)}`,
    ]),
  ),
};

// The stubs an installer runs under. `overlay` decides what its GPU probe finds.
function installerStubs(root, overlay) {
  const bin = join(root, 'installer-bin');
  mkdirSync(bin);
  const stub = (name, body) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub(
    'docker',
    `case "$*" in
  'compose version'*) echo 2.30.0; exit 0 ;;
  'info --format'*) ${overlay === 'gpu' ? 'echo nvidia; ' : ''}exit 0 ;;
esac
case "$1" in
  login) cat > /dev/null ;;
  create) echo unit-manifest ;;
  cp) cp '${join(root, 'manifest.json')}' "$3" ;;
  volume) [ "$2" != inspect ] || exit 1 ;;
esac
exit 0`,
  );
  stub(
    'curl',
    `prev=; out=
for a in "$@"; do [ "$prev" != -o ] || out=$a; prev=$a; done
case "\${out##*/}" in
  release.json) echo '{}' > "$out" ;;
  docker-compose*) echo 'services: {}' > "$out" ;;
esac
exit 0`,
  );
  stub('nvidia-smi', `exit ${overlay === 'gpu' ? 0 : 1}`);
  stub('ss', 'exit 0');
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(channelManifest));
  return bin;
}

const installArgs = (flag, dir, channel) => [
  ...[flag('version'), '9.9.9', flag('dir'), dir, flag('install-id'), ID, flag('no-start')],
  ...(channel
    ? [
        ...[flag('channel'), 'customer', flag('channel-registry'), REGISTRY],
        ...[flag('registry-user'), 'installer'],
      ]
    : []),
];

export function installSh(parent, { channel = false, overlay = 'none' } = {}) {
  const root = mkdtempSync(join(parent, `sh-${channel ? 'channel' : 'public'}-${overlay}-`));
  const bin = installerStubs(root, overlay);
  const marker = '[ -e /dev/dri/renderD128 ]';
  const source = readFileSync(join(repo, 'install', 'install.sh'), 'utf8');
  assert.ok(source.includes(marker), 'install.sh no longer probes the render node this way');
  const render = join(root, 'renderD128');
  if (overlay === 'vulkan') writeFileSync(render, '');
  const installer = join(root, 'install.sh');
  writeFileSync(
    installer,
    source.replace(marker, () => `[ -e ${shellQuote(render)} ]`),
  );
  const dir = join(root, 'install');
  const out = spawnSync('sh', [installer, ...installArgs((f) => `--${f}`, dir, channel)], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      HOME: root,
      TMPDIR: root,
      DOCKER_HOST: 'unix:///nonexistent',
      DOCKER_CONFIG: join(root, 'docker-config'),
      HAIVE_GPU: overlay === 'none' ? 'cpu' : 'auto',
      HAIVE_REGISTRY_TOKEN: randomBytes(24).toString('hex'),
    },
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  for (const name of ['gpu', 'vulkan'])
    assert.equal(
      existsSync(join(dir, `docker-compose.${name}.yml`)),
      overlay === name,
      `install.sh chose another overlay than ${overlay}:\n${out.stdout}`,
    );
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  return { dir, envText: read('.env'), haive: read('haive'), uninstall: read('uninstall.sh') };
}

export function installPs1(parent, { channel = false } = {}) {
  const root = mkdtempSync(join(parent, `ps1-${channel ? 'channel' : 'public'}-`));
  const bin = installerStubs(root, 'none');
  const dir = join(root, 'install');
  const installer = join(repo, 'install', 'install.ps1');
  const flag = (f) => `-${f.replace(/-([a-z])/g, (_, c) => c.toUpperCase())}`;
  const args = installArgs(flag, dir, channel).map((a) =>
    /^-[A-Za-z]/.test(a) ? a : `'${a.replaceAll("'", "''")}'`,
  );
  // Windows-only host probes and downloads are replaced, as install-channel.test.mjs does.
  const wrapper = join(root, 'invoke.ps1');
  writeFileSync(
    wrapper,
    `$ErrorActionPreference = 'Stop'
$global:LASTEXITCODE = 0
function Get-CimInstance { [pscustomobject]@{TotalPhysicalMemory=16GB} }
function Invoke-RestMethod { param($Uri); [pscustomobject]@{tag_name='v9.9.9'} }
function Invoke-WebRequest { param($Uri,$OutFile,[switch]$UseBasicParsing,$Method,$TimeoutSec)
  if (-not $OutFile) { return }
  if ($Uri -like '*/release.json') { [IO.File]::WriteAllText($OutFile, '{}') }
  else { [IO.File]::WriteAllText($OutFile, "services: {}\`n") } }
& '${installer.replaceAll("'", "''")}' ${args.join(' ')}
exit $LASTEXITCODE
`,
  );
  // The installer is read from the repository, which the image does not see: copy it in.
  const copy = join(root, 'install.ps1');
  writeFileSync(copy, readFileSync(installer));
  writeFileSync(
    wrapper,
    readFileSync(wrapper, 'utf8').replace(installer.replaceAll("'", "''"), () => copy),
  );
  const out = runPwsh({
    root,
    bin,
    file: wrapper,
    env: {
      TMPDIR: root,
      USERPROFILE: root,
      DOCKER_CONFIG: join(root, 'docker-config'),
      HAIVE_REGISTRY_TOKEN: randomBytes(24).toString('hex'),
    },
  });
  assert.equal(out.status, 0, `${out.stdout}${out.stderr}${out.error ?? ''}`);
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  return { dir, envText: read('.env'), haive: read('haive.ps1'), uninstall: read('uninstall.ps1') };
}

// `.env` text with `key` set (appended when absent), or removed when `value` is undefined.
export function withEnv(text, values) {
  for (const [key, value] of Object.entries(values)) {
    const line = new RegExp(`^${key}=.*\\n`, 'm');
    if (value === undefined) text = text.replace(line, '');
    else if (line.test(text)) text = text.replace(line, () => `${key}=${value}\n`);
    else text += `${key}=${value}\n`;
  }
  return text;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2];
  assert.ok(out, 'usage: node scripts/test/static-legacy.mjs <dir>');
  mkdirSync(out, { recursive: true });
  const root = mkdtempSync(join(tmpdir(), 'haive-static-legacy-'));
  try {
    const sh = installSh(root);
    const ps1 = installPs1(root);
    writeFileSync(join(out, 'haive'), sh.haive, { mode: 0o700 });
    writeFileSync(join(out, 'uninstall.sh'), sh.uninstall, { mode: 0o700 });
    writeFileSync(join(out, 'haive.ps1'), ps1.haive);
    writeFileSync(join(out, 'uninstall.ps1'), ps1.uninstall);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
