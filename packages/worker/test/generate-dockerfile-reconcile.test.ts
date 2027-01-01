import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import type { FormValues } from '@haive/shared';
import {
  generateDockerfileStep,
  renderDockerfile,
} from '../src/step-engine/steps/env-replicate/02-generate-dockerfile.js';
import type { GenerateDockerfileDetect } from '../src/step-engine/steps/env-replicate/02-generate-dockerfile.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

// A prior task's Dockerfile is replayed by the runner's reuse path. The hook keeps it
// only when a template is keyed on those bytes TOGETHER WITH this task's declared deps
// (envTemplateHash) — i.e. the text still speaks for this environment, so the
// difference is a hand-edit worth carrying forward.

const DDEV_DEPS = { containerTool: 'ddev', runtimes: ['php'] };

const PRIOR_DOCKERFILE = 'FROM ubuntu:24.04\nRUN apt-get install -y php8.3\n';
const FRESH_DOCKERFILE = 'FROM ubuntu:24.04\nRUN echo ddev\n';

/** Stands in for the env template row `findEnvTemplateByHash` resolves the reused
 *  Dockerfile bytes PLUS this task's declared deps to. `null` = no template is keyed
 *  on that pair, i.e. the reused text no longer speaks for this environment. */
function makeCtx(
  sourceRow: {
    id: string;
    generatedDockerfile?: string;
    declaredDeps?: object;
    baseImage?: string;
  } | null,
): {
  ctx: StepContext;
  infos: unknown[];
} {
  const infos: unknown[] = [];
  const db = {
    query: {
      tasks: { findFirst: async () => ({ envTemplateId: sourceRow?.id }) },
      envTemplates: { findFirst: vi.fn(async () => sourceRow ?? undefined) },
    },
  } as unknown as Database;
  const ctx = {
    userId: 'user-1',
    db,
    logger: { info: (o: unknown) => infos.push(o) },
  } as unknown as StepContext;
  return { ctx, infos };
}

function detect(declaredDeps: unknown): GenerateDockerfileDetect {
  return {
    envTemplateId: 'tpl-new',
    baseImage: 'ubuntu:24.04',
    declaredDeps: declaredDeps as Record<string, unknown>,
    currentDockerfile: FRESH_DOCKERFILE,
  };
}

const reconcile = generateDockerfileStep.reconcileReusedFormValues!;

