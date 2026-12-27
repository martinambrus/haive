import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { shellQuote } from './shell-quote.js';
import {
  decideDdevRecovery,
  isHostPortCollision,
  isDdevVersionConstraintFailure,
  parseProcNetRouteGateway,
  parseDdevPrimaryUrl,
  parseDdevMailpitUrls,
  parseDdevProjectStatus,
  decideMailpitHostUrls,
  renderXdebugIni,
  ddevDbInternalPort,
  ddevRegistryMirrorUrl,
  buildRegistryDaemonJson,
  budgetContainerLogs,
  buildDdevTableCountCommand,
  parseDdevTableCount,
  warmStartRecoveryVerdict,
  selectLatestDurabilitySnapshot,
  buildDdevCommand,
  ddevConfigOmitsDatabase,
} from './ddev-runner.js';

describe('DDEV lifecycle commands across worker restarts', () => {
  it('locks startup and restart in the runner for both buffered and streaming execution', () => {
    for (const command of [
      'start',
      'restart',
      'start --skip-hooks',
      'snapshot restore saved',
      'snapshot --cleanup --name=old --yes',
    ]) {
      expect(buildDdevCommand('/repos/project', command, 900_000)).toEqual({
        shell: `cd /repos/project && flock --exclusive --conflict-exit-code 75 --timeout 900 /tmp/haive-ddev-lifecycle.lock timeout --kill-after=10s 900s ddev ${command}`,
        hostTimeoutMs: 1_815_000,
      });
    }
  });

  it('holds the lifecycle lock through the stop deadline and allows time for KILL', () => {
    const command = buildDdevCommand('/repos/project', 'stop --unlist x', 120_000);
    expect(command.shell).toBe(
      'cd /repos/project && flock --exclusive --conflict-exit-code 75 --timeout 900 /tmp/haive-ddev-lifecycle.lock timeout --kill-after=10s 120s ddev stop --unlist x',
    );
    expect(command.hostTimeoutMs).toBeGreaterThan(900_000 + 120_000 + 10_000);
  });

  it('lets probes and database commands run without taking the startup lock', () => {
    for (const command of ['describe -j', 'import-db --file=/tmp/db.sql']) {
      expect(buildDdevCommand('/repos/project', command, 30_000)).toEqual({
        shell: `cd /repos/project && ddev ${command}`,
        hostTimeoutMs: 30_000,
      });
    }
  });

  it('stops an exec command inside the web container at the deadline, after any exec flags', () => {
    const shell = (args: string, ms = 60_000) => buildDdevCommand('/repos/x', args, ms).shell;
    const wrap = (head: string, inner: string, secs = 50) =>
      `cd /repos/x && ddev ${head} --raw -- timeout --kill-after=5s ${secs}s bash -c ${shellQuote(inner)}`;
    expect(shell('exec vendor/bin/phpunit')).toBe(wrap('exec', 'vendor/bin/phpunit'));
    expect(shell("exec 'APP_ENV=prod php artisan migrate'")).toBe(
      wrap('exec', 'APP_ENV=prod php artisan migrate'),
    );
    expect(shell("exec 'echo a | wc -c'")).toBe(wrap('exec', 'echo a | wc -c'));
    expect(shell('exec -s web mysql')).toBe(wrap('exec -s web', 'mysql'));
    expect(shell("exec '--service' 'web' ls")).toBe(wrap("exec '--service' 'web'", 'ls'));
    expect(shell("'exec' '-d' '/v/a'\\''b' 'pytest'")).toBe(
      wrap("'exec' '-d' '/v/a'\\''b'", 'pytest'),
    );
    expect(shell('exec --dir=/v/a php -v')).toBe(wrap('exec --dir=/v/a', 'php -v'));
    expect(shell('exec -q -u root -p my-project id -u')).toBe(
      wrap('exec -q -u root -p my-project', 'id -u'),
    );
    expect(shell('exec --project my-project ls')).toBe(wrap('exec --project my-project', 'ls'));
    expect(shell('exec -- ls -la')).toBe(wrap('exec', 'ls -la'));
    expect(shell('exec php -v', 5_000)).toBe(wrap('exec', 'php -v', 1));
    expect(shell('exec bash -c "echo hi | cat"')).toBe(wrap('exec', 'bash -c "echo hi | cat"'));
    for (const plain of [
      'exec -d /x echo $HOME',
      'exec php artisan migrate | tee migrate.log',
      'exec php artisan migrate # production',
      'exec ls *.php',
      'exec ls ~/x',
      'exec php -v\nrm -rf x',
      'exec php -v && echo ok',
      'exec php -v > out.txt',
      'exec echo a\\\nb',
    ]) {
      expect(shell(plain)).toBe(`cd /repos/x && ddev ${plain}`);
    }
    expect(shell('exec -sweb ls')).toBe(wrap('exec -sweb', 'ls'));
    expect(shell('exec')).toBe('cd /repos/x && ddev exec');
    expect(buildDdevCommand('/repos/x', 'exec php -v', 60_000).hostTimeoutMs).toBe(60_000);
  });

  it('leaves an exec in another service unwrapped, since its image need not carry timeout', () => {
    const shell = (args: string) => buildDdevCommand('/repos/x', args, 60_000).shell;
    for (const args of [
      'exec -s db mysql',
      'exec -s redis --raw redis-cli ping',
      'exec --service=redis redis-cli ping',
      'exec -sredis redis-cli ping',
      "exec '-s' 'redis' redis-cli ping",
      'exec -d /tmp --service solr -- ls',
      "exec --service='redis' redis-cli ping",
      'exec -qs redis redis-cli ping',
      'exec -s "$SVC" ls',
    ]) {
      expect(shell(args)).toBe(`cd /repos/x && ddev ${args}`);
    }
  });

  it('runs nothing when the cd before a wrapped exec fails', () => {
    const shell = buildDdevCommand('/nonexistent-haive-dir', 'exec php -v # c', 60_000).shell;
    const run = () =>
      execFileSync('bash', ['-c', `ddev() { echo CALLED; }; ${shell}`], { stdio: 'pipe' });
    expect(run).toThrow();
    try {
      run();
    } catch (err) {
      expect(String((err as { stdout: Buffer }).stdout)).not.toContain('CALLED');
    }
  });

  it('hands the inner bash the command string ddev itself would have built', () => {
    const argv = (args: string) => {
      const shell = buildDdevCommand('/repos/x', args, 60_000).shell.replace(
        /^cd \/repos\/x && /,
        '',
      );
      const out = execFileSync('bash', ['-c', `ddev() { printf '%s\\0' "$@"; }; ${shell}`]);
      return out.toString().split('\0').slice(0, -1);
    };
    expect(argv(`exec bash -c "echo AAA | base64 -d | bash"`)).toEqual([
      'exec',
      '--raw',
      '--',
      'timeout',
      '--kill-after=5s',
      '50s',
      'bash',
      '-c',
      'bash -c "echo AAA | base64 -d | bash"',
    ]);
    expect(argv("exec 'echo a | wc -c'").at(-1)).toBe('echo a | wc -c');
    expect(argv('exec \'APP_ENV=prod php -r "echo 1;"\'').at(-1)).toBe(
      'APP_ENV=prod php -r "echo 1;"',
    );
    expect(argv('exec php -v').at(-1)).toBe('php -v');
    expect(argv('exec php artisan migrate # production')).toEqual([
      'exec',
      'php',
      'artisan',
      'migrate',
    ]);
    expect(argv(`exec -s web -- mysql -e 'select 1 #x' "a\\"b" ''`)).toEqual([
      'exec',
      '-s',
      'web',
      '--raw',
      '--',
      'timeout',
      '--kill-after=5s',
      '50s',
      'bash',
      '-c',
      'mysql -e "select 1 #x" "a\\"b" ',
    ]);
  });

  it('keeps the direct deadline for a raw exec, wherever the flag sits in the head', () => {
    const shell = (args: string) => buildDdevCommand('/repos/x', args, 60_000).shell;
    expect(shell('exec --raw=true -- ls $HOME')).toBe(
      'cd /repos/x && ddev exec --raw=true -- timeout --kill-after=5s 50s ls $HOME',
    );
    expect(shell("exec '--raw=true' ls")).toBe(
      "cd /repos/x && ddev exec '--raw=true' timeout --kill-after=5s 50s ls",
    );
    expect(shell('exec --raw -- ls -la')).toBe(
      'cd /repos/x && ddev exec --raw -- timeout --kill-after=5s 50s ls -la',
    );
    expect(shell("exec -d '/var/www/html/a b' --raw ls")).toBe(
      "cd /repos/x && ddev exec -d '/var/www/html/a b' --raw timeout --kill-after=5s 50s ls",
    );
    expect(shell("exec '--raw' -s web ls")).toBe(
      "cd /repos/x && ddev exec '--raw' -s web timeout --kill-after=5s 50s ls",
    );
  });

  it('reserves the full warm-start execution time after a nearly exhausted lock wait', () => {
    const command = buildDdevCommand('/repos/project', 'start', 300_000);
    expect(command.shell).toContain('--timeout 900');
    expect(command.shell).toContain('--conflict-exit-code 75');
    expect(command.shell).toContain('timeout --kill-after=10s 300s ddev start');
    const acquiredAtMs = 899_000;
    expect(command.hostTimeoutMs - acquiredAtMs).toBeGreaterThan(300_000 + 10_000);
  });
});

