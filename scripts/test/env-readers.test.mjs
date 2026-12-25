// The static helper scripts read `.env` as Docker Compose does, or refuse and change nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { HAS_PWSH, candidatePath, runPwsh } from './static-legacy.mjs';
import { HAS_COMPOSE, capture, corpus, fixturePath } from './fixtures/env-readers/capture.mjs';

const values = JSON.parse(readFileSync(fixturePath, 'utf8'));

const ID = 'HAIVE_INSTALL_ID';
const PROJECT = 'COMPOSE_PROJECT_NAME';
const CHANNEL = 'HAIVE_CHANNEL';
const REPO = 'HAIVE_REPO';
const VERSION = 'HAIVE_VERSION';
const DIR = 'HAIVE_INSTALL_DIR_HOST';
const PORT = 'HAIVE_API_PORT';
const SECRETS = ['POSTGRES_PASSWORD', 'CONFIG_ENCRYPTION_KEY'];
// Kept apart so the source never holds a user:password@host string.
const DB_HEAD = 'postgres://haive:';
const DB_TAIL = '@postgres:5432/haive';

const root = mkdtempSync(join(tmpdir(), 'haive-env-readers-'));
const bin = join(root, 'bin');
mkdirSync(bin);
// No volume exists, so a run changes nothing; what it asks for is what it read.
const STUB = `#!/bin/sh
{ printf '%s' "\${0##*/}"; for a; do printf '\\037%s' "$a"; done
  [ -z "\${DATABASE_URL+x}" ] || printf '\\037env:DATABASE_URL=%s' "$DATABASE_URL"
  [ -z "\${CONFIG_ENCRYPTION_KEY+x}" ] || printf '\\037env:CONFIG_ENCRYPTION_KEY=%s' "$CONFIG_ENCRYPTION_KEY"
  printf '\\n'; } >> "$STUB_LOG"
[ "$1 $2" != "volume inspect" ]
`;
for (const name of ['docker', 'curl']) writeFileSync(join(bin, name), STUB, { mode: 0o755 });
after(() => rmSync(root, { recursive: true, force: true }));

// The rest of an install's `.env`, without the key under test.
const baseEnv = (key, channel) =>
  [
    [VERSION, '9.9.9'],
    ['HAIVE_REGISTRY', 'registry.example/own'],
    [ID, 'baseid'],
    [DIR, '/srv/base'],
    ['CONFIG_ENCRYPTION_KEY', randomBytes(32).toString('hex')],
    ['POSTGRES_PASSWORD', randomBytes(16).toString('hex')],
    ...(channel || key === CHANNEL ? [['HAIVE_CHANNEL_REGISTRY', 'registry.example/vendor']] : []),
    ...(channel ? [[CHANNEL, 'customer']] : []),
  ]
    .filter(([name]) => name !== key)
    .map(([name, value]) => `${name}=${value}\n`)
    .join('');

let cases = 0;
const prepare = (script, envText) => {
  const dir = join(root, `case-${++cases}`);
  mkdirSync(dir);
  writeFileSync(join(dir, script), readFileSync(candidatePath(script)), { mode: 0o755 });
  writeFileSync(join(dir, '.env'), envText);
  return dir;
};

const envFor = ({ key, text }, channel) =>
  text.startsWith('\ufeff') ? text + baseEnv(key, channel) : baseEnv(key, channel) + text;

const calls = (dir) => {
  const file = join(dir, 'calls');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\x1f'));
};

const next = (argv, flag) => argv[argv.indexOf(flag) + 1];
const found = (list, pattern) => {
  for (const argv of list)
    for (const arg of argv) {
      const match = pattern.exec(arg);
      if (match) return match[1];
    }
  return undefined;
};

// What each script did with the key, read off the docker and HTTP calls it made.
const volumeName = (suffix) => (list) =>
  found(
    list.filter((c) => c[1] === 'volume' && c[2] === 'inspect'),
    new RegExp(`^(.*)_${suffix}$`, 's'),
  );
const UNINSTALL = { [ID]: volumeName('repos'), [PROJECT]: volumeName('postgres_data') };
// The updater gets these through its environment: the docker stub logs them on the run.
const runEnv = (list, name) =>
  list
    .find((c) => c[1] === 'run')
    ?.find((a) => a.startsWith(`env:${name}=`))
    ?.slice(`env:${name}=`.length);
