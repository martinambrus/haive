import { detectedRuntimeDefault } from './helpers/runtime-default.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeBaseImage,
  normalizeWebserverType,
  scanRepoForDeps,
  stableStringify,
} from '../src/step-engine/steps/env-replicate/01-declare-deps.js';
import {
  dockerfileEnablesMissingCorepack,
  dockerfileTargetsUnbuildablePhp,
  renderDockerfile,
} from '../src/step-engine/steps/env-replicate/02-generate-dockerfile.js';
import {
  DISPOSABLE_TASK_STATUSES,
  pinsEnvTemplate,
} from '../src/step-engine/steps/env-replicate/_shared.js';

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'haive-env-replicate-'));
});

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

describe('scanRepoForDeps', () => {
  it('reports no runtimes for an empty repo', async () => {
    const result = await scanRepoForDeps(tmpRoot);
    expect(result.runtimes).toEqual([]);
    expect(result.containerTool).toBe('none');
    expect(result.database.kind).toBe('none');
    expect(result.suggestedLsp).toEqual([]);
  });

  it('defaults webserver to nginx-fpm when no .htaccess is present', async () => {
    const result = await scanRepoForDeps(tmpRoot);
    expect(result.webserver).toBe('nginx-fpm');
  });

  it('detects apache-fpm from a .htaccess at the repo root', async () => {
    await writeFile(path.join(tmpRoot, '.htaccess'), 'RewriteEngine On\n');
    const result = await scanRepoForDeps(tmpRoot);
    expect(result.webserver).toBe('apache-fpm');
  });

  it('detects apache-fpm from a .htaccess in a web/ docroot', async () => {
    await mkdir(path.join(tmpRoot, 'web'), { recursive: true });
    await writeFile(path.join(tmpRoot, 'web', '.htaccess'), 'RewriteEngine On\n');
    const result = await scanRepoForDeps(tmpRoot);
    expect(result.webserver).toBe('apache-fpm');
  });

  it('leaves webserver at the nginx-fpm default for a markerless repo', async () => {
    // The value the onboarding/.ddev overrides in detect() are layered on top of.
    await writeFile(path.join(tmpRoot, 'index.php'), '<?php\n');
    const result = await scanRepoForDeps(tmpRoot);
    expect(result.webserver).toBe('nginx-fpm');
  });

  it('detects node runtime from package.json engines', async () => {
    await writeFile(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'test', engines: { node: '^20.11.0' } }),
    );
    const result = await scanRepoForDeps(tmpRoot);
    const node = result.runtimes.find((r) => r.language === 'node');
    expect(node?.version).toBe('20.11.0');
    expect(result.suggestedLsp).toContain('vtsls');
  });

  it('detects php runtime from composer.json require', async () => {
    await writeFile(
      path.join(tmpRoot, 'composer.json'),
      JSON.stringify({ name: 'test/app', require: { php: '>=8.2' } }),
    );
    const result = await scanRepoForDeps(tmpRoot);
    const php = result.runtimes.find((r) => r.language === 'php');
    expect(php?.version).toBe('8.2');
    expect(result.suggestedLsp).toContain('intelephense-extended');
  });

  it('detects ddev container tool and postgres database from .ddev/config.yaml', async () => {
    await mkdir(path.join(tmpRoot, '.ddev'), { recursive: true });
    await writeFile(
      path.join(tmpRoot, '.ddev', 'config.yaml'),
      [
        'name: drupal-test',
        'type: drupal',
        'php_version: "8.3"',
        'database:',
        '  type: postgres',
        '  version: "16"',
      ].join('\n'),
    );
    const result = await scanRepoForDeps(tmpRoot);
    expect(result.containerTool).toBe('ddev');
    expect(result.ddevProjectName).toBe('drupal-test');
    expect(result.database.kind).toBe('postgres');
    expect(result.database.version).toBe('16');
    const php = result.runtimes.find((r) => r.language === 'php');
    expect(php?.version).toBe('8.3');
  });

  describe('.ddev/config.yaml read as YAML', () => {
    const scanWith = async (lines: string[]) => {
      await mkdir(path.join(tmpRoot, '.ddev'), { recursive: true });
      await writeFile(path.join(tmpRoot, '.ddev', 'config.yaml'), lines.join('\n'));
      return scanRepoForDeps(tmpRoot);
    };

    it('reads quoted type and version without the quotes', async () => {
      const r = await scanWith([
        'name: a',
        'database:',
        "  type: 'postgres'",
        "  version: '10.11'",
      ]);
      expect(r.database).toEqual({ kind: 'postgres', version: '10.11' });
    });

    it('reads a comment after `database:`', async () => {
      const r = await scanWith([
        'name: a',
        'database: # engine',
        '  type: mysql',
        '  version: 8.0',
      ]);
      expect(r.database).toEqual({ kind: 'mysql', version: '8.0' });
    });

    it('reads the flow-mapping form', async () => {
      const r = await scanWith(['name: a', 'database: {type: mysql, version: "8.0"}']);
      expect(r.database).toEqual({ kind: 'mysql', version: '8.0' });
    });

    it('reads a top-level php_version followed by a comment', async () => {
      const r = await scanWith(['name: a', 'php_version: "8.3" # lts']);
      expect(r.runtimes.find((x) => x.language === 'php')?.version).toBe('8.3');
    });

    // MEASURED: the `\s` regex this reader replaced took 58ms at 500 such lines and 3.3s at
    // 2000 (cubic), so 2000 lines under a 1s bound fails it while leaving room for a loaded runner.
    it('reads 2000 blank-ish lines under `database:` of an invalid document in linear time', async () => {
      const started = performance.now();
      const r = await scanWith([
        'name: a',
        'name: b',
        'database:',
        ...Array<string>(2000).fill('  '),
        '',
      ]);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(r.database.kind).toBe('none');
    });

    it('reads 2000 blank-ish lines under `database:` in linear time', async () => {
      const started = performance.now();
      const r = await scanWith(['name: a', 'database:', ...Array<string>(2000).fill('  '), '']);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(r.database.kind).toBe('none');
    });
  });

  it('falls back to docker-compose detection when ddev is absent', async () => {
    await writeFile(
      path.join(tmpRoot, 'docker-compose.yml'),
      ['services:', '  db:', '    image: postgres:15'].join('\n'),
    );
    const result = await scanRepoForDeps(tmpRoot);
    expect(result.containerTool).toBe('docker-compose');
    expect(result.database.kind).toBe('postgres');
    expect(result.database.version).toBe('15');
  });

  it('detects go runtime from go.mod', async () => {
    await writeFile(path.join(tmpRoot, 'go.mod'), 'module example.com/test\n\ngo 1.22\n');
    const result = await scanRepoForDeps(tmpRoot);
    const go = result.runtimes.find((r) => r.language === 'go');
    expect(go?.version).toBe('1.22');
    expect(result.suggestedLsp).toContain('gopls');
    expect(go?.packageManager).toBe('gomod');
  });

  it('detects rust runtime and cargo package manager from Cargo.toml', async () => {
    await writeFile(
      path.join(tmpRoot, 'Cargo.toml'),
      '[package]\nname = "test"\nrust-version = "1.78"\n',
    );
    const result = await scanRepoForDeps(tmpRoot);
    const rust = result.runtimes.find((r) => r.language === 'rust');
    expect(rust?.version).toBe('1.78');
    expect(rust?.packageManager).toBe('cargo');
    expect(result.suggestedLsp).toContain('rust-analyzer');
  });

  it('detects ruby runtime and bundler package manager from Gemfile', async () => {
    await writeFile(path.join(tmpRoot, 'Gemfile'), "source 'https://rubygems.org'\nruby '3.3.0'\n");
    const result = await scanRepoForDeps(tmpRoot);
    const ruby = result.runtimes.find((r) => r.language === 'ruby');
    expect(ruby?.version).toBe('3.3.0');
    expect(ruby?.packageManager).toBe('bundler');
    expect(result.suggestedLsp).toContain('solargraph');
  });

  it('detects pnpm when pnpm-lock.yaml is present', async () => {
    await writeFile(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'test' }));
    await writeFile(path.join(tmpRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const result = await scanRepoForDeps(tmpRoot);
    const node = result.runtimes.find((r) => r.language === 'node');
    expect(node?.packageManager).toBe('pnpm');
  });

  it('detects yarn when yarn.lock is present', async () => {
    await writeFile(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'test' }));
    await writeFile(path.join(tmpRoot, 'yarn.lock'), '# yarn lockfile v1\n');
    const result = await scanRepoForDeps(tmpRoot);
    const node = result.runtimes.find((r) => r.language === 'node');
    expect(node?.packageManager).toBe('yarn');
  });

  it('detects bun when bun.lockb is present and wins over pnpm-lock.yaml', async () => {
    await writeFile(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'test' }));
    await writeFile(path.join(tmpRoot, 'bun.lockb'), '');
    await writeFile(path.join(tmpRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const result = await scanRepoForDeps(tmpRoot);
    const node = result.runtimes.find((r) => r.language === 'node');
    expect(node?.packageManager).toBe('bun');
  });

  it('detects bun from its text lockfile bun.lock, the default since Bun 1.2', async () => {
    await writeFile(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'test' }));
    await writeFile(path.join(tmpRoot, 'bun.lock'), '{}\n');
    const result = await scanRepoForDeps(tmpRoot);
    const node = result.runtimes.find((r) => r.language === 'node');
    expect(node?.packageManager).toBe('bun');
  });

  it('defaults the node package manager to npm when no lockfile is present', async () => {
    await writeFile(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'test' }));
    const result = await scanRepoForDeps(tmpRoot);
    const node = result.runtimes.find((r) => r.language === 'node');
    expect(node?.packageManager).toBe('npm');
  });

  it('detects uv when uv.lock is present and wins over poetry', async () => {
    await writeFile(
      path.join(tmpRoot, 'pyproject.toml'),
      '[project]\nname = "test"\nversion = "0.1.0"\n',
    );
    await writeFile(path.join(tmpRoot, 'uv.lock'), 'version = 1\n');
    await writeFile(path.join(tmpRoot, 'poetry.lock'), '# poetry lockfile\n');
    const result = await scanRepoForDeps(tmpRoot);
    const python = result.runtimes.find((r) => r.language === 'python');
    expect(python?.packageManager).toBe('uv');
  });

  it('detects poetry when poetry.lock is present', async () => {
    await writeFile(
      path.join(tmpRoot, 'pyproject.toml'),
      '[tool.poetry]\nname = "test"\nversion = "0.1.0"\n',
    );
    await writeFile(path.join(tmpRoot, 'poetry.lock'), '# poetry lockfile\n');
    const result = await scanRepoForDeps(tmpRoot);
    const python = result.runtimes.find((r) => r.language === 'python');
    expect(python?.packageManager).toBe('poetry');
  });

  it('detects pdm when pdm.lock is present', async () => {
    await writeFile(
      path.join(tmpRoot, 'pyproject.toml'),
      '[project]\nname = "test"\nversion = "0.1.0"\n',
    );
    await writeFile(path.join(tmpRoot, 'pdm.lock'), '# pdm lockfile\n');
    const result = await scanRepoForDeps(tmpRoot);
    const python = result.runtimes.find((r) => r.language === 'python');
    expect(python?.packageManager).toBe('pdm');
  });

  it('detects pipenv when Pipfile.lock is present', async () => {
    await writeFile(path.join(tmpRoot, 'requirements.txt'), 'requests==2.31.0\n');
    await writeFile(path.join(tmpRoot, 'Pipfile.lock'), '{}');
    const result = await scanRepoForDeps(tmpRoot);
    const python = result.runtimes.find((r) => r.language === 'python');
    expect(python?.packageManager).toBe('pipenv');
  });

  it('defaults the python package manager to pip when only requirements.txt is present', async () => {
    await writeFile(path.join(tmpRoot, 'requirements.txt'), 'requests==2.31.0\n');
    const result = await scanRepoForDeps(tmpRoot);
    const python = result.runtimes.find((r) => r.language === 'python');
    expect(python?.packageManager).toBe('pip');
  });

  it('detects composer as the php package manager from composer.json', async () => {
    await writeFile(
      path.join(tmpRoot, 'composer.json'),
      JSON.stringify({ name: 'test/app', require: { php: '>=8.2' } }),
    );
    const result = await scanRepoForDeps(tmpRoot);
    const php = result.runtimes.find((r) => r.language === 'php');
    expect(php?.packageManager).toBe('composer');
  });
});