describe('database preservation when changing browser access', () => {
  const config = (yaml: string) =>
    `These config files were loaded\n# Complete processed project configuration:\n${yaml}`;

  it('waives a database snapshot only when the merged config explicitly omits db', () => {
    expect(ddevConfigOmitsDatabase(config('name: sqlite-site\nomit_containers: [db]\n'))).toBe(
      true,
    );
    expect(
      ddevConfigOmitsDatabase(config('name: app\nomit_containers:\n  - ddev-ssh-agent\n  - db\n')),
    ).toBe(true);
  });

  it('preserves a configured database even when the project has no tables or the service is unreachable', () => {
    expect(ddevConfigOmitsDatabase(config('name: app\ndatabase:\n  type: postgres\n'))).toBe(false);
    expect(ddevConfigOmitsDatabase(config('name: app\nomit_containers: [ddev-ssh-agent]\n'))).toBe(
      false,
    );
  });

  it('never waives preservation for failed, truncated or malformed configuration output', () => {
    expect(ddevConfigOmitsDatabase('omit_containers: [db]\n')).toBeNull();
    expect(ddevConfigOmitsDatabase(config('omit_containers: db\n'))).toBeNull();
    expect(ddevConfigOmitsDatabase(config('omit_containers: [\n'))).toBeNull();
  });
});