describe('02 saved PHP Dockerfiles', () => {
  const declaredDeps = {
    runtimes: ['php'],
    versions: { php: '7.4' },
    database: { kind: 'postgres' },
  };
  const old = 'FROM ubuntu:24.04\nRUN apt-get install -y php7.4-cli php7.4-xml php8.3-pgsql';
  async function checkBoth(dockerfile: string, expected: string, deps: object = declaredDeps) {
    const { ctx, infos } = makeCtx({
      id: 'tpl-old',
      generatedDockerfile: dockerfile,
      declaredDeps: deps,
      baseImage: 'ubuntu:24.04',
    });
    const detected = await generateDockerfileStep.detect!(ctx);
    // Replay can carry different edits from the current template.
    const replay = await reconcile(ctx, detect(deps), { dockerfile });
    expect(detected.currentDockerfile).toBe(expected);
    expect(replay.dockerfile).toBe(expected);
    return infos;
  }

  it('inserts the matching driver on detect and replay even when the hash still matches', async () => {
    const infos = await checkBoth(old, old.replace('php7.4-cli', 'php7.4-cli php7.4-pgsql'));
    expect(infos).toEqual([
      expect.objectContaining({ packageName: 'php7.4-pgsql' }),
      expect.objectContaining({ packageName: 'php7.4-pgsql' }),
    ]);
  });

  it('preserves continuations, Dockerfile comments and literal hashes inside RUN', async () => {
    const body = [
      'FROM ubuntu:24.04',
      "RUN echo '#keep' && apt install -y \\",
      '  # php7.4-pgsql',
      '  php7.4-cli\tphp7.4-xml && echo php7.4-pgsql',
      '',
    ].join('\r\n');
    await checkBoth(body, body.replace('php7.4-cli', 'php7.4-cli php7.4-pgsql'));
  });

  it('leaves a PHP image with its own extension installer alone', async () => {
    const body =
      'FROM php:7.4-cli\nRUN apt install php7.4-cli\nRUN docker-php-ext-install pdo_pgsql';
    await checkBoth(body, body);
  });

  it('leaves an apt PHP body alone when no database is declared', async () => {
    await checkBoth(old, old, { runtimes: ['php'], versions: { php: '7.4' } });
  });

  it('keeps the extra RUN in a hand-edited apt body and adds only the driver', async () => {
    const body = old + '\nRUN echo custom > /etc/custom\n';
    await checkBoth(body, body.replace('php7.4-cli', 'php7.4-cli php7.4-pgsql'));
  });

  it('uses the declared PHP version even when extraPackages installs another CLI first', async () => {
    const deps = { ...declaredDeps, versions: { php: '8.3' }, extraPackages: ['php8.1-cli'] };
    const body = renderDockerfile('ubuntu:24.04', deps);
    expect(body).toMatch(/php8\.1-cli[\s\S]*php8\.3-cli.*php8\.3-pgsql/);
    expect(await checkBoth(body, body, deps)).toEqual([]);
    const stale = body.replace(' php8.3-pgsql', '');
    await checkBoth(stale, stale.replace('php8.3-cli', 'php8.3-cli php8.3-pgsql'), deps);
  });

  it('accepts an unversioned driver installed separately', async () => {
    const body = old + '\nRUN apt install php-pgsql';
    await checkBoth(body, body);
  });

  it.each([
    'FROM php:7.4-cli\nRUN docker-php-ext-install pdo_pgsql',
    'FROM ubuntu:24.04\nRUN apt-get install -y php7.4-cli php7.4-pgsql\nRUN echo custom',
    'RUN apt install php7.4-cli\nRUN echo "a#b" && apt-get install php7.4-pgsql',
    'RUN apt install php7.4-cli "php-pgsql"',
    'RUN apt-get install curl > php7.4-cli',
    'RUN apt-get install curl && echo php7.4-cli',
    'RUN echo "apt-get install php7.4-cli"',
    'RUN apt install curl\nRUN echo php7.4-cli',
    'RUN apt-get install php8.3-cli',
  ])('keeps a hand edit on detect and replay: %s', async (dockerfile) => {
    expect(await checkBoth(dockerfile, dockerfile)).toEqual([]);
  });
});

describe('02-generate-dockerfile reconcileReusedFormValues', () => {
  it('drops a reused Dockerfile that no template carries under these deps', async () => {
    // The repo gained DDEV, so 01 wrote containerTool=ddev; the replayed Dockerfile
    // still comes from the containerTool=none template, which is keyed on a different
    // pair. Left alone, apply() would hash it, dedupe onto that old template and
    // discard the ddev row 01 just wrote.
    const { ctx, infos } = makeCtx(null);
    const out = await reconcile(ctx, detect(DDEV_DEPS), {
      dockerfile: PRIOR_DOCKERFILE,
    } as FormValues);
    expect(out.dockerfile).toBe(FRESH_DOCKERFILE);
    expect(infos).toHaveLength(1);
  });

  it('keeps a hand-edited Dockerfile when a template carries it under these deps', async () => {
    const { ctx, infos } = makeCtx({ id: 'tpl-old' });
    const out = await reconcile(ctx, detect(DDEV_DEPS), {
      dockerfile: PRIOR_DOCKERFILE,
    } as FormValues);
    expect(out.dockerfile).toBe(PRIOR_DOCKERFILE);
    expect(infos).toHaveLength(0);
  });

  it('leaves an empty reused value alone so validation reports the missing field', async () => {
    const { ctx } = makeCtx(null);
    const reused = { dockerfile: '   ' } as FormValues;
    expect(await reconcile(ctx, detect(DDEV_DEPS), reused)).toBe(reused);
  });
});
