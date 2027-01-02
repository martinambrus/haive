import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const repo = resolve(import.meta.dirname, '../..');
const image = 'mcr.microsoft.com/powershell:lts-7.4-alpine-3.20';
const hostPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const containerPwsh = !hostPwsh && spawnSync('docker', ['image', 'inspect', image]).status === 0;
const skipPwsh = process.env.HAIVE_INSTALLER_SKIP_PWSH === '1';
const skipBaseline = process.env.HAIVE_INSTALLER_SKIP_BASELINE === '1';
if (process.env.CI && !skipPwsh)
  test('CI requires a PowerShell harness', () => assert.ok(hostPwsh || containerPwsh));
const token = randomBytes(24).toString('hex');
const fixtureEntropy = randomBytes(32).toString('hex');
const registry = '127.0.0.1:54321/vendor';
const pins = Object.fromEntries(
  ['api', 'worker', 'web', 'builder'].map((host) => [
    host,
    `${registry}/haive-customer-${host}@sha256:${'a'.repeat(64)}`,
  ]),
);
const manifest = { channel: 'customer', version: '9.9.9', images: pins };
const docker = `#!/bin/sh
printf 'config=%s' "$DOCKER_CONFIG" >> "$CALLS"
for arg do printf '\\t%s' "$arg" >> "$CALLS"; done
printf '\\n' >> "$CALLS"
if [ "$EXPECT_CHANNEL" = 1 ] && [ -n "$HAIVE_REGISTRY_TOKEN" ]; then echo token_in_environment >&2; exit 91; fi
# Enforce context-store lookup on commands that reach the daemon. Configs in
# this fixture use ASCII context names, including JSON's escaped spelling of x.
case "$*" in 'compose version'*) echo 2.30.0; exit 0 ;; esac
case "$1" in
 pull|create|run|compose)
  selected=$DOCKER_CONTEXT
  if [ -z "$selected" ] && [ -f "$DOCKER_CONFIG/config.json" ]; then
    selected=$(tr -d '\\r\\n' < "$DOCKER_CONFIG/config.json" | sed -n 's/.*"currentContext"[[:space:]]*:[[:space:]]*"\\([^" ]*\\)".*/\\1/p' | sed 's/\\\\u0078/x/g')
  fi
  if [ -n "$selected" ] && [ "$selected" != default ]; then
    if command -v sha256sum >/dev/null 2>&1; then hash=$(printf '%s' "$selected" | sha256sum)
    else hash=$(printf '%s' "$selected" | shasum -a 256); fi
    hash=\${hash%% *}
    [ -d "$DOCKER_CONFIG/contexts/meta/$hash" ] || { echo "missing selected context metadata: $selected" >&2; exit 92; }
  fi ;;
esac
case "$1" in
 run) printf '%s\\n%s\\n' "$DATABASE_URL" "$CONFIG_ENCRYPTION_KEY" > "$CASE_ROOT/updater-env" ;;
 login) cp "$DOCKER_CONFIG/config.json" "$CASE_ROOT/login-config.json"; if [ -d "$DOCKER_CONFIG/contexts" ]; then cp -R "$DOCKER_CONFIG/contexts" "$CASE_ROOT/seen-contexts"; fi; printf '%s\\n%s\\n' "$DOCKER_HOST" "$DOCKER_CONTEXT" > "$CASE_ROOT/daemon-env"; cat > "$CASE_ROOT/stdin"; [ "$FAIL_AT" != login ] || exit 1 ;;
 pull) [ "$FAIL_AT" != pull ] || exit 1 ;;
 create) [ "$FAIL_AT" != create ] || exit 1; echo unit-manifest; touch "$CASE_ROOT/container" ;;
 cp) [ "$FAIL_AT" != cp ] || exit 1; cp "$CASE_ROOT/manifest.json" "$3" ;;
 rm) [ "$FAIL_AT" != rm ] || exit 1; rm -f "$CASE_ROOT/container" ;;
 compose)
  for arg do
    case "$arg" in
      version) echo 2.30.0 ;;
      pull|up)
        printf '%s\\n' "$arg\${HAIVE_INSTALL_ID+ id}\${COMPOSE_PROJECT_NAME+ project}\${COMPOSE_ENV_FILES+ files}\${COMPOSE_DISABLE_ENV_FILE+ disable}" >> "$CASE_ROOT/boot-overrides" ;;
    esac
  done ;;
 volume) [ "$2" != inspect ] || exit 1 ;;
esac
exit 0
`;
const curl = `#!/bin/sh
printf "%s\\n" "$*" >> "$CASE_ROOT/network-calls"
[ "$FAIL_AT" != bundle ] || exit 1
prev=; out=
for arg do [ "$prev" != -o ] || out=$arg; prev=$arg; done
case "$*" in *release.json*) cp "$CASE_ROOT/manifest.json" "$out"; exit 0 ;; esac
case "$*" in */install/static/*) cp "$CASE_ROOT/static/\${out##*/}" "$out" || exit 22; exit 0 ;; esac
case "$out" in
  *docker-compose.run.yml) if [ "$FAIL_AT" = old-bundle ]; then printf 'services: {}\\n'; else printf 'services:\\n  mailpit:\\n    environment:\\n      MP_UI_AUTH: x\\n'; fi > "$out" ;;
  *docker-compose*) printf 'services: {}\\n' > "$out" ;;
esac
exit 0
`;
// Only these secret-transport edits, the recovery subcommand tested below and the
// explicit PowerShell install-id reorder, Mailpit env, bundle flag usage and forwarding
// may differ from the public baseline.
const publicSecretChanges = {
  sh: [
    [
      '    exec docker run --rm -it \\\n',
      '    DATABASE_URL="postgres://${POSTGRES_USER:-haive}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-haive}" \\\n    CONFIG_ENCRYPTION_KEY="${CONFIG_ENCRYPTION_KEY}" \\\n    exec docker run --rm -it \\\n',
    ],
    [
      '      -e DATABASE_URL="postgres://${POSTGRES_USER:-haive}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-haive}"',
      '      -e DATABASE_URL',
    ],
    ['      -e CONFIG_ENCRYPTION_KEY="${CONFIG_ENCRYPTION_KEY}"', '      -e CONFIG_ENCRYPTION_KEY'],
  ],
  ps1: [
    [
      "param([Parameter(Position=0)][string]$Command = 'help', [string]$Version, [switch]$ForceDrain)",
      "[CmdletBinding(PositionalBinding=$false)]\nparam([Parameter(Position=0)][string]$Command = 'help', [string]$Version, [switch]$ForceDrain,\n  [Parameter(ValueFromRemainingArguments=$true)][string[]]$RemainingArgs)",
    ],
    [
      "    if ($ForceDrain) { $dargs += '--force' }",
      "    if ($ForceDrain) { $dargs += '--force' }\n    if ($RemainingArgs.Count -gt 0) { $dargs += $RemainingArgs }",
    ],
    [
      "      '-e', \"DATABASE_URL=postgres://haive:$($e['POSTGRES_PASSWORD'])@postgres:5432/haive\",",
      "      '-e', 'DATABASE_URL',",
    ],
    [
      "      '-e', \"CONFIG_ENCRYPTION_KEY=$($e['CONFIG_ENCRYPTION_KEY'])\",",
      "      '-e', 'CONFIG_ENCRYPTION_KEY',",
    ],
    [
      '    & docker @dargs',
      "    $previousDatabaseUrl = $env:DATABASE_URL\n    $previousEncryptionKey = $env:CONFIG_ENCRYPTION_KEY\n    try {\n      $env:DATABASE_URL = \"postgres://haive:$($e['POSTGRES_PASSWORD'])@postgres:5432/haive\"\n      $env:CONFIG_ENCRYPTION_KEY = $e['CONFIG_ENCRYPTION_KEY']\n      & docker @dargs\n      # Without an explicit exit, `pwsh -File` reports 0 after a failed native command.\n      $code = $LASTEXITCODE\n    } finally {\n      $env:DATABASE_URL = $previousDatabaseUrl\n      $env:CONFIG_ENCRYPTION_KEY = $previousEncryptionKey\n    }\n    exit $code",
    ],
    // T895 PR1: a failed docker call is no longer reported as success under `pwsh -File`.
    ...['up -d', 'down', 'logs -f', 'ps'].map((c) => [
      `{ docker compose @files ${c} }`,
      `{ docker compose @files ${c}; exit $LASTEXITCODE }`,
    ]),
  ],
};
// The uninstaller's `--purge` of unnamed volumes, covered by the uninstall-*.test.mjs files.
function withoutAnonymousVolumes(text) {
  const additions = [
    /^# An image can declare[\s\S]*?(?=^# `down` first)/m,
    /^  for v in \$ANONYMOUS_VOLUMES; do\n.*\n  done\n|^  foreach \(\$v in \$anonymousVolumes\).*\n/m,
    /^  case " \$ANONYMOUS_VOLUMES ".*\n| \+ \$anonymousVolumes(?= \})/m,
  ];
  for (const addition of additions) {
    assert.match(text, addition);
    text = text.replace(addition, '');
  }
  return text;
}
function approvedPublicSecrets(lang, text) {
  if (lang === 'sh') {
    // `version` asks this install's own port.
    const old = '  version) curl -fsS http://localhost:${HAIVE_API_PORT:-3001}/version; echo ;;\n';
    const fixed = `  version)
    # This install's port, not the shell's: a second install on the machine would ask the first.
    # Read, not sourced: a path with a space in .env is not valid shell.
    port=$(sed -n 's/^HAIVE_API_PORT=[^0-9#]*\\([0-9]*\\).*/\\1/p' .env | head -1)
    curl -fsS "http://localhost:\${port:-3001}/version"; echo ;;
`;
    assert.ok(text.includes(old), 'baseline contains the version command');
    text = text.replace(old, () => fixed);
  }
  for (const [before, after] of publicSecretChanges[lang]) {
    assert.ok(text.includes(before), `baseline contains ${before}`);
    text = text.replace(before, after);
  }
  // Recovery still needs a deliberately selected updater image, including on an old install.
  const before = lang === 'sh' ? ' >&2; exit 2; }' : '"; exit 2 }';
  const after =
    lang === 'sh'
      ? ' >&2; echo "For recovery, use --version with the interrupted upgrade target (upgrade_runs.to_version in the interrupted run\'s journal record); it selects the updater image." >&2; exit 2; }'
      : '"; Write-Host "For recovery, use -Version with the interrupted upgrade target (upgrade_runs.to_version in the interrupted run\'s journal record); it selects the updater image."; exit 2 }';
  assert.ok(text.includes(before), 'baseline contains the upgrade version refusal');
  text = text.replace(before, after);
  return text;
}
function fixture(
  lang,
  {
    publicInstall = false,
    data = manifest,
    fail = '',
    source,
    installDir,
    start = false,
    afterInstall = '',
    gpu = false,
    statics,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'channel-installer-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const dir = installDir ?? join(root, 'install');
  const calls = join(root, 'calls');
  if (statics) {
    mkdirSync(join(root, 'static'));
    for (const [name, bytes] of Object.entries(statics))
      writeFileSync(join(root, 'static', name), bytes);
  }
  writeFileSync(
    join(root, 'manifest.json'),
    typeof data === 'string' ? data : JSON.stringify(data),
  );
  writeFileSync(
    join(bin, 'docker'),
    gpu
      ? docker.replace(
          'case "$1" in',
          'case "$*" in \'info --format\'*) echo nvidia; exit 0 ;; esac\ncase "$1" in',
        )
      : docker,
    { mode: 0o755 },
  );
  if (gpu) writeFileSync(join(bin, 'nvidia-smi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'curl'), curl, { mode: 0o755 });
  writeFileSync(
    join(bin, 'chown'),
    `#!/bin/sh
case "$*" in
  *.haive-bundle.json)
    case "$FAIL_AT" in record-chown*)
      touch "$CASE_ROOT/record-chown-attempted"
      exit 1 ;;
    esac ;;
esac
exec ${existsSync('/bin/chown') ? '/bin/chown' : '/usr/sbin/chown'} "$@"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'stat'),
    `#!/bin/sh
case "$*" in
  *.haive-bundle.json)
    case "$FAIL_AT" in
      record-chown-wrong) echo '4294967294:4294967294'; exit 0 ;;
      record-chown-recheck)
        if [ ! -e "$CASE_ROOT/record-chown-attempted" ]; then
          echo '4294967294:4294967294'; exit 0
        fi ;;
    esac ;;
esac
exec ${existsSync('/bin/stat') ? '/bin/stat' : '/usr/bin/stat'} "$@"
`,
    { mode: 0o755 },
  );
  for (const command of ['mkdir', 'mv'])
    writeFileSync(
      join(bin, command),
      `#!/bin/sh
if [ "$FAIL_AT" = race ]; then
  for arg do
    case "$arg" in
      .docker|*/install/.docker)
        /bin/mkdir "$arg" 2>/dev/null && printf user-owned > "$arg/config.json" ;;
    esac
  done
fi
if [ "$FAIL_AT" = credential-move ] && [ "$1" != "" ]; then
  case "$1" in */.docker/config.json) exit 1 ;; esac
fi
exec /bin/${command} "$@"
`,
      { mode: 0o755 },
    );
  writeFileSync(
    join(bin, 'openssl'),
    `#!/bin/sh