describe('database snapshots after changing browser access', () => {
  const access = { name: 'haive-access-task-100-postgres_17.zst', modified: 200 };

  it('restores the database saved for the access change ahead of an older import', () => {
    expect(
      selectLatestDurabilitySnapshot('task', [
        { name: 'haive-import-task-postgres_17.zst', modified: 100 },
        access,
      ]),
    ).toBe('haive-access-task-100');
  });

  it('does not roll back a later migration or re-import to an older access snapshot', () => {
    for (const kind of ['migrated', 'import']) {
      expect(
        selectLatestDurabilitySnapshot('task', [
          access,
          { name: `haive-${kind}-task-postgres_17.zst`, modified: 300 },
        ]),
      ).toBe(`haive-${kind}-task`);
    }
  });

  it('uses the most recent completed snapshot when access was changed twice', () => {
    expect(
      selectLatestDurabilitySnapshot('task', [
        access,
        { name: 'haive-access-task-150-mariadb_10.11', modified: 400 },
      ]),
    ).toBe('haive-access-task-150');
  });

  it('ignores snapshots from other tasks and malformed access names', () => {
    expect(
      selectLatestDurabilitySnapshot('task', [
        { name: 'haive-access-other-200-postgres_17.zst', modified: 500 },
        { name: 'haive-access-task-incomplete', modified: 600 },
        access,
      ]),
    ).toBe('haive-access-task-100');
  });

  it('restores a later import rather than falling back to an older migration snapshot', () => {
    expect(
      selectLatestDurabilitySnapshot('task', [
        { name: 'haive-migrated-task-postgres_17.zst', modified: 100 },
        access,
        { name: 'haive-import-task-postgres_17.zst', modified: 300 },
      ]),
    ).toBe('haive-import-task');
  });

  it('selects the newest ordinary snapshot even when browser access never changed', () => {
    expect(
      selectLatestDurabilitySnapshot('task', [
        { name: 'haive-migrated-task-postgres_17.zst', modified: 100 },
        { name: 'haive-import-task-postgres_17.zst', modified: 300 },
      ]),
    ).toBe('haive-import-task');
    expect(selectLatestDurabilitySnapshot('task', [])).toBeNull();
  });
});

