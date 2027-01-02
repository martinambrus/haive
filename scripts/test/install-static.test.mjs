// install/static/haive and haive.ps1 against the scripts today's installers write: the same docker
// calls, docker environment, HTTP calls and exit status, except for the differences below.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseEnv } from 'node:util';
import {
  HAS_PTY,
  HAS_PWSH,
  RECORD,
  candidatePath,
  installPs1,
  installSh,
  records,
  runPwsh,
  shellQuote,
  withEnv,
} from './static-legacy.mjs';

const OVERLAYS = ['none', 'gpu', 'vulkan'];
const VERSION_URL = (slug, v) => `https://github.com/${slug}/releases/download/v${v}/release.json`;
const UPSTREAM = 'martinambrus/haive';
const BAD_SLUGS = [
  'owner',
  'a/b/c',
  'own er/x',
  'owner/',
  '/x',
  'owner/..',
  'o/r;x',
  '../r',
  './r',
  'o/.',
];
const RECOVER = ['recover-admin', '--email', 'a@b.c', '--user-id', randomUUID(), '--force'];
const UPGRADE = ['upgrade', '--version', '10.0.0'];
const UPGRADE_PS1 = ['upgrade', '-Version', '10.0.0'];

const RUN_STUB = `#!/bin/sh
${RECORD}
exit \${STUB_EXIT:-0}
`;

const root = mkdtempSync(join(tmpdir(), 'haive-install-static-'));
const bin = join(root, 'bin');
mkdirSync(bin);
for (const name of ['docker', 'curl']) writeFileSync(join(bin, name), RUN_STUB, { mode: 0o755 });
after(() => rmSync(root, { recursive: true, force: true }));

// The one intended difference from the generated helpers: an upgrade also tells the updater the
// network it joins, so its one-shot containers start there (the generated helpers left it to the
// updater's default). Applied to an expected updater run that lacks it.
const withUpdaterNetwork = (call) => {
  if (
    call.tool !== 'docker' ||
    call.argv[0] !== 'run' ||
    call.argv.includes('--entrypoint') ||
    !call.argv.some((a) => a.includes('/haive-updater:')) ||
    call.argv.some((a) => a.startsWith('HAIVE_NETWORK='))
  )
    return call;
  const argv = [...call.argv];
  const network = argv[argv.indexOf('--network') + 1];
  const at = argv.findIndex((a) => a.startsWith('HAIVE_INSTALL_ID='));
  argv.splice(at + 1, 0, '-e', `HAIVE_NETWORK=${network}`);
  return { ...call, argv };
};

// Exact argv, environment, cwd and exit status.
const same = (actual, expected) => {
  assert.equal(actual.status, expected.status, `exit status\n${actual.output}`);
  assert.deepEqual(actual.calls, expected.calls.map(withUpdaterNetwork), actual.output);
};
const argvs = (result) => result.calls.map((c) => [c.tool, ...c.argv]);
const dockerCalls = (result) => result.calls.filter((c) => c.tool === 'docker');

// The legacy calls with one argv element of the `docker run` replaced (or dropped).
const edited = (result, find, replacement) => ({
  ...result,
  calls: result.calls.map((c) => {
    if (c.tool !== 'docker' || c.argv[0] !== 'run') return c;
    const at = c.argv.findIndex((a) => find(a));
    assert.ok(at >= 0, `the legacy docker run has no such argument: ${c.argv.join(' ')}`);
    const argv = [...c.argv];
    argv.splice(at, 1, ...(replacement === undefined ? [] : [replacement]));
    return { ...c, argv };
  }),
});
const atSlug = (result, slug) =>
  edited(result, (a) => a.endsWith('/release.json'), VERSION_URL(slug, '10.0.0'));

const assertNoTerminal = (candidate, legacy) => {
  assert.equal(candidate.status, 0, candidate.output);
  const [run] = dockerCalls(candidate);
  assert.ok(run, candidate.output);
  assert.ok(!run.argv.some((a) => /^(-[it]+|--interactive|--tty)$/.test(a)), run.argv.join(' '));
  same(
    candidate,
    edited(legacy, (a) => a === '-it'),
  );
};

/*
 * A case is a name, the runs it needs and a check over their results. A run names an install, the
 * script (`candidate`, or the install the legacy one comes from), the arguments and what differs
 * from the install as generated.
 */
