import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { describe, it } from 'vitest';

const enabled = process.env.CODEX_REFRESH_TRIGGER_DOCKER_TEST === '1';
const image = 'haive-cli-sandbox:codex-0.180.0-2c739d0895d90977';
const label = 'haive.test=codex-refresh-probe';
const key = (part: string) => `${part}_token`;
function jwt(exp: number) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ exp, iat: exp - 3600, email: randomBytes(6).toString('hex') + '@example.invalid', iss: 'https://auth.openai.com', sub: randomBytes(12).toString('hex'), 'https://api.openai.com/auth': { chatgpt_account_id: randomBytes(12).toString('hex'), chatgpt_plan_type: 'plus', chatgpt_user_id: randomBytes(12).toString('hex') } })}.${randomBytes(32).toString('base64url')}`;
}

const day = 86400;
type Setting = { expSeconds: number; ageDays: number | 'epoch' };
const recent: Setting = { expSeconds: 10 * day, ageDays: 0 };
const commands = {
  status: ['login', 'status'],
  list: ['mcp', 'list'],
  add: ['mcp', 'add', 'probe-x', '--', 'true'],
  remove: ['mcp', 'remove', 'probe-x'],
  exec: ['exec', '--skip-git-repo-check', '-c', 'approval_policy="never"', 'Hello'],
};
type Command = keyof typeof commands;
type LockFile = 'auth.lock' | 'auth.json.lock';
type Options = { config?: string; lockFile?: LockFile };

function fixture(now: number, setting: Setting, lockFile: LockFile = 'auth.lock') {
  const identity = jwt(now + 3600);
  const old = randomBytes(32).toString('hex');
  const fresh = randomBytes(32).toString('hex');
  const access = jwt(now + 3600);
  const credentials = {
    auth_mode: 'chatgpt',
    tokens: {
      [key('access')]: jwt(now + setting.expSeconds),
      [key('refresh')]: old,
      [key('id')]: identity,
      account_id: randomBytes(12).toString('hex'),
    },
    last_refresh: new Date(
      setting.ageDays === 'epoch' ? 0 : (now - setting.ageDays * day) * 1000,
    ).toISOString(),
  };

  // Drain counters between readers, keeping the same server and spent grant for Q5.
  const mock = `
const http = require('node:http'), fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const old = ${JSON.stringify(old)}, fresh = ${JSON.stringify(fresh)}, access = ${JSON.stringify(access)};
const empty = () => ({refreshes:0, oldRefreshRequests:0, apiRequests:0, newAccessRequests:0,
  firstTokenAt:null, lockAtToken:null});
let state = empty(), spent = false;
fs.chownSync('/auth', 1000, 1000);
http.createServer((req,res) => {
  let b = '';
  req.on('data', c => b += c);
  req.on('end', () => {
    res.setHeader('content-type','application/json');
    if (req.url === '/state') {
      res.end(JSON.stringify(state));
      state = empty();
      return;
    }
    if (req.url === '/token') {
      state.refreshes++;
      if (state.firstTokenAt === null) {
        state.firstTokenAt = Date.now();
        // Inspect an existing file only. Never create a lock for an unlocked control.
        const path = '/auth/${lockFile}';
        if (fs.existsSync(path)) {
          const status = spawnSync('flock', ['-n', '-x', path, 'true']).status;
          state.lockAtToken = status === 1 ? 'busy' : status === 0 ? 'free' : 'unknown';
        } else state.lockAtToken = 'absent';
      }
      let token;
      try { token = JSON.parse(b)['refresh'+'_token']; } catch {
        res.writeHead(400);
        res.end(JSON.stringify({error:'invalid_request'}));
        return;
      }
      if (token === old) state.oldRefreshRequests++;
      if (spent && token === old) {
        res.writeHead(400);
        res.end(JSON.stringify({error:'refresh_token_reused'}));
        return;
      }
      spent = true;
      setTimeout(() => res.end(JSON.stringify({['access'+'_token']:access,
        ['refresh'+'_token']:fresh, ['id'+'_token']:${JSON.stringify(identity)}})), 1000);
      return;
    }
    state.apiRequests++;
    if (req.headers.authorization === 'Bearer '+access) state.newAccessRequests++;
    res.writeHead(400);
    res.end(JSON.stringify({error:{message:'fixture model reply unavailable',type:'invalid_request_error'}}));
  });
}).listen(8080,'0.0.0.0', () => fs.writeFileSync('/tmp/ready','1'));`;
  return { credentials, mock };
}

// Run inside each disposable CLI container. Keep CLI output and token bytes out of the report.
// Snapshot the volume separately because docker diff omits mounted files.
const measure = `
const fs = require('node:fs'), { spawnSync } = require('node:child_process');
const { credentials, force, config, args, limit } = JSON.parse(fs.readFileSync(0,'utf8'));
const home = process.env.CODEX_HOME;
const auth = home+'/auth.json';
if (credentials) fs.writeFileSync(auth, JSON.stringify(credentials), {mode:0o600});
if (config) fs.writeFileSync(home+'/config.toml',config);
if (force) {
  const current = JSON.parse(fs.readFileSync(auth));
  current.last_refresh = new Date(0).toISOString();
  fs.writeFileSync(auth, JSON.stringify(current));
}
function snapshot() {
  const files = new Map();
  for (const name of fs.readdirSync(home, {recursive:true})) {
    if (name === 'auth.json') continue;
    const stat = fs.lstatSync(home+'/'+name,{bigint:true});
    if (!stat.isDirectory()) files.set(name, [stat.ino,stat.size,stat.ctimeNs,stat.mtimeNs].join('/'));
  }
  return files;
}
const before = snapshot(), raw = fs.readFileSync(auth,'utf8'), initial = JSON.parse(raw);
const { exp } = JSON.parse(Buffer.from(initial.tokens['access'+'_token'].split('.')[1],'base64url'));
const started = Date.now();
const result = spawnSync('timeout',['-k','2s',limit,'codex','-c','chatgpt_base_url="http://mock:8080"',...args],
  {stdio:'ignore'});