// Pure recovery-path decision for ensureDdevStartedInner. The orchestrator gathers
// the three booleans by shelling out (ddev describe / docker info) and then routes
// on this result; the docker-shelling itself is left untested by design (no docker
// mocking in this package — mirrors how 07c extracts + tests `classifyDrift`).
describe('decideDdevRecovery', () => {
  it('serving project (describe ok + running) -> reuse, regardless of dockerd probe', () => {
    expect(decideDdevRecovery({ describeOk: true, serving: true, dockerdUp: true })).toBe('reuse');
    expect(decideDdevRecovery({ describeOk: true, serving: true, dockerdUp: false })).toBe('reuse');
  });

  it('describe returned but the project is not running, nested dockerd alive -> warm-start', () => {
    expect(decideDdevRecovery({ describeOk: true, serving: false, dockerdUp: true })).toBe(
      'warm-start',
    );
  });

  it('project down (describe failed) but runner + dockerd alive -> warm-start', () => {
    expect(decideDdevRecovery({ describeOk: false, serving: false, dockerdUp: true })).toBe(
      'warm-start',
    );
  });

  it('runner / nested dockerd gone -> cold-boot', () => {
    expect(decideDdevRecovery({ describeOk: false, serving: false, dockerdUp: false })).toBe(
      'cold-boot',
    );
  });

  it('reuse requires BOTH describeOk and serving: a stale serving read without a live describe falls to the dockerd probe', () => {
    // describe failed but its (stale) output still contained the primary_url
    // token — not trusted: with no live dockerd this must rebuild, not reuse.
    expect(decideDdevRecovery({ describeOk: false, serving: true, dockerdUp: false })).toBe(
      'cold-boot',
    );
    expect(decideDdevRecovery({ describeOk: false, serving: true, dockerdUp: true })).toBe(
      'warm-start',
    );
  });
});

describe('isDdevVersionConstraintFailure', () => {
  it('matches the real runner failure (task 38f02dee, exact-pin vs shipped patch)', () => {
    const out =
      "Failed to start project(s): unable to start the 'rs-codex-5-6-ultra' project: your DDEV " +
      "version 'v1.25.3' doesn't meet the constraint '= v1.25.2'. Please update to a DDEV version " +
      'that meets this constraint or update the `ddev_version_constraint` in your .ddev/config.yaml';
    expect(isDdevVersionConstraintFailure(out)).toBe(true);
  });

  it('is false for an ordinary transient boot failure (rebuild/retry should still run)', () => {
    expect(isDdevVersionConstraintFailure('Failed to start: container timed out after 120s')).toBe(
      false,
    );
    expect(isDdevVersionConstraintFailure('web container failed: exit 1')).toBe(false);
  });
});

describe('isHostPortCollision', () => {
  it('matches the known docker host-port-bind error forms', () => {
    // These strings come from the docker daemon and are ephemeral upstream wording;
    // the collision-retry loop keys on them, so this test pins the forms we handle.
    expect(isHostPortCollision('Bind for 127.0.0.1:49215 failed: port is already allocated')).toBe(
      true,
    );
    expect(isHostPortCollision('listen tcp 0.0.0.0:8080: bind: address already in use')).toBe(true);
    expect(isHostPortCollision('Error: ports are not available: exposing port TCP')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isHostPortCollision('PORT IS ALREADY ALLOCATED')).toBe(true);
  });

  it('does not match unrelated docker errors (those should surface, not retry)', () => {
    expect(isHostPortCollision('no such image: ddev-runner:latest')).toBe(false);
    expect(isHostPortCollision('Cannot connect to the Docker daemon')).toBe(false);
    expect(isHostPortCollision('')).toBe(false);
  });
});

describe('parseProcNetRouteGateway', () => {
  // Xdebug's client_host must be the gateway the nested PHP (L3) container routes
  // through to reach the runner. We read it from /proc/net/route (no iproute2 dep);
  // the default-route gateway is a little-endian hex quad. This fixture is the real
  // output captured from a running DDEV web container (gateway 172.20.0.1).
  const REAL = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'eth1\t00000000\t010014AC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
    'eth0\t000013AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    'eth1\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
  ].join('\n');

  it('decodes the little-endian default-route gateway (real fixture -> 172.20.0.1)', () => {
    expect(parseProcNetRouteGateway(REAL)).toBe('172.20.0.1');
  });

  it('skips the header and non-default routes, decoding only Destination 00000000', () => {
    // 0100A8C0 little-endian -> 192.168.0.1
    const text = 'Iface\tDestination\tGateway\n' + 'eth0\t00000000\t0100A8C0\t0003\t0\t0\t0';
    expect(parseProcNetRouteGateway(text)).toBe('192.168.0.1');
  });

  it('returns null when there is no default route or the table is empty', () => {
    expect(parseProcNetRouteGateway('Iface\tDestination\tGateway')).toBeNull();
    expect(parseProcNetRouteGateway('eth0\t000013AC\t00000000\t0001')).toBeNull();
    expect(parseProcNetRouteGateway('')).toBeNull();
  });
});