function cases(lang, installs) {
  const list = [];
  const add = (name, runs, check) => list.push({ name, runs, check });
  const ps1 = lang === 'ps1';
  const variants = [false, true].flatMap((channel) =>
    (ps1 ? ['none'] : OVERLAYS).map((overlay) => ({
      channel,
      key: `${channel ? 'channel' : 'public'}/${overlay}`,
      label: `${lang} ${channel ? 'channel' : 'public'}${ps1 ? '' : `/${overlay}`}`,
    })),
  );
  const upgrade = ps1 ? UPGRADE_PS1 : UPGRADE;
  const vflag = ps1 ? '-Version' : '--version';
  const force = ps1 ? '-ForceDrain' : '--force';
  const commands = [
    ['up', ['up']],
    ['up with extra arguments', ['up', 'api', 'web']],
    ['down', ['down']],
    ['logs', ['logs']],
    ['logs of a service', ['logs', 'api']],
    ['ps', ['ps']],
    ['version', ['version']],
    ['upgrade without a version', ['upgrade']],
    ['upgrade', upgrade],
    [
      'upgrade with a v prefix and flags',
      ['upgrade', vflag, 'v10.0.0', '--replace-modified-bundle', force],
    ],
    ...(ps1 ? [] : [['recover-admin', RECOVER]]),
    ['pull', ['pull']],
    ['pull with an extra argument', ['pull', 'api']],
    ['no argument', []],
    ['unknown command', ['bogus']],
  ].filter(([title]) => !ps1 || !/extra argument|of a service/.test(title));

  const pair = (install, args, extra = {}) => [
    { install, script: install, args, ...extra },
    { install, script: 'candidate', args, ...extra },
  ];
  const channelExport =
    /^(?:HAIVE_\w*|POSTGRES_\w*|COMPOSE_PROJECT_NAME|CONFIG_ENCRYPTION_KEY|JWT_SECRET|DOCKER_CONFIG)$/;
  const equivalent = ([legacy, candidate]) => {
    // The generated public helpers left both identities to Compose. The generated PowerShell
    // channel helper exported only DOCKER_CONFIG from the installer fixture.
    const calls = legacy.calls.map((call) => {
      if (call.tool !== 'docker' || call.argv[0] !== 'compose') return call;
      const settings =
        ps1 && call.env.DOCKER_CONFIG
          ? Object.fromEntries(
              Object.entries(parseEnv(installs['channel/none'].envText)).filter(([name]) =>
                channelExport.test(name),
              ),
            )
          : { HAIVE_INSTALL_ID: 'unit', COMPOSE_PROJECT_NAME: 'unit' };
      return { ...call, env: { ...call.env, ...settings } };
    });
    same(candidate, { ...legacy, calls });
  };

  const assertUsage = (result) => {
    assert.equal(result.status, 2);
    assert.match(result.output, /usage:/);
    assert.deepEqual(result.calls, []);
  };
  for (const { key, label } of variants) {
    for (const [title, args] of commands) {
      // Guards against two empty records comparing equal.
      const silent =
        /without a version|no argument|unknown command/.test(title) ||
        (title.startsWith('pull') && !key.startsWith('channel'));
      // The generated PowerShell helper returned success for most usage errors.
      if (ps1 && silent) {
        add(
          `management: ${label}: ${title} prints usage and exits 2`,
          [{ install: key, script: 'candidate', args }],
          ([result]) => assertUsage(result),
        );
        continue;
      }
      add(`equivalence: ${label}: ${title}`, pair(key, args), (results) => {
        if (!silent) assert.ok(results[0].calls.length > 0, results[0].output);
        equivalent(results);
      });
    }
    add(
      `equivalence: ${label}: a failing docker and HTTP client`,
      [
        ...pair(key, ['up'], { env: { STUB_EXIT: '7' }, restFails: true }),
        ...pair(key, ['version'], { env: { STUB_EXIT: '7' }, restFails: true }),
        ...pair(key, upgrade, { env: { STUB_EXIT: '7' } }),
      ],
      (r) => {
        for (let i = 0; i < r.length; i += 2) equivalent([r[i], r[i + 1]]);
        // A failed `up` or upgrade must not read as success: both exit with docker's status.
        for (const i of [1, 5]) assert.equal(r[i].status, 7, r[i].output);
      },
    );
    add(
      `D5: ${label}: upgrade without a terminal passes neither -i nor -t`,
      pair(key, upgrade, { tty: false }),
      ([legacy, candidate]) => assertNoTerminal(candidate, legacy),
    );
    if (!ps1)
      add(
        `equivalence: ${label}: recover-admin without a terminal`,
        pair(key, RECOVER, { tty: false }),
        equivalent,
      );
  }

  const publicKey = 'public/none';
  const channelKey = 'channel/none';
  const publicLabel = variants[0].label;
  const channelLabel = variants.find((v) => v.channel).label;
  // The generated PowerShell helper predates these commands and flags. Check both static
  // helpers against the same argv instead of treating the generated helper as the oracle.
  for (const key of [publicKey, channelKey]) {
    const candidate = (args, set = {}) => ({
      install: key,
      script: 'candidate',
      args,
      set,
      tty: false,
    });
    const shell = {
      HAIVE_INSTALL_ID: 'other',
      COMPOSE_PROJECT_NAME: 'other_project',
      COMPOSE_ENV_FILES: 'other.env',
      COMPOSE_DISABLE_ENV_FILE: '1',
      HAIVE_REPO: 'other/fork',
      HAIVE_API_IMAGE: 'other/api',
      POSTGRES_USER: 'other_user',
      DOCKER_CONFIG: '/other/config',
      HAIVE_REGISTRY_TOKEN: randomBytes(16).toString('hex'),
    };
    for (const [command, assigned] of [
      ['up', true],
      ['down', false],
    ]) {
      const run = candidate([command], {
        HAIVE_INSTALL_ID: assigned ? '"local" # id' : undefined,
        COMPOSE_PROJECT_NAME: assigned ? "'local_project'" : undefined,
        HAIVE_REPO: assigned ? 'local/fork' : undefined,
      });
      add(
        `management: ${lang} ${key}: ${command} isolates the Compose project and install id`,
        [{ ...run, env: { ...shell, STUB_EXIT: assigned ? '0' : '7' } }],
        ([result]) => {
          assert.equal(result.status, assigned ? 0 : 7);
          const [call] = dockerCalls(result);
          assert.equal(call.argv[0], 'compose');
          assert.equal(call.env.HAIVE_INSTALL_ID, assigned ? 'local' : undefined);
          assert.equal(call.env.COMPOSE_PROJECT_NAME, assigned ? 'local_project' : undefined);
          assert.equal(call.env.HAIVE_REPO, assigned ? 'local/fork' : undefined);
          assert.equal(call.env.COMPOSE_ENV_FILES, undefined);
          assert.equal(call.env.COMPOSE_DISABLE_ENV_FILE, undefined);
          if (ps1) assert.ok(result.restored);
        },
      );
    }
    if (key === channelKey) {
      const run = candidate(['pull'], {
        HAIVE_API_IMAGE: 'local/api',
        POSTGRES_USER: '"local_user" # role',
        DOCKER_CONFIG: '/local/config',
        HOST_REPO_ROOT: '/local/repos',
        DOCKER_HOST: 'unix:///from-dotenv',
        haive_lowercase: 'ignored',
        'HAIVE_WITH-DASH': 'ignored',
      });
      add(
        `management: ${lang} ${key}: pull exports channel settings and clears the token`,
        [{ ...run, env: { ...shell, DOCKER_HOST: 'unix:///from-shell' } }],
        ([result]) => {
          assert.equal(result.status, 0);
          const [call] = dockerCalls(result);
          assert.equal(call.env.HAIVE_API_IMAGE, 'local/api');
          assert.equal(call.env.POSTGRES_USER, 'local_user');
          assert.equal(call.env.DOCKER_CONFIG, '/local/config');
          assert.ok(!('HAIVE_REGISTRY_TOKEN' in call.env));
          assert.equal(call.env.HOST_REPO_ROOT, undefined);
          assert.equal(call.env.DOCKER_HOST, 'unix:///from-shell');
          assert.equal(call.env.haive_lowercase, undefined);
          assert.equal(call.env['HAIVE_WITH-DASH'], undefined);
          if (ps1) assert.ok(result.restored);
        },
      );
      add(
        `management: ${lang} ${key}: down leaves a quoted Windows HOST_REPO_ROOT to Compose`,
        [candidate(['down'], { HOST_REPO_ROOT: '"D:\\x"' })],
        ([result]) => {
          assert.equal(result.status, 0);
          const [call] = dockerCalls(result);
          assert.equal(call.argv[0], 'compose');
          assert.equal(call.argv.at(-1), 'down');
          assert.equal(call.env.HOST_REPO_ROOT, undefined);
          if (ps1) assert.ok(result.restored);
        },
      );
    }
    for (const [command, defaults, extra] of [
      ['up', ['-d'], ['--wait', 'api', 'web']],
      ['down', [], ['--timeout', '15']],
      ['logs', ['-f'], ['--tail', '5', 'worker']],
      ['ps', [], ['-f', 'status=running', '--format', 'table {{.Name}}']],
      ...(key === channelKey ? [['pull', [], ['--quiet', 'web']]] : []),
    ]) {
      add(
        `management: ${lang} ${key}: ${command} forwards arguments`,
        [candidate([command, ...extra])],
        ([result]) => {
          assert.equal(result.status, 0);
          assert.deepEqual(argvs(result), [
            [
              'docker',
              'compose',
              '-f',
              'docker-compose.yml',
              '-f',
              'docker-compose.run.yml',
              command,
              ...defaults,
              ...extra,
            ],
          ]);
        },
      );
    }
    for (const args of [upgrade, RECOVER]) {
      add(
        `management: ${lang} ${key}: ${args[0]} uses HAIVE_NETWORK`,
        [candidate(args, { HAIVE_NETWORK: 'custom-network' })],
        ([result]) => {
          assert.equal(result.status, 0);
          const [call] = dockerCalls(result);
          const at = call.argv.indexOf('--network');
          assert.deepEqual(call.argv.slice(at, at + 2), ['--network', 'custom-network']);
          // The upgrade's own one-shot containers must land on the same network.
          if (args === upgrade) assert.ok(call.argv.includes('HAIVE_NETWORK=custom-network'));
        },
      );
      const password = randomBytes(16).toString('hex');
      const encryptionKey = randomBytes(32).toString('hex');
      const run = candidate(args, {
        POSTGRES_USER: '"operator" # role',
        POSTGRES_DB: "'custom_db'",
        POSTGRES_PASSWORD: password,
        CONFIG_ENCRYPTION_KEY: encryptionKey,
        HAIVE_REGISTRY: 'registry.example/own',
        HAIVE_VERSION: 'v9.9.9',
      });
      add(`management: ${lang} ${key}: ${args[0]} uses install settings`, [run], ([result]) => {
        assert.equal(result.status, 0);
        if (ps1) assert.ok(result.restored);
        const [call] = dockerCalls(result);
        assert.ok(call);
        assert.ok(
          call.env.DATABASE_URL === `postgres://operator:${password}@postgres:5432/custom_db`,
        );
        assert.ok(call.env.CONFIG_ENCRYPTION_KEY === encryptionKey);
        assert.ok(!call.argv.some((a) => a.includes(password) || a.includes(encryptionKey)));
        if (args === RECOVER) {
          assert.deepEqual(call.argv, [
            'run',
            '--rm',
            '--log-driver',
            'none',
            '-i',
            '--network',
            'unit-network',
            '-e',
            'HAIVE_INSTALL_ID=unit',
            '-e',
            'DATABASE_URL',
            '-e',
            'REDIS_URL=redis://redis:6379',
            '-e',
            'CONFIG_ENCRYPTION_KEY',
            '--entrypoint',
            'node',
            'registry.example/own/haive-updater:9.9.9',
            'packages/updater/dist/recover-admin-cli.js',
            ...RECOVER.slice(1),
          ]);
        }
      });
    }
  }
  if (ps1) {
    add(
      'management: ps1: logs forwards comma-separated services as separate arguments',
      [{ install: publicKey, script: 'candidate', args: ['logs', ['api', 'web']] }],
      ([result]) => {
        assert.equal(result.status, 0);
        const [call] = dockerCalls(result);
        assert.deepEqual(call.argv.slice(-4), ['logs', '-f', 'api', 'web']);
      },
    );
    for (const name of ['HAIVE_REGISTRY', 'HAIVE_VERSION']) {
      add(
        `management: ps1: recover-admin refuses a missing ${name} before docker`,
        [{ install: publicKey, script: 'candidate', args: RECOVER, set: { [name]: undefined } }],
        ([result]) => {
          assert.equal(result.status, 1);
          assert.ok(result.output.includes(name) && result.output.includes('.env'));
          assert.deepEqual(result.calls, []);
        },
      );
    }
    add(
      'management: ps1: recover-admin returns the docker exit code',
      [{ install: publicKey, script: 'candidate', args: RECOVER, env: { STUB_EXIT: '7' } }],
      ([result]) => assert.equal(result.status, 7),
    );
    for (const port of [undefined, '', '3141']) {
      add(
        `management: ps1: version with HAIVE_API_PORT=${port}`,
        [
          {
            install: publicKey,
            script: 'candidate',
            args: ['version'],
            set: { HAIVE_API_PORT: port },
          },
        ],
        ([result]) => {
          assert.equal(result.status, 0);
          assert.deepEqual(argvs(result), [
            ['Invoke-RestMethod', `http://localhost:${port || '3001'}/version`],
          ]);
        },
      );
    }
  }
  const withRepo = (values, args, extra = {}) => [
    { install: publicKey, script: publicKey, args, append: values },
    { install: publicKey, script: 'candidate', args, env: extra, append: values },
  ];
  const repoCases = [
    ['a fork', ['HAIVE_REPO=acme/fork'], 'acme/fork'],
    ['dots, dashes and underscores', ['HAIVE_REPO=A.b_c-1/.d_e-f.js'], 'A.b_c-1/.d_e-f.js'],
    ['the last assignment', ['HAIVE_REPO=first/one', 'HAIVE_REPO=last/one'], 'last/one'],
    ['an empty value', ['HAIVE_REPO='], UPSTREAM],
    ['an empty last value', ['HAIVE_REPO=first/one', 'HAIVE_REPO='], UPSTREAM],
    ['a quoted value with a comment', ['HAIVE_REPO="acme/fork" # mirror'], 'acme/fork'],
  ];
  for (const [title, lines, slug] of repoCases)
    add(
      `D1: ${publicLabel}: HAIVE_REPO changes only the manifest URL (${title})`,
      withRepo(lines, upgrade),
      ([legacy, candidate]) => same(candidate, atSlug(legacy, slug)),
    );
  add(
    `D1: ${publicLabel}: a HAIVE_REPO on an unterminated last line counts`,
    withRepo(['HAIVE_REPO=acme/fork'], upgrade).map((run) => ({ ...run, unterminated: true })),
    ([legacy, candidate]) => same(candidate, atSlug(legacy, 'acme/fork')),
  );
  // D8: `export KEY=` and an indented assignment read as the plain assignment, as compose and
  // the updater (packages/updater/src/envkeys.ts) read .env. The public helper got that by
  // sourcing .env; the generated channel helper skipped such lines. The ps1 helpers read
  // indented lines already, so for them the exported line is the registry.
  for (const [key, label] of [
    [publicKey, publicLabel],
    [channelKey, channelLabel],
  ]) {
    const pgKey = 'POSTGRES_PASSWORD';
    const pgValue = randomBytes(8).toString('hex');
    const registry = 'registry.example/indented';
    add(
      `D8: ${label}: an exported or indented assignment reads as the plain one`,
      [
        {
          install: key,
          script: key,
          args: upgrade,
          append: [`${pgKey}=${pgValue}`, `HAIVE_REGISTRY=${registry}`],
        },
        {
          install: key,
          script: 'candidate',
          args: upgrade,
          append: ps1
            ? [`${pgKey}=${pgValue}`, `export HAIVE_REGISTRY=${registry}`]
            : [`export ${pgKey}=${pgValue}`, `   HAIVE_REGISTRY=${registry}`],
        },
      ],
      ([legacy, candidate]) => {
        same(candidate, legacy);
        assert.ok(JSON.stringify(candidate.calls).includes(registry), candidate.output);
      },
    );
  }
  for (const [title, lines, slug] of [
    ['absent from .env', [], UPSTREAM],
    ['set in .env', ['HAIVE_REPO=acme/fork'], 'acme/fork'],
  ])
    add(
      `D1: ${publicLabel}: a HAIVE_REPO exported by the shell is ignored (${title})`,
      [
        { install: publicKey, script: publicKey, args: upgrade, env: { HAIVE_REPO: 'shell/repo' } },
        {
          install: publicKey,
          script: 'candidate',
          args: upgrade,
          env: { HAIVE_REPO: 'shell/repo' },
          append: lines,
        },
      ],
      ([legacy, candidate]) => {
        // The environment may carry the shell's value through; only the URL is the script's choice.
        assert.equal(candidate.status, legacy.status, candidate.output);
        const expected = atSlug(legacy, slug);
        assert.deepEqual(
          argvs(candidate),
          argvs({ ...expected, calls: expected.calls.map(withUpdaterNetwork) }),
          candidate.output,
        );
      },
    );
  for (const [title, args] of [
    ['up', ['up']],
    ['version', ['version']],
    ...(ps1 ? [] : [['recover-admin', RECOVER]]),
  ])
    for (const slug of ['acme/fork', 'a/b/c'])
      add(
        `D1: ${publicLabel}: HAIVE_REPO=${slug} does not affect ${title}`,
        withRepo([`HAIVE_REPO=${slug}`], args),
        // Compose read HAIVE_REPO from .env before; the helper now passes that same value so an
        // exported one cannot replace it.
        ([legacy, candidate]) =>
          equivalent([
            {
              ...legacy,
              calls: legacy.calls.map((call) =>
                call.tool === 'docker' && call.argv[0] === 'compose'
                  ? { ...call, env: { ...call.env, HAIVE_REPO: slug } }
                  : call,
              ),
            },
            candidate,
          ]),
      );
  for (const slug of ['acme/fork', 'a/b/c'])
    add(
      `D1: ${channelLabel}: a channel install ignores HAIVE_REPO=${slug}`,
      [
        { install: channelKey, script: channelKey, args: upgrade, append: [`HAIVE_REPO=${slug}`] },
        {
          install: channelKey,
          script: 'candidate',
          args: upgrade,
          append: [`HAIVE_REPO=${slug}`],
        },
      ],
      equivalent,
    );
  for (const slug of BAD_SLUGS)
    add(
      `D2: ${publicLabel}: HAIVE_REPO=${slug} stops upgrade before docker`,
      [
        {
          install: publicKey,
          script: 'candidate',
          args: upgrade,
          append: [`HAIVE_REPO=${slug}`],
        },
      ],
      ([candidate]) => {
        assert.ok(!candidate.missing, candidate.output);
        assert.notEqual(candidate.status, 0, candidate.output);
        assert.deepEqual(candidate.calls, [], candidate.output);
      },
    );

  for (const [title, value] of [
    ['HAIVE_CHANNEL=public', 'public'],
    ['an empty HAIVE_CHANNEL', ''],
    ['no HAIVE_CHANNEL', undefined],
    ['a quoted public HAIVE_CHANNEL with a comment', '"public" # default'],
  ])
    for (const [command, args] of [
      ['upgrade', upgrade],
      ['pull', ['pull']],
      ['up', ['up']],
      ['version', ['version']],
      ...(ps1 ? [] : [['recover-admin', RECOVER]]),
    ])
      add(
        `D3: ${channelLabel} keys with ${title}: ${command} behaves as public`,
        [
          {
            install: channelKey,
            script: publicKey,
            args,
            set: { HAIVE_CHANNEL: value },
          },
          { install: channelKey, script: 'candidate', args, set: { HAIVE_CHANNEL: value } },
        ],
        ([legacy, candidate]) => {
          if (ps1 && command === 'pull') return assertUsage(candidate);
          equivalent([legacy, candidate]);
          if (command === 'upgrade') {
            const [run] = dockerCalls(candidate);
            assert.ok(run.argv.includes(VERSION_URL(UPSTREAM, '10.0.0')), run.argv.join(' '));
            assert.ok(!run.argv.includes('--channel'), run.argv.join(' '));
          }
          if (command === 'pull') assert.deepEqual(candidate.calls, []);
        },
      );

  if (!ps1) {
    const spaced = { HOST_REPO_ROOT: '/home/some user' };
    const check = [...UPGRADE, '--check'];
    add(
      `D4: ${publicLabel}: a value with spaces in .env does not stop upgrade`,
      [
        { install: publicKey, script: publicKey, args: check },
        { install: publicKey, script: publicKey, args: check, set: spaced },
        { install: publicKey, script: 'candidate', args: check, set: spaced },
      ],
      ([unspaced, legacy, candidate]) => {
        assert.equal(legacy.status, 127, legacy.output);
        assert.equal(unspaced.status, 0, unspaced.output);
        same(candidate, unspaced);
      },
    );
    add(
      `equivalence: ${channelLabel}: upgrade with a value with spaces in .env`,
      pair(channelKey, check, { set: spaced }),
      equivalent,
    );

    const id = installs[publicKey];
    const password = `"pa ss # ${randomBytes(8).toString('hex')}"`;
    const handEdited = id && {
      HAIVE_VERSION: '"9.9.9" # pinned',
      HAIVE_REGISTRY: `'registry.example/own' # mirror`,
      HAIVE_INSTALL_ID: '"unit"',
      COMPOSE_PROJECT_NAME: `'unit'`,
      CONFIG_ENCRYPTION_KEY: `'${randomBytes(32).toString('hex')}' # keep`,
      POSTGRES_PASSWORD: password,
      HAIVE_INSTALL_DIR_HOST: `"${id.dir}"`,
      HAIVE_API_PORT: '3456 # moved',
    };
    for (const [title, args] of [
      ['upgrade', UPGRADE],
      ['recover-admin', RECOVER],
      ['version', ['version']],
      ['up', ['up']],
    ])
      add(
        `equivalence: ${publicLabel}: ${title} with a hand-edited .env`,
        pair(publicKey, args, { set: handEdited }),
        equivalent,
      );
    const shell = {
      HAIVE_REGISTRY: 'shell.example/other',
      POSTGRES_PASSWORD: randomBytes(16).toString('hex'),
      HAIVE_CHANNEL: 'customer',
    };
    for (const [title, args] of [
      ['upgrade', UPGRADE],
      ['recover-admin', RECOVER],
      ['version', ['version']],
      ['up', ['up']],
      ['pull', ['pull']],
    ])
      add(
        `equivalence: ${publicLabel}: ${title} with .env values also set in the shell`,
        pair(publicKey, args, { env: shell }),
        equivalent,
      );

    add(
      `equivalence: ${publicLabel}: upgrade with shell values for keys .env does not set`,
      pair(publicKey, UPGRADE, {
        env: { HAIVE_NETWORK: 'shell-net', POSTGRES_USER: 'shelluser', POSTGRES_DB: 'shelldb' },
      }),
      equivalent,
    );
    for (const key of ['POSTGRES_PASSWORD', 'CONFIG_ENCRYPTION_KEY'])
      for (const [title, args] of [
        ['upgrade', UPGRADE],
        ['recover-admin', RECOVER],
      ])
        add(
          `equivalence: ${publicLabel}: ${title} without ${key} in .env`,
          pair(publicKey, args, { set: { [key]: undefined } }),
          equivalent,
        );
    add(
      `equivalence: ${publicLabel}: upgrade with no newline after the last .env line`,
      pair(publicKey, UPGRADE, {
        set: { HAIVE_REGISTRY: undefined },
        append: ['HAIVE_REGISTRY=registry.example/last'],
        unterminated: true,
      }),
      equivalent,
    );

    const overlays = (present) => ({
      'docker-compose.gpu.yml': present.includes('gpu'),
      'docker-compose.vulkan.yml': present.includes('vulkan'),
    });
    for (const channel of [false, true]) {
      const kind = channel ? 'channel' : 'public';
      for (const [title, from, present, expected] of [
        ['a gpu file added', 'none', ['gpu'], 'gpu'],
        ['a vulkan file added', 'none', ['vulkan'], 'vulkan'],
        ['both files', 'none', ['gpu', 'vulkan'], 'gpu'],
        ['the gpu file removed', 'gpu', [], 'none'],
      ])
        add(
          `overlay: sh ${kind}: the file present decides (${title})`,
          [
            {
              install: `${kind}/${from}`,
              script: `${kind}/${expected}`,
              args: ['up'],
              files: overlays(present),
            },
            {
              install: `${kind}/${from}`,
              script: 'candidate',
              args: ['up'],
              files: overlays(present),
            },
          ],
          equivalent,
        );
    }
  }
  return list;
}

