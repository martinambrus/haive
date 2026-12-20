import { readFile } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { measureCohort } from '../src/benchmark/cohort-measurement.js';
import { cohortFixture, PRIVATE } from './support/benchmark-cohort-fixture.js';
import { removeRuntimeTemplate } from './support/benchmark-runtime-plan-fixture.js';
import { getObject, putObject } from '../src/benchmark/manifest-inputs.js';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await Promise.all(cleanups.splice(0).map((f) => f()));
});
afterAll(removeRuntimeTemplate);
async function setup() {
  const s = await cohortFixture();
  cleanups.push(s.release);
  return s;
}
const measure = (s: Awaited<ReturnType<typeof setup>>) =>
  measureCohort(s.pack, 'triage-a', s.runtime, s.vendorDir, s.deps);

describe('measurement boundaries', () => {
  it('makes no network, execution or store call with real synthetic planning and grading derivations', async () => {
    const s = await setup();
    const calls: string[] = [];
    const trap = (name: string) => () => {
      calls.push(name);
      throw new Error(PRIVATE);
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(trap('fetch'));
    vi.spyOn(net, 'connect').mockImplementation(trap('net') as never);
    vi.spyOn(http, 'request').mockImplementation(trap('http') as never);
    vi.spyOn(https, 'request').mockImplementation(trap('https') as never);
    vi.spyOn(childProcess, 'spawn').mockImplementation(trap('spawn') as never);
    vi.spyOn(childProcess, 'execFile').mockImplementation(trap('execFile') as never);
    syncBuiltinESMExports();
    const measured = await measure(s);
    expect(measured.attested).toBe(true);
    expect(calls).toEqual([]);
  });
  it('preserves calibration and vendor refusals without execution', async () => {
    const s = await setup();
    const tests = getObject(s.pack.objects, s.pack.manifest.key.tests) as any;
    delete tests.controls.calibration;
    s.pack.manifest.key.tests = putObject(s.pack.objects, tests);
    s.reseal();
    await expect(measure(s)).rejects.toMatchObject({
      code: 'judge_plan_refused',
      detail: 'not_calibratable',
    });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(s.vendorDir, 'autoload.php'), 'changed vendor');
    await expect(measure(s)).rejects.toMatchObject({ code: 'vendor_mismatch' });
  });
  it('uses the existing vendor walk with a small injected limit', async () => {
    const s = await setup();
    s.deps.vendorLimits = { entries: 0 };
    await expect(measure(s)).rejects.toMatchObject({ code: 'limit' });
  });
  it('refuses corrupt portable, source, instruction and frozen-identity bindings', async () => {
    for (const kind of ['tree', 'source', 'instruction', 'image', 'rules'] as const) {
      const s = await setup();
      if (kind === 'tree') s.preparation.treeBefore.hash = 'f'.repeat(64);
      if (kind === 'source') s.pack.manifest.inputs.fixtures[0]!.stepSourceHash = 'f'.repeat(64);
      if (kind === 'instruction')
        s.preparation.instructionScans.push(s.preparation.instructionScans[0]!);
      if (kind === 'image') s.preparation.readSet.runtime.image = 'sha256:' + 'f'.repeat(64);
      if (kind === 'rules') s.runtime.contestant.provider.rulesContent = PRIVATE;
      s.reseal();
      let error: any;
      try {
        await measure(s);
      } catch (e) {
        error = e;
      }
      expect(error, kind).toBeDefined();
      expect(error.message).not.toContain(PRIVATE);
      expect(error.message).not.toContain(s.root);
    }
  });
  it('does not log, stream, open stores or directly execute from measurement modules', async () => {
    const files = ['cohort-inventory', 'cohort-measurement', 'cohort-check', 'runtime-cohort'];
    for (const name of files) {
      const filename = new URL(`../src/benchmark/${name}.ts`, import.meta.url);
      const text = await readFile(filename, 'utf8');
      const ast = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
      const bad: string[] = [];
      const visit = (node: ts.Node) => {
        if (
          ts.isImportDeclaration(node) &&
          ts.isStringLiteral(node.moduleSpecifier) &&
          /^(node:)?(?:fs|net|http|https|child_process)(?:\/|$)/.test(node.moduleSpecifier.text)
        )
          bad.push(node.moduleSpecifier.text);
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const expression = node.expression.getText(ast);
          if (
            /^(?:console|logger)\.|^process\.(?:stdout|stderr)|(?:openStore|openRunRuntime|createDatabase|createDockerPort|createObservationPort|runJudgeObservation|executeCliSpec)$/.test(
              expression,
            )
          )
            bad.push(expression);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
      expect(bad, name).toEqual([]);
    }
  });
});