describe('renderDockerfile', () => {
  it('emits a FROM line with the base image and the base package install', () => {
    const out = renderDockerfile('ubuntu:24.04', {});
    expect(out.startsWith('FROM ubuntu:24.04\n')).toBe(true);
    expect(out).toContain('ENV DEBIAN_FRONTEND=noninteractive');
    expect(out).toContain('ca-certificates');
    expect(out).toContain('ripgrep');
    expect(out).toContain('WORKDIR /workspace');
  });

  it('writes a force-confold apt drop-in before the first apt-get so conffile prompts never block the build', () => {
    const out = renderDockerfile('ddev/ddev-webserver:v1.25.2', {
      runtimes: ['php'],
      versions: { php: '5.6' },
    });
    expect(out).toContain('/etc/apt/apt.conf.d/99haive-noninteractive');
    expect(out).toContain('--force-confold');
    expect(out).toContain('--force-confdef');
    // Must take effect before any apt-get runs (and before the sury keyring step).
    const dropInIdx = out.indexOf('99haive-noninteractive');
    expect(dropInIdx).toBeGreaterThan(-1);
    expect(dropInIdx).toBeLessThan(out.indexOf('apt-get update'));
    expect(dropInIdx).toBeLessThan(out.indexOf('debsuryorg-archive-keyring.deb'));
  });

  it('adds a Node.js install block when node runtime is declared', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['node'],
      versions: { node: '22.4.0' },
    });
    expect(out).toContain('# Node.js 22');
    expect(out).toContain('https://deb.nodesource.com/setup_22.x');
    expect(out).toContain('corepack enable');
    expect(out).toContain('build-essential');
    expect(out).toContain('python3');
    expect(out).toContain('pkg-config');
  });

  it('installs corepack where Node no longer ships it (25 and later)', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['node'],
      versions: { node: '26.0.0' },
    });
    const install = out.indexOf('command -v corepack >/dev/null || npm install -g corepack');
    expect(install).toBeGreaterThan(out.indexOf('nodejs build-essential'));
    expect(install).toBeLessThan(out.indexOf('&& corepack enable'));
  });

  it('only downloads pnpm packages, since an install also needs workspace files not copied', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['node'],
      versions: { node: '26.0.0' },
      preinstallDeps: true,
      packageManagers: { node: 'pnpm' },
    });
    expect(out).toContain('COPY package.json pnpm-lock.yaml ./\nRUN pnpm fetch --prod\n');
    expect(out).not.toContain('pnpm install');
  });

  it('installs npm dependencies with or without a lockfile', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['node'],
      versions: { node: '24.0.0' },
      preinstallDeps: true,
      packageManagers: { node: 'npm' },
    });
    expect(out).toContain(
      'COPY package.json package-lock.json* ./\n' +
        'RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi\n',
    );
  });

  it.each([
    ['php', 'composer', 'COPY composer.json composer.lock* ./'],
    ['ruby', 'bundler', 'COPY Gemfile Gemfile.lock* ./'],
    ['go', 'gomod', 'COPY go.mod go.sum* ./'],
    ['rust', 'cargo', 'COPY Cargo.toml Cargo.lock* ./'],
    ['python', 'pip', 'COPY requirements.txt* pyproject.toml* ./'],
  ] as const)(
    'does not require a %s file its manager can do without (%s)',
    (language, manager, copy) => {
      const out = renderDockerfile('ubuntu:24.04', {
        preinstallDeps: true,
        packageManagers: { [language]: manager },
      });
      expect(out).toContain(`${copy}\n`);
    },
  );

  it('installs pip requirements only when the repository has them', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      preinstallDeps: true,
      packageManagers: { python: 'pip' },
    });
    expect(out).toContain(
      'RUN if [ -f requirements.txt ]; then pip install --break-system-packages --no-cache-dir -r requirements.txt; fi\n',
    );
  });

  it('bakes no npm dependencies for a DDEV project', () => {
    const out = renderDockerfile('ddev/ddev-webserver:v1.25.2', {
      containerTool: 'ddev',
      preinstallDeps: true,
      packageManagers: { node: 'npm' },
    });
    expect(out).not.toContain('# Project dependencies');
  });

  it('copies whichever Bun lockfile the repository has, text or binary', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['node'],
      versions: { node: '26.0.0' },
      preinstallDeps: true,
      packageManagers: { node: 'bun' },
    });
    expect(out).toContain('COPY package.json bun.lock* ./\nRUN bun install --frozen-lockfile');
  });

  it('re-renders a saved Dockerfile that enables a corepack Node does not ship', () => {
    const fresh = (node: string) =>
      renderDockerfile('ubuntu:24.04', { runtimes: ['node'], versions: { node } });
    const old = (node: string) => fresh(node).replace(/ {4}&& \(command -v corepack.*\n/, '');
    expect(old('26.0.0')).toContain('pkg-config \\\n    && corepack enable');
    expect(dockerfileEnablesMissingCorepack(old('26.0.0'))).toBe(true);
    expect(dockerfileEnablesMissingCorepack(old('24.1.0'))).toBe(false);
    expect(dockerfileEnablesMissingCorepack(fresh('26.0.0'))).toBe(false);
  });

  it('adds a PHP install block with the declared version', () => {
    const out = renderDockerfile('ddev/ddev-webserver:v1.25.2', {
      runtimes: ['php'],
      versions: { php: '8.3' },
    });
    expect(out).toContain('# PHP 8.3');
    expect(out).toContain('php8.3-cli');
    expect(out).toContain('/usr/bin/composer');
    expect(out).not.toContain('ppa:ondrej/php');
  });

  it('prepends a sury.org keyring refresh BEFORE the first apt-get update for ddev-webserver bases', () => {
    const out = renderDockerfile('ddev/ddev-webserver:v1.25.2', {
      runtimes: ['php'],
      versions: { php: '8.3' },
    });
    expect(out).toContain('debsuryorg-archive-keyring.deb');
    expect(out).toContain('dpkg -i /tmp/sury-keyring.deb');
    const suryIdx = out.indexOf('debsuryorg-archive-keyring.deb');
    const firstAptUpdateIdx = out.indexOf('apt-get update');
    expect(suryIdx).toBeGreaterThan(-1);
    expect(firstAptUpdateIdx).toBeGreaterThan(-1);
    expect(suryIdx).toBeLessThan(firstAptUpdateIdx);
  });

  it('omits the sury refresh step for non-ddev bases (e.g. ubuntu)', () => {
    const out = renderDockerfile('ubuntu:24.04', { runtimes: ['php'], versions: { php: '8.3' } });
    expect(out).not.toContain('debsuryorg-archive-keyring.deb');
    expect(out).not.toContain('sury-keyring.deb');
  });

  it('normalizes PHP version to major.minor for apt package names', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      versions: { php: '5.6.40' },
    });
    expect(out).toContain('# PHP 5.6');
    expect(out).toContain('php5.6-cli');
    expect(out).toContain('php5.6-mbstring');
    expect(out).toContain('php5.6-zip');
    expect(out).not.toContain('php5.6.40-cli');
  });

  it('adds Ondrej Sury PPA for non-default PHP versions on Ubuntu', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      versions: { php: '7.4' },
    });
    expect(out).toContain('add-apt-repository -y ppa:ondrej/php');
    expect(out).toContain('software-properties-common');
    expect(out).toContain('php7.4-cli');
  });

  it('omits Ondrej Sury PPA for default PHP 8.3 on Ubuntu', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      versions: { php: '8.3' },
    });
    expect(out).not.toContain('ppa:ondrej/php');
    expect(out).toContain('php8.3-cli');
  });

  it('strips caret prefix at detection and patch at render for a composer-style php constraint', async () => {
    const version = await detectedRuntimeDefault('php', '^8.1.10');
    expect(version).toBe('8.1.10');
    const out = renderDockerfile('ubuntu:24.04', { runtimes: ['php'], versions: { php: version } });
    expect(out).toContain('# PHP 8.1');
    expect(out).toContain('php8.1-cli');
    expect(out).toContain('ppa:ondrej/php');
  });

  it('adds the requested LSP language servers', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['node', 'php'],
      lspServers: ['intelephense', 'vtsls'],
    });
    expect(out).toContain('RUN npm install -g intelephense');
    expect(out).toContain('RUN npm install -g @vtsls/language-server typescript');
  });

  it('installs Node.js when an npm-based LSP is selected without node runtime', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      lspServers: ['intelephense'],
    });
    expect(out).toContain('# Node.js');
    expect(out).toContain('nodejs');
    expect(out).toContain('RUN npm install -g intelephense');
    expect(out.indexOf('nodejs')).toBeLessThan(out.indexOf('npm install -g intelephense'));
  });

  it('installs Python when pyright LSP is selected without python runtime', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['go'],
      lspServers: ['pyright'],
    });
    expect(out).toContain('# Python');
    expect(out).toContain('python3-pip');
    expect(out).toContain('RUN pip install --break-system-packages pyright');
  });

  it('installs Node.js when browserTesting is enabled without node runtime', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      browserTesting: true,
    });
    expect(out).toContain('# Node.js');
    expect(out).toContain('nodejs');
    expect(out).toContain('RUN npm install -g chrome-devtools-mcp');
  });

  it('installs the headed-browser desktop stack when browserTesting is enabled', () => {
    const out = renderDockerfile('ubuntu:24.04', { browserTesting: true });
    expect(out).toContain('chromium');
    expect(out).toContain('x11vnc');
    expect(out).toContain('socat');
    expect(out).toContain('chrome-devtools-mcp');
    expect(out).toContain('puppeteer-core');
  });

  it('installs postgresql-client when a postgres database is declared', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      database: { kind: 'postgres', version: '16' },
    });
    expect(out).toContain('# Database client: postgres');
    expect(out).toContain('postgresql-client');
  });

  it('appends extra system packages to the base install line', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      extraPackages: ['vim', 'htop'],
    });
    expect(out).toContain('vim');
    expect(out).toContain('htop');
  });

  it('skips PHP and DB apt for a DDEV project — DDEV provides the runtime, sandbox stays tools-only', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      versions: { php: '5.6' },
      database: { kind: 'mariadb', version: '10.11' },
      lspServers: ['intelephense'],
      containerTool: 'ddev',
    });
    // No PHP runtime / composer / DB client baked into the sandbox image...
    expect(out).not.toContain('php5.6-cli');
    expect(out).not.toContain('# PHP');
    expect(out).not.toContain('/usr/bin/composer');
    expect(out).not.toContain('# Database client');
    expect(out).not.toContain('default-mysql-client');
    // ...but node + the node-based PHP LSP still land for code intelligence.
    expect(out).toContain('# Node.js');
    expect(out).toContain('RUN npm install -g intelephense');
  });

  it('still installs PHP + DB client via apt for a non-DDEV php project', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      versions: { php: '8.3' },
      database: { kind: 'mariadb', version: '10.11' },
      containerTool: 'none',
    });
    expect(out).toContain('php8.3-cli');
    expect(out).toContain('# Database client');
  });

  it('bumps sub-5.6 PHP to 5.6 and warns on the ddev base (the original php5.5 build failure)', () => {
    const out = renderDockerfile('ddev/ddev-webserver:v1.25.2', {
      runtimes: ['php'],
      versions: { php: '5.5' },
    });
    // The apt package that could never resolve must be gone...
    expect(out).not.toContain('php5.5-cli');
    expect(out).not.toContain('php5.5-');
    // ...replaced by the installable 5.6 floor...
    expect(out).toContain('# PHP 5.6');
    expect(out).toContain('php5.6-cli');
    expect(out).toContain('php5.6-mbstring');
    // ...with a visible warning naming the requested version and a legacy escape hatch.
    expect(out).toContain('# WARNING: PHP 5.5 is end-of-life');
    expect(out).toContain('legacy PHP image (e.g. FROM php:5.5-cli)');
  });

  it('bumps sub-5.6 PHP to 5.6 and adds the Ondrej PPA on the ubuntu base', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      versions: { php: '5.4' },
    });
    expect(out).not.toContain('php5.4-cli');
    expect(out).toContain('# WARNING: PHP 5.4 is end-of-life');
    expect(out).toContain('php5.6-cli');
    expect(out).toContain('add-apt-repository -y ppa:ondrej/php');
  });

  it('leaves PHP 5.6 and above unchanged with no warning', () => {
    const out = renderDockerfile('ubuntu:24.04', {
      runtimes: ['php'],
      versions: { php: '5.6' },
    });
    expect(out).toContain('php5.6-cli');
    expect(out).not.toContain('# WARNING');
  });
});