// What a run writes into the install before the script starts.
function prepare(lang, installs, run) {
  const install = installs[run.install];
  const name = lang === 'sh' ? 'haive' : 'haive.ps1';
  const candidate = candidatePath(name);
  if (run.script === 'candidate' && !existsSync(candidate)) return { missing: candidate };
  let envText = withEnv(install.envText, run.set ?? {});
  for (const line of run.append ?? []) envText += `${line}\n`;
  if (run.unterminated) envText = envText.replace(/\n$/, '');
  const files = { '.env': envText };
  files[name] =
    run.script === 'candidate' ? readFileSync(candidate, 'utf8') : installs[run.script].haive;
  for (const [file, present] of Object.entries(run.files ?? {}))
    files[file] = present ? 'services: {}\n' : null;
  // Every run starts from the install as generated.
  for (const overlay of ['gpu', 'vulkan']) {
    const file = `docker-compose.${overlay}.yml`;
    if (!(file in files))
      files[file] = run.install.endsWith(`/${overlay}`) ? 'services: {}\n' : null;
  }
  return { dir: install.dir, name, files };
}

const missing = (path) => ({
  missing: path,
  status: null,
  calls: [],
  output: `the candidate script does not exist: ${path}`,
});

let shRuns = 0;
function runSh(installs, run) {
  const ready = prepare('sh', installs, run);
  if (ready.missing) return missing(ready.missing);
  for (const [file, content] of Object.entries(ready.files)) {
    const path = join(ready.dir, file);
    rmSync(path, { force: true });
    if (content !== null) writeFileSync(path, content, { mode: 0o700 });
  }
  const log = join(root, `sh-${++shRuns}.rec`);
  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    HOME: root,
    SHELL: '/bin/sh',
    DOCKER_HOST: 'unix:///nonexistent',
    STUB_REC: log,
    ...run.env,
  };
  const command = ['sh', join(ready.dir, ready.name), ...run.args];
  const options = { cwd: root, env, encoding: 'utf8', timeout: 30_000 };
  const out =
    run.tty === false
      ? spawnSync(command[0], command.slice(1), { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawnSync('script', ['-qec', command.map(shellQuote).join(' '), '/dev/null'], {
          ...options,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
  return { status: out.status, calls: records(log), output: `${out.stdout}${out.stderr}` };
}

// One PowerShell process runs a whole list of cases: a container per case is too slow.
const PS1_DRIVER = `param([string]$CasesFile)
$cases = Get-Content -Raw -LiteralPath $CasesFile | ConvertFrom-Json
function Invoke-RestMethod { param($Uri)
  [IO.File]::AppendAllText($env:STUB_REC, "@rest\`0$Uri\`0")
  if ($env:STUB_REST_FAILS) { throw 'request failed' }
  [pscustomobject]@{ version = '9.9.9' } }
function Snapshot { $h = @{}; Get-ChildItem Env: | ForEach-Object { $h[$_.Name] = $_.Value }; $h }
$clean = Snapshot
foreach ($case in $cases) {
  foreach ($f in $case.files.PSObject.Properties) {
    $path = Join-Path $case.dir $f.Name
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
    if ($null -ne $f.Value) { [IO.File]::WriteAllText($path, $f.Value) }
  }
  foreach ($e in $case.env.PSObject.Properties) { Set-Item -LiteralPath "Env:$($e.Name)" -Value $e.Value }
  $before = Snapshot
  Set-Location /
  $global:LASTEXITCODE = 0
  $code = $null
  $output = try { Invoke-Expression $case.command *>&1 | Out-String }
            catch { $code = 1; $_ | Out-String }
  if ($null -eq $code) { $code = $global:LASTEXITCODE }
  $after = Snapshot
  $restored = $before.Count -eq $after.Count
  foreach ($name in $before.Keys) {
    if ($before[$name] -cne $after[$name]) { $restored = $false }
  }
  [IO.File]::WriteAllText($case.result, (ConvertTo-Json @{ status = $code; output = "$output"; restored = $restored }))
  foreach ($name in @((Snapshot).Keys)) { if (-not $clean.ContainsKey($name)) { Remove-Item -LiteralPath "Env:$name" } }
  foreach ($name in $clean.Keys) { Set-Item -LiteralPath "Env:$name" -Value $clean[$name] }
}
`;

function runPs1Batch(installs, runs, tty) {
  const quote = (a) => `'${a.replaceAll("'", "''")}'`;
  const batch = `ps1-${tty ? 'tty' : 'notty'}`;
  const driver = join(root, `${batch}-driver.ps1`);
  writeFileSync(driver, PS1_DRIVER);
  const jobs = [];
  const results = runs.map((run, i) => {
    const ready = prepare('ps1', installs, run);
    if (ready.missing) return () => missing(ready.missing);
    const record = join(root, `${batch}-${i}.rec`);
    const result = join(root, `${batch}-${i}.json`);
    const script = join(ready.dir, ready.name).replaceAll("'", "''");
    const args = run.args.map((a) => {
      // An unquoted comma makes PowerShell pass an array to the script.
      if (Array.isArray(a)) return a.map(quote).join(',');
      return /^-[A-Za-z]/.test(a) ? a : quote(a);
    });
    jobs.push({
      dir: ready.dir,
      files: ready.files,
      command: [`& '${script}'`, ...args].join(' '),
      env: {
        STUB_REC: record,
        DOCKER_HOST: 'unix:///nonexistent',
        ...(run.restFails ? { STUB_REST_FAILS: '1' } : {}),
        ...run.env,
      },
      result,
    });
    return () => {
      assert.ok(existsSync(result), `PowerShell did not reach this case\n${batchOutput}`);
      return { ...JSON.parse(readFileSync(result, 'utf8')), calls: records(record) };
    };
  });
  const casesFile = join(root, `${batch}.json`);
  writeFileSync(casesFile, JSON.stringify(jobs));
  const out = runPwsh({ root, bin, file: driver, args: [casesFile], tty });
  const batchOutput = `${out.stdout}${out.stderr}${out.error ?? ''}`;
  return results;
}

const skipPwsh =
  process.env.HAIVE_INSTALLER_SKIP_PWSH === '1' || (!process.env.CI && !HAS_PWSH)
    ? 'pwsh unavailable or skipped'
    : false;

for (const lang of ['sh', 'ps1']) {
  const skip = lang === 'ps1' ? skipPwsh : !HAS_PTY && 'util-linux script is not available';
  describe(`static haive (${lang})`, { skip }, () => {
    const installs = {};
    const results = new Map();
    const list = [];

    // Case names and runs do not depend on the installs, except the values of a hand-edited .env.
    before(() => {
      for (const channel of [false, true])
        for (const overlay of lang === 'ps1' ? ['none'] : OVERLAYS)
          installs[`${channel ? 'channel' : 'public'}/${overlay}`] = (
            lang === 'ps1' ? installPs1 : installSh
          )(root, { channel, overlay });
      list.push(...cases(lang, installs));
      if (lang !== 'ps1') return;
      for (const tty of [true, false]) {
        const runs = list.flatMap((c) => c.runs).filter((r) => (r.tty !== false) === tty);
        runPs1Batch(installs, runs, tty).forEach((result, i) => results.set(runs[i], result));
      }
    });

    for (const [index, { name }] of cases(lang, {}).entries())
      it(name, () => {
        const c = list[index];
        assert.equal(c.name, name);
        c.check(c.runs.map((run) => (lang === 'ps1' ? results.get(run)() : runSh(installs, run))));
      });

    // The batch reads $LASTEXITCODE; `pwsh -File`, as a scheduled task or a wrapper runs the
    // script, exits 0 after a failed native command unless the script calls exit itself.
    if (lang === 'ps1')
      it('ps1: a failed up or upgrade exits non-zero from pwsh -File', () => {
        let n = 0;
        for (const script of ['public/none', 'candidate'])
          for (const args of [['up'], UPGRADE_PS1]) {
            const ready = prepare('ps1', installs, { install: 'public/none', script, args });
            for (const [file, text] of Object.entries(ready.files)) {
              const path = join(ready.dir, file);
              if (text === null) rmSync(path, { force: true });
              else writeFileSync(path, text);
            }
            const out = runPwsh({
              root,
              bin,
              file: join(ready.dir, ready.name),
              args,
              cwd: ready.dir,
              env: {
                STUB_EXIT: '7',
                STUB_REC: join(root, `exit-file-${++n}.rec`),
                DOCKER_HOST: 'unix:///nonexistent',
              },
            });
            assert.equal(out.status, 7, `${script} ${args[0]}\n${out.stdout}${out.stderr}`);
          }
      });

    it(`files: ${lang}: LF only${lang === 'ps1' ? ' and pure ASCII' : ''}`, () => {
      for (const name of lang === 'ps1'
        ? ['haive.ps1', 'uninstall.ps1']
        : ['haive', 'uninstall.sh']) {
        const text = readFileSync(candidatePath(name), 'latin1');
        assert.ok(!text.includes('\r'), `${name} has a CR`);
        if (lang === 'ps1') assert.doesNotMatch(text, /[^\x00-\x7F]/, name);
      }
    });
  });
}