describe('renderXdebugIni', () => {
  // The setting NAMES differ between Xdebug majors and each ignores the other's keys,
  // so emitting the wrong set is a silent no-op (DBGp goes nowhere). These tests lock
  // the per-major output — a regression here is invisible until a live debug session.
  it('Xdebug 3 uses client_* + start_with_request=trigger (not remote_*)', () => {
    const ini = renderXdebugIni('172.20.0.1', 3);
    expect(ini).toContain('xdebug.client_host=172.20.0.1');
    expect(ini).toContain('xdebug.client_port=9003');
    expect(ini).toContain('xdebug.discover_client_host=0');
    expect(ini).toContain('xdebug.start_with_request=trigger');
    expect(ini).not.toContain('xdebug.remote_host');
  });

  it('Xdebug 2 uses remote_* + autostart/connect_back off (not client_*)', () => {
    const ini = renderXdebugIni('172.20.0.1', 2);
    expect(ini).toContain('xdebug.remote_enable=1');
    expect(ini).toContain('xdebug.remote_host=172.20.0.1');
    expect(ini).toContain('xdebug.remote_port=9003');
    expect(ini).toContain('xdebug.remote_connect_back=0');
    expect(ini).toContain('xdebug.remote_autostart=0');
    expect(ini).not.toContain('xdebug.client_host');
    expect(ini).not.toContain('start_with_request');
  });

  it('does NOT override max_nesting_level (keeps the DDEV safety-net default)', () => {
    // DDEV's default cap surfaces runaway recursion as a fast clean abort instead of a
    // slow OOM — useful while debugging. The ini sets only DBGp routing. (Guards
    // against re-adding the band-aid that once masked a real infinite-recursion bug.)
    expect(renderXdebugIni('10.0.0.1', 2)).not.toContain('max_nesting_level');
    expect(renderXdebugIni('10.0.0.1', 3)).not.toContain('max_nesting_level');
  });
});

describe('ddevDbInternalPort', () => {
  // The db socat hop forwards to this port inside the project network; a wrong value
  // is a silent connection failure (postgres on 3306 refuses), so pin the mapping.
  it('maps the DDEV db engine to its container port', () => {
    expect(ddevDbInternalPort('postgres')).toBe(5432);
    expect(ddevDbInternalPort('mysql')).toBe(3306);
    expect(ddevDbInternalPort('mariadb')).toBe(3306);
  });
  it('defaults unknown / absent engines to 3306 (DDEV runs mariadb by default)', () => {
    expect(ddevDbInternalPort('')).toBe(3306);
    expect(ddevDbInternalPort('sqlite')).toBe(3306);
  });
});

describe('ddev registry pull-through cache config', () => {
  // The runner's nested dockerd routes Hub pulls through the mirror only if the
  // daemon.json names it as a registry-mirror AND lists it insecure (it's plaintext
  // HTTP) — miss either and dockerd silently pulls direct, defeating the cache. The
  // worker renders this and passes it to the runner via env, so pin the shape.
  it('mirror URL is the in-cluster container name on the registry port', () => {
    expect(ddevRegistryMirrorUrl()).toBe('http://haive-ddev-registry:5000');
  });

  it('daemon.json sets registry-mirrors (full URL) + insecure-registries (host:port)', () => {
    const json = JSON.parse(buildRegistryDaemonJson('http://haive-ddev-registry:5000')) as Record<
      string,
      string[]
    >;
    expect(json['registry-mirrors']).toEqual(['http://haive-ddev-registry:5000']);
    expect(json['insecure-registries']).toEqual(['haive-ddev-registry:5000']);
  });

  it('strips the http(s) scheme for the insecure-registries entry', () => {
    const json = JSON.parse(buildRegistryDaemonJson('https://mirror.example:5000')) as Record<
      string,
      string[]
    >;
    expect(json['insecure-registries']).toEqual(['mirror.example:5000']);
  });
});

// Regression for the gate-2 / VNC "navigates to localhost, ERR_CONNECTION_REFUSED"
// bug: `ddev describe -j` prepends stray log lines (a PHP warning here) before the
// describe payload, and the old indexOf('{')..lastIndexOf('}') slice spanned both
// objects -> JSON.parse threw -> null -> callers fell back to http://localhost.
describe('parseDdevPrimaryUrl', () => {
  const payload = (url: string) =>
    JSON.stringify({ level: 'info', msg: 'Project Information...', raw: { primary_url: url } });

  it('returns primary_url from a clean single-object describe', () => {
    expect(parseDdevPrimaryUrl(payload('https://x.ddev.site:8443'))).toBe(
      'https://x.ddev.site:8443',
    );
  });

  it('returns primary_url even when a log line precedes the payload (the real bug)', () => {
    const warning = JSON.stringify({
      level: 'info',
      msg: "PHP Warning:  Module 'mysql' already loaded in Unknown on line 0",
      time: '2026-06-30T00:11:05Z',
    });
    const out = `${warning}\n${payload('https://rs-ollama2.ddev.site:51650')}\n`;
    expect(parseDdevPrimaryUrl(out)).toBe('https://rs-ollama2.ddev.site:51650');
  });

  it('returns null when no line carries raw.primary_url', () => {
    expect(parseDdevPrimaryUrl('{"level":"info","msg":"no url here"}\n')).toBeNull();
    expect(parseDdevPrimaryUrl('')).toBeNull();
  });
});

