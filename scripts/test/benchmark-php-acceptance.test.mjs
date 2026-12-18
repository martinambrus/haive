import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { readWorkflow } from './workflow.mjs';

const FILE = 'benchmark-php-acceptance.yml';
const TEST = 'benchmark-protected-verify-docker.test.ts';
const workflowsDir = new URL('../../.github/workflows/', import.meta.url);
const text = (name) => readFileSync(new URL(name, workflowsDir), 'utf8');
const workflow = readWorkflow(FILE);
const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);

describe('the opt-in PHP acceptance workflow', () => {
  it('runs on manual dispatch only, with a required image input', () => {
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
    assert.equal(workflow.on.workflow_dispatch.inputs.image.required, 'true');
  });

  it('is never part of the default run', () => {
    for (const name of readdirSync(workflowsDir).filter((name) => name !== FILE)) {
      const source = text(name);
      assert.ok(!source.includes('benchmark-php-acceptance'), `${name} names the workflow`);
      assert.ok(!source.includes(TEST), `${name} runs the Docker control`);
      assert.ok(
        !source.includes('BENCHMARK_PROTECTED_VERIFY_DOCKER_TEST'),
        `${name} sets the control's opt-in variable`,
      );
    }
  });

  it('preloads only an image pinned by digest', () => {
    const preload = steps.find((step) => step.name === 'Preload the pinned image');
    assert.ok(preload, 'no preload step');
    const pattern = new RegExp(preload.env.IMAGE_PATTERN);
    const digest = 'a'.repeat(64);
    for (const ok of [`php@sha256:${digest}`, `docker.io/library/php:8.3-cli@sha256:${digest}`])
      assert.ok(pattern.test(ok), ok);
    for (const bad of [
      'php:8.3-cli',
      'php@sha256:abc',
      `php@sha256:${digest}\nrm`,
      `php@sha256:${digest} --privileged`,
      `-v/:/host@sha256:${digest}`,
    ])
      assert.ok(!pattern.test(bad), bad);
    const check = preload.run.indexOf('[[ ! "$IMAGE" =~ $IMAGE_PATTERN ]]');
    assert.ok(check >= 0, 'the step does not refuse an image that misses the pattern');
    assert.ok(
      preload.run.indexOf('docker pull') > check,
      'the image is pulled before it is checked',
    );
    assert.ok(preload.run.includes('set -euo pipefail'), 'a failed substitution would not stop it');
  });

  it('never interpolates an input into a script and keeps the token read-only', () => {
    for (const step of steps.filter((step) => step.run))
      assert.ok(!/\$\{\{\s*inputs\./.test(step.run), `${step.name} interpolates an input`);
    assert.deepEqual(workflow.permissions, { contents: 'read' });
  });

  it('runs the control with its opt-in variable and fails a skipped or failed control', () => {
    assert.equal(workflow.jobs['php-verifier'].env.BENCHMARK_PROTECTED_VERIFY_DOCKER_TEST, '1');
    const run = steps.find((step) => step.name === 'Run the opt-in control');
    assert.ok(run?.run.includes(`test/${TEST}`), 'the control file is not run');
    assert.ok(run.run.includes('set -euo pipefail'), 'a failed vitest run would not stop it');
    for (const counter of [
      'numPassedTests > 0',
      'numFailedTests === 0',
      'numPendingTests === 0',
      'numTodoTests === 0',
    ])
      assert.ok(run.run.includes(counter), `the report check lacks ${counter}`);
  });

  it('pins every action by commit', () => {
    for (const step of steps.filter((step) => step.uses))
      assert.match(step.uses, /@[0-9a-f]{40}$/, step.uses);
  });
});