[ "$FAIL_AT" != mailpit-secret ] || [ "$3" != 24 ] || exit 0
printf '%s' '${fixtureEntropy}' | cut -c "1-$(($3 * 2))"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, 'date'), '#!/bin/sh\necho 2000-01-01T00:00:00Z\n', { mode: 0o755 });
  writeFileSync(join(bin, 'ss'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const script = join(root, `install.${lang}`);
  const selected =
    source ??
    (process.env.HAIVE_TEST_INSTALLER_DIR
      ? readFileSync(join(process.env.HAIVE_TEST_INSTALLER_DIR, `install.${lang}`), 'utf8')
      : undefined) ??
    (process.env.HAIVE_TEST_INSTALLER_REF
      ? spawnSync(
          'git',
          ['show', `${process.env.HAIVE_TEST_INSTALLER_REF}:install/install.${lang}`],
          { cwd: repo, encoding: 'utf8' },
        ).stdout
      : readFileSync(join(repo, 'install', `install.${lang}`), 'utf8'));
  // Supply deterministic randomness to both versions for the byte comparison.
  writeFileSync(
    script,
    selected.replace(
      '[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)',
      `if ($env:FAIL_AT -eq 'mailpit-secret' -and $bytes -eq 24) { return '' }; [Array]::Copy([Convert]::FromHexString('${fixtureEntropy}'), $b, $b.Length)`,
    ),
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HAIVE_GPU: gpu ? 'auto' : 'cpu',
    HAIVE_REGISTRY_TOKEN: token,
    CASE_ROOT: root,
    CALLS: calls,
    FAIL_AT: fail,
    EXPECT_CHANNEL: publicInstall ? '0' : '1',
    TMPDIR: root,
    HOME: root,
    USERPROFILE: root,
    DOCKER_CONFIG: join(root, 'installer-empty-config'),
    DOCKER_HOST: '',
    DOCKER_CONTEXT: '',
  };
  const invoke = (file, args) => {
    const childEnv = { ...env, EXPECT_CHANNEL: file === script ? env.EXPECT_CHANNEL : '0' };
    if (lang === 'sh')
      return spawnSync('sh', [file, ...args], { cwd: root, env: childEnv, encoding: 'utf8' });
    // Windows-only host probes/downloads are replaced; all installer and generated helper code runs.
    const wrapper = join(root, 'invoke.ps1');
    writeFileSync(
      wrapper,
      `${file === script ? '' : `function docker { if ($args[0] -eq 'run') { [IO.File]::WriteAllText((Join-Path $env:CASE_ROOT 'helper-argv.json'), (ConvertTo-Json -InputObject @($args) -Compress -Depth 10)) }; & (Join-Path $env:CASE_ROOT 'bin/docker') @args }\n`}$ErrorActionPreference = 'Stop'\n$global:LASTEXITCODE = 0\nfunction Move-Item { param($LiteralPath,$Destination,[switch]$Force); if($env:FAIL_AT -eq 'credential-move' -and $LiteralPath -like '*/.docker/config.json'){ throw 'credential move failure' }; Microsoft.PowerShell.Management\\Move-Item @PSBoundParameters; if($env:FAIL_AT -eq 'credential-stop' -and $LiteralPath -like '*/.docker/config.json'){ throw [System.Management.Automation.PipelineStoppedException]::new() }; if($env:FAIL_AT -eq 'unprotect-move'){ & chmod 755 (Split-Path $Destination); & chmod 644 $Destination } }\nfunction New-Item { param($ItemType,$Path,[switch]$Force); if($Path -like '*/snapshots' -and $env:FAIL_AT -in @('mkdir','pipeline-stop')) { if($env:FAIL_AT -eq 'pipeline-stop'){ throw [System.Management.Automation.PipelineStoppedException]::new() }; throw 'post-verification mkdir failure' }; Microsoft.PowerShell.Management\\New-Item @PSBoundParameters }\nfunction Get-CimInstance { [pscustomobject]@{TotalPhysicalMemory=16GB} }\nfunction Get-Date { '2000-01-01T00:00:00Z' }\nfunction Invoke-RestMethod { param($Uri); [IO.File]::AppendAllText((Join-Path $env:CASE_ROOT 'network-calls'), $Uri); [pscustomobject]@{tag_name='v9.9.9'} }\nfunction Invoke-WebRequest { param($Uri,$OutFile,[switch]$UseBasicParsing,$Method,$TimeoutSec); [IO.File]::AppendAllText((Join-Path $env:CASE_ROOT 'network-calls'), $Uri); if($OutFile -and $Uri -like '*/release.json'){ Copy-Item (Join-Path $env:CASE_ROOT 'manifest.json') $OutFile; return }; if($OutFile -and $Uri -like '*/install/static/*'){ Copy-Item (Join-Path $env:CASE_ROOT ('static/' + $Uri.Split('/')[-1])) $OutFile -ErrorAction Stop; return }; if($OutFile){ if($env:FAIL_AT -eq 'bundle'){ throw 'bundle failure' }; if($OutFile -like '*docker-compose.run.yml' -and $env:FAIL_AT -ne 'old-bundle'){ [IO.File]::WriteAllText($OutFile, "services:\`n  mailpit:\`n    environment:\`n      MP_UI_AUTH: x\`n") } else { [IO.File]::WriteAllText($OutFile, "services: {}\`n") } } }\n& '${file.replaceAll("'", "''")}' ${args.map((x) => (/^--?(version|dir|install-id|installId|no-start|noStart|channel|channel-registry|registry-user|channelRegistry|registryUser|check|force|yes|ForceDrain)$/i.test(x) ? x : `'${x.replaceAll("'", "''")}'`)).join(' ')}\n${file === script ? afterInstall : ''}\nexit $LASTEXITCODE\n`,
    );
    if (hostPwsh)
      return spawnSync('pwsh', ['-NoProfile', '-File', wrapper], {
        cwd: root,
        env: childEnv,
        encoding: 'utf8',
      });
    const pass = Object.entries({
      ...childEnv,
      PATH: `${bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      USERPROFILE: childEnv.USERPROFILE,
    })
      .filter(([key]) =>
        [
          'PATH',
          'USERPROFILE',
          'HAIVE_GPU',
          'HAIVE_REGISTRY_TOKEN',
          'CASE_ROOT',
          'CALLS',
          'FAIL_AT',
          'EXPECT_CHANNEL',
          'TMPDIR',
          'HOME',
          'DOCKER_CONFIG',
          'DOCKER_HOST',
          'DOCKER_CONTEXT',
          'HAIVE_REPO',
          'HAIVE_INSTALL_ID',
          'COMPOSE_PROJECT_NAME',
          'COMPOSE_ENV_FILES',
          'COMPOSE_DISABLE_ENV_FILE',
        ].includes(key),
      )
      .flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    return spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--name',
        `${process.env.HAIVE_INSTALLER_CONTAINER_PREFIX ?? 't536-installer'}-${process.pid}-${Math.random().toString(16).slice(2)}`,
        '--pull',
        'never',
        '--network',
        'none',
        '--workdir',
        root,
        '--user',
        `${process.getuid()}:${process.getgid()}`,
        '-v',
        `${root}:${root}`,
        ...(installDir ? ['-v', `${resolve(installDir, '..')}:${resolve(installDir, '..')}`] : []),
        ...pass,
        image,
        'pwsh',
        '-NoProfile',
        '-File',
        wrapper,
      ],
      { encoding: 'utf8' },
    );
  };
  const flag = (s) =>
    lang === 'sh' ? `--${s}` : `-${s.replace(/-([a-z])/g, (_, c) => c.toUpperCase())}`;
  const install = (extra = []) => {
    const args = [
      flag('version'),
      '9.9.9',
      flag('dir'),
      dir,
      flag('install-id'),
      'unit',
      ...(start ? [] : [flag('no-start')]),
      ...(publicInstall
        ? []
        : [
            flag('channel'),
            'customer',
            flag('channel-registry'),
            registry,
            flag('registry-user'),
            'installer',
          ]),
    ];
    for (let i = 0; i < extra.length; i++) {
      const existing = args.indexOf(extra[i]);
      if (existing >= 0 && extra[i + 1] !== undefined) args.splice(existing, 2);
    }
    return invoke(script, [...args, ...extra]);
  };
  return {
    root,
    dir,
    script,
    env,
    invoke,
    flag,
    install,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : ''),
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}
for (const lang of ['sh', 'ps1']) {
  const options = {
    skip:
      lang === 'ps1' && (skipPwsh || (!process.env.CI && !hostPwsh && !containerPwsh))
        ? 'pwsh unavailable; pull the existing harness PowerShell image or run in CI'
        : false,
  };
  const check = (name, fn) => test(`${lang}: ${name}`, options, fn);
  const pair = lang === 'sh' ? ['haive', 'uninstall.sh'] : ['haive.ps1', 'uninstall.ps1'];
  const otherPair = lang === 'sh' ? ['haive.ps1', 'uninstall.ps1'] : ['haive', 'uninstall.sh'];
  const sha = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const staticBytes = Object.fromEntries(
    [...pair, ...otherPair].map((name) => [
      name,
      readFileSync(join(repo, 'install', 'static', name)),
    ]),
  );
  const composeFiles = {
    'docker-compose.yml': 'services: {}\n',
    'docker-compose.run.yml': 'services:\n  mailpit:\n    environment:\n      MP_UI_AUTH: x\n',
    'docker-compose.gpu.yml': 'services: {}\n',
    'docker-compose.vulkan.yml': 'services: {}\n',
  };
  const composeHashes = Object.fromEntries(
    Object.entries(composeFiles).map(([name, bytes]) => [name, sha(bytes)]),
  );
  const scriptHashes = Object.fromEntries(
    Object.entries(staticBytes).map(([name, bytes]) => [name, sha(bytes)]),
  );
  const release = (publicInstall, files = scriptHashes) => ({
    ...manifest,
    channel: publicInstall ? 'public' : 'customer',
    bundle: {
      files: composeHashes,
      env: [],
      known: [],
      ...(files === null ? {} : { scripts: { files, known: [] } }),
    },
  });
  const network = (f) =>
    existsSync(join(f.root, 'network-calls'))
      ? readFileSync(join(f.root, 'network-calls'), 'utf8')
      : '';
  // The PowerShell stub appends URIs without a newline between them.
  const requests = (f) => network(f).split(/\s+|(?=https?:\/\/)/);
  const snapshot = (dir) =>
    Object.fromEntries(
      readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
    );
  const noStage = (f) =>
    assert.ok(!readdirSync(f.dir).some((name) => name.startsWith('.haive-install.')));
  const installed = (options, extra = []) => {
    const f = fixture(lang, options);
    const r = f.install(extra.map((x) => f.flag(x)));
    return { f, r, out: r.stdout + r.stderr };
  };

  for (const publicInstall of [true, false]) {
    const label = `public=${publicInstall}`;
    for (const repoName of ['martinambrus/haive', 'acme/fork'])
      check(`static scripts: placed and verified (${label}, repo=${repoName})`, () => {
        const f = fixture(lang, {
          publicInstall,
          data: release(publicInstall),
          statics: staticBytes,
        });
        try {
          if (repoName !== 'martinambrus/haive') f.env.HAIVE_REPO = repoName;
          const r = f.install();
          assert.equal(r.status, 0, r.stdout + r.stderr);
          for (const name of pair) {
            assert.deepEqual(readFileSync(join(f.dir, name)), staticBytes[name], name);
            assert.equal(statSync(join(f.dir, name)).mode & 0o777, lang === 'sh' ? 0o700 : 0o644);
            assert.ok(
              network(f).includes(
                `https://raw.githubusercontent.com/${repoName}/v9.9.9/install/static/${name}`,
              ),
              name,
            );
          }
          for (const name of otherPair)
            assert.ok(!requests(f).some((url) => url.endsWith(`/install/static/${name}`)), name);
          const record = JSON.parse(readFileSync(join(f.dir, '.haive-bundle.json'), 'utf8'));
          assert.deepEqual(Object.keys(record.scripts), pair);
          assert.deepEqual(
            record.scripts,
            Object.fromEntries(pair.map((n) => [n, scriptHashes[n]])),
          );
          assert.deepEqual(Object.keys(record.files), [
            'docker-compose.yml',
            'docker-compose.run.yml',
          ]);
          const env = readFileSync(join(f.dir, '.env'), 'utf8');
          assert.deepEqual(env.match(/^HAIVE_REPO=.*$/gm), [`HAIVE_REPO=${repoName}`]);
          noStage(f);

          const helper = join(f.dir, pair[0]);
          const version = f.invoke(helper, ['version']);
          assert.equal(version.status, 0, version.stdout + version.stderr);
          const port = env.match(/^HAIVE_API_PORT=(\d+)$/m)[1];
          assert.ok(network(f).includes(`http://localhost:${port}/version`));
          const upgrade = f.invoke(
            helper,
            lang === 'sh' ? ['upgrade', '--version', '10.0.0'] : ['upgrade', '-Version', '10.0.0'],
          );
          assert.equal(upgrade.status, 0, upgrade.stdout + upgrade.stderr);
          const argv = f.calls().trim().split('\n').at(-1).split('\t');
          assert.ok(argv.includes('unit-network'));
          assert.ok(argv.includes('COMPOSE_PROJECT_NAME=unit'));
          assert.ok(argv.includes('HAIVE_INSTALL_ID=unit'));
          assert.ok(
            publicInstall
              ? argv.includes(
                  `https://github.com/${repoName}/releases/download/v10.0.0/release.json`,
                )
              : argv.includes(`${registry}/haive-customer-release:10.0.0`),
            argv.join(' '),
          );
          const gone = f.invoke(join(f.dir, pair[1]), [f.flag('yes')]);
          assert.equal(gone.status, 0, gone.stdout + gone.stderr);
          assert.ok(f.calls().includes('\tvolume\tinspect\tunit_postgres_data\n'));
          assert.ok(!existsSync(join(f.dir, '.docker')));
        } finally {
          f.clean();
        }
      });

    for (const name of pair)
      for (const failure of ['tampered', 'missing'])
        for (const force of [false, true])
          check(`static scripts: ${failure} ${name} stops (${label}, force=${force})`, () => {
            const statics = { ...staticBytes };
            if (failure === 'missing') delete statics[name];
            else statics[name] = Buffer.concat([statics[name], Buffer.from('# changed\n')]);
            const f = fixture(lang, { publicInstall, data: release(publicInstall), statics });
            try {
              if (force) {
                mkdirSync(f.dir);
                for (const file of ['operator-file', ...pair, 'docker-compose.gpu.yml'])
                  writeFileSync(join(f.dir, file), `keep ${file}`);
              }
              const before = force ? snapshot(f.dir) : null;
              const r = f.install(force ? [f.flag('force')] : []);
              const out = r.stdout + r.stderr;
              assert.notEqual(r.status, 0, out);
              assert.ok(out.includes(name), out);
              if (force) assert.deepEqual(snapshot(f.dir), before);
              else assert.ok(!existsSync(f.dir));
            } finally {
              f.clean();
            }
          });

    check(`static scripts: an incomplete or malformed declaration is refused (${label})`, () => {
      const without = (name) =>
        Object.fromEntries(Object.entries(scriptHashes).filter(([key]) => key !== name));
      const variants = [
        ...pair.map((name) => release(publicInstall, without(name))),
        ...pair.map((name) => release(publicInstall, { ...scriptHashes, [name]: 'sha256:xyz' })),
        { ...release(publicInstall), bundle: { ...release(publicInstall).bundle, scripts: {} } },
      ];
      for (const data of variants) {
        const { f, r, out } = installed({ publicInstall, data, statics: staticBytes });
        try {
          assert.notEqual(r.status, 0, out);
          assert.ok(!existsSync(f.dir), out);
          assert.ok(!network(f).includes('/install/static/'));
        } finally {
          f.clean();
        }
      }
    });

    check(`static scripts: an unknown script name is ignored (${label})`, () => {
      const data = release(publicInstall, { ...scriptHashes, 'doctor.sh': 'nonsense' });
      const { f, r, out } = installed({ publicInstall, data, statics: staticBytes });
      try {
        assert.equal(r.status, 0, out);
        assert.ok(!existsSync(join(f.dir, 'doctor.sh')));
        assert.ok(!network(f).includes('doctor.sh'));
        const record = JSON.parse(readFileSync(join(f.dir, '.haive-bundle.json'), 'utf8'));
        assert.deepEqual(Object.keys(record.scripts), pair);
      } finally {
        f.clean();
      }
    });

    check(`static scripts: a repository that is not owner/name is refused (${label})`, () => {
      for (const value of ['acme', 'acme/..', './fork', 'a/b/c', 'acme/fo rk']) {
        const f = fixture(lang, {
          publicInstall,
          data: release(publicInstall),
          statics: staticBytes,
        });
        try {
          f.env.HAIVE_REPO = value;
          const r = f.install();
          assert.notEqual(r.status, 0, value + r.stdout + r.stderr);
          assert.match(r.stdout + r.stderr, /owner\/name/, value);
          assert.ok(!existsSync(f.dir), value);
        } finally {
          f.clean();
        }
      }
    });

    for (const scripts of [true, false])
      check(`static scripts: an unselected overlay (${label}, scripts=${scripts})`, () => {
        const f = fixture(lang, {
          publicInstall,
          data: release(publicInstall, scripts ? scriptHashes : null),
          statics: staticBytes,
        });
        try {
          mkdirSync(f.dir);
          const overlays = ['docker-compose.gpu.yml', 'docker-compose.vulkan.yml'];
          for (const name of overlays) writeFileSync(join(f.dir, name), 'services: {}\n');
          const r = f.install([f.flag('force')]);
          assert.equal(r.status, 0, r.stdout + r.stderr);
          for (const name of overlays) assert.equal(existsSync(join(f.dir, name)), !scripts, name);
        } finally {
          f.clean();
        }
      });

    check(`static scripts: a release without them stays as before (${label})`, () => {
      const data = release(publicInstall, null);
      const { f, r, out } = installed({ publicInstall, data, statics: staticBytes });
      try {
        assert.equal(r.status, 0, out);
        assert.ok(!network(f).includes('/install/static/'));
        assert.doesNotMatch(readFileSync(join(f.dir, '.env'), 'utf8'), /HAIVE_REPO/);
        const record = JSON.parse(readFileSync(join(f.dir, '.haive-bundle.json'), 'utf8'));
        assert.deepEqual(Object.keys(record), ['version', 'files']);
        for (const name of pair)
          assert.notDeepEqual(readFileSync(join(f.dir, name)), staticBytes[name]);
      } finally {
        f.clean();
      }
    });
  }

  if (lang === 'sh')
    check('static scripts: the selected GPU overlay stays, the other goes', () => {
      const f = fixture(lang, {
        publicInstall: true,
        data: release(true),
        statics: staticBytes,
        gpu: true,
      });
      try {
        mkdirSync(f.dir);
        writeFileSync(join(f.dir, 'docker-compose.vulkan.yml'), 'services: {}\n');
        const r = f.install([f.flag('force')]);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.ok(existsSync(join(f.dir, 'docker-compose.gpu.yml')));
        assert.ok(!existsSync(join(f.dir, 'docker-compose.vulkan.yml')));
      } finally {
        f.clean();
      }
    });
  for (const publicInstall of [true, false]) {
    const files = {
      'docker-compose.yml': 'services: {}\n',
      'docker-compose.run.yml': 'services:\n  mailpit:\n    environment:\n      MP_UI_AUTH: x\n',
      'docker-compose.gpu.yml': 'services: {}\n',
      'docker-compose.vulkan.yml': 'services: {}\n',
    };
    const hashes = Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => [
        name,
        'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      ]),
    );
    const data = {
      ...manifest,
      channel: publicInstall ? 'public' : 'customer',
      bundle: { files: hashes, env: [], known: [] },
    };
    check(
      `generated upgrade explains the version needed for recovery (public=${publicInstall})`,
      () => {
        const f = fixture(lang, { publicInstall, data });
        try {
          const installed = f.install();
          assert.equal(installed.status, 0, installed.stdout + installed.stderr);
          const r = f.invoke(join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1'), ['upgrade']);
          assert.equal(r.status, 2, r.stdout + r.stderr);
          assert.match(r.stdout + r.stderr, /recovery.*interrupted upgrade target.*updater image/i);
          assert.match(r.stdout + r.stderr, /upgrade_runs\.to_version/);
          assert.ok(
            !f
              .calls()
              .split('\n')
              .some((line) => line.includes('\trun\t')),
          );
        } finally {
          f.clean();
        }
      },
    );
    check(`force install replaces linked helpers safely (public=${publicInstall})`, () => {
      const f = fixture(lang, { publicInstall, data });
      try {
        mkdirSync(f.dir);
        const names = lang === 'sh' ? ['haive', 'uninstall.sh'] : ['haive.ps1', 'uninstall.ps1'];
        const outside = names.map((name) => join(f.root, `outside-${name}`));
        for (const [index, name] of names.entries()) {
          writeFileSync(outside[index], `operator file ${index}`, { mode: 0o600 });
          symlinkSync(outside[index], join(f.dir, name));
        }
        const envTarget = join(f.root, 'outside-env');
        if (lang === 'sh') symlinkSync(envTarget, join(f.dir, '.env'));
        const before = outside.map((path) => ({
          bytes: readFileSync(path),
          mode: statSync(path).mode,
        }));
        const r = f.install([f.flag('force')]);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.ok(!existsSync(envTarget), 'dangling env target stays absent');
        assert.ok(lstatSync(join(f.dir, '.env')).isFile());
        for (const [index, name] of names.entries()) {
          assert.deepEqual(readFileSync(outside[index]), before[index].bytes, name);
          assert.equal(statSync(outside[index]).mode, before[index].mode, name);
          assert.ok(lstatSync(join(f.dir, name)).isFile(), name);
          if (lang === 'sh') assert.equal(statSync(join(f.dir, name)).mode & 0o777, 0o700);
        }
        assert.ok(!readdirSync(f.dir).some((name) => name.startsWith('.haive-install.')));
      } finally {
        f.clean();
      }
    });
    check(`force install replaces linked bundle entries (public=${publicInstall})`, () => {
      const f = fixture(lang, { publicInstall, data });
      try {
        mkdirSync(f.dir);
        const names = ['.haive-bundle.json', 'docker-compose.yml', 'docker-compose.run.yml'];
        const outside = names.map((name) => join(f.root, `outside-${name}`));
        for (const [index, name] of names.entries()) {
          writeFileSync(outside[index], `operator file ${index}`, { mode: 0o600 });
          symlinkSync(outside[index], join(f.dir, name));
        }
        const before = outside.map((path) => ({ bytes: readFileSync(path), info: statSync(path) }));
        const r = f.install([f.flag('force')]);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        for (const [index, name] of names.entries()) {
          assert.deepEqual(readFileSync(outside[index]), before[index].bytes, name);
          assert.equal(statSync(outside[index]).mode, before[index].info.mode, name);
          assert.equal(statSync(outside[index]).uid, before[index].info.uid, name);
          assert.equal(statSync(outside[index]).gid, before[index].info.gid, name);
          const installed = join(f.dir, name);
          assert.ok(lstatSync(installed).isFile(), name);
          if (lang === 'sh' || process.platform !== 'win32') {
            assert.equal(statSync(installed).mode & 0o777, 0o644, name);
            assert.equal(statSync(installed).uid, statSync(f.dir).uid, name);
            assert.equal(statSync(installed).gid, statSync(f.dir).gid, name);
          }
          if (name !== '.haive-bundle.json')
            assert.equal(readFileSync(installed, 'utf8'), files[name]);
        }
        assert.deepEqual(JSON.parse(readFileSync(join(f.dir, names[0]), 'utf8')), {
          version: '9.9.9',
          files: Object.fromEntries(Object.entries(hashes).slice(0, 2)),
        });
        assert.ok(!readdirSync(f.dir).some((name) => name.startsWith('.haive-install.')));
      } finally {
        f.clean();
      }
    });
    for (const name of [
      '.haive-bundle.json',
      'docker-compose.yml',
      '.env',
      ...(lang === 'sh' ? ['haive', 'uninstall.sh'] : ['haive.ps1', 'uninstall.ps1']),
    ])
      for (const linked of [false, true])
        check(
          `force install refuses a bundle directory (${name}, linked=${linked}, public=${publicInstall})`,
          () => {
            const f = fixture(lang, { publicInstall, data });
            try {
              mkdirSync(f.dir);
              const target = linked ? join(f.root, 'outside-directory') : join(f.dir, name);
              mkdirSync(target);
              writeFileSync(join(target, 'operator-file'), 'keep');
              if (linked) symlinkSync(target, join(f.dir, name), 'dir');
              const before = statSync(target);
              const r = f.install([f.flag('force')]);
              assert.notEqual(r.status, 0, r.stdout + r.stderr);
              assert.match(
                r.stdout + r.stderr,
                lang === 'ps1' && name === '.env'
                  ? /already holds a Haive install/
                  : /bundle destination is a directory/,
              );
              assert.ok(
                !existsSync(join(f.dir, 'docker-compose.run.yml')),
                'refuse before placing any bundle file',
              );
              assert.deepEqual(readdirSync(target), ['operator-file']);
              assert.equal(readFileSync(join(target, 'operator-file'), 'utf8'), 'keep');
              assert.equal(statSync(target).mode, before.mode);
              assert.ok(!readdirSync(f.dir).some((entry) => entry.startsWith('.haive-install.')));
            } finally {
              f.clean();
            }
          },
        );
    check(`bundle record contains only installed verified files (public=${publicInstall})`, () => {
      const f = fixture(lang, { publicInstall, data, fail: 'record-chown' });
      try {
        const r = f.install();
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.ok(!existsSync(join(f.root, 'record-chown-attempted')), 'skip a no-op chown');
        const record = join(f.dir, '.haive-bundle.json');
        assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), {
          version: '9.9.9',
          files: Object.fromEntries(Object.entries(hashes).slice(0, 2)),
        });
        if (lang === 'sh' || process.platform !== 'win32') {
          assert.equal(statSync(record).mode & 0o777, 0o644);
          assert.equal(statSync(record).uid, statSync(f.dir).uid);
          assert.equal(statSync(record).gid, statSync(f.dir).gid);
        }
        if (publicInstall)
          assert.equal(
            readFileSync(join(f.root, 'network-calls'), 'utf8').match(
              /https:\/\/github.com\/[^\s]*release.json/g,
            )?.length,
            1,
            'one public manifest fetch',
          );
      } finally {
        f.clean();
      }
    });
    if (publicInstall)
      for (const matches of [true, false])
        check(`failed record chown rechecks ownership (matches=${matches})`, () => {
          const f = fixture(lang, {
            publicInstall,
            data,
            fail: matches ? 'record-chown-recheck' : 'record-chown-wrong',
          });
          try {
            const r = f.install();
            assert.ok(existsSync(join(f.root, 'record-chown-attempted')));
            if (matches) {
              assert.equal(r.status, 0, r.stdout + r.stderr);
              assert.ok(existsSync(join(f.dir, '.env')));
            } else {
              assert.notEqual(r.status, 0);
              assert.match(r.stdout + r.stderr, /cannot set bundle record owner/);
              assert.ok(
                !existsSync(join(f.dir, 'docker-compose.yml')),
                'refuse before placing the compose bundle',
              );
              assert.ok(!existsSync(join(f.dir, '.env')));
            }
          } finally {
            f.clean();
          }
        });
    check(`bundle hash mismatch refuses before creating install (public=${publicInstall})`, () => {
      const name = 'docker-compose.run.yml';
      const f = fixture(lang, {
        publicInstall,
        data: {
          ...data,
          bundle: { ...data.bundle, files: { ...hashes, [name]: 'sha256:' + '0'.repeat(64) } },
        },
      });
      try {
        const r = f.install();
        assert.notEqual(r.status, 0);
        assert.match(r.stdout + r.stderr, /hash mismatch.*docker-compose.run.yml/i);
        assert.match(r.stdout + r.stderr, /retry the installer.*report.*publisher/i);
        assert.ok(!existsSync(f.dir), 'no half-installed tree');
        mkdirSync(f.dir);
        writeFileSync(join(f.dir, 'docker-compose.yml'), 'operator file');
        const retry = f.install([f.flag('force')]);
        assert.notEqual(retry.status, 0);
        assert.deepEqual(readdirSync(f.dir), ['docker-compose.yml']);
        assert.equal(readFileSync(join(f.dir, 'docker-compose.yml'), 'utf8'), 'operator file');
        assert.ok(!existsSync(join(f.root, 'container')), 'manifest container removed');
        assert.deepEqual(
          readdirSync(f.root).filter((x) => x.startsWith('haive-install')),
          [],
          'scratch removed',
        );
      } finally {
        f.clean();
      }
    });
    if (lang === 'sh') {
      for (const needsHash of [true, false])
        check(
          `missing hash tools are checked before bundle downloads (bundle=${needsHash}, public=${publicInstall})`,
          () => {
            const source = readFileSync(join(repo, 'install/install.sh'), 'utf8').replace(
              'set -eu',
              `set -eu
command() (
  case "$*" in '-v sha256sum'|'-v shasum') return 1 ;; esac
  unset -f command
  command "$@"
)`,
            );
            const f = fixture(lang, { publicInstall, data: needsHash ? data : manifest, source });
            try {
              const r = f.install();
              if (needsHash) {
                assert.notEqual(r.status, 0);
                assert.match(r.stdout + r.stderr, /sha256sum.*shasum/i);
                assert.doesNotMatch(
                  existsSync(join(f.root, 'network-calls'))
                    ? readFileSync(join(f.root, 'network-calls'), 'utf8')
                    : '',
                  /docker-compose/,
                );
                assert.ok(!existsSync(f.dir));
              } else {
                assert.equal(r.status, 0, r.stdout + r.stderr);
                assert.ok(existsSync(join(f.dir, '.env')));
              }
            } finally {
              f.clean();
            }
          },
        );
      check(`selected GPU overlay is verified and recorded (public=${publicInstall})`, () => {
        const f = fixture(lang, { publicInstall, data, gpu: true });
        try {
          const r = f.install();
          assert.equal(r.status, 0, r.stdout + r.stderr);
          const record = JSON.parse(readFileSync(join(f.dir, '.haive-bundle.json'), 'utf8'));
          assert.deepEqual(record.files, Object.fromEntries(Object.entries(hashes).slice(0, 3)));
        } finally {
          f.clean();
        }
      });
      check(`selected GPU overlay hash mismatch refuses (public=${publicInstall})`, () => {
        const f = fixture(lang, {
          publicInstall,
          gpu: true,
          data: {
            ...data,
            bundle: {
              ...data.bundle,
              files: { ...hashes, 'docker-compose.gpu.yml': 'sha256:' + '0'.repeat(64) },
            },
          },
        });
        try {
          const r = f.install();
          assert.notEqual(r.status, 0);
          assert.match(r.stdout + r.stderr, /hash mismatch.*docker-compose.gpu.yml/i);
          assert.ok(!existsSync(f.dir));
        } finally {
          f.clean();
        }
      });
    }
    check(`legacy release writes no bundle record (public=${publicInstall})`, () => {
      const f = fixture(lang, { publicInstall });
      try {
        const r = f.install();
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.ok(!existsSync(join(f.dir, '.haive-bundle.json')));
        assert.ok(existsSync(join(f.dir, '.env')));
      } finally {
        f.clean();
      }
    });
  }
  for (const publicInstall of [true, false])
    check(`generated helper forwards bundle replacement flag (public=${publicInstall})`, () => {
      const f = fixture(lang, { publicInstall });
      try {
        assert.equal(f.install().status, 0);
        const args =
          lang === 'sh'
            ? ['upgrade', '--version', '10.0.0', '--replace-modified-bundle']
            : ['upgrade', '-Version', '10.0.0', '--replace-modified-bundle'];
        const r = f.invoke(join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1'), args);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const argv = f.calls().trim().split('\n').at(-1).split('\t');
        const imageAt = argv.indexOf('ghcr.io/martinambrus/haive-updater:10.0.0');
        assert.ok(imageAt > 0);
        assert.ok(argv.indexOf('--replace-modified-bundle') > imageAt);
      } finally {
        f.clean();
      }
    });
  check('unknown Bundle field is legacy and writes no record', () => {
    const f = fixture(lang, {
      data: {
        ...manifest,
        Bundle: {
          files: {
            'docker-compose.yml':
              'sha256:' + createHash('sha256').update('services: {}\n').digest('hex'),
            'docker-compose.run.yml':
              'sha256:' +
              createHash('sha256')
                .update('services:\n  mailpit:\n    environment:\n      MP_UI_AUTH: x\n')
                .digest('hex'),
          },
        },
      },
    });
    try {
      const r = f.install();
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(join(f.dir, '.haive-bundle.json')));
    } finally {
      f.clean();
    }
  });
  check('generated upgrade usage documents replacement of modified bundles', () => {
    const f = fixture(lang);
    try {
      assert.equal(f.install().status, 0);
      const r = f.invoke(join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1'), ['upgrade']);
      assert.match(r.stdout + r.stderr, /--replace-modified-bundle/);
    } finally {
      f.clean();
    }
  });
  for (const publicInstall of [true, false])
    check(`boot ignores shell identity and env-file overrides (public=${publicInstall})`, () => {
      const overrides = {
        HAIVE_INSTALL_ID: 'foreign',
        COMPOSE_PROJECT_NAME: 'foreign_project',
        COMPOSE_ENV_FILES: 'foreign.env',
        COMPOSE_DISABLE_ENV_FILE: '1',
      };
      const f = fixture(lang, {
        publicInstall,
        start: true,
        afterInstall: Object.entries(overrides)
          .map(([key, value]) => `if ($env:${key} -cne '${value}') { exit 93 }`)
          .join('\n'),
      });
      try {
        Object.assign(f.env, overrides);
        assert.equal(f.install().status, 0);
        const env = readFileSync(join(f.dir, '.env'), 'utf8');
        assert.match(env, /^HAIVE_INSTALL_ID=unit$/m);
        assert.match(env, /^COMPOSE_PROJECT_NAME=unit$/m);
        assert.equal(readFileSync(join(f.root, 'boot-overrides'), 'utf8'), 'pull\nup\n');
      } finally {
        f.clean();
      }
    });
  check('Mailpit summary warns when the release bundle has no login', () => {
    const f = fixture(lang, { start: true, fail: 'old-bundle' });
    try {
      const r = f.install();
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const output = r.stdout + r.stderr;
      assert.match(output, /Mail[^\n]*http:\/\/localhost:\d+[^\n]*no login in this release/);
      assert.doesNotMatch(output, /user haive, MAILPIT_UI_PASSWORD/);
    } finally {
      f.clean();
    }
  });
  for (const publicInstall of [true, false])
    check(`Mailpit password and login summary (public=${publicInstall})`, () => {
      const f = fixture(lang, { publicInstall, start: true });
      try {
        const r = f.install();
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const env = readFileSync(join(f.dir, '.env'), 'utf8');
        const password = env.match(/^MAILPIT_UI_PASSWORD=(.*)$/m)?.[1];
        assert.ok(password && /^[0-9a-f]{48}$/.test(password), '24-byte hex Mailpit password');
        const output = r.stdout + r.stderr;
        assert.ok(!output.includes(password), 'Mailpit password must stay out of installer output');
        assert.match(
          output,
          /Mail[^\n]*http:\/\/localhost:\d+[^\n]*haive[^\n]*MAILPIT_UI_PASSWORD[^\n]*\.env/,
        );
        if (lang === 'sh') assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, 0o600);
      } finally {
        f.clean();
      }
    });
  check('empty Mailpit password stops before writing install files', () => {
    const f = fixture(lang, { publicInstall: true, fail: 'mailpit-secret' });
    try {
      const r = f.install();
      assert.notEqual(r.status, 0, 'empty Mailpit password must refuse installation');
      assert.match(`${r.stdout}${r.stderr}`, /could not generate secrets/i);
      assert.ok(!existsSync(join(f.dir, '.env')), 'no env with an empty Mailpit password');
      assert.ok(
        !existsSync(join(f.dir, 'docker-compose.yml')),
        'no partial bundle after secret refusal',
      );
    } finally {
      f.clean();
    }
  });
  if (lang === 'sh') {
    for (const publicInstall of [true, false]) {
      check(
        `recover-admin uses this install and forwards arguments (public=${publicInstall})`,
        () => {
          const f = fixture(lang, { publicInstall });
          try {
            assert.equal(f.install().status, 0);
            const args = [
              '--email',
              'admin@example.com',
              '--user-id',
              '00000000-0000-4000-8000-000000000001',
            ];
            const result = f.invoke(join(f.dir, 'haive'), ['recover-admin', ...args]);
            assert.equal(result.status, 0, result.stdout + result.stderr);
            const argv = f.calls().trim().split('\n').at(-1).split('\t');
            assert.deepEqual(argv.slice(-args.length), args);
            for (const value of [
              'unit-network',
              'HAIVE_INSTALL_ID=unit',
              'DATABASE_URL',
              'REDIS_URL=redis://redis:6379',
              'CONFIG_ENCRYPTION_KEY',
              '--entrypoint',
              'node',
              'ghcr.io/martinambrus/haive-updater:9.9.9',
              'packages/updater/dist/recover-admin-cli.js',
            ])
              assert.ok(argv.includes(value), value);
            assert.ok(!argv.includes('-v'), 'recovery needs no host mounts');
            assert.ok(
              !argv.some(
                (arg) =>
                  arg.startsWith('DATABASE_URL=') || arg.startsWith('CONFIG_ENCRYPTION_KEY='),
              ),
              'secrets travel in the environment rather than argv',
            );
            const env = readFileSync(join(f.root, 'updater-env'), 'utf8');
            assert.ok(env.startsWith('postgres://haive:'));
            assert.ok(env.includes('@postgres:5432/haive\n'));
            assert.ok(env.trim().split('\n')[1]);
          } finally {
            f.clean();
          }
        },
      );
    }
  }
  if (lang === 'sh') {
    for (const [name, missingKey, required, forbidden] of [
      ['allows a missing encryption key', true, [], []],
      ['disables persistent container logs', false, ['--log-driver', 'none'], []],
      ['runs without a TTY', false, ['-i'], ['-it', '-t']],
    ]) {
      check(`recover-admin ${name}`, () => {
        const f = fixture(lang, { publicInstall: true });
        try {
          assert.equal(f.install().status, 0);
          if (missingKey) {
            const envPath = join(f.dir, '.env');
            writeFileSync(
              envPath,
              readFileSync(envPath, 'utf8').replace(/^CONFIG_ENCRYPTION_KEY=.*\n/m, ''),
            );
          }
          const result = f.invoke(join(f.dir, 'haive'), [
            'recover-admin',
            '--email',
            'admin@example.com',
          ]);
          assert.equal(result.status, 0, result.stdout + result.stderr);
          const argv = f.calls().trim().split('\n').at(-1).split('\t');
          for (const value of required) assert.ok(argv.includes(value), value);
          for (const value of forbidden) assert.ok(!argv.includes(value), value);
          if (missingKey)
            assert.ok(readFileSync(join(f.root, 'updater-env'), 'utf8').endsWith('\n\n'));
        } finally {
          f.clean();
        }
      });
    }
  }
  if (lang === 'sh') {
    for (const publicInstall of [true, false]) {
      check(`version asks this install's port, not the shell's (public=${publicInstall})`, () => {
        const f = fixture(lang, { publicInstall });
        try {
          assert.equal(f.install().status, 0);
          const envPath = join(f.dir, '.env');
          writeFileSync(
            envPath,
            readFileSync(envPath, 'utf8').replace(/^HAIVE_API_PORT=.*$/m, 'HAIVE_API_PORT=4517'),
          );
          f.env.HAIVE_API_PORT = '3001';
          const result = f.invoke(join(f.dir, 'haive'), ['version']);
          assert.equal(result.status, 0, result.stdout + result.stderr);
          const asked = readFileSync(join(f.root, 'network-calls'), 'utf8').trim().split('\n');
          assert.match(asked.at(-1), /http:\/\/localhost:4517\/version$/);
        } finally {
          f.clean();
        }
      });
    }
  }
  check('leftover fixture config and home cannot affect another run', () => {
    const leftover = fixture(lang);
    const current = fixture(lang);
    try {
      for (const key of ['DOCKER_CONFIG', 'HOME', 'USERPROFILE'])
        assert.notEqual(current.env[key], leftover.env[key], `${key} belongs to each fixture`);
      // A killed run may leave a selected context whose metadata no longer exists.
      mkdirSync(leftover.env.DOCKER_CONFIG);
      const stale = JSON.stringify({ currentContext: 'missing', auths: {} });
      writeFileSync(join(leftover.env.DOCKER_CONFIG, 'config.json'), stale);
      const r = current.install();
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(readFileSync(join(leftover.env.DOCKER_CONFIG, 'config.json'), 'utf8'), stale);
    } finally {
      leftover.clean();
      current.clean();
    }
  });
  for (const selection of [
    'config',
    'host env',
    'context env',
    'context env default',
    'context env empty',
    'default',
    'symlink',
    'escaped',
  ])
    check(`daemon context preserved without user credentials: ${selection}`, () => {
      const f = fixture(lang, { start: true });
      const userConfig = join(f.root, 'user-docker');
      f.env.DOCKER_CONFIG = userConfig;
      const currentContext = selection.includes('default')
        ? 'default'
        : selection.endsWith('empty')
          ? ''
          : 'x';
      let original = JSON.stringify({
        auths: { private: { auth: 'user-secret' } },
        credsStore: 'currentContext',
        credHelpers: { private: 'helper' },
        currentContext,
      });
      if (selection === 'escaped')
        original = original.replace('"currentContext":"x"', '"currentContext":"\\u0078"');
      const hash = (name) => createHash('sha256').update(name).digest('hex');
      const store = join(f.root, 'real-contexts');
      try {
        mkdirSync(userConfig);
        mkdirSync(store);
        for (const name of ['x', 'override'])
          for (const kind of ['meta', 'tls']) {
            const entry = join(store, kind, hash(name));
            mkdirSync(entry, { recursive: true });
            writeFileSync(
              join(entry, kind === 'meta' ? 'meta.json' : 'key.pem'),
              kind === 'meta' ? JSON.stringify({ Name: name }) : `secret-${name}`,
            );
            chmodSync(entry, 0o755);
            chmodSync(join(entry, kind === 'meta' ? 'meta.json' : 'key.pem'), 0o644);
          }
        if (selection === 'symlink') symlinkSync(store, join(userConfig, 'contexts'));
        else mkdirSync(join(userConfig, 'contexts'));
        if (selection !== 'symlink')
          for (const kind of ['meta', 'tls']) {
            mkdirSync(join(userConfig, 'contexts', kind));
            for (const name of ['x', 'override'])
              symlinkSync(
                join(store, kind, hash(name)),
                join(userConfig, 'contexts', kind, hash(name)),
              );
          }
        writeFileSync(join(userConfig, 'config.json'), original);
        if (selection === 'host env') f.env.DOCKER_HOST = 'unix:///selected.sock';
        if (selection.startsWith('context env')) f.env.DOCKER_CONTEXT = 'override';
        const r = f.install();
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const staged = JSON.parse(readFileSync(join(f.root, 'login-config.json'), 'utf8'));
        assert.equal(staged.currentContext, currentContext);
        assert.deepEqual(Object.keys(staged).sort(), ['auths', 'currentContext']);
        assert.deepEqual(Object.keys(staged.auths), ['127.0.0.1:54321']);
        const wanted = [...new Set([currentContext, f.env.DOCKER_CONTEXT])].filter(
          (name) => name && name !== 'default',
        );
        for (const kind of ['meta', 'tls']) {
          const seen = join(f.root, 'seen-contexts', kind);
          assert.deepEqual(
            existsSync(seen) ? readdirSync(seen).sort() : [],
            wanted.map(hash).sort(),
          );
          const final = join(f.dir, '.docker/contexts', kind);
          assert.deepEqual(
            existsSync(final) ? readdirSync(final).sort() : [],
            wanted.map(hash).sort(),
          );
          for (const name of wanted)
            assert.equal(lstatSync(join(final, hash(name))).isSymbolicLink(), false);
          for (const name of ['x', 'override']) {
            assert.equal(statSync(join(store, kind, hash(name))).mode & 0o777, 0o755);
            assert.equal(
              statSync(join(store, kind, hash(name), kind === 'meta' ? 'meta.json' : 'key.pem'))
                .mode & 0o777,
              0o644,
            );
          }
        }
        assert.equal(
          readFileSync(join(f.root, 'daemon-env'), 'utf8'),
          `${f.env.DOCKER_HOST}\n${f.env.DOCKER_CONTEXT}\n`,
        );
        assert.equal(readFileSync(join(userConfig, 'config.json'), 'utf8'), original);
        const final = JSON.parse(readFileSync(join(f.dir, '.docker/config.json'), 'utf8'));
        assert.equal(
          final.currentContext,
          currentContext && currentContext !== 'default' ? currentContext : undefined,
        );
        for (const verb of ['pull', 'up']) {
          assert.ok(
            f
              .calls()
              .split('\n')
              .some(
                (line) =>
                  line.startsWith(`config=${f.dir}/.docker\tcompose\t`) &&
                  line.split('\t').includes(verb),
              ),
            `install-time ${verb} uses final config`,
          );
          const helper = join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1');
          const r = f.invoke(helper, [verb]);
          assert.equal(r.status, 0, r.stdout + r.stderr);
          const call = f.calls().trim().split('\n').at(-1);
          assert.ok(call.startsWith(`config=${f.dir}/.docker\tcompose\t`));
          assert.ok(call.split('\t').includes(verb));
        }
      } finally {
        f.clean();
      }
    });
  for (const selected of ['config', 'environment'])
    check(`missing selected context fails closed: ${selected}`, () => {
      const f = fixture(lang);
      try {
        const config = join(f.root, 'user-docker');
        mkdirSync(config);
        writeFileSync(
          join(config, 'config.json'),
          JSON.stringify({ currentContext: selected === 'config' ? 'missing' : 'default' }),
        );
        f.env.DOCKER_CONFIG = config;
        if (selected === 'environment') f.env.DOCKER_CONTEXT = 'missing';
        const r = f.install();
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout + r.stderr, /selected Docker context.*metadata/i);
        assert.ok(!f.calls().includes('\tlogin\t'));
        assert.ok(!existsSync(f.dir));
      } finally {
        f.clean();
      }
    });
  if (lang === 'sh')
    for (const hashTools of ['fallback', 'missing'])
      check(`context hash tools: ${hashTools}`, () => {
        const source = readFileSync(join(repo, 'install/install.sh'), 'utf8')
          .replace('command -v sha256sum', 'false')
          .replace('command -v shasum', hashTools === 'missing' ? 'false' : 'command -v shasum');
        const f = fixture(lang, { source });
        try {
          const config = join(f.root, 'user-docker');
          const hash = createHash('sha256').update('x').digest('hex');
          mkdirSync(join(config, 'contexts/meta', hash), { recursive: true });
          writeFileSync(join(config, 'contexts/meta', hash, 'meta.json'), '{"Name":"x"}');
          writeFileSync(join(config, 'config.json'), '{"currentContext":"x"}');
          f.env.DOCKER_CONFIG = config;
          const r = f.install();
          if (hashTools === 'fallback') {
            assert.equal(r.status, 0, r.stdout + r.stderr);
            assert.ok(existsSync(join(f.dir, '.docker/contexts/meta', hash, 'meta.json')));
          } else {
            assert.notEqual(r.status, 0);
            assert.match(r.stdout + r.stderr, /require sha256sum or shasum/);
            assert.ok(!f.calls().includes('\tlogin\t'));
            assert.ok(!existsSync(f.dir));
          }
        } finally {
          f.clean();
        }
      });
  for (const hash of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)])
    check(`invalid computed context hash fails closed: ${hash}`, () => {
      const original = readFileSync(join(repo, `install/install.${lang}`), 'utf8');
      const marker =
        lang === 'sh' ? '    CHANNEL_HASH=${CHANNEL_HASH%% *}' : '      finally { $sha.Dispose() }';
      assert.ok(original.includes(marker));
      const source = original.replace(
        marker,
        `${marker}\n${lang === 'sh' ? `    CHANNEL_HASH='${hash}'` : `      $hash = '${hash}'`}`,
      );
      const f = fixture(lang, { source });
      try {
        const config = join(f.root, 'user-docker');
        // Supply metadata at the corrupt hash so metadata existence cannot mask a missing validator.
        mkdirSync(join(config, 'contexts/meta', hash), { recursive: true });
        writeFileSync(join(config, 'contexts/meta', hash, 'meta.json'), '{"Name":"x"}');
        writeFileSync(join(config, 'config.json'), '{"currentContext":"x"}');
        f.env.DOCKER_CONFIG = config;
        const r = f.install([f.flag('check')]);
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout + r.stderr, /invalid.*Docker context hash/i);
        assert.ok(!f.calls().includes('\tlogin\t'));
        assert.ok(!existsSync(f.dir));
      } finally {
        f.clean();
      }
    });
  check('generated helper upgrade without extra arguments has clean argv', () => {
    const f = fixture(lang);
    try {
      assert.equal(f.install().status, 0);
      const r = f.invoke(
        join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1'),
        lang === 'sh' ? ['upgrade', '--version', '10.0.0'] : ['upgrade', '-Version', '10.0.0'],
      );
      assert.equal(r.status, 0, r.stdout + r.stderr);
      // Preserve trailing tabs: trim() would hide a null/empty final argument.
      const argv = f.calls().split('\n').filter(Boolean).at(-1).split('\t').slice(1);
      assert.ok(
        argv.every((arg) => arg.length > 0),
        JSON.stringify(argv),
      );
      if (lang === 'ps1') {
        const splatted = JSON.parse(readFileSync(join(f.root, 'helper-argv.json'), 'utf8'));
        assert.ok(
          splatted.every((arg) => typeof arg === 'string' && arg.length > 0),
          JSON.stringify(splatted),
        );
      }
    } finally {
      f.clean();
    }
  });
  for (const version of [undefined, 'latest', 'next'])
    check(`channel requires explicit version before network: ${version ?? 'omitted'}`, () => {
      const f = fixture(lang);
      try {
        const r = f.invoke(f.script, [
          ...(version === undefined ? [] : [f.flag('version'), version]),
          f.flag('dir'),
          f.dir,
          f.flag('install-id'),
          'unit',
          f.flag('channel'),
          'customer',
          f.flag('registry-user'),
          'installer',
          f.flag('no-start'),
        ]);
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout + r.stderr, /channel.*explicit.*version/i);
        assert.ok(!existsSync(join(f.root, 'network-calls')), 'no network calls');
        assert.equal(f.calls(), '', 'no Docker calls');
        assert.ok(!existsSync(f.dir));
      } finally {
        f.clean();
      }
    });
  check('shared GNU flag spellings install the same channel', () => {
    const f = fixture(lang);
    try {
      const r = f.invoke(f.script, [
        '--version',
        '9.9.9',
        '--dir',
        f.dir,
        '--install-id',
        'unit',
        '--channel',
        'customer',
        '--channel-registry',
        registry,
        '--registry-user',
        'installer',
        '--no-start',
      ]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(readFileSync(join(f.dir, '.env'), 'utf8'), /^HAIVE_CHANNEL=customer$/m);
    } finally {
      f.clean();
    }
  });
  for (const stale of ['directory', 'symlink', 'dangling symlink'])
    check(`stale .docker ${stale} refuses before writes and force retry succeeds`, () => {
      const f = fixture(lang);
      try {
        mkdirSync(f.dir);
        const config = join(f.dir, '.docker');
        if (stale === 'directory') mkdirSync(config);
        else {
          const target = join(f.root, 'old-config');
          if (stale === 'symlink') mkdirSync(target);
          symlinkSync(target, config);
        }
        const failed = f.install([f.flag('force')]);
        assert.notEqual(failed.status, 0, failed.stdout + failed.stderr);
        assert.match(failed.stdout + failed.stderr, /\.docker already exists/);
        assert.deepEqual(readdirSync(f.dir), ['.docker'], 'no install files written');
        assert.deepEqual(
          readdirSync(f.root).filter((x) => x.startsWith('haive-install')),
          [],
          'no credential scratch remains',
        );
        rmSync(config, { recursive: true, force: true });
        const retry = f.install([f.flag('force')]);
        assert.equal(retry.status, 0, retry.stdout + retry.stderr);
        assert.ok(existsSync(join(f.dir, '.env')));
        assert.ok(existsSync(join(f.dir, 'docker-compose.yml')));
        assert.ok(existsSync(join(f.dir, '.docker/config.json')));
      } finally {
        f.clean();
      }
    });
  for (const fail of ['race', 'credential-move'])
    check(`exclusive credential placement refuses ${fail} and allows retry`, () => {
      const f = fixture(lang, { fail });
      try {
        const r = f.install();
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.ok(
          !existsSync(join(f.dir, '.env')),
          'remove only this run’s env so retry accepts it',
        );
        if (fail === 'race') {
          assert.match(r.stdout + r.stderr, /\.docker already exists/);
          assert.deepEqual(readdirSync(join(f.dir, '.docker')), ['config.json']);
          assert.equal(readFileSync(join(f.dir, '.docker/config.json'), 'utf8'), 'user-owned');
          rmSync(join(f.dir, '.docker'), { recursive: true });
        } else assert.ok(!existsSync(join(f.dir, '.docker')), 'no final credential after failure');
        assert.deepEqual(
          readdirSync(f.root).filter((x) => x.startsWith('haive-install')),
          [],
        );
        f.env.FAIL_AT = '';
        const retry = f.install([f.flag('force')]);
        assert.equal(retry.status, 0, retry.stdout + retry.stderr);
      } finally {
        f.clean();
      }
    });
  check('bundle failure leaves no final credential and force retry succeeds', () => {
    const f = fixture(lang, { fail: 'bundle' });
    try {
      const failed = f.install();
      assert.notEqual(failed.status, 0, failed.stdout + failed.stderr);
      assert.ok(!existsSync(join(f.dir, '.docker')), 'no final credential after bundle failure');
      assert.ok(!existsSync(join(f.dir, '.env')));
      f.env.FAIL_AT = '';
      const retry = f.install([f.flag('force')]);
      assert.equal(retry.status, 0, retry.stdout + retry.stderr);
      assert.ok(existsSync(join(f.dir, '.docker/config.json')));
    } finally {
      f.clean();
    }
  });
  if (lang === 'ps1') {
    check('failed check reports one error and removes scratch', () => {
      const f = fixture(lang, { fail: 'login' });
      try {
        const r = f.install([f.flag('check')]);
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.ok(!existsSync(f.dir), 'check writes no install');
        assert.match(f.calls(), /\tlogin\t/);
        assert.deepEqual(
          readdirSync(f.root).filter((x) => x.startsWith('haive-install')),
          [],
          'no credential scratch remains',
        );
        assert.equal((r.stdout + r.stderr).match(/error:/g)?.length, 1);
        assert.equal(r.stderr, '', 'no second PowerShell cleanup error');
      } finally {
        f.clean();
      }
    });
    check('pipeline stop after credential claim removes credentials and env', () => {
      const f = fixture(lang, { fail: 'credential-stop' });
      try {
        f.install();
        assert.ok(
          !existsSync(join(f.dir, '.docker')),
          'remove claimed credentials after pipeline stop',
        );
        assert.ok(!existsSync(join(f.dir, '.env')), 'remove this run’s env after pipeline stop');
        assert.deepEqual(
          readdirSync(f.root).filter((x) => x.startsWith('haive-install')),
          [],
        );
        f.env.FAIL_AT = '';
        const retry = f.install([f.flag('force')]);
        assert.equal(retry.status, 0, retry.stdout + retry.stderr);
      } finally {
        f.clean();
      }
    });
    for (const fail of ['mkdir', 'pipeline-stop', 'bundle'])
      check(`scratch removed after post-verification ${fail}`, () => {
        const f = fixture(lang, { fail });
        try {
          const r = f.install();
          // PowerShell pipeline cancellation can return status 0 to its caller.
          if (fail !== 'pipeline-stop') assert.notEqual(r.status, 0, r.stdout + r.stderr);
          assert.ok(!existsSync(join(f.dir, '.env')), 'installation stopped');
          assert.match(f.calls(), /\tcp\t/, 'verification finished');
          assert.deepEqual(
            readdirSync(f.root).filter((x) => x.startsWith('haive-install')),
            [],
          );
        } finally {
          f.clean();
        }
      });
  }
  for (const pathForm of ['relative dot', 'interior dot', 'trailing slash', 'space'])
    check(`normalised config path: ${pathForm}`, () => {
      const f = fixture(lang);
      const target = join(f.root, pathForm === 'space' ? 'with space' : 'x');
      const dir =
        pathForm === 'relative dot'
          ? './x'
          : pathForm === 'interior dot'
            ? `${f.root}/./x`
            : pathForm === 'trailing slash'
              ? `${target}/`
              : target;
      try {
        const r = f.install([f.flag('dir'), dir]);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const e = readFileSync(join(target, '.env'), 'utf8');
        assert.equal(
          e.split('\n').find((x) => x.startsWith('DOCKER_CONFIG=')),
          `DOCKER_CONFIG=${join(target, '.docker')}`,
        );
        assert.equal(
          e.split('\n').find((x) => x.startsWith('HAIVE_INSTALL_DIR_HOST=')),
          `HAIVE_INSTALL_DIR_HOST=${target}`,
        );
      } finally {
        f.clean();
      }
    });
  if (lang === 'ps1')
    check('credential protection reapplied after cross-volume style move', () => {
      const f = fixture(lang, { fail: 'unprotect-move' });
      try {
        const r = f.install();
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.equal(statSync(join(f.dir, '.docker')).mode & 0o777, 0o700);
        assert.equal(statSync(join(f.dir, '.docker/config.json')).mode & 0o777, 0o600);
      } finally {
        f.clean();
      }
    });
  if (lang === 'ps1')
    check('public positional Version remains accepted', () => {
      const f = fixture(lang, { publicInstall: true });
      try {
        const r = f.invoke(f.script, ['0.1.4', '-Dir', f.dir, '-InstallId', 'unit', '-NoStart']);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(readFileSync(join(f.dir, '.env'), 'utf8'), /^HAIVE_VERSION=0\.1\.4$/m);
      } finally {
        f.clean();
      }
    });
  if (lang === 'ps1') {
    for (const withId of [false, true])
      check(`public positional Version and Dir${withId ? ' and InstallId' : ''}`, () => {
        const f = fixture(lang, { publicInstall: true });
        try {
          const r = f.invoke(f.script, ['0.1.4', f.dir, ...(withId ? ['myid'] : []), '-NoStart']);
          assert.equal(r.status, 0, r.stdout + r.stderr);
          const e = readFileSync(join(f.dir, '.env'), 'utf8');
          assert.match(e, /^HAIVE_VERSION=0\.1\.4$/m);
          if (withId) assert.match(e, /^HAIVE_INSTALL_ID=myid$/m);
        } finally {
          f.clean();
        }
      });
    for (const named of ['dir', 'install-id'])
      for (const spelling of ['native', 'GNU'])
        check(`bare Version after named ${spelling} ${named} value`, () => {
          const f = fixture(lang, { publicInstall: true });
          const flag = spelling === 'GNU' ? `--${named}` : f.flag(named);
          const args =
            named === 'dir'
              ? [flag, f.dir, '0.1.4', '-InstallId', 'unit', '-NoStart']
              : [flag, 'unit', '0.1.4', '-Dir', f.dir, '-NoStart'];
          try {
            const r = f.invoke(f.script, args);
            assert.equal(r.status, 0, r.stdout + r.stderr);
            const e = readFileSync(join(f.dir, '.env'), 'utf8');
            assert.match(e, /^HAIVE_VERSION=0\.1\.4$/m);
            assert.match(e, /^HAIVE_INSTALL_ID=unit$/m);
          } finally {
            f.clean();
          }
        });
    check('positional Channel follows Version Dir and InstallId', () => {
      const f = fixture(lang);
      try {
        const r = f.invoke(f.script, [
          '9.9.9',
          f.dir,
          'myid',
          'customer',
          '--channel-registry',
          registry,
          '--registry-user',
          'installer',
          '--no-start',
        ]);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const e = readFileSync(join(f.dir, '.env'), 'utf8');
        assert.match(e, /^HAIVE_CHANNEL=customer$/m);
        assert.match(e, /^HAIVE_INSTALL_ID=myid$/m);
      } finally {
        f.clean();
      }
    });
    for (const versionFlag of ['-Version', '--version'])
      check(`positional arguments skip the ${versionFlag} named slot`, () => {
        const f = fixture(lang, { publicInstall: true });
        try {
          const r = f.invoke(f.script, [versionFlag, '0.1.4', f.dir, 'myid', '-NoStart']);
          assert.equal(r.status, 0, r.stdout + r.stderr);
          const e = readFileSync(join(f.dir, '.env'), 'utf8');
          assert.match(e, /^HAIVE_VERSION=0\.1\.4$/m);
          assert.match(e, /^HAIVE_INSTALL_ID=myid$/m);
        } finally {
          f.clean();
        }
      });
    check('positional token past Channel is an unknown option', () => {
      const f = fixture(lang, { publicInstall: true });
      try {
        const r = f.invoke(f.script, ['0.1.4', f.dir, 'myid', 'public', 'extra', '-NoStart']);
        assert.notEqual(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout + r.stderr, /unknown option: extra/);
        assert.ok(!existsSync(f.dir));
      } finally {
        f.clean();
      }
    });
  }
  check('compose bundle mode matches public install', () => {
    const channel = fixture(lang);
    const pub = fixture(lang, { publicInstall: true });
    try {
      const a = channel.install();
      const b = pub.install();
      assert.equal(a.status, 0, a.stdout + a.stderr);
      assert.equal(b.status, 0, b.stdout + b.stderr);
      for (const name of ['docker-compose.yml', 'docker-compose.run.yml'])
        assert.equal(
          statSync(join(channel.dir, name)).mode & 0o777,
          statSync(join(pub.dir, name)).mode & 0o777,
          name,
        );
    } finally {
      channel.clean();
      pub.clean();
    }
  });
  check('manifest status is printed only after verification', () => {
    const fail = fixture(lang, { fail: 'cp' });
    const ok = fixture(lang);
    try {
      const a = fail.install();
      assert.notEqual(a.status, 0);
      assert.doesNotMatch(a.stdout, /manifest\s+(found|verified)/i);
      const b = ok.install();
      assert.equal(b.status, 0, b.stdout + b.stderr);
      assert.match(b.stdout, /manifest\s+verified/i);
      assert.doesNotMatch(b.stdout, /manifest\s+found/i);
    } finally {
      fail.clean();
      ok.clean();
    }
  });
  check('public helper puts every docker env option before the image', () => {
    const f = fixture(lang, { publicInstall: true });
    try {
      assert.equal(f.install().status, 0);
      const helper = join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1');
      const r = f.invoke(
        helper,
        lang === 'sh' ? ['upgrade', '--version', '10.0.0'] : ['upgrade', '-Version', '10.0.0'],
      );
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const argv = f.calls().trim().split('\n').at(-1).split('\t').slice(1);
      const imageAt = argv.indexOf('ghcr.io/martinambrus/haive-updater:10.0.0');
      assert.ok(imageAt > 0);
      assert.ok(argv.includes('HAIVE_INSTALL_ID=unit'));
      argv.forEach((arg, i) => {
        if (arg === '-e') assert.ok(i < imageAt, `env at ${i} after image`);
      });
      assert.ok(argv.indexOf('--manifest') > imageAt);
    } finally {
      f.clean();
    }
  });
  for (const publicInstall of [true, false])
    check(
      `upgrade secret values stay in child env: ${publicInstall ? 'public' : 'channel'}`,
      () => {
        const f = fixture(lang, { publicInstall });
        try {
          assert.equal(f.install().status, 0);
          const e = Object.fromEntries(
            readFileSync(join(f.dir, '.env'), 'utf8')
              .split('\n')
              .filter((x) => x.includes('='))
              .map((x) => x.split('=')),
          );
          const helper = join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1');
          const r = f.invoke(
            helper,
            lang === 'sh' ? ['upgrade', '--version', '10.0.0'] : ['upgrade', '-Version', '10.0.0'],
          );
          assert.equal(r.status, 0, r.stdout + r.stderr);
          const call = f.calls().trim().split('\n').at(-1);
          assert.ok(!call.includes(e.POSTGRES_PASSWORD), 'no database password in argv');
          assert.ok(!call.includes(e.CONFIG_ENCRYPTION_KEY), 'no encryption key in argv');
          const argv = call.split('\t');
          assert.ok(argv.includes('DATABASE_URL'));
          assert.ok(argv.includes('CONFIG_ENCRYPTION_KEY'));
          const child = readFileSync(join(f.root, 'updater-env'), 'utf8').trimEnd().split('\n');
          assert.deepEqual(child, [
            `postgres://haive:${e.POSTGRES_PASSWORD}@postgres:5432/haive`,
            e.CONFIG_ENCRYPTION_KEY,
          ]);
        } finally {
          f.clean();
        }
      },
    );
  check('channel helper usage advertises channel changes', () => {
    const f = fixture(lang);
    try {
      assert.equal(f.install().status, 0);
      const r = f.invoke(join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1'), []);
      assert.match(r.stdout + r.stderr, /--change-channel <channel>/);
      const installer = readFileSync(join(repo, `install/install.${lang}`), 'utf8');
      assert.match(installer, /non-public channel.*explicit.*(?:--version|-Version)/i);
    } finally {
      f.clean();
    }
  });
  if (lang === 'sh')
    check('rewritten Docker config is private with a permissive ambient umask', () => {
      const source = readFileSync(join(repo, 'install/install.sh'), 'utf8').replace(
        '  # mkdir is the portable exclusive claim',
        '  umask 022\n  # mkdir is the portable exclusive claim',
      );
      const f = fixture(lang, { source });
      try {
        assert.equal(f.install().status, 0);
        assert.equal(statSync(join(f.dir, '.docker/config.json')).mode & 0o777, 0o600);
      } finally {
        f.clean();
      }
    });
  check('channel flags, private config and pinned env', () => {
    const f = fixture(lang);
    try {
      const r = f.install();
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const e = readFileSync(join(f.dir, '.env'), 'utf8');
      for (const [key, value] of Object.entries({
        HAIVE_CHANNEL: 'customer',
        HAIVE_CHANNEL_REGISTRY: registry,
        DOCKER_CONFIG: join(f.dir, '.docker'),
        HAIVE_API_IMAGE: pins.api,
        HAIVE_WORKER_IMAGE: pins.worker,
        HAIVE_WEB_IMAGE: pins.web,
      }))
        assert.ok(e.includes(`${key}=${value}\n`), key);
      assert.equal(statSync(join(f.dir, '.docker')).mode & 0o777, 0o700);
      assert.equal(statSync(join(f.dir, '.docker/config.json')).mode & 0o777, 0o600);
      assert.ok(!f.calls().includes(token));
      assert.equal(readFileSync(join(f.root, 'stdin'), 'utf8').trim(), token);
      assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token));
      assert.ok(!existsSync(join(f.root, 'container')));
      assert.match(f.calls(), /\trm\t-f\thi-manifest-/);
    } finally {
      f.clean();
    }
  });
  for (const [field, values] of [
    ['channel', ['BAD', '-bad', 'bad-', 'good\nbad', 'good\n', 'a'.repeat(33)]],
    ['channel-registry', ['https://bad', 'bad/', 'Bad', 'bad,,x', 'good\nbad', 'good\n']],
  ])
    for (const value of values)
      check(`reject invalid ${field} ${value}`, () => {
        const f = fixture(lang);
        try {
          const r = f.install([f.flag(field), value]);
          assert.notEqual(r.status, 0);
          assert.match(
            r.stdout + r.stderr,
            new RegExp(field === 'channel' ? '[Cc]hannel' : '[Rr]egistry'),
          );
          assert.ok(!existsSync(join(f.dir, '.env')));
          assert.ok(!f.calls().includes('\tlogin\t'));
        } finally {
          f.clean();
        }
      });
  check('valid JSON extras retain escape, scalar and nesting support', () => {
    const data = JSON.stringify({
      ...manifest,
      extra: { text: '\"\\/\n\u0001', values: [null, true, false, -1.25e12, {}, []] },
    })
      .replace('"extra":', '"longNumber":1' + '0'.repeat(128) + ',"extra":')
      .replace('"extra":', '"boundary":' + '['.repeat(63) + '0' + ']'.repeat(63) + ',"extra":');
    const f = fixture(lang, { data });
    try {
      const r = f.install();
      assert.equal(r.status, 0, r.stdout + r.stderr);
    } finally {
      f.clean();
    }
  });
  for (const [name, data, fail] of [
    ...[
      ['split string', '"ab\ncd"'],
      ['split escape', '"ab\\\nn"'],
      ['split unicode escape', '"ab\\u00\n00"'],
      ['split number', '1\n2'],
      ['split keyword', 'tr\nue'],
    ].map(([name, value]) => [
      name,
      '{"extra":' + value + ',' + JSON.stringify(manifest).slice(1),
      '',
    ]),
    ...['01', '-', '-01', '1.', '1e', '1e+', '1e-', 'truex', 'nullx'].map((value) => [
      `invalid JSON scalar ${value}`,
      '{"extra":' + value + ',' + JSON.stringify(manifest).slice(1),
      '',
    ]),
    ['wrong channel', { ...manifest, channel: 'other' }, ''],
    ['null bundle', { ...manifest, bundle: null }, ''],
    ['bundle array', { ...manifest, bundle: [] }, ''],
    ['bundle missing files', { ...manifest, bundle: {} }, ''],
    [
      'bundle Files wrong case',
      {
        ...manifest,
        bundle: {
          Files: {
            'docker-compose.yml':
              'sha256:' + createHash('sha256').update('services: {}\n').digest('hex'),
            'docker-compose.run.yml':
              'sha256:' +
              createHash('sha256')
                .update('services:\n  mailpit:\n    environment:\n      MP_UI_AUTH: x\n')
                .digest('hex'),
          },
        },
      },
      '',
    ],
    [
      'bundle unknown file',
      {
        ...manifest,
        bundle: {
          files: {
            'docker-compose.yml': 'sha256:' + 'a'.repeat(64),
            'docker-compose.run.yml': 'sha256:' + 'a'.repeat(64),
            other: 'sha256:' + 'a'.repeat(64),
          },
        },
      },
      '',
    ],
    ['wrong version', { ...manifest, version: '1.0.0' }, ''],
    [
      'foreign pin',
      { ...manifest, images: { ...pins, api: pins.api.replace(registry, 'evil.test') } },
      '',
    ],
    [
      'foreign builder',
      { ...manifest, images: { ...pins, builder: pins.builder.replace(registry, 'evil.test') } },
      '',
    ],
    [
      'registry prefix lookalike',
      { ...manifest, images: { ...pins, api: pins.api.replace('/vendor/', '/vendor2/') } },
      '',
    ],
    [
      'host suffix lookalike',
      { ...manifest, images: { ...pins, api: pins.api.replace('-api@', '-apix@') } },
      '',
    ],
    ['63 hex digits', { ...manifest, images: { ...pins, api: pins.api.slice(0, -1) } }, ''],
    ['65 hex digits', { ...manifest, images: { ...pins, api: pins.api + 'a' } }, ''],
    ['non-hex digest', { ...manifest, images: { ...pins, api: pins.api.slice(0, -1) + 'z' } }, ''],
    [
      'duplicate key',
      JSON.stringify(manifest).replace('"channel":', '"channel":"other","channel":'),
      '',
    ],
    ['escaped-quote key', '{"escaped\\\"key":0,' + JSON.stringify(manifest).slice(1), ''],
    ['non-object array root', JSON.stringify([manifest]), ''],
    ['non-object string root', JSON.stringify(JSON.stringify(manifest)), ''],
    ['non-object null root', 'null', ''],
    ['trailing garbage', JSON.stringify(manifest) + 'garbage', ''],
    ['second JSON object', JSON.stringify(manifest) + '{}', ''],
    ['JSON comment', '{/* comment */' + JSON.stringify(manifest).slice(1), ''],
    ['trailing object comma', JSON.stringify(manifest).slice(0, -1) + ',}', ''],
    ['trailing array comma', '{"extra":[0,],' + JSON.stringify(manifest).slice(1), ''],
    ['escaped unicode key', '{"extra\\u0061":0,' + JSON.stringify(manifest).slice(1), ''],
    ['slash key', '{"extra/key":0,' + JSON.stringify(manifest).slice(1), ''],
    ['DEL in string', '{"extra":"\u007f",' + JSON.stringify(manifest).slice(1), ''],
    ['UTF-8 BOM prefix', '\ufeff' + JSON.stringify(manifest), ''],
    [
      'escaped channel value',
      JSON.stringify(manifest).replace('customer', String.raw`\u0063ustomer`),
      '',
    ],
    [
      'escaped version value',
      JSON.stringify(manifest).replace('9.9.9', String.raw`\u0039.9.9`),
      '',
    ],
    ...Object.keys(pins).map((host) => [
      `escaped ${host} pin value`,
      JSON.stringify(manifest).replace(
        JSON.stringify(pins[host]),
        JSON.stringify(pins[host]).replace('127', String.raw`\u003127`),
      ),
      '',
    ]),
    ['unescaped control character', '{"extra":"\u0001",' + JSON.stringify(manifest).slice(1), ''],
    [
      'deep nesting',
      '{"extra":' + '['.repeat(65) + '0' + ']'.repeat(65) + ',' + JSON.stringify(manifest).slice(1),
      '',
    ],
    ['array channel', { ...manifest, channel: ['customer'] }, ''],
    ['array version', { ...manifest, version: ['9.9.9'] }, ''],
    ['oversized manifest', JSON.stringify(manifest) + ' '.repeat(1048576), ''],
    ['malformed JSON', '{"channel":', ''],
    ['missing pin', { ...manifest, images: { ...pins, web: null } }, ''],
    ['pin ending in newline', { ...manifest, images: { ...pins, api: pins.api + '\n' } }, ''],
    [
      'uppercase digest',
      {
        ...manifest,
        images: { ...pins, api: pins.api.replaceAll('a'.repeat(64), 'A'.repeat(64)) },
      },
      '',
    ],
    ['unpullable release', manifest, 'pull'],
    ['copy failure', manifest, 'cp'],
    ['login failure', manifest, 'login'],
    ['container removal failure', manifest, 'rm'],
  ])
    check(`refuse ${name} before writing`, () => {
      const f = fixture(lang, { data, fail });
      try {
        const r = f.install();
        assert.notEqual(r.status, 0);
        assert.ok(!existsSync(join(f.dir, '.env')));
        assert.ok(!existsSync(f.dir), 'failed verification leaves no install');
        if (f.calls().includes('\tcp\t')) assert.match(f.calls(), /\trm\t-f\thi-manifest-/);
        if (fail !== 'rm') assert.ok(!existsSync(join(f.root, 'container')));
        assert.ok(f.calls().includes('\tlogin\t'), 'reaches authenticated verification');
        assert.deepEqual(
          readdirSync(f.root).filter((x) => x.startsWith('haive-install')),
          [],
          'no credential scratch after failure',
        );
      } finally {
        f.clean();
      }
    });
  check('check authenticates, verifies, and removes scratch config', () => {
    const f = fixture(lang);
    try {
      const r = f.install([f.flag('check')]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(f.dir));
      assert.match(f.calls(), /\tlogin\t/);
      assert.match(f.calls(), /\tcp\t/);
      for (const line of f.calls().trim().split('\n')) {
        const config = line.split('\t')[0].slice(7);
        if (config.startsWith(f.root)) assert.ok(!existsSync(config), config);
      }
      assert.match(r.stdout, /[Cc]hannel.*customer/);
    } finally {
      f.clean();
    }
  });
  if (lang === 'ps1')
    check('generated helper forwards remaining upgrade args after image', () => {
      const f = fixture(lang);
      try {
        assert.equal(f.install().status, 0);
        const extra = ['--change-channel', 'acme', '--check', '--privileged'];
        const r = f.invoke(join(f.dir, 'haive.ps1'), ['upgrade', ...extra, '-Version', '10.0.0']);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const argv = f.calls().trim().split('\n').at(-1).split('\t');
        const imageAt = argv.indexOf('ghcr.io/martinambrus/haive-updater:10.0.0');
        assert.ok(imageAt > 0);
        assert.deepEqual(argv.slice(-extra.length), extra);
        for (const arg of extra) {
          assert.ok(argv.indexOf(arg) > imageAt, `${arg} must be an updater argument`);
        }
      } finally {
        f.clean();
      }
    });
  check('generated helper exports config and sends channel updater argv', () => {
    const f = fixture(lang);
    try {
      assert.equal(f.install().status, 0);
      const helper = join(f.dir, lang === 'sh' ? 'haive' : 'haive.ps1');
      const r = f.invoke(
        helper,
        lang === 'sh'
          ? ['upgrade', '--version', 'v10.0.0', '--force']
          : ['upgrade', '-Version', 'v10.0.0', '-ForceDrain'],
      );
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const call = f.calls().trim().split('\n').at(-1);
      for (const value of [
        '--channel',
        'customer',
        '--manifest-image',
        `${registry}/haive-customer-release:10.0.0`,
        '--version',
        '10.0.0',
        'DOCKER_CONFIG=/install/.docker',
        'DOCKER_HOST=unix:///var/run/docker.sock',
        `HAIVE_INSTALL_DIR_HOST=${f.dir}`,
        '--force',
      ])
        assert.ok(call.split('\t').includes(value), value);
      assert.ok(!call.split('\t').includes('--manifest'));
      const argv = call.split('\t').slice(1);
      const imageAt = argv.indexOf('ghcr.io/martinambrus/haive-updater:10.0.0');
      assert.ok(imageAt > 0);
      const hostAt = argv.indexOf('DOCKER_HOST=unix:///var/run/docker.sock');
      assert.ok(hostAt > 0 && hostAt < imageAt);
      assert.equal(argv[hostAt - 1], '-e');
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '-e') assert.ok(i < imageAt, `docker env option at ${i} after image`);
        if (
          [
            '--channel',
            '--manifest-image',
            '--version',
            '--install-dir',
            '--registry',
            '--postgres-volume',
            '--snapshot-host-dir',
            '--force',
          ].includes(argv[i])
        )
          assert.ok(i > imageAt, `updater option ${argv[i]} before image`);
      }
      const up = f.invoke(helper, ['pull']);
      assert.equal(up.status, 0);
      assert.ok(f.calls().trim().split('\n').at(-1).startsWith(`config=${f.dir}/.docker\t`));
    } finally {
      f.clean();
    }
  });
  check('uninstall removes credential directory', () => {
    const f = fixture(lang);
    try {
      assert.equal(f.install().status, 0);
      const r = f.invoke(join(f.dir, `uninstall.${lang}`), [f.flag('yes')]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!existsSync(join(f.dir, '.docker')));
    } finally {
      f.clean();
    }
  });
  check('public output and upgrade argv identical to base', (t) => {
    if (skipBaseline) {
      t.skip('baseline belongs to platform installer-controls, explicitly excluded here');
      return;
    }
    const base = spawnSync('git', ['show', '1f311d7c9:install/install.' + lang], {
      cwd: repo,
      encoding: 'utf8',
    });
    if (base.status !== 0) {
      assert.ok(!process.env.CI, 'CI public baseline requires full git history');
      t.skip('public baseline comparison requires history; platform installer-controls fetches it');
      return;
    }
    const f = fixture(lang, { publicInstall: true });
    const old = fixture(lang, { publicInstall: true, source: base.stdout, installDir: f.dir });
    // Both versions run on the same simulated host, inside this test's private root.
    for (const key of ['DOCKER_CONFIG', 'HOME', 'USERPROFILE']) old.env[key] = f.env[key];
    try {
      const oldCheck = old.install([old.flag('check')]);
      const currentCheck = f.install([f.flag('check')]);
      assert.equal(oldCheck.status, 0);
      assert.equal(currentCheck.status, 0);
      assert.equal(currentCheck.stdout, oldCheck.stdout, 'public check output');
      const installed = old.install();
      assert.equal(installed.status, 0, installed.stdout + installed.stderr);
      const names = ['.env', lang === 'sh' ? 'haive' : 'haive.ps1', `uninstall.${lang}`];
      const expected = Object.fromEntries(
        names.map((name) => {
          let bytes = readFileSync(join(f.dir, name));
          if (lang === 'ps1' && name === names[1]) {
            const before = bytes.toString();
            const after = before
              .replace(
                "      '-e', \"COMPOSE_PROJECT_NAME=$($e['COMPOSE_PROJECT_NAME'])\",",
                "      '-e', \"COMPOSE_PROJECT_NAME=$($e['COMPOSE_PROJECT_NAME'])\",\n      '-e', \"HAIVE_INSTALL_ID=$($e['HAIVE_INSTALL_ID'])\",",
              )
              .replace(
                "      '--snapshot-host-dir', \"$($e['HAIVE_INSTALL_DIR_HOST'])/snapshots\",\n      '-e', \"HAIVE_INSTALL_ID=$($e['HAIVE_INSTALL_ID'])\"",
                "      '--snapshot-host-dir', \"$($e['HAIVE_INSTALL_DIR_HOST'])/snapshots\"",
              );
            assert.notEqual(after, before);
            bytes = Buffer.from(after);
          }
          if (lang === 'ps1' && name === names[2]) {
            // T895 PR1: an unknown switch (`-WhatIf`) is an error instead of being dropped.
            const before = bytes.toString();
            const after = before.replace(
              'param([switch]$Purge, [switch]$Yes)',
              '# CmdletBinding makes an unknown switch an error: without it `-WhatIf -Yes` would remove for real.\n[CmdletBinding()]\nparam([switch]$Purge, [switch]$Yes)',
            );
            assert.notEqual(after, before);
            bytes = Buffer.from(after);
          }
          if (name === '.env') {
            // The Mailpit controls above cover this intentional addition; keep
            // every existing generated key and helper in the baseline comparison.
            bytes = Buffer.from(
              bytes
                .toString()
                .replace(
                  /^(POSTGRES_PASSWORD=.*)$/m,
                  `$1\n# Mailpit UI login, user haive.\nMAILPIT_UI_PASSWORD=${fixtureEntropy.slice(0, 48)}`,
                ),
            );
          }
          if (name === names[1])
            bytes = Buffer.from(
              approvedPublicSecrets(lang, bytes.toString()).replaceAll(
                lang === 'sh' ? 'upgrade --version <v>' : 'upgrade -Version <v>',
                (lang === 'sh' ? 'upgrade --version <v>' : 'upgrade -Version <v>') +
                  ' [--replace-modified-bundle]',
              ),
            );
          return [name, bytes];
        }),
      );
      const upgradeArgs =
        lang === 'sh' ? ['upgrade', '--version', '10.0.0'] : ['upgrade', '-Version', '10.0.0'];
      assert.equal(old.invoke(join(f.dir, names[1]), upgradeArgs).status, 0);
      let expectedArgv = old.calls().trim().split('\n').at(-1);
      if (lang === 'ps1') {
        const argv = expectedArgv.split('\t');
        assert.deepEqual(argv.splice(-2), ['-e', 'HAIVE_INSTALL_ID=unit']);
        argv.splice(
          argv.indexOf('COMPOSE_PROJECT_NAME=unit') + 1,
          0,
          '-e',
          'HAIVE_INSTALL_ID=unit',
        );
        expectedArgv = argv.join('\t');
      }
      expectedArgv = expectedArgv
        .split('\t')
        .map((arg) =>
          arg.startsWith('DATABASE_URL=')
            ? 'DATABASE_URL'
            : arg.startsWith('CONFIG_ENCRYPTION_KEY=')
              ? 'CONFIG_ENCRYPTION_KEY'
              : arg,
        )
        .join('\t');
      rmSync(f.dir, { recursive: true, force: true });
      const current = f.install();
      assert.equal(current.status, 0, current.stdout + current.stderr);
      for (const name of names) {
        let actual = readFileSync(join(f.dir, name));
        if (lang === 'sh' && name === 'haive') {
          // The new branch has its own executable controls above. Keep the old
          // helper and upgrade comparison exact everywhere outside that addition.
          actual = Buffer.from(
            actual
              .toString()
              .replace(/^  recover-admin\)\n[\s\S]*?^    ;;\n/m, '')
              .replace('|recover-admin --email <addr> [--user-id <id>] [--force]', ''),
          );
        }
        if (name === names[2]) actual = Buffer.from(withoutAnonymousVolumes(actual.toString()));
        assert.deepEqual(actual, expected[name], name);
      }
      assert.equal(f.invoke(join(f.dir, names[1]), upgradeArgs).status, 0);
      assert.equal(f.calls().trim().split('\n').at(-1), expectedArgv);
      assert.ok(!f.calls().includes('\tlogin\t'));
    } finally {
      f.clean();
      old.clean();
    }
  });
}