describe('dockerfileTargetsUnbuildablePhp', () => {
  it('flags an apt install of a sub-5.6 PHP package (the broken saved Dockerfile)', () => {
    const saved = [
      'FROM ddev/ddev-webserver:v1.25.2',
      '# PHP 5.5',
      'RUN apt-get update \\',
      '    && apt-get install -y --no-install-recommends php5.5-cli php5.5-xml php5.5-mbstring php5.5-zip \\',
      '    && rm -rf /var/lib/apt/lists/*',
    ].join('\n');
    expect(dockerfileTargetsUnbuildablePhp(saved)).toBe(true);
    expect(dockerfileTargetsUnbuildablePhp('RUN apt-get install php5.4-mbstring')).toBe(true);
  });

  it('does NOT flag installable PHP versions (5.6+)', () => {
    expect(dockerfileTargetsUnbuildablePhp('RUN apt-get install php5.6-cli')).toBe(false);
    expect(dockerfileTargetsUnbuildablePhp('RUN apt-get install php7.4-cli')).toBe(false);
    expect(dockerfileTargetsUnbuildablePhp('RUN apt-get install php8.3-cli')).toBe(false);
  });

  it('does NOT flag a freshly re-rendered Dockerfile, so re-render cannot loop', () => {
    // The fixed output floors to php5.6 and only mentions the requested 5.5 in
    // a "FROM php:5.5-cli" comment (colon form), which must not be treated as
    // an unbuildable apt package.
    const fixed = renderDockerfile('ddev/ddev-webserver:v1.25.2', {
      runtimes: ['php'],
      versions: { php: '5.5' },
    });
    expect(fixed).toContain('FROM php:5.5-cli'); // the escape-hatch comment is present
    expect(dockerfileTargetsUnbuildablePhp(fixed)).toBe(false); // ...but not flagged
  });
});

