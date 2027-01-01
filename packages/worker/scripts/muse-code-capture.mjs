import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import {
  downloadReferences,
  helpPins,
  pins,
  requireCurl,
  requireDownload,
  verifyHash,
  verifyHelp,
} from './muse-code-verify.mjs';

const home = '/tmp/muse-empty-home';
const out = '/tmp/contract';
const env = { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' };
const muse = `${home}/.local/bin/muse`;
if (platform() !== 'linux' || arch() !== 'x64') throw new Error('contract is pinned for Linux x64');
mkdirSync(out, { recursive: true });
mkdirSync(home, { recursive: true });
const save = (name, value) =>
  writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2) + '\n');
function run(command, args, timeout = 30000) {
  const r = spawnSync(command, args, {
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    command: [command, ...args],
    status: r.status,
    signal: r.signal,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error?.message ?? null,
  };
}
// The launcher's updater creates and removes lock files while the walk runs; a vanished entry is skipped.
function gone(read) {
  try {
    return read();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function inventory(dir = home) {
  return (gone(() => readdirSync(dir)) ?? []).sort().flatMap((name) => {
    const path = `${dir}/${name}`;
    const st = gone(() => statSync(path));
    if (st === null) return [];
    return st.isDirectory()
      ? inventory(path)
      : [{ path: path.slice(home.length + 1), size: st.size, mtime: st.mtime.toISOString() }];
  });
}
if (process.argv[2] === 'install') {
  save('home-empty.json', inventory());
  requireCurl(run('curl', ['--version']).status === 0);
  const url = 'https://dev.meta.ai/install.sh';
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  requireDownload(response.status);
  const installer = Buffer.from(await response.arrayBuffer());
  verifyHash(installer, pins.installer);
  writeFileSync('/tmp/install.sh', installer);
  const installed = run('bash', ['/tmp/install.sh'], 180000);
  save('install.json', installed);
  if (installed.status !== 0) throw new Error('installer failed');
  const launcher = readFileSync(muse);
  const payloadName = readdirSync(`${home}/.local/bin`).find((name) =>
    name.startsWith('muse-bin-'),
  );
  if (!payloadName) throw new Error('no native payload');
  const hashes = {
    installer: verifyHash(installer, pins.installer),
    launcher: verifyHash(launcher, pins.launcher),
    payload: verifyHash(readFileSync(`${home}/.local/bin/${payloadName}`), pins.payload),
  };
  save('home-before-help.json', inventory());
  const commands = {
    help: ['--help'],
    exec: ['exec', '--help'],
    login: ['login', '--help'],
    usage: ['usage', '--help'],
    mcp: ['mcp', '--help'],
    'mcp-add': ['mcp', 'add', '--help'],
    'mcp-list': ['mcp', 'list', '--help'],
    version: ['--version'],
    'version-json': ['--version', '--json'],
    schema: ['schema', '--help'],
    'skills-list': ['skills', 'list', '--help'],
    'skills-disable': ['skills', 'disable', '--help'],
    'set-help': ['auth', 'set', '--api-key-stdin', '--help'],
  };
  for (const [name, args] of Object.entries(commands)) {
    const result = run(muse, args);
    save(`${name}.json`, result);
    if (result.status !== 0) throw new Error(`help failed: ${name}`);
    verifyHelp(result.stdout, [], helpPins[name]);
  }
  verifyHelp(JSON.parse(readFileSync(`${out}/exec.json`)).stdout, [
    '--provider',
    '--contributor-mode',
    '--reasoning-effort',
  ]);
  verifyHelp(JSON.parse(readFileSync(`${out}/help.json`)).stdout, ['--echo-delay-ms']);
  save('home-after-help.json', inventory());
  const releaseInfo = JSON.parse(
    readFileSync(`${home}/.local/bin/.muse-release-info.json`, 'utf8'),
  );
  const manifestResponse = await fetch(releaseInfo.manifest_url, {
    signal: AbortSignal.timeout(30000),
  });
  requireDownload(manifestResponse.status);
  const releaseManifest = await manifestResponse.json();
  save('download-manifest.json', {
    url: releaseInfo.manifest_url,
    finalUrl: manifestResponse.url,
    body: releaseManifest,
  });
  save('source.json', {
    synthetic: false,
    capturedAt: new Date().toISOString(),
    platform: platform(),
    architecture: arch(),
    installerUrl: url,
    installerFinalUrl: response.url,
    payloadName,
    hashes,
    downloadReferences: downloadReferences(installer.toString() + launcher.toString()),
    releaseInfo,
    downloadHosts: [
      ...new Set(
        [url, 'https://api.meta.ai/muse-launcher.sh', releaseManifest.artifacts.x86_linux.url].map(
          (value) => new URL(value).hostname,
        ),
      ),
    ],
    selectedArtifact: releaseManifest.artifacts.x86_linux,
    production:
      'probe-muse-code.sh; JSON records contain exact argv, stdout, stderr, status; inventories from stat; hashes from raw bytes; no credentials; help online, offline checks after bridge disconnect',
  });
} else if (process.argv[2] === 'offline') {
  const routes = readFileSync('/proc/net/route', 'utf8');
  if (routes.trim().split('\n').length !== 1) throw new Error('offline phase still has routes');
  save('offline-network.json', {
    routes,
    isolation: 'Docker bridge disconnected before this process',
  });
  const commands = {
    schema: ['schema'],
    'schema-export': ['schema', 'generate-json-schema', '--out', '/tmp/muse-schema'],
    'skills-list': ['skills', 'list'],
    'skills-disable': ['skills', 'disable', 't1055-u1-nonexistent', '--scope', 'user'],
    'skills-disable-builtin': null,
    'skills-list-after-disable': ['skills', 'list'],
    'echo-plain': ['exec', '--provider', 'echo', 'T1055 local echo only'],
    'echo-contributor-off': [
      'exec',
      '--provider',
      'echo',
      '--contributor-mode',
      'off',
      'T1055 local echo only',
    ],
    echo: [
      '--echo-delay-ms',
      '1',
      'exec',
      '--provider',
      'echo',
      '--contributor-mode',
      'off',
      'T1055 local echo only',
    ],
    'echo-exec-delay': [
      'exec',
      '--provider',
      'echo',
      '--echo-delay-ms',
      '1',
      'T1055 local echo only',
    ],
    'invalid-contributor': [
      'exec',
      '--provider',
      'echo',
      '--contributor-mode',
      'bogus',
      'T1055 local echo only',
    ],
    'invalid-effort': [
      'exec',
      '--provider',
      'echo',
      '--reasoning-effort',
      'bogus',
      'T1055 local echo only',
    ],
  };
  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    commands[`effort-${effort}`] = [
      'exec',
      '--provider',
      'echo',
      '--reasoning-effort',
      effort,
      '--contributor-mode',
      'off',
      'T1055 local echo only',
    ];
  }
  const results = {};
  for (const name of Object.keys(commands)) {
    if (name === 'skills-disable-builtin') {
      const listing = results['skills-list'];
      if (listing.status !== 0) throw new Error('initial skills list failed');
      const skill = listing.stdout
        .split('\n')
        .map((line) => line.split('\t'))
        .find(([, scope, activation]) => scope === 'built-in' && activation === 'on');
      if (!skill) throw new Error('no enabled built-in skill to disable');
      commands[name] = ['skills', 'disable', skill[0], '--scope', 'built-in'];
    }
    results[name] = run(muse, commands[name]);
  }
  save('offline.json', results);
  const selectedSkill = commands['skills-disable-builtin'][2];
  if (
    results['skills-disable-builtin'].status !== 0 ||
    results['skills-list-after-disable'].status !== 0 ||
    !results['skills-list-after-disable'].stdout
      .split('\n')
      .some((line) => line.split('\t').slice(0, 3).join('\t') === `${selectedSkill}\tbuilt-in\toff`)
  ) {
    throw new Error('selected skill did not become disabled');
  }
  function exportedFiles(dir) {
    return readdirSync(dir)
      .sort()
      .flatMap((name) => {
        const path = `${dir}/${name}`;
        return statSync(path).isDirectory()
          ? exportedFiles(path)
          : [
              {
                path: path.slice('/tmp/muse-schema/'.length),
                sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
              },
            ];
      });
  }
  save('schema-export-files.json', exportedFiles('/tmp/muse-schema'));
  save('home-after-offline.json', inventory());
  const source = JSON.parse(readFileSync(`${out}/source.json`, 'utf8'));
  source.payloadHashAfterOffline = verifyHash(
    readFileSync(`${home}/.local/bin/${source.payloadName}`),
    pins.payload,
  );
  source.version = JSON.parse(readFileSync(`${out}/version.json`, 'utf8')).stdout.trim();
  source.files = Object.fromEntries(
    readdirSync(out)
      .filter((name) => name !== 'source.json')
      .sort()
      .map((name) => [
        name,
        {
          sha256: createHash('sha256')
            .update(readFileSync(`${out}/${name}`))
            .digest('hex'),
          synthetic: false,
          producedBy: name.startsWith('home-')
            ? 'recursive HOME file stat inventory'
            : name === 'offline-network.json'
              ? '/proc/net/route after Docker disconnect'
              : name === 'download-manifest.json'
                ? 'HTTP release manifest response; url, finalUrl and parsed body'
                : name === 'schema-export-files.json'
                  ? 'recursive schema export file paths and raw-byte SHA256'
                  : 'captured subprocess record; see command field(s)',
        },
      ]),
  );
  save('source.json', source);
} else {
  throw new Error('install or offline required');
}