test('release Mailpit uses the dev overlay auth expression', () => {
  const mailpit = (name) => {
    const source = readFileSync(join(repo, name), 'utf8');
    return source.match(/^  mailpit:\n(?:(?: {4}.*|)\n)*/m)?.[0] ?? '';
  };
  const auth = 'MP_UI_AUTH: "${MAILPIT_UI_PASSWORD:+haive:}${MAILPIT_UI_PASSWORD:-}"';
  assert.ok(mailpit('docker-compose.dev.yml').includes(auth), 'dev precedent');
  const release = mailpit('docker-compose.run.yml');
  assert.ok(release.includes('    environment:\n'), 'release Mailpit environment');
  assert.ok(release.includes(auth), 'release Mailpit auth matches dev');
  assert.ok(release.includes("'${HAIVE_MAILPIT_PORT:-8025}:8025'"), 'published port preserved');
});

test('platform install env output redacts the Mailpit password', () => {
  const source = readFileSync(join(repo, '.github/workflows/platform-checks.yml'), 'utf8');
  const redact = source
    .split('\n')
    .find((line) => line.includes('sed -E') && line.includes('<elided>'));
  assert.ok(redact?.includes('|MAILPIT_UI_PASSWORD)'), 'CI must redact the new install secret');
});

// Version resolution. The anonymous GitHub API runs out of requests on a shared address, so
// `latest` also reads the tag from the web page's redirect.
const tagPage = 'https://github.com/o/r/releases/tag/v1.2.3';
function resolveSh(want, env) {
  const source = readFileSync(join(repo, 'install/install.sh'), 'utf8');
  const die = source.match(/^die\(\) .*\n/m)?.[0];
  const resolver = source.match(/^resolve_version\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];
  assert.ok(die && resolver, 'die and resolve_version found in install.sh');
  const bin = mkdtempSync(join(tmpdir(), 'install-resolve-'));
  try {
    writeFileSync(
      join(bin, 'curl'),
      `#!/bin/sh
case "$*" in
  *api.github.com*)
    [ -z "$API_TAG" ] || { printf '{"tag_name": "%s"}\\n' "$API_TAG"; case "$*" in *http_code*) printf '\\n200' ;; esac; exit 0; }
    case "$*" in *http_code*) printf '\\n%s' "$API_STATUS" ;; esac
    exit 22 ;;
  *https://github.com/o/r/releases/latest*)
    [ -n "$FINAL_URL" ] || exit 6
    case "$*" in *url_effective*) printf '%s' "$FINAL_URL" ;; esac ;;
  *) exit 99 ;;
esac
`,
    );
    chmodSync(join(bin, 'curl'), 0o755);
    const script = `set -eu\nREPO=o/r\nAPI=https://api.github.com/repos/o/r\n${die}${resolver}TAG=$(resolve_version ${want})\nprintf '%s' "$TAG"`;
    return spawnSync('/bin/sh', ['-c', script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, API_STATUS: '403', ...env },
      encoding: 'utf8',
    });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test('resolve sh: latest takes the tag from the API when it answers', () => {
  const r = resolveSh('latest', { API_TAG: 'v2.0.0' });
  assert.equal(r.stdout, 'v2.0.0', r.stderr);
});
test('resolve sh: latest falls back to the release page redirect', () => {
  const r = resolveSh('latest', { FINAL_URL: tagPage });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'v1.2.3');
});
test('resolve sh: latest names the request limit and status when both fail', () => {
  const r = resolveSh('latest', {});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /HTTP 403\b.*\b60 anonymous API requests an hour.*--version <v>/);
});
test('resolve sh: an unreachable API reports no HTTP status', () => {
  const r = resolveSh('latest', { API_STATUS: '000' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /60 anonymous API requests/);
  assert.doesNotMatch(r.stderr, /answered HTTP/);
});
test('resolve sh: a redirect that names no single tag fails cleanly', () => {
  for (const url of [
    'https://github.com/o/r/releases',
    'https://github.com/o/r/releases/tag/',
    `${tagPage}/extra`,
    `${tagPage} x`,
  ]) {
    const r = resolveSh('latest', { FINAL_URL: url });
    assert.notEqual(r.status, 0, url);
    assert.equal(r.stdout, '', url);
    assert.match(r.stderr, /could not resolve the latest release/, url);
  }
});
test('resolve sh: next names the request limit', () => {
  const r = resolveSh('next', { FINAL_URL: tagPage });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /prerelease.*60 anonymous API requests an hour.*--version <v>/);
});