describe('parseDdevMailpitUrls', () => {
  const payload = (raw: Record<string, string>) =>
    JSON.stringify({ level: 'info', msg: 'Project Information...', raw });
  const full = {
    primary_url: 'https://x.ddev.site',
    mailpit_url: 'http://x.ddev.site:8025',
    mailpit_https_url: 'https://x.ddev.site:8026',
  };

  it('reads both Mailpit URLs off the describe payload', () => {
    expect(parseDdevMailpitUrls(payload(full))).toEqual({
      http: 'http://x.ddev.site:8025',
      https: 'https://x.ddev.site:8026',
    });
  });

  // Same failure parseDdevPrimaryUrl exists for: a stray log object ahead of the payload
  // makes an indexOf('{')..lastIndexOf('}') slice span two objects and throw.
  it('survives a log line preceding the payload', () => {
    const warning = JSON.stringify({ level: 'info', msg: "PHP Warning: Module 'mysql' loaded" });
    expect(parseDdevMailpitUrls(`${warning}\n${payload(full)}\n`)?.http).toBe(
      'http://x.ddev.site:8025',
    );
  });

  // A DDEV predating Mailpit, or a project that omitted the service, must contribute
  // nothing rather than half an answer pointing at a port nobody is listening on.
  it('returns null when either URL is missing, and when there is no payload at all', () => {
    const { mailpit_https_url: _dropped, ...httpOnly } = full;
    expect(parseDdevMailpitUrls(payload(httpOnly))).toBeNull();
    expect(parseDdevMailpitUrls(payload({ primary_url: 'https://x.ddev.site' }))).toBeNull();
    expect(parseDdevMailpitUrls('')).toBeNull();
  });

  // Read off the SAME object that carries primary_url, so a stray line cannot contribute.
  it('ignores mailpit keys on an object with no primary_url', () => {
    const stray = JSON.stringify({ raw: { mailpit_url: 'http://nope', mailpit_https_url: 'x' } });
    expect(parseDdevMailpitUrls(stray)).toBeNull();
  });
});

// Which reported Mailpit URL may be handed to a browser on the HOST. `ddev config global
// --mailpit-*-port` is what the runner pins, but a project's own .ddev/config.yaml OVERRIDES
// global (DDEV says so in its own --help) and agents write that file unprompted — so the
// reported port and the published one can disagree, and a link on the wrong port 404s.
describe('decideMailpitHostUrls', () => {
  const reported = { http: 'http://x.ddev.site:8025', https: 'https://x.ddev.site:8026' };

  it('offers both when the reported ports are the ones this runner published', () => {
    expect(decideMailpitHostUrls(reported, { http: 8025, https: 8026 })).toEqual(reported);
  });

  it('drops only the half whose port disagrees', () => {
    expect(decideMailpitHostUrls(reported, { http: 8025, https: 9999 })).toEqual({
      http: reported.http,
    });
  });

  it('offers nothing when the project moved both ports out from under the pin', () => {
    expect(decideMailpitHostUrls(reported, { http: 9998, https: 9999 })).toEqual({});
  });

  // No labels = direct access was off at runner start (or the runner predates the feature),
  // so nothing was published and there is no host link to give.
  it('offers nothing with no reported URLs and nothing with no published ports', () => {
    expect(decideMailpitHostUrls(null, { http: 8025, https: 8026 })).toEqual({});
    expect(decideMailpitHostUrls(reported, null)).toEqual({});
  });

  // A portless URL carries no port to agree with — never assume the default.
  it('offers nothing for a URL with no explicit port', () => {
    expect(
      decideMailpitHostUrls(
        { http: 'http://x.ddev.site', https: 'https://x.ddev.site' },
        {
          http: 80,
          https: 443,
        },
      ),
    ).toEqual({});
  });
});