const HAIVE = {
  [ID]: (list) => found(list, /^HAIVE_INSTALL_ID=(.*)$/s),
  [SECRETS[0]]: (list) => {
    const url = runEnv(list, 'DATABASE_URL');
    return url?.startsWith(DB_HEAD) && url.endsWith(DB_TAIL)
      ? url.slice(DB_HEAD.length, -DB_TAIL.length)
      : url;
  },
  // PowerShell drops a variable set to '', so an empty key reaches docker unset.
  [SECRETS[1]]: (list) =>
    runEnv(list, SECRETS[1]) ?? (list.some((c) => c[1] === 'run') ? '' : undefined),
  [PROJECT]: (list) => found(list, /^COMPOSE_PROJECT_NAME=(.*)$/s),
  [CHANNEL]: (list) => {
    const run = list.find((c) => c[1] === 'run');
    return run && (run.includes('--channel') ? next(run, '--channel') : 'public');
  },
  [REPO]: (list) => found(list, /^https:\/\/github\.com\/(.*)\/releases\/download\//s),
  [VERSION]: (list) => found(list, /\/haive-updater:(.*)$/s),
  [DIR]: (list) => found(list, /^(.*):\/install$/s),
  [PORT]: (list) => found(list, /^http:\/\/localhost:(.*)\/version$/s),
};

const DEFAULTS = {
  'uninstall.sh': { [ID]: 'haive', [PROJECT]: 'baseid' },
  'uninstall.ps1': { [ID]: 'haive', [PROJECT]: 'baseid' },
  haive: {
    [ID]: 'haive',
    [PROJECT]: 'baseid',
    [CHANNEL]: 'public',
    [REPO]: 'martinambrus/haive',
    [VERSION]: '',
    [DIR]: '',
    [PORT]: '3001',
    [SECRETS[0]]: '',
    [SECRETS[1]]: '',
  },
  'haive.ps1': {
    [ID]: 'haive',
    [PROJECT]: 'baseid',
    [CHANNEL]: 'public',
    [REPO]: 'martinambrus/haive',
    [DIR]: '',
    [PORT]: '3001',
    [SECRETS[0]]: '',
    [SECRETS[1]]: '',
  },
};

const UNINSTALL_ARGS = { 'uninstall.sh': ['--purge', '--yes'], 'uninstall.ps1': '-Purge -Yes' };
const haiveArgs = (key) =>
  key === PORT
    ? ['version']
    : key === VERSION
      ? ['recover-admin', '--email', 'a@b.c']
      : ['upgrade', '--version', '10.0.0'];
const ps1Args = (key) => (key === PORT ? 'version' : 'upgrade -Version 10.0.0');

const VARIANTS = [
  { title: 'uninstall.sh', script: 'uninstall.sh', read: UNINSTALL },
  { title: 'haive', script: 'haive', read: HAIVE },
  {
    title: 'haive (channel)',
    script: 'haive',
    read: HAIVE,
    channel: true,
    only: [ID, PROJECT, DIR],
  },
  { title: 'uninstall.ps1', script: 'uninstall.ps1', read: UNINSTALL },
  { title: 'haive.ps1', script: 'haive.ps1', read: HAIVE, skipKeys: [VERSION] },
  {
    title: 'haive.ps1 (channel)',
    script: 'haive.ps1',
    read: HAIVE,
    channel: true,
    only: [ID, PROJECT, DIR],
  },
];
// The secrets take every shape of the id; their real values never appear in the corpus.
const derived = SECRETS.flatMap((secret) =>
  corpus
    .filter(({ key }) => key === ID)
    .map((entry) => ({
      ...entry,
      name: `${entry.name} (${secret})`,
      oracle: entry.name,
      key: secret,
      text: entry.text.replaceAll(ID, secret),
      ...(entry.refused === ID ? { refused: secret } : {}),
    })),
);
const entries = (variant) =>
  [...corpus, ...derived].filter(
    ({ key }) =>
      variant.read[key] &&
      (!variant.only || variant.only.includes(key)) &&
      !variant.skipKeys?.includes(key),
  );

const runSh = (script, dir, args) => {
  const out = spawnSync('sh', [join(dir, script), ...args], {
    cwd: dir,
    encoding: 'utf8',
    input: '',
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      HOME: root,
      STUB_LOG: join(dir, 'calls'),
    },
  });
  return { status: out.status, output: `${out.stdout}${out.stderr}`, calls: calls(dir) };
};

// One PowerShell runs every case: a process per case is too slow when it is a container.
const DRIVER = `param([string]$CaseFile)
function global:Invoke-RestMethod { param($Uri)
  Add-Content -LiteralPath $env:STUB_LOG -Value ("curl" + [char]31 + $Uri) }
foreach ($c in (Get-Content -Raw -LiteralPath $CaseFile | ConvertFrom-Json)) {
  $env:STUB_LOG = "$($c.dir)/calls"
  $env:DOCKER_CONFIG = $null
  $global:LASTEXITCODE = 0
  try {
    Invoke-Expression "& '$($c.dir)/$($c.script)' $($c.args) *> '$($c.dir)/out'"
    $code = $LASTEXITCODE
  } catch {
    Add-Content -LiteralPath "$($c.dir)/out" -Value "$_"
    $code = 1
  }
  Set-Content -LiteralPath "$($c.dir)/status" -Value $code
}
`;