describe('stableStringify', () => {
  it('is independent of object key order', () => {
    expect(stableStringify({ a: 1, b: 2 })).toBe(stableStringify({ b: 2, a: 1 }));
  });

  it('detects a changed PHP version (the 8.3 -> 5.6 case that left the Dockerfile stale)', () => {
    const before = { runtimes: ['php'], versions: { php: '8.3', node: null } };
    const after = { runtimes: ['php'], versions: { php: '5.6', node: null } };
    expect(stableStringify(before)).not.toBe(stableStringify(after));
  });

  it('treats a re-declared identical deps set as unchanged', () => {
    const deps = {
      runtimes: ['php', 'node'],
      versions: { php: '8.3', node: '22' },
      lspServers: ['intelephense'],
    };
    expect(stableStringify(deps)).toBe(stableStringify({ ...deps }));
  });

  it('is sensitive to array order (a reordered runtime list counts as changed)', () => {
    expect(stableStringify({ runtimes: ['php', 'node'] })).not.toBe(
      stableStringify({ runtimes: ['node', 'php'] }),
    );
  });
});

describe('normalizeWebserverType', () => {
  it('maps the free-text names onboarding accepts onto DDEV webserver types', () => {
    expect(normalizeWebserverType('apache')).toBe('apache-fpm');
    expect(normalizeWebserverType('Apache 2.4')).toBe('apache-fpm');
    expect(normalizeWebserverType('apache2')).toBe('apache-fpm');
    expect(normalizeWebserverType('httpd')).toBe('apache-fpm');
    expect(normalizeWebserverType('apache-fpm')).toBe('apache-fpm');
    expect(normalizeWebserverType('apache_fpm')).toBe('apache-fpm');
    expect(normalizeWebserverType('nginx')).toBe('nginx-fpm');
    expect(normalizeWebserverType('NGINX')).toBe('nginx-fpm');
    expect(normalizeWebserverType('nginx-fpm')).toBe('nginx-fpm');
  });

  it('resolves a proxy stack to the server that runs the app', () => {
    expect(normalizeWebserverType('nginx in front of apache')).toBe('apache-fpm');
  });

  it('returns null for anything DDEV has no fpm type for, so the scan default stands', () => {
    // "lighttpd" contains "httpd"; a substring test answers Apache for it.
    expect(normalizeWebserverType('lighttpd')).toBeNull();
    expect(normalizeWebserverType('caddy')).toBeNull();
    expect(normalizeWebserverType('')).toBeNull();
    expect(normalizeWebserverType(null)).toBeNull();
    expect(normalizeWebserverType(undefined)).toBeNull();
  });
});

describe('computeBaseImage', () => {
  it('uses a lightweight ubuntu base for DDEV projects (DDEV provides the app runtime)', () => {
    expect(computeBaseImage('ddev')).toBe('ubuntu:24.04');
  });

  it('uses ubuntu for non-container projects too', () => {
    expect(computeBaseImage('none')).toBe('ubuntu:24.04');
    expect(computeBaseImage('docker-compose')).toBe('ubuntu:24.04');
  });
});

describe('pinsEnvTemplate', () => {
  it('treats only a cancelled task as done with its env template', () => {
    expect(DISPOSABLE_TASK_STATUSES).toEqual(['cancelled']);
    expect(pinsEnvTemplate('cancelled')).toBe(false);
  });

  it('keeps the link pinned for a failed task (auto-resumes via reset)', () => {
    expect(pinsEnvTemplate('failed')).toBe(true);
  });

  it('keeps the link pinned for a completed task (reopened for retry)', () => {
    expect(pinsEnvTemplate('completed')).toBe(true);
  });

  it('keeps the link pinned for in-flight tasks', () => {
    for (const status of ['pending', 'running', 'waiting_user', 'paused']) {
      expect(pinsEnvTemplate(status)).toBe(true);
    }
  });
});
