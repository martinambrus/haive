import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { readWorkflow } from './workflow.mjs';
import { readGated } from '../lib/ci-gated.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

// Follow the value the guard reads, rather than guessing from SQL or suite wording.
function gatedEnvironment(source) {
  const ast = ts.createSourceFile('test.ts', source, ts.ScriptTarget.Latest, true);
  const values = new Map();
  const guards = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      // Every declaration of a name, so a shadowing one inside a test cannot hide the guard's.
      values.set(node.name.text, [...(values.get(node.name.text) ?? []), node.initializer]);
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ['skipIf', 'runIf'].includes(node.expression.name.text)
    ) {
      let receiver = node.expression.expression;
      while (ts.isPropertyAccessExpression(receiver)) receiver = receiver.expression;
      if (ts.isIdentifier(receiver) && ['describe', 'it', 'test'].includes(receiver.text))
        guards.push(...node.arguments);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const env = new Set();
  const seen = new Set();
  const trace = (node) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'process' &&
      node.expression.name.text === 'env'
    ) {
      const name = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      if (ts.isIdentifier(name) || ts.isStringLiteral(name)) env.add(name.text);
    }
    if (ts.isIdentifier(node)) (values.get(node.text) ?? []).forEach(trace);
    ts.forEachChild(node, trace);
  };
  guards.forEach(trace);
  return [...env].sort();
}

function testFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', '.next', '.turbo'].includes(entry.name)) return [];
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(file);
    return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

const gatedFiles = testFiles(join(root, 'packages'))
  .filter((file) => gatedEnvironment(readFileSync(file, 'utf8')).length > 0)
  .map((file) => file.slice(root.length))
  .sort();