// Regression for task 3b7b8140: the capture concatenated web's log then db's and
// tail-sliced the RESULT, so db's mysqld boot trace (its own start.sh runs `set -x`)
// evicted the web block entirely — and web was the container that had exited, so the
// only log naming the cause was the one guaranteed to be dropped.
describe('budgetContainerLogs', () => {
  const sentinel = '@@HAIVE-DDEV-LOG@@';
  const capture = (web: string, db: string) =>
    `${sentinel}ddev-x-web\n${web}\n${sentinel}ddev-x-db\n${db}\n`;

  it('includes the markers in the budget and drops captures with only empty markers', () => {
    const tail = budgetContainerLogs(capture('x'.repeat(65), 'db ok'), 64);
    expect(tail).toHaveLength(64);
    expect(tail).toMatch(/^=== ddev-x-web ===\nx+\n=== ddev-x-db ===\ndb ok$/);
    expect(budgetContainerLogs(capture('', '  '), 64)).toBe('');
  });

  it('keeps the web block even when db out-logs the whole budget', () => {
    const out = budgetContainerLogs(
      capture('chown: Operation not permitted', 'mysqld noise\n'.repeat(500)),
      3000,
    );
    expect(out).toContain('=== ddev-x-web ===');
    expect(out).toContain('chown: Operation not permitted');
    expect(out).toContain('=== ddev-x-db ===');
    expect(out.length).toBeLessThanOrEqual(3200);
  });

  it('keeps the TAIL of an over-budget block — the failing command logs last', () => {
    const out = budgetContainerLogs(capture(`${'x'.repeat(5000)}\nFATAL last line`, 'db ok'), 1000);
    expect(out).toContain('FATAL last line');
  });

  it('lets a lone noisy block spend the whole budget', () => {
    const out = budgetContainerLogs(`${sentinel}ddev-x-web\n${'y'.repeat(9000)}`, 3000);
    expect(out.length).toBeGreaterThan(2900);
  });

  it('gives a short block its remainder back to the noisy one', () => {
    const short = budgetContainerLogs(capture('tiny', 'z'.repeat(9000)), 3000);
    // db gets far more than an even 1500 split would have allowed it.
    expect(short.length).toBeGreaterThan(2900);
    expect(short).toContain('tiny');
  });

  it('drops empty blocks rather than emitting a bare heading', () => {
    expect(budgetContainerLogs(capture('web line', '   '), 3000)).not.toContain('ddev-x-db');
  });

  it('falls back to a plain tail when the capture emitted no sentinel', () => {
    expect(budgetContainerLogs('docker: no such container', 3000)).toBe(
      'docker: no such container',
    );
    expect(budgetContainerLogs('', 3000)).toBe('');
  });

  it('emits nothing rather than everything when the budget is smaller than the block count', () => {
    // `slice(-0)` returns the whole string, so a zero share has to short-circuit.
    const out = budgetContainerLogs(capture('a'.repeat(100), 'b'.repeat(100)), 1);
    expect(out).not.toContain('aaaa');
    expect(out).not.toContain('bbbb');
  });
});

// A STOPPED project describes cleanly and still reports its primary_url, which is why the
// reuse test could not be `output.includes('primary_url')`. Task 75d8cbab: 01c reused a
// project with no containers, and the pg_restore pipeline that followed had both of its ddev
// processes start it at once. Shape is verbatim from `ddev describe -j` on v1.25.3 — one
// newline-delimited log object whose `raw` carries both fields.
const DESCRIBE_LINE = (status: string): string =>
  JSON.stringify({
    level: 'info',
    msg: 'describe',
    raw: { name: 'elmont-rs', primary_url: 'https://elmont-rs.ddev.site', status },
    time: '2026-09-06T10:53:00Z',
  });

describe('parseDdevProjectStatus', () => {
  it('reads the status off the same object that carries primary_url', () => {
    expect(parseDdevProjectStatus(DESCRIBE_LINE('running'))).toBe('running');
    expect(parseDdevProjectStatus(DESCRIBE_LINE('stopped'))).toBe('stopped');
  });

  // The describe payload carries per-service `status` keys too, so a text match would read
  // whichever one happened to come first. MEASURED on the live runner: one service reported
  // "stopped" while the project itself was "running".
  it('ignores a service status that is not the project status', () => {
    const withServices =
      '{"level":"info","msg":"service","raw":{"status":"stopped"}}\n' + DESCRIBE_LINE('running');
    expect(parseDdevProjectStatus(withServices)).toBe('running');
  });

  it('survives the stray log lines that precede the payload', () => {
    const noisy =
      '{"level":"info","msg":"PHP Warning: Module already loaded"}\n' + DESCRIBE_LINE('running');
    expect(parseDdevProjectStatus(noisy)).toBe('running');
    expect(parseDdevPrimaryUrl(noisy)).toBe('https://elmont-rs.ddev.site');
  });

  it('returns null when no describe payload is present', () => {
    expect(parseDdevProjectStatus('not json at all')).toBeNull();
  });

  // The regression itself: this output used to be read as "serving" and skip the start.
  it('does not report a stopped project as running', () => {
    expect(parseDdevProjectStatus(DESCRIBE_LINE('stopped'))).not.toBe('running');
    expect(
      decideDdevRecovery({
        describeOk: true,
        serving: parseDdevProjectStatus(DESCRIBE_LINE('stopped')) === 'running',
        dockerdUp: true,
      }),
    ).toBe('warm-start');
  });
});

