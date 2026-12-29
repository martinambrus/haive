import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { describe, expect, it, afterEach, beforeEach } from 'vitest';
import type { DetectResult } from '@haive/shared';
import { logger } from '@haive/shared';
import {
  envDetectStep,
  pickPrimaryLanguage,
  pickDatabaseFromInventory,
} from '../src/step-engine/steps/onboarding/01-env-detect.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

interface EnvDetectData {
  project: {
    name: string;
    framework: string;
    frameworkMajor?: string | null;
    primaryLanguage: string;
    packages?: string[];
  };
  container: {
    type: string;
    configFile: string | null;
    projectName: string | null;
    databaseType: string | null;
    databaseVersion: string | null;
    runtimeVersions: Record<string, string>;
  };
  stack: {
    language: string | null;
    framework: string;
    indicators: string[];
    runtimeVersions: Record<string, string>;
  };
  paths: {
    testPaths: string[];
    envFiles: string[];
    customCodePaths: { include: readonly string[]; exclude: readonly string[] };
  };
}

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'haive-envdetect-'));
});

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function fakeCtx(repoPath: string): StepContext {
  return {
    taskId: 'task-1',
    taskStepId: 'step-1',
    userId: 'user-1',
    repoPath,
    workspacePath: repoPath,
    cliProviderId: null,
    db: undefined as never,
    logger: logger.child({ test: 'env-detect' }),
    emitProgress: async () => {},
    sandboxWorkdir: '/haive/workdir',
    round: 0,
    signal: new AbortController().signal,
    throwIfCancelled: () => {},
  };
}

async function runDetect(repoPath: string): Promise<EnvDetectData> {
  const result = (await envDetectStep.detect!(fakeCtx(repoPath))) as DetectResult;
  return result.data as unknown as EnvDetectData;
}