// These files already run with their guard's URL in independent CI steps.
const exemptions = {
  'packages/worker/test/codex-refresh-trigger-docker.test.ts':
    'Manual offline Docker probe (CODEX_REFRESH_TRIGGER_DOCKER_TEST=1) requires a locally pinned Codex 0.180.0 image unavailable in CI. It uses synthetic credentials and an internal mock server, then removes only its own labelled resources.',
  'packages/worker/test/codex-private-home-docker.test.ts':
    'Manual offline Docker contract (CODEX_PRIVATE_HOME_DOCKER_TEST=1): needs the locally pinned Codex 0.180.0 image; generated fake credentials, internal network and mock token/model server only; labels every object haive.test=t907b and removes created resources. CI has no pinned CLI image.',
  'packages/worker/test/benchmark-cohort-installed.test.ts':
    'manual opt-in (BENCHMARK_COHORT_INSTALLATION_TEST=1): scans the real installed worker, libraries and benchmark module dependency closures with measureInstallation under default bounds; the two-pass descriptor scan exceeds 60 s locally and needs built workspace artifacts. No database, Redis, Docker, provider, install or build; synthetic controls remain in benchmark-cohort-inventory.test.ts.',
  'packages/worker/test/benchmark-production-runtime-root-docker.test.ts':
    'manual opt-in (BENCHMARK_RUNTIME_ROOT_DOCKER_TEST=1): runs as uid 1000 with a locally present node image and --pull never, proves sandbox-readable and root-owned 0600 bind markers offline; labels every container and removes only created exact ids; enabled runs without the local image fail.',
  'packages/worker/test/benchmark-production-judge-docker.test.ts':
    'manual opt-in (BENCHMARK_PRODUCTION_JUDGE_DOCKER_TEST=1): uses a prebuilt local stub judge image by default (kept), or with BENCHMARK_PRODUCTION_JUDGE_BUILD_STUB=1 builds one from a preloaded node base with --pull=false and --network none and removes that built image by id; requires preloaded private Postgres and Redis images, and drives the production factory launcher and real host child/executor offline with network none; no model or real credential, every container and volume labelled and removed by exact id, enabled runs without images fail in beforeAll; CI has no preloaded images, unit composition is covered by benchmark-production-judge-port.test.ts.',
  'packages/worker/test/owned-invocation-docker.test.ts':
    'Manual offline Docker lifecycle acceptance, explicitly opt-in: inspects a preloaded image, never pulls/builds and never uses the dev stack. Run with OWNED_INVOCATION_DOCKER_TEST=1.',
  'packages/worker/test/transport-policy-image.test.ts':
    'Manual opt-in attestation of the transport policy mechanisms against an already-present image: reads each CLI help and runs the codex strict-config oracle, never pulls/builds/mounts and never uses the dev stack. Run with S3C_POLICY_IMAGE=<image>.',
  'packages/worker/test/exec-core-boundary-mounts.test.ts':
    'compose-boot runs the snapshot mount control inside the worker image after a bounded sandbox image wait.',
  'packages/api/test/auth-throttle.test.ts': 'smokes runs the auth throttle Redis check.',
  'packages/shared/test/rag-sync-lock.test.ts': 'smokes runs the RAG sync lock Redis check.',
  'packages/shared/test/encryption-key-boot-redis.test.ts':
    'smokes runs the boot encryption key Redis check.',
  'packages/shared/test/private-endpoint-seed-store.test.ts':
    'smokes runs the private endpoint seed Redis check.',
  'packages/worker/test/advance-dedup-redis.test.ts':
    'smokes runs the recovery re-drive Redis check.',
  'packages/worker/test/cli-job-retention.test.ts': 'smokes runs the CLI retention Redis check.',
  'packages/worker/test/module-activation-watch.test.ts':
    'smokes runs the module activation Redis check.',
  'packages/worker/test/refresh-rebuild-retries.test.ts':
    'smokes runs the repository refresh Redis check.',
  'packages/worker/src/queues/cli-exec/agent-lease.test.ts':
    'smokes runs the agent pool Redis check.',
  'packages/worker/test/module-source-pin.test.ts':
    'smokes runs it inside the built worker image with its Docker opt-in set.',
  'packages/worker/test/benchmark-runtime-evidence-docker.test.ts':
    'manual opt-in: needs a locally present image ID; CI has no preloaded benchmark image, the same checks run with an injected inspector in benchmark-runtime-evidence.test.ts.',
  'packages/worker/test/benchmark-credential-broker-docker.test.ts':
    'manual opt-in: needs a locally present helper image ID and creates labelled throwaway volumes and containers; CI has no preloaded benchmark image, the same flows run against a fake docker port in benchmark-credential-broker.test.ts.',
  'packages/worker/test/benchmark-judge-tools-off-docker.test.ts':
    'manual opt-in (BENCHMARK_JUDGE_TOOLS_OFF_DOCKER_TEST=1): needs a locally present pinned claude image and creates labelled throwaway containers removed by exact id; never pulls or builds, uses no credentials and no network; CI has no preloaded benchmark image, the argv it runs is pinned by benchmark-judge-exec.test.ts.',
  'packages/worker/test/egress-gateway-docker.test.ts':
    'manual opt-in (EGRESS_GATEWAY_DOCKER_TEST=1): needs the digest-pinned squid image already present locally and runs fully offline; never pulls or builds, creates labelled throwaway containers, networks and volumes removed by exact id, and an enabled run without the image fails; CI has no preloaded squid image, the same flows run against fake docker ports in egress-gateway.test.ts and egress-reaper.test.ts and the config text is pinned by squid-config.test.ts.',
  'packages/worker/test/benchmark-child-run-docker.test.ts':
    'manual opt-in (BENCHMARK_CHILD_RUN_DOCKER_TEST=1): needs a locally present image already pulled by hand and runs offline with network none, no model and no credential; never pulls or builds, creates labelled throwaway containers and volumes removed by exact id, and an enabled run without the image fails; CI has no preloaded image, the same flows run against fakes in benchmark-observation-executor.test.ts.',
  'packages/worker/test/benchmark-production-port-docker.test.ts':
    "manual opt-in (BENCHMARK_PRODUCTION_PORT_DOCKER_TEST=1): needs the digest-pinned squid image, node:26-bookworm-slim, pgvector/pgvector:pg18, redis:8.4-alpine and alpine:3 already present locally and runs one whole runSlot through createProductionObservationPort with a stub CLI, the real private Postgres and Redis and the real host child; no model call and no real credential (a random env-delivered value), the only network use is the gateway's own CONNECT probe to one allowlisted host; never pulls or builds, creates labelled throwaway containers, networks and volumes removed by journal id and exact id, and an enabled run without the images fails; CI has no preloaded images, the same flows run against fakes in benchmark-production-observation-port.test.ts, benchmark-observation-port.test.ts and benchmark-run.test.ts.",
  'packages/worker/test/benchmark-observation-exec-docker.test.ts':
    'manual opt-in (BENCHMARK_OBSERVATION_EXEC_DOCKER_TEST=1): needs a locally present node image already pulled by hand and runs offline with network none, no model and no credential (the lease value is a random marker and the CLI a stub); never pulls or builds, creates labelled throwaway containers and volumes removed by exact id, and an enabled run without the image fails; it measures the restored-repository bind, the auth volume, the endpoint refusal and the out-file seal against the real executor, CI has no preloaded image, the same flows run against fakes in benchmark-observation-executor.test.ts.',
  'packages/worker/test/benchmark-egress-gateway-docker.test.ts':
    'manual opt-in (BENCHMARK_EGRESS_DOCKER_TEST=1): needs the digest-pinned squid image already present locally and runs the real egress scope, proof and probe with a decoy control; never pulls or builds, creates labelled throwaway containers and networks removed by exact id, and an enabled run without the image fails; CI has no preloaded squid image, the same flows run against the stateful fake docker in benchmark-egress-scope.test.ts, benchmark-egress-prove.test.ts and benchmark-egress-probe-runner.test.ts.',
  'packages/worker/test/benchmark-private-postgres-docker.test.ts':
    'manual opt-in (BENCHMARK_PRIVATE_POSTGRES_DOCKER_TEST=1): needs pgvector/pgvector:pg18 already present locally and starts the real per-observation postgres, provisions and migrates a private database on it; never pulls or builds, creates labelled throwaway containers removed by exact id, and an enabled run without the image fails; CI has no preloaded postgres image, the same flows run against the stateful fake docker in benchmark-private-postgres.test.ts.',
  'packages/worker/test/benchmark-observation-docker.test.ts':
    'manual opt-in (BENCHMARK_OBSERVATION_DOCKER_TEST=1): needs pgvector/pgvector:pg18 and alpine:3 already present locally and measures the per-observation container shapes (a published postgres joined to an internal network), a bind-backed owned volume and the recovery of an abandoned scope by journal id; never pulls or builds, creates labelled throwaway containers, networks and volumes removed by exact id, and an enabled run without the images fails; CI has no preloaded images, the same flows run against the stateful fake docker in benchmark-owned-call.test.ts, benchmark-private-postgres.test.ts, benchmark-observation-resources.test.ts and benchmark-observation-recovery.test.ts.',
  'packages/worker/test/benchmark-retrieval-docker.test.ts':
    'manual opt-in (BENCHMARK_RETRIEVAL_DOCKER_TEST=1): needs pgvector/pgvector:pg18 and alpine:3 already present locally and measures alias DNS and reach on an internal network, the store network wiring and the real retrieval scope build and teardown with an alpine stand-in; never pulls or builds, creates labelled throwaway containers and networks removed by exact id, and an enabled run without the images fails; CI has no preloaded images, the same flows run against the stateful fake docker in benchmark-retrieval-scope.test.ts and benchmark-retrieval-scope-harness.test.ts.',
  'packages/worker/test/benchmark-runtime-pins-docker.test.ts':
    'manual opt-in (BENCHMARK_RUNTIME_PINS_DOCKER_TEST=1): needs a locally present composer image and runs a labelled throwaway container to measure the PHP version, removed by exact id; never pulls. The same derivation runs against a fake docker port in benchmark-runtime-pins.test.ts.',
  'packages/worker/test/benchmark-verify-canary-docker.test.ts':
    'manual opt-in (BENCHMARK_VERIFY_CANARY_DOCKER_TEST=1): needs a locally present PHP image (default php:8.3-cli) and runs labelled throwaway containers with network none, removed by exact id; never pulls. The same flows run against a fake docker world in benchmark-verify-canary.test.ts.',
  'packages/worker/test/benchmark-protected-verify-docker.test.ts':
    'manual opt-in (BENCHMARK_PROTECTED_VERIFY_DOCKER_TEST=1): CI runs it only through the workflow_dispatch-only benchmark-php-acceptance.yml with a digest-pinned PHP image; it creates labelled throwaway containers removed by exact id, and the same flows run against a fake docker port in benchmark-protected-verify.test.ts.',
};