// A `ddev import-db` that exits 0 having created nothing is the case this pair exists
// for: task ef954a3d recorded `"imported": true` against a database with zero tables and
// the workflow only found out ~20 hours later, at Gate 2.
describe('post-import table count', () => {
  it("asks postgres and mysql with each engine's own client and schema predicate", () => {
    expect(buildDdevTableCountCommand('/p', 'postgres')).toContain('ddev psql');
    expect(buildDdevTableCountCommand('/p', 'postgres')).toContain('information_schema.tables');
    expect(buildDdevTableCountCommand('/p', 'mariadb')).toContain('ddev mysql');
  });

  it("treats an unknown engine as mysql — DDEV's default when no database block is set", () => {
    expect(buildDdevTableCountCommand('/p', null)).toContain('ddev mysql');
  });

  it('reads the count from a clean answer', () => {
    expect(parseDdevTableCount('412\n')).toBe(412);
  });

  it('reads ZERO as a count, never as "no answer" — that is the whole failure', () => {
    expect(parseDdevTableCount('0\n')).toBe(0);
  });

  it('takes the last all-digit LINE, so a number inside a DDEV log line is not the count', () => {
    expect(parseDdevTableCount('Container ddev-x-db  Running for 17 seconds\n412\n')).toBe(412);
  });

  it('returns null when nothing in the output is a count', () => {
    expect(parseDdevTableCount('')).toBeNull();
    expect(parseDdevTableCount('psql: command not found\n')).toBeNull();
  });
});

// A project whose tables live in a custom schema is a LIVE database. Counting only
// `public` calls it empty, and the warm-start branch answers "empty" by restoring an
// older snapshot OVER it — so a wrong probe here is a data-loss path, not a cosmetic
// miscount.
describe('table-count schema scope', () => {
  it('counts EVERY non-system postgres schema, not just public', () => {
    const cmd = buildDdevTableCountCommand('/p', 'postgres');
    expect(cmd).toContain("not in ('pg_catalog', 'information_schema')");
    expect(cmd).not.toContain("= 'public'");
  });

  it.each(['mysql', 'mariadb', null])(
    'counts tables outside the default database on %s',
    (engine) => {
      const command = buildDdevTableCountCommand('/p', engine);
      expect(command).toContain(
        "table_schema not in ('information_schema', 'mysql', 'performance_schema', 'sys')",
      );
      expect(command).not.toContain('database()');
    },
  );
});

// The asymmetry here is easy to get backwards. `null` (unreadable count) is a safe
// FIRST reading — nothing established, so nothing acts. It is not a safe SECOND one:
// by then the database has been PROVED empty and an unreadable probe does not
// overturn that. Task ef954a3d spent ~8 hours and two gate-2 rejections on exactly
// the state this decides about.
describe('warmStartRecoveryVerdict', () => {
  it('proceeds when recovery is PROVED — a positive non-zero count', () => {
    expect(warmStartRecoveryVerdict({ recoveredTables: 160, snapshotExists: true })).toBe('ok');
  });

  it('refuses when the snapshot is still not in the database', () => {
    expect(warmStartRecoveryVerdict({ recoveredTables: 0, snapshotExists: true })).toBe(
      'unrecovered',
    );
  });

  it('refuses an UNREADABLE count once the database is known empty — absence of a zero is not proof', () => {
    expect(warmStartRecoveryVerdict({ recoveredTables: null, snapshotExists: true })).toBe(
      'unrecovered',
    );
  });

  it('carries on with no snapshot — nothing to recover, so empty is just the project', () => {
    // A greenfield repo, or any task that imported no dump. Throwing here would break
    // every one of them.
    expect(warmStartRecoveryVerdict({ recoveredTables: 0, snapshotExists: false })).toBe('ok');
    expect(warmStartRecoveryVerdict({ recoveredTables: null, snapshotExists: false })).toBe('ok');
  });
});