describe('envDetectStep', () => {
  it('detects a Next.js project from package.json', async () => {
    await writeFile(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({
        name: 'my-next-app',
        dependencies: { next: '^16.0.0', react: '^19.0.0' },
      }),
    );
    await mkdir(path.join(tmpRoot, '__tests__'));

    const data = await runDetect(tmpRoot);
    expect(data.project.framework).toBe('nextjs');
    expect(data.project.primaryLanguage).toBe('javascript');
    expect(data.stack.indicators).toContain('package.json');
    expect(data.paths.testPaths).toContain('__tests__');
  });

  it('collects workspace package deps as name@major in a pnpm monorepo', async () => {
    await writeFile(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'mono', devDependencies: { turbo: '^2.3.0' } }),
    );
    await writeFile(path.join(tmpRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    await mkdir(path.join(tmpRoot, 'packages', 'web'), { recursive: true });
    await writeFile(
      path.join(tmpRoot, 'packages', 'web', 'package.json'),
      JSON.stringify({ dependencies: { next: '^16.1.0', react: '^19.0.0' } }),
    );

    const data = await runDetect(tmpRoot);
    expect(data.project.packages).toContain('turbo@2'); // root dep still captured
    expect(data.project.packages).toContain('next@16'); // workspace dep captured
    expect(data.project.packages).toContain('react@19');
  });

  it('derives rails frameworkMajor + package anchor from the Gemfile', async () => {
    await writeFile(
      path.join(tmpRoot, 'Gemfile'),
      ["source 'https://rubygems.org'", "gem 'rails', '~> 7.1.0'", "gem 'pg'"].join('\n'),
    );
    const data = await runDetect(tmpRoot);
    expect(data.project.framework).toBe('rails');
    expect(data.project.frameworkMajor).toBe('7');
    expect(data.project.packages).toContain('rails@7');
  });

  it('derives django frameworkMajor + package anchor from requirements.txt', async () => {
    await writeFile(
      path.join(tmpRoot, 'requirements.txt'),
      ['Django==5.0.1', 'requests==2.31.0'].join('\n'),
    );
    await writeFile(path.join(tmpRoot, 'manage.py'), '#!/usr/bin/env python');
    const data = await runDetect(tmpRoot);
    expect(data.project.framework).toBe('django');
    expect(data.project.frameworkMajor).toBe('5');
    expect(data.project.packages).toContain('Django@5');
  });

  it('derives go runtime version from go.mod', async () => {
    await writeFile(path.join(tmpRoot, 'go.mod'), 'module example.com/app\n\ngo 1.22\n');
    const data = await runDetect(tmpRoot);
    expect(data.project.framework).toBe('go');
    expect(data.stack.runtimeVersions.go).toBe('1.22');
  });

  it('derives node runtime version from package.json engines (no DDEV)', async () => {
    await writeFile(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'svc', engines: { node: '>=24.0.0' } }),
    );
    const data = await runDetect(tmpRoot);
    expect(data.stack.runtimeVersions.node).toBe('24.0.0');
  });

  it('prefers .nvmrc over engines for the node version', async () => {
    await writeFile(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'svc', engines: { node: '>=24.0.0' } }),
    );
    await writeFile(path.join(tmpRoot, '.nvmrc'), 'v22\n');
    const data = await runDetect(tmpRoot);
    expect(data.stack.runtimeVersions.node).toBe('22');
  });

  it('derives php runtime version from composer (no DDEV); platform pin wins', async () => {
    await writeFile(
      path.join(tmpRoot, 'composer.json'),
      JSON.stringify({
        name: 'x/y',
        require: { php: '^8.2' },
        config: { platform: { php: '8.3.0' } },
      }),
    );
    const data = await runDetect(tmpRoot);
    expect(data.stack.runtimeVersions.php).toBe('8.3.0');
  });

  it('keeps the DDEV php_version over a composer constraint', async () => {
    await writeFile(
      path.join(tmpRoot, 'composer.json'),
      JSON.stringify({ name: 'x/y', require: { php: '^8.2' } }),
    );
    await mkdir(path.join(tmpRoot, '.ddev'));
    await writeFile(
      path.join(tmpRoot, '.ddev', 'config.yaml'),
      ['name: x', 'type: php', 'php_version: "8.1"'].join('\n'),
    );
    const data = await runDetect(tmpRoot);
    expect(data.stack.runtimeVersions.php).toBe('8.1');
  });

  it('detects Drupal 7 from composer.json + bootstrap.inc', async () => {
    await writeFile(
      path.join(tmpRoot, 'composer.json'),
      JSON.stringify({
        name: 'my-drupal',
        require: { 'drupal/core': '~7' },
      }),
    );
    await mkdir(path.join(tmpRoot, 'includes'));
    await writeFile(path.join(tmpRoot, 'includes', 'bootstrap.inc'), '<?php');
    await mkdir(path.join(tmpRoot, '.ddev'));
    await writeFile(
      path.join(tmpRoot, '.ddev', 'config.yaml'),
      [
        'name: my-drupal',
        'type: drupal7',
        'docroot: web',
        'php_version: "8.1"',
        'database:',
        '  type: postgres',
        '  version: "17"',
        'webserver_type: nginx-fpm',
      ].join('\n'),
    );

    const data = await runDetect(tmpRoot);
    expect(data.project.framework).toBe('drupal7');
    expect(data.project.primaryLanguage).toBe('php');
    expect(data.container.type).toBe('ddev');
    expect(data.container.projectName).toBe('my-drupal');
    expect(data.container.databaseType).toBe('postgres');
    expect(data.container.databaseVersion).toBe('17');
    expect(data.container.runtimeVersions.php).toBe('8.1');
  });

  it('detects docker-compose with mariadb', async () => {
    await writeFile(
      path.join(tmpRoot, 'docker-compose.yml'),
      [
        'version: "3.9"',
        'services:',
        '  app:',
        '    image: php:8.2',
        '  db:',
        '    image: mariadb:11',
        '  cache:',
        '    image: redis:7',
      ].join('\n'),
    );
    await writeFile(path.join(tmpRoot, 'composer.json'), JSON.stringify({}));

    const data = await runDetect(tmpRoot);
    expect(data.container.type).toBe('docker-compose');
    expect(data.container.databaseType).toBe('mariadb');
    expect(data.container.configFile).toBe('docker-compose.yml');
    expect(data.project.primaryLanguage).toBe('php');
  });

  it('detects Django from manage.py', async () => {
    await writeFile(path.join(tmpRoot, 'manage.py'), '#!/usr/bin/env python');
    await writeFile(path.join(tmpRoot, 'pyproject.toml'), '[project]\nname="x"');
    await writeFile(path.join(tmpRoot, '.env'), 'TEST=1\n');

    const data = await runDetect(tmpRoot);
    expect(data.project.framework).toBe('django');
    expect(data.project.primaryLanguage).toBe('python');
    expect(data.paths.envFiles).toContain('.env');
  });

  it('derives project name from .git/config origin url when basename is uuid-like', async () => {
    // Simulate the storage-root layout: <root>/<uuid>/. With no container
    // config and no DB row, the legacy code would return the UUID basename.
    const uuid = '9afb49bc-7f8b-4a9f-b32c-fafa32a073f6';
    const repoPath = path.join(tmpRoot, uuid);
    await mkdir(path.join(repoPath, '.git'), { recursive: true });
    await writeFile(
      path.join(repoPath, '.git', 'config'),
      [
        '[core]',
        '\trepositoryformatversion = 0',
        '[remote "origin"]',
        '\turl = git@github.com:acme/cool-project.git',
        '\tfetch = +refs/heads/*:refs/remotes/origin/*',
      ].join('\n'),
    );

    const data = await runDetect(repoPath);
    expect(data.project.name).toBe('cool-project');
  });

  it.each([
    ['"https://git.example.test/acme/lc-l2.git"', 'lc-l2'],
    ['"https://git.example.test/acme/lc-l2.git" ; written by the upload sanitizer', 'lc-l2'],
    ['"https://git.example.test/acme/say \\"hi\\".git"', 'say "hi"'],
  ])('derives the project name from a quoted origin url %s', async (value, name) => {
    // The upload sanitizer writes the url quoted; git reads it without the quotes.
    const repoPath = path.join(tmpRoot, '0c6e2f8a-1b7d-4c3e-9f5a-2d8b7e6c4a19');
    await mkdir(path.join(repoPath, '.git'), { recursive: true });
    await writeFile(
      path.join(repoPath, '.git', 'config'),
      ['[remote "origin"]', `\turl = ${value}`].join('\n'),
    );
    const data = await runDetect(repoPath);
    expect(data.project.name).toBe(name);
  });

  it('does not use a uuid basename as the project name when nothing else names it', async () => {
    const repoPath = path.join(tmpRoot, '9afb49bc-7f8b-4a9f-b32c-fafa32a073f6');
    await mkdir(repoPath, { recursive: true });
    const data = await runDetect(repoPath);
    expect(data.project.name).toBe('unnamed-repo');
  });

  it('falls back to dir basename when name is unrecoverable from disk', async () => {
    // No .git, no container config, no DB — basename is the only signal.
    const data = await runDetect(tmpRoot);
    expect(data.project.name).toBe(path.basename(tmpRoot));
  });

  it('falls back to general framework on empty repo and warns', async () => {
    const result = (await envDetectStep.detect!(fakeCtx(tmpRoot))) as DetectResult;
    const data = result.data as unknown as EnvDetectData;
    expect(data.project.framework).toBe('general');
    expect(data.project.primaryLanguage).toBe('unknown');
    expect(result.warnings).toContain('no language indicators detected');
  });

  it('apply creates .claude and knowledge_base directories', async () => {
    const result = (await envDetectStep.apply(fakeCtx(tmpRoot), {
      iteration: 0,
      previousIterations: [],
      detected: { summary: '', data: {}, warnings: [] } as DetectResult,
      formValues: {},
    })) as { directoriesCreated: string[] };
    expect(result.directoriesCreated).toEqual(['.claude', '.haive-data/knowledge_base']);
    const { stat } = await import('node:fs/promises');
    const claudeStat = await stat(path.join(tmpRoot, '.haive-data', 'knowledge_base'));
    expect(claudeStat.isDirectory()).toBe(true);
  });
});