const elapsedMs = Date.now()-started;
if (result.error || [125,126,127].includes(result.status)) throw Error('Could not launch codex via timeout');
const after = snapshot();
const files = [...new Set([...before.keys(),...after.keys()])].sort()
  .filter(name => before.get(name) !== after.get(name))
  .map(name => (!after.has(name) ? 'D ' : before.has(name) ? 'C ' : 'A ')+name);
const finalRaw = fs.existsSync(auth) ? fs.readFileSync(auth,'utf8') : null;
const final = JSON.parse(finalRaw ?? 'null');
const authWriteMs = finalRaw !== null && raw !== finalRaw ? fs.statSync(auth).mtimeMs - started : null;
const tokensChanged = ['access','refresh','id'].filter(k =>
  initial.tokens[k+'_token'] !== final?.tokens?.[k+'_token']);
const addedConfig = args[1] === 'add' && fs.existsSync(home+'/config.toml')
  ? fs.readFileSync(home+'/config.toml','utf8') : undefined;
process.stdout.write(JSON.stringify({started,elapsedMs,remainingMs:exp*1000-started,exit:result.status,signal:result.signal,
  authChanged:raw !== finalRaw,authWriteMs,tokensChanged,lastRefreshChanged:initial.last_refresh !== final?.last_refresh,
  files,addedConfig}));`;

type Measurement = {
  started: number;
  elapsedMs: number;
  remainingMs: number;
  exit: number | null;
  signal: string | null;
  authChanged: boolean;
  authWriteMs: number | null;
  tokensChanged: string[];
  lastRefreshChanged: boolean;
  files: string[];
  addedConfig?: string;
};
type Counts = {
  refreshes: number;
  oldRefreshRequests: number;
  apiRequests: number;
  newAccessRequests: number;
  firstTokenAt: number | null;
  lockAtToken: string | null;
};

// The mock deliberately returns a model error. A nonzero exec exit alone says
// nothing about the lock. Compare the token request with the observed unlock.
function lockOutcome(
  tokenMs: number | null,
  releaseMs: number,
  { elapsedMs, authWriteMs }: Pick<Measurement, 'elapsedMs' | 'authWriteMs'>,
) {
  if (tokenMs === null)
    return elapsedMs < releaseMs ? 'ended while held, no refresh' : 'no refresh';
  if (tokenMs >= releaseMs) return 'refresh after wait';
  if (authWriteMs !== null)
    return authWriteMs < releaseMs
      ? 'wrote auth while held'
      : 'requested while held, wrote auth after release';
  return elapsedMs < releaseMs ? 'finished while held' : 'requested while held, finished later';
}

// Only these messages can go into a row. Docker stderr and JSON parse errors
// can echo the mock program or the credentials passed to the container.
class ProbeError extends Error {}

function dk(args: string[], timeout: number, input?: string) {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const { code, status } = error as NodeJS.ErrnoException & { status: number };
    throw new ProbeError(`docker ${args[0]} failed (${code ?? status}, limit ${timeout}ms)`);
  }
}

// The per-case label also finds resources if the Docker client timed out during creation.
function cleanup(owner: string) {
  const failures: unknown[] = [];
  for (const [list, remove] of [
    [
      ['ps', '-aq', '--no-trunc'],
      ['rm', '-f', '-v'],
    ],
    [
      ['volume', 'ls', '-q'],
      ['volume', 'rm'],
    ],
    [
      ['network', 'ls', '-q', '--no-trunc'],
      ['network', 'rm'],
    ],
  ] as const) {
    try {
      const ids = dk([...list, '--filter', `label=${owner}`], 4000);
      if (ids) dk([...remove, ...ids.split(/\s+/)], 6000);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, `Cleanup failed for ${owner}`);
}

function probe(
  name: string,
  setting: Setting,
  command: Command,
  suiteDeadline: number,
  { config, lockFile }: Options,
) {
  const id = `t984-${randomBytes(12).toString('hex')}`;
  const owner = `haive.probe=${id}`;
  const labels = ['--label', label, '--label', owner];
  const network = `${id}-net`,
    server = `${id}-mock`;
  const deadline = Math.min(
    suiteDeadline,
    Date.now() + (lockFile || name === 'Q5' ? 45000 : 35000),
  );
  function docker(args: string[], input?: string) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ProbeError('Case or suite deadline exceeded');
    return dk(args, remaining, input);
  }
  const rows: Record<string, unknown>[] = [];
  let first:
    | { refreshes: number; apiRequests: number; exit: number | null; addedConfig?: string }
    | undefined;
  let error: string | undefined;
  const canStart = Date.now() < deadline;
  try {
    if (!canStart) throw new ProbeError('Suite deadline exceeded');
    docker(['network', 'create', '--internal', ...labels, network]);
    const volume = docker(['volume', 'create', ...labels]);
    const common = ['run', '--pull', 'never', ...labels, '--network', network];
    const mount = (target: string) => [
      '--mount',
      `type=volume,source=${volume},target=${target},volume-nocopy`,
    ];
    const { credentials, mock } = fixture(Math.floor(Date.now() / 1000), setting, lockFile);
    docker([
      ...common,
      '-d',
      '--name',
      server,
      '--network-alias',
      'mock',
      '--user',
      '0:0',
      ...mount('/auth'),
      '--entrypoint',
      'node',
      image,
      '-e',
      mock,
    ]);
    const waitFor = (file: string, seconds: number) =>
      docker([
        'exec',
        server,
        'timeout',
        `${seconds}s`,
        'sh',
        '-c',
        `until test -s /tmp/${file}; do sleep 0.05; done; cat /tmp/${file}`,
      ]);
    waitFor('ready', 5);
    // A separate process in the mock container owns the same inode as the CLI sees.
    // Start the CLI with four seconds left on the 20 s hold. Its 8 s window
    // then covers both contention and a refresh after release.
    if (lockFile) {
      docker([
        'exec',
        '-d',
        '--user',
        '1000:1000',
        server,
        'sh',
        '-ec',
        `
        exec 9>/auth/${lockFile}
        flock -x 9
        sleep 16
        date +%s%3N > /tmp/held
        sleep 4
        date +%s%3N > /tmp/unlocking
        flock -u 9
        mv /tmp/unlocking /tmp/released`,
      ]);
      waitFor('held', 21);
    }

    function run(reader: number) {
      const agent = `${id}-run-${reader}`;
      const home = '/home/node/.codex';
      const output = docker(
        [
          ...common,
          '-i',
          '--name',
          agent,
          '--user',
          '1000:1000',
          '-e',
          'HOME=/home/node',
          '-e',
          `CODEX_HOME=${home}`,
          '-e',
          'CODEX_REFRESH_TOKEN_URL_OVERRIDE=http://mock:8080/token',
          ...mount(home),
          '--entrypoint',
          'node',
          image,
          '-e',
          measure,
        ],
        JSON.stringify({
          credentials: reader === 1 ? credentials : undefined,
          force: name === 'Q4',
          config,
          args: commands[command],
          limit: command === 'exec' ? '8s' : '20s',
        }),
      );
      const { addedConfig, started, ...result } = JSON.parse(output) as Measurement;
      const changes = docker(['diff', agent]);
      const state = JSON.parse(
        docker([
          'exec',
          server,
          'node',
          '-e',
          "fetch('http://127.0.0.1:8080/state').then(r=>r.text()).then(s=>process.stdout.write(s))",
        ]),
      ) as Counts;
      const { firstTokenAt, ...counts } = state;
      const tokenMs = firstTokenAt === null ? null : firstTokenAt - started;
      const releaseMs = lockFile ? Number(waitFor('released', 6)) - started : undefined;
      if (releaseMs !== undefined && !(releaseMs > 0))
        throw new ProbeError('Lock released before CLI startup');
      // GNU timeout normally returns 124. Its kill-after escalation can also
      // kill timeout itself along with the process group.
      const escalated =
        command === 'exec' &&
        result.elapsedMs >= 8000 &&
        (result.exit === 137 || result.signal === 'SIGKILL');
      const exit = escalated ? 124 : result.exit;
      rows.push({
        ...counts,
        ...result,
        exit,
        killedAfterRefresh: exit === 124 && counts.refreshes > 0,
        tokenMs,
        releaseMs,
        lockOutcome: releaseMs === undefined ? undefined : lockOutcome(tokenMs, releaseMs, result),
        layer: changes ? changes.split('\n') : [],
      });
      return { ...counts, exit, addedConfig };
    }
    first = run(1);
    if (name === 'Q5') run(2);
  } catch (cause) {
    error = cause instanceof ProbeError ? cause.message : 'Could not read probe measurement';
    rows.push({});
  } finally {
    try {
      if (canStart) cleanup(owner);
    } catch {
      error = error ? `${error}, cleanup failed` : 'Cleanup failed';
    }
  }
  for (const [index, row] of rows.entries()) {
    const line =
      'PROBE ' +
      JSON.stringify({
        id,
        name,
        command,
        reader: index + 1,
        ...setting,
        forcedEpoch: name === 'Q4',
        lockFile,
        ...row,
        error: index === rows.length - 1 ? error : undefined,
      }) +
      '\n';
    process.stdout.write(line);
    if (process.env.CODEX_PROBE_OUT) appendFileSync(process.env.CODEX_PROBE_OUT, line);
  }
  return { first, failure: error && `${name} ${command} (${id}): ${error}` };
}

// Manual offline measurement. Real CLI startup and the 20 s lock holder exceed the unit budget.
describe.skipIf(!enabled)('Codex refresh triggers (0.180.0)', () => {
  it(
    'measures expiry, age, commands, forced refresh, sequential readers and flock',
    () => {
      const deadline = Date.now() + 13 * 60_000;
      if (process.env.CODEX_PROBE_OUT) writeFileSync(process.env.CODEX_PROBE_OUT, '');
      const failures: string[] = [];
      const run = (
        name: string,
        setting: Setting,
        command: Command = 'exec',
        options: Options = {},
      ) => {
        const { first, failure } = probe(name, setting, command, deadline, options);
        if (failure) failures.push(failure);
        return first;
      };
      let due: Setting | undefined;
      let notDue: Setting | undefined;
      for (const expSeconds of [-60, 60, 600, 7200, 10 * day]) {
        const setting = { ...recent, expSeconds };
        const row = run('Q1', setting);
        if (row?.refreshes) due ??= setting;
        else if (row?.apiRequests && expSeconds > 0) notDue = setting;
      }
      for (const ageDays of ['epoch', 9, 7, 1] as const) {
        const setting = { ...recent, ageDays };
        if (run('Q2', setting)?.refreshes) due ??= setting;
      }

      // If neither axis alone triggered a refresh, try the model test's combined setting.
      if (!due) {
        const combined: Setting = { expSeconds: -60, ageDays: 'epoch' };
        if (run('control', combined)?.refreshes) due = combined;
      }
      const trigger = due ?? { expSeconds: -60, ageDays: 'epoch' };
      const refreshed = new Map<Command, string | undefined>();
      let preferred: Command | undefined;
      for (const [kind, setting] of [
        ['due', due],
        ['notDue', notDue],
      ] as const) {
        let config: string | undefined;
        for (const command of Object.keys(commands) as Command[]) {
          // Carry only add's configuration. Remove gets its own fresh grant at the same age.
          const row = run(
            `Q3-${kind}${setting ? '' : '-unconfirmed'}`,
            setting ?? (kind === 'due' ? trigger : recent),
            command,
            { config: command === 'remove' ? config : undefined },
          );
          if (command === 'add') config = row?.addedConfig;
          // Keep exec as a control. Prefer a clean helper that refreshed only when due.
          if (command === 'exec' || row?.exit !== 0 || (command === 'remove' && !config)) continue;
          if (kind === 'due' && row.refreshes)
            refreshed.set(command, command === 'remove' ? config : undefined);
          if (kind === 'notDue' && !row.refreshes && refreshed.has(command)) preferred ??= command;
        }
      }
      const forceCommand = preferred ?? refreshed.keys().next().value ?? 'exec';
      run('Q4', recent, forceCommand, { config: refreshed.get(forceCommand) });
      run('Q5', trigger);
      for (const lockFile of ['auth.lock', 'auth.json.lock'] as const)
        run('Q6', trigger, 'exec', { lockFile });
      if (failures.length) throw new Error(`Invalid probe cases:\n${failures.join('\n')}`);
    },
    14 * 60_000,
  );
});