const runPs1 = (list) => {
  const driver = join(root, 'driver.ps1');
  const caseFile = join(root, `cases-${cases}.json`);
  writeFileSync(driver, DRIVER);
  writeFileSync(caseFile, JSON.stringify(list));
  const out = runPwsh({ root, bin, file: driver, args: [caseFile] });
  return list.map(({ dir }) => {
    assert.ok(existsSync(join(dir, 'status')), `${out.stdout}${out.stderr}`);
    return {
      status: Number(readFileSync(join(dir, 'status'), 'utf8')),
      output: existsSync(join(dir, 'out')) ? readFileSync(join(dir, 'out'), 'utf8') : '',
      calls: calls(dir),
    };
  });
};

const assertRead = (variant, entry, result) => {
  const { key } = entry;
  const oracle = values[entry.oracle ?? entry.name];
  const output = result.output.replace(/\x1b\[[0-9;]*m/g, '');
  const seen = `${JSON.stringify(oracle)}\n${output}\n${JSON.stringify(result.calls)}`;
  if (result.status !== 0) {
    assert.ok(!entry.installer, `an installer's .env was refused: ${seen}`);
    assert.ok(output.includes(entry.refused ?? key), `the refusal does not name the key: ${seen}`);
    assert.deepEqual(result.calls, [], `something ran before the refusal: ${seen}`);
    return;
  }
  assert.ok(!entry.mustRefuse, `this .env must be refused: ${seen}`);
  assert.ok(!oracle.error, `compose refuses this .env: ${seen}`);
  let expected = oracle.value ?? DEFAULTS[variant.script][key];
  if (key === VERSION) expected = expected.replace(/^v/, '');
  assert.equal(variant.read[key](result.calls), expected, seen);
};

it('compose-values.json is what Docker Compose reads', { skip: !HAS_COMPOSE }, () => {
  assert.deepEqual(capture(), values);
});

const skipSh = process.platform === 'win32' && 'the scripts need a POSIX shell';
const pwshSkipped =
  process.env.HAIVE_INSTALL_SKIP_PWSH === '1' || process.env.HAIVE_INSTALLER_SKIP_PWSH === '1';
const skipPs1 = pwshSkipped ? 'pwsh skipped' : !HAS_PWSH && 'no PowerShell';

for (const variant of VARIANTS) {
  const ps1 = variant.script.endsWith('.ps1');
  describe(variant.title, { skip: ps1 ? skipPs1 : skipSh }, () => {
    const results = new Map();
    const args = (key) =>
      variant.script.startsWith('uninstall')
        ? UNINSTALL_ARGS[variant.script]
        : (ps1 ? ps1Args : haiveArgs)(key);
    before(() => {
      const list = entries(variant).map((entry) => ({
        entry,
        dir: prepare(variant.script, envFor(entry, variant.channel)),
        script: variant.script,
        args: args(entry.key),
      }));
      const outcomes = ps1
        ? runPs1(list.map(({ dir, script, args }) => ({ dir, script, args })))
        : list.map(({ dir, script, args }) => runSh(script, dir, args));
      list.forEach(({ entry }, i) => results.set(entry.name, outcomes[i]));
    });
    for (const entry of entries(variant))
      it(`${entry.key}: ${entry.name}`, () => assertRead(variant, entry, results.get(entry.name)));
  });
}

// uninstall asks for the install id: it must refuse before it does, and remove nothing.
const BAD = `${ID}="unit\n`;
describe('uninstall refuses before it asks', () => {
  it('uninstall.sh', { skip: skipSh }, () => {
    const result = runSh('uninstall.sh', prepare('uninstall.sh', BAD), []);
    assert.notEqual(result.status, 0, result.output);
    assert.doesNotMatch(result.output, /confirm|Removing/);
    assert.deepEqual(result.calls, []);
  });
  it('uninstall.ps1', { skip: skipPs1 }, () => {
    const dir = prepare('uninstall.ps1', BAD);
    const [result] = runPs1([{ dir, script: 'uninstall.ps1', args: '' }]);
    assert.notEqual(result.status, 0, result.output);
    assert.doesNotMatch(result.output, /confirm|Removing/);
    assert.deepEqual(result.calls, []);
  });
});

describe('a spaced HAIVE_CHANNEL_REGISTRY still marks a channel install', () => {
  const text = `${ID}=unit\nHAIVE_CHANNEL_REGISTRY = registry.example/vendor\n`;
  const check = (dir, result) => {
    assert.equal(result.status, 0, result.output);
    assert.ok(!existsSync(join(dir, '.docker')), result.output);
  };
  const seed = (script) => {
    const dir = prepare(script, text);
    mkdirSync(join(dir, '.docker'));
    return dir;
  };
  it('uninstall.sh', { skip: skipSh }, () => {
    const dir = seed('uninstall.sh');
    check(dir, runSh('uninstall.sh', dir, ['--yes']));
  });
  it('uninstall.ps1', { skip: skipPs1 }, () => {
    const dir = seed('uninstall.ps1');
    check(dir, runPs1([{ dir, script: 'uninstall.ps1', args: '-Yes' }])[0]);
  });
});