describe('pickPrimaryLanguage', () => {
  it('prefers a server language over higher-count vendored JavaScript', () => {
    expect(pickPrimaryLanguage({ JavaScript: 218, PHP: 122, CSS: 80, HTML: 41 })).toBe('php');
  });

  it('lowercases the winning language name', () => {
    expect(pickPrimaryLanguage({ TypeScript: 10, JSON: 3 })).toBe('typescript');
  });

  it('returns javascript for a pure frontend histogram', () => {
    expect(pickPrimaryLanguage({ JavaScript: 50, CSS: 30, HTML: 20 })).toBe('javascript');
  });

  it('ignores markup/style/data-only histograms', () => {
    expect(pickPrimaryLanguage({ CSS: 30, HTML: 20, JSON: 5 })).toBeNull();
  });

  it('returns null for empty or missing input', () => {
    expect(pickPrimaryLanguage({})).toBeNull();
    expect(pickPrimaryLanguage(null)).toBeNull();
  });
});

describe('pickDatabaseFromInventory', () => {
  function dbItem(name: string, fileCount: number) {
    return {
      name,
      displayName: name,
      category: 'db' as const,
      manifests: [],
      matchedKeys: [],
      fileCount,
    };
  }

  it('maps the catalog slug onto the container vocabulary', () => {
    expect(
      pickDatabaseFromInventory({ items: [dbItem('postgresql', 4)], scannedManifests: [] }),
    ).toBe('postgres');
  });

  it('prefers a real database over redis even when redis has more usage', () => {
    const inv = { items: [dbItem('redis', 9), dbItem('mysql', 3)], scannedManifests: [] };
    expect(pickDatabaseFromInventory(inv)).toBe('mysql');
  });

  it('falls back to redis when it is the only db tech', () => {
    expect(pickDatabaseFromInventory({ items: [dbItem('redis', 5)], scannedManifests: [] })).toBe(
      'redis',
    );
  });

  it('returns null when there are no db items', () => {
    expect(pickDatabaseFromInventory({ items: [], scannedManifests: [] })).toBeNull();
    expect(pickDatabaseFromInventory(null)).toBeNull();
  });
});