const gated = readGated();
const listedFiles = gated.rows.map(({ pkg, file }) => `packages/${pkg}/${file}`).sort();

// Inspect literals and URL pathname predicates without executing repository test code.
function rowRequirements(source, variable, db) {
  const ast = ts.createSourceFile('test.ts', source, ts.ScriptTarget.Latest, true);
  const declarations = new Map();
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      declarations.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(ast);
  const unwrap = (node) => {
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isAsExpression(node)
    )
      node = node.expression;
    return node;
  };
  const readsVariable = (node, seen = new Set()) => {
    node = unwrap(node);
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isIdentifier(node) && declarations.has(node.text))
      return readsVariable(declarations.get(node.text), seen);
    if (node.getText(ast) === `process.env.${variable}`) return true;
    if (ts.isNewExpression(node) && node.expression.getText(ast) === 'URL')
      return (node.arguments ?? []).some((child) => readsVariable(child, seen));
    if (ts.isBinaryExpression(node))
      return readsVariable(node.left, seen) || readsVariable(node.right, seen);
    if (ts.isConditionalExpression(node))
      return readsVariable(node.whenTrue, seen) || readsVariable(node.whenFalse, seen);
    return false;
  };
  const pathname = (node, seen = new Set()) => {
    node = unwrap(node);
    if (seen.has(node)) return undefined;
    seen.add(node);
    if (ts.isIdentifier(node) && declarations.has(node.text))
      return pathname(declarations.get(node.text), seen);
    if (ts.isConditionalExpression(node)) return pathname(node.whenTrue, seen);
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'pathname' &&
      readsVariable(node.expression)
    )
      return `/${db}`;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'slice' &&
      node.arguments.length === 1 &&
      ts.isNumericLiteral(node.arguments[0])
    ) {
      return pathname(node.expression.expression, seen)?.slice(Number(node.arguments[0].text));
    }
    return undefined;
  };
  const rules = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = unwrap(node.expression.expression);
      const method = node.expression.name.text;
      const [argument] = node.arguments;
      const path = pathname(receiver);
      if (
        path !== undefined &&
        ['startsWith', 'endsWith'].includes(method) &&
        argument &&
        ts.isStringLiteral(argument)
      )
        rules.push({ rule: node.getText(ast), ok: path[method](argument.text) });
      if (
        method === 'some' &&
        ts.isArrayLiteralExpression(receiver) &&
        receiver.elements.every(ts.isStringLiteral) &&
        argument &&
        ts.isArrowFunction(argument)
      ) {
        const body = unwrap(argument.body);
        if (
          ts.isCallExpression(body) &&
          ts.isPropertyAccessExpression(body.expression) &&
          body.expression.name.text === 'startsWith' &&
          body.arguments[0]?.getText(ast) === argument.parameters[0]?.name.getText(ast)
        ) {
          const value = pathname(body.expression.expression);
          if (value !== undefined)
            rules.push({
              rule: node.getText(ast),
              ok: receiver.elements.some((prefix) => value.startsWith(prefix.text)),
            });
        }
      }
      if (method === 'test' && ts.isRegularExpressionLiteral(receiver) && argument) {
        const value = pathname(argument);
        const match = /^\/(.*)\/([a-z]*)$/.exec(receiver.text);
        if (value !== undefined && match)
          rules.push({ rule: node.getText(ast), ok: new RegExp(match[1], match[2]).test(value) });
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(
        node.operatorToken.kind,
      )
    ) {
      for (const [left, right] of [
        [node.left, node.right],
        [node.right, node.left],
      ]) {
        const value = pathname(left);
        if (value !== undefined && ts.isStringLiteral(right))
          rules.push({ rule: node.getText(ast), ok: value === right.text });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return rules;
}

// These tests accept any admin database and create their own randomly named tables/stores.
// No source predicate constrains the CI connection database; still require a safe SQL identifier.
const unrestrictedDatabases = {
  'database/test/pg-transaction-fence.test.ts': 'creates randomly named tx_fence tables',
  'shared/test/create-database-race.test.ts': 'creates stores under a random install id',
  'shared/test/global-kb-identifier-tsv.test.ts': 'creates SCRATCH_DB from pid and time',
  'shared/test/global-kb-ensure-bound.test.ts': 'creates SCRATCH_DB from pid and time',
  'worker/test/rag-schema.test.ts': 'creates SCRATCH_DB from pid and time',
};

function checkRow(row) {
  const path = `packages/${row.pkg}/${row.file}`;
  assert.ok(gatedFiles.includes(path), `no environment-gated test file: ${path}`);
  const manifest = JSON.parse(
    readFileSync(join(root, 'packages', row.pkg, 'package.json'), 'utf8'),
  );
  assert.equal(manifest.name, `@haive/${row.pkg}`, `${path}: package column`);
  const source = readFileSync(join(root, path), 'utf8');
  const env = gatedEnvironment(source);
  assert.ok(env.includes(row.var), `${path}: ${row.var} is not a guard environment variable`);
  for (const name of env.filter((name) => name !== row.var))
    assert.ok(gated.stepEnv[name], `${path}: missing additional guard environment ${name}`);
  assert.match(row.db, /^[a-z_][a-z0-9_]*$/, `${path}: unsafe database column`);
  const rules = rowRequirements(source, row.var, row.db);
  assert.ok(
    rules.length || unrestrictedDatabases[`${row.pkg}/${row.file}`],
    `${path}: no database predicate found; add a source-derived rule or reasoned exemption`,
  );
  for (const { rule, ok } of rules)
    assert.ok(ok, `${path}: database ${row.db} violates source predicate ${rule}`);
  // HAIVE_GKB's real-store suites require vector; T266 refuses the app's 5432 port.
  // Validate that routing decision against the test's source, then the declared service image.
  const alternatePort = /\[.*'5432'.*\]\.includes\(new URL\(url\)\.port\)/.test(source);
  const server = env.includes('HAIVE_GKB_TEST_DB_URL') || alternatePort ? 'pgvector' : 'pg';
  assert.equal(row.server, server, `${path}: image column disagrees with source requirements`);
  assert.equal(
    gated.services[server === 'pg' ? 'postgres' : server].image,
    server === 'pg' ? 'postgres:18-alpine' : 'pgvector/pgvector:pg18',
  );
}

// Each column is changed independently on a copy of a row that passes.
describe('all GATED row columns', () => {
  const row = gated.rows[0];
  it('matches every row against its test source', () => gated.rows.forEach(checkRow));
  it('honours the T266 prefix allowlist as well as its database regex', () => {
    const original = gated.rows.find(({ var: name }) => name === 'T266_DATABASE_URL');
    assert.ok(original);
    assert.throws(
      () => checkRow({ ...original, db: 'other_t266_ci' }),
      /violates source predicate/,
    );
  });

  it('rejects wrong env and image columns for every source, and wrong guarded databases', () => {
    for (const original of gated.rows) {
      for (const changed of [
        { ...original, var: 'WRONG_TEST_URL' },
        { ...original, server: original.server === 'pg' ? 'pgvector' : 'pg' },
        { ...original, db: 'unsafe-database' },
        ...(!unrestrictedDatabases[`${original.pkg}/${original.file}`]
          ? [{ ...original, db: 'wrong_database' }]
          : []),
      ])
        assert.throws(() => checkRow(changed), assert.AssertionError);
    }
  });

  for (const [column, value] of [
    ['pkg', 'missing-package'],
    ['file', 'test/missing.test.ts'],
    ['var', 'WRONG_TEST_URL'],
    ['db', 'wrong_database'],
    ['server', row.server === 'pg' ? 'pgvector' : 'pg'],
  ]) {
    it(`rejects an incorrect ${column} column`, () => {
      checkRow(row);
      assert.throws(() => checkRow({ ...row, [column]: value }), assert.AssertionError);
    });
  }
});

describe('environment guard discovery', () => {
  it('keeps the guard env when a test shadows its variable', () => {
    assert.deepEqual(
      gatedEnvironment(`
        const url = process.env.PG_URL;
        describe.skipIf(!url)('suite', () => {
          it('case', () => { const url = 'fixture'; });
        });
      `),
      ['PG_URL'],
    );
  });

  it('follows aliases, combined guards and direct env reads under test or src', () => {
    assert.deepEqual(
      gatedEnvironment(`
        const url = process.env.PG_URL;
        const alias = url;
        const redis = process.env['CACHE_URL'];
        describe.skipIf(!alias || !redis)('store', () => {});
        it.runIf(process.env.LOCAL_STORE)('direct', () => {});
      `),
      ['CACHE_URL', 'LOCAL_STORE', 'PG_URL'],
    );
  });
  it('ignores unrelated env reads and uid or tool gates', () => {
    assert.deepEqual(
      gatedEnvironment(`
        const url = process.env.UNRELATED_URL;
        describe.runIf(process.getuid?.() === 0)('root', () => {});
        it.skipIf(!have('unzip'))('tool', () => {});
      `),
      [],
    );
  });
});

describe('the environment-gated list in ci.yml', () => {
  it('lists every file exactly once', () => {
    assert.equal(new Set(listedFiles).size, listedFiles.length, 'duplicate GATED test row');
  });

  // The tests around this one each check a part of it; compared whole, a failure shows every difference.
  it('is exactly the gated test files that are not exempt', () => {
    assert.deepEqual(
      listedFiles,
      gatedFiles.filter((file) => !Object.hasOwn(exemptions, file)),
    );
  });

  it('has a row or an explicit exemption for every gated test file', () => {
    assert.deepEqual(
      gatedFiles.filter((file) => !listedFiles.includes(file) && !Object.hasOwn(exemptions, file)),
      [],
      'environment-gated test files with no GATED row or explicit exemption',
    );
  });

  it('has no stale rows or exemptions', () => {
    for (const file of [...listedFiles, ...Object.keys(exemptions)])
      assert.ok(gatedFiles.includes(file), `no environment-gated test file: ${file}`);
    for (const [file, reason] of Object.entries(exemptions)) {
      assert.ok(reason.trim(), `missing exemption reason: ${file}`);
      assert.ok(!listedFiles.includes(file), `exempt file duplicated in GATED: ${file}`);
    }
  });

  it('runs every exempt Redis file in an existing workflow with its guard environment', () => {
    const steps = readdirSync(join(root, '.github', 'workflows'))
      .filter((name) => /\.ya?ml$/.test(name))
      .flatMap((name) => Object.values(readWorkflow(name).jobs))
      .flatMap((job) =>
        (job.steps ?? []).map((step) => ({ ...step, env: { ...job.env, ...step.env } })),
      );
    for (const file of Object.keys(exemptions).filter(
      (file) =>
        ![
          'packages/worker/test/codex-private-home-docker.test.ts',
          'packages/worker/test/codex-refresh-trigger-docker.test.ts',
          'packages/worker/test/benchmark-cohort-installed.test.ts',
          'packages/worker/test/module-source-pin.test.ts',
          'packages/worker/test/owned-invocation-docker.test.ts',
          'packages/worker/test/transport-policy-image.test.ts',
          'packages/worker/test/exec-core-boundary-mounts.test.ts',
          'packages/worker/test/benchmark-runtime-evidence-docker.test.ts',
          'packages/worker/test/benchmark-credential-broker-docker.test.ts',
          'packages/worker/test/benchmark-judge-tools-off-docker.test.ts',
          'packages/worker/test/egress-gateway-docker.test.ts',
          'packages/worker/test/benchmark-child-run-docker.test.ts',
          'packages/worker/test/benchmark-production-judge-docker.test.ts',
          'packages/worker/test/benchmark-production-runtime-root-docker.test.ts',
          'packages/worker/test/benchmark-egress-gateway-docker.test.ts',
          'packages/worker/test/benchmark-private-postgres-docker.test.ts',
          'packages/worker/test/benchmark-observation-docker.test.ts',
          'packages/worker/test/benchmark-observation-exec-docker.test.ts',
          'packages/worker/test/benchmark-production-port-docker.test.ts',
          'packages/worker/test/benchmark-retrieval-docker.test.ts',
          'packages/worker/test/benchmark-verify-canary-docker.test.ts',
          'packages/worker/test/benchmark-runtime-pins-docker.test.ts',
        ].includes(file),
    )) {
      const [, pkg, ...rel] = file.split('/');
      const env = gatedEnvironment(readFileSync(join(root, file), 'utf8'));
      assert.ok(
        steps.some(
          (step) =>
            step.run?.includes(`--filter @haive/${pkg} exec vitest run ${rel.join('/')}`) &&
            env.every((name) => step.env?.[name]),
        ),
        `exempt file has no workflow invocation with its guard environment: ${file}`,
      );
    }
    // The Docker control runs through `docker run <image> ... vitest run`, not the pnpm filter.
    const pin = 'packages/worker/test/module-source-pin.test.ts';
    const pinEnv = gatedEnvironment(readFileSync(join(root, pin), 'utf8'));
    assert.ok(
      steps.some(
        (step) =>
          step.run?.includes('vitest run --root . test/module-source-pin.test.ts') &&
          // The test's guard demands exactly 'true'.
          pinEnv.every((name) => step.run.includes(`-e ${name}=true`)),
      ),
      `exempt file has no workflow invocation with its guard environment: ${pin}`,
    );
  });
});

it('runs the snapshot control in compose-boot with worker tooling, shared bind paths and an image wait', () => {
  const job = readWorkflow('ci.yml').jobs['compose-boot'];
  const step = job.steps.find((s) => s.name === 'Committed snapshot read-only mounts');
  assert.ok(step.run.includes('docker image inspect haive-cli-sandbox:latest'));
  assert.ok(step.run.includes('--volumes-from haive-worker'));
  assert.ok(step.run.includes('-e SNAPSHOT_SANDBOX_TEST_IMAGE=haive-cli-sandbox:latest'));
  assert.ok(step.run.includes('vitest run --root . test/exec-core-boundary-mounts.test.ts'));
  assert.ok(!step.run.includes('pnpm --filter'));
});