// finalUrl is exposed as ResponseUri by Windows PowerShell 5.1 and as
// RequestMessage.RequestUri by PowerShell 7.
function resolvePs1(
  want,
  { apiTag = '', apiStatus = 403, finalUrl = '', shape = '7', apiRaw = '' },
) {
  const source = readFileSync(join(repo, 'install/install.ps1'), 'utf8');
  const die = source.match(/^function Die\(.*\n/m)?.[0];
  const resolver = source.match(/^function Resolve-HaiveVersion\([\s\S]*?\n\}\n/m)?.[0];
  assert.ok(die && resolver, 'Die and Resolve-HaiveVersion found in install.ps1');
  const root = mkdtempSync(join(tmpdir(), 'install-resolve-'));
  const response =
    shape === '5.1'
      ? `[pscustomobject]@{ ResponseUri = [uri]'${finalUrl}' }`
      : `[pscustomobject]@{ RequestMessage = [pscustomobject]@{ RequestUri = [uri]'${finalUrl}' } }`;
  const api = apiRaw
    ? apiRaw
    : apiTag
      ? `[pscustomobject]@{ tag_name = '${apiTag}' }`
      : apiStatus
        ? `throw [Microsoft.PowerShell.Commands.HttpResponseException]::new('refused', [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]${apiStatus}))`
        : `throw [System.Net.Http.HttpRequestException]::new('no route')`;
  const web = finalUrl
    ? `if ($Uri -ne 'https://github.com/o/r/releases/latest') { throw "unexpected $Uri" }; [pscustomobject]@{ BaseResponse = ${response} }`
    : `throw 'unreachable'`;
  try {
    const file = join(root, 'resolve.ps1');
    writeFileSync(
      file,
      `$ErrorActionPreference = 'Stop'\nImport-Module Microsoft.PowerShell.Utility\n$Repo = 'o/r'\n$ApiBase = 'https://api.github.com/repos/o/r'\nfunction Invoke-RestMethod { param($Uri) ${api} }\nfunction Invoke-WebRequest { param($Uri, $Method, [switch]$UseBasicParsing) ${web} }\n${die}${resolver}Resolve-HaiveVersion '${want}'\n`,
    );
    const args = ['-NoProfile', '-File', file];
    return hostPwsh
      ? spawnSync('pwsh', args, { encoding: 'utf8' })
      : spawnSync(
          'docker',
          [
            'run',
            '--rm',
            '--pull',
            'never',
            '--network',
            'none',
            '--user',
            `${process.getuid()}:${process.getgid()}`,
            '-v',
            `${root}:${root}`,
            image,
            'pwsh',
            ...args,
          ],
          { encoding: 'utf8' },
        );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const pwshResolve = {
  skip:
    skipPwsh || (!process.env.CI && !hostPwsh && !containerPwsh)
      ? 'pwsh unavailable; pull the existing harness PowerShell image or run in CI'
      : false,
};

test('resolve ps1: latest takes the tag from the API when it answers', pwshResolve, () => {
  const r = resolvePs1('latest', { apiTag: 'v2.0.0' });
  assert.equal(r.stdout.trim(), 'v2.0.0', r.stdout + r.stderr);
});
test('resolve ps1: latest falls back to the release page redirect', pwshResolve, () => {
  for (const shape of ['5.1', '7']) {
    const r = resolvePs1('latest', { finalUrl: tagPage, shape });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.trim(), 'v1.2.3', shape);
  }
});
test('resolve ps1: latest names the request limit and status when both fail', pwshResolve, () => {
  const r = resolvePs1('latest', {});
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /HTTP 403\b.*\b60 anonymous API requests an hour.*-Version <v>/);
});
test('resolve ps1: an unreachable API reports no HTTP status', pwshResolve, () => {
  const r = resolvePs1('latest', { apiStatus: 0 });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /60 anonymous API requests/);
  assert.doesNotMatch(r.stdout, /answered HTTP/);
});
test('resolve ps1: a redirect that names no single tag fails cleanly', pwshResolve, () => {
  for (const finalUrl of ['https://github.com/o/r/releases', `${tagPage}/extra`]) {
    const r = resolvePs1('latest', { finalUrl });
    assert.notEqual(r.status, 0, finalUrl);
    assert.match(r.stdout, /could not resolve the latest release/, finalUrl);
  }
});
// Windows PowerShell 5.1 returns a JSON array as one object, so an empty list indexes to $null
// without an error; ',@()' hands back that shape.
test('resolve ps1: next with no release stops instead of returning nothing', pwshResolve, () => {
  const r = resolvePs1('next', { apiRaw: ',@()' });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /could not resolve a prerelease/);
});
test('resolve ps1: next names the request limit', pwshResolve, () => {
  const r = resolvePs1('next', { finalUrl: tagPage });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /prerelease.*60 anonymous API requests an hour.*-Version <v>/);
});