describe('manifest-less detection (the rs_final case)', () => {
  it('infers php + mysql from source when there is no composer.json or container config', async () => {
    // A pre-Composer PHP app: no manifest, no docker-compose — only .php source
    // that talks to MySQL via the legacy mysql_* API.
    await writeFile(
      path.join(tmpRoot, 'index.php'),
      "<?php\n$link = mysql_connect('localhost', 'u', 'p');\n",
    );
    await writeFile(
      path.join(tmpRoot, 'database.php'),
      '<?php\nfunction q($sql) { return mysql_query($sql); }\n',
    );
    await writeFile(
      path.join(tmpRoot, 'functions.php'),
      "<?php\n$r = mysql_query('SELECT VERSION()');\n",
    );

    const data = await runDetect(tmpRoot);
    expect(data.project.primaryLanguage).toBe('php');
    expect(data.container.databaseType).toBe('mysql');
  });
});

describe('apply LLM enrichment merge', () => {
  interface ApplyResult {
    source: string;
    enrichedData: {
      project: { primaryLanguage: string };
      container: { databaseType: string | null };
      stack: { database: { type: string | null } };
    };
  }

  const baseData = {
    project: {
      name: 'rs_final',
      framework: 'general',
      primaryLanguage: 'unknown',
      description: null,
    },
    container: {
      type: 'none',
      configFile: null,
      projectName: null,
      frameworkHint: null,
      databaseType: null,
      databaseVersion: null,
      webserver: null,
      docroot: null,
      runtimeVersions: {},
    },
    stack: {
      language: null,
      framework: 'general',
      database: { type: null, version: null },
      runtimeVersions: {},
      indicators: [],
    },
    paths: { testPaths: [], envFiles: [], customCodePaths: { include: [], exclude: [] } },
    localUrl: null,
    testFrameworks: [],
    buildTool: null,
    source: 'deterministic',
  };

  it('honours a language+db-only enrichment and writes db to container.databaseType', async () => {
    const result = (await envDetectStep.apply(fakeCtx(tmpRoot), {
      iteration: 0,
      previousIterations: [],
      detected: { summary: '', data: { ...baseData }, warnings: [] } as unknown as DetectResult,
      llmOutput: '```json\n{ "primaryLanguage": "php", "databaseType": "mysql" }\n```',
      formValues: {},
    })) as ApplyResult;

    expect(result.source).toBe('llm');
    expect(result.enrichedData.project.primaryLanguage).toBe('php');
    expect(result.enrichedData.container.databaseType).toBe('mysql');
    expect(result.enrichedData.stack.database.type).toBe('mysql');
  });
});
