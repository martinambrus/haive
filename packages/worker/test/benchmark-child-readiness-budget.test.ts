import { readdir, readFile } from 'node:fs/promises';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { OBSERVATION_PORT_TIMEOUTS } from '../src/benchmark/observation-port.js';

const files = [
  'benchmark-runtime-db.test.ts',
  'benchmark-observation-exec-docker.test.ts',
  'benchmark-production-judge-docker.test.ts',
  'benchmark-production-port-docker.test.ts',
];
const readyBudget = OBSERVATION_PORT_TIMEOUTS.childReadyMs;
const parse = (text: string) =>
  ts.createSourceFile('budget.ts', text, ts.ScriptTarget.Latest, true);
function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
function budgetReader(source: ts.SourceFile): (node: ts.Node | undefined) => number {
  const constants = new Map<string, ts.Expression>();
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      constants.set(node.name.text, node.initializer);
  });
  const value = (node: ts.Node | undefined): number => {
    if (!node) return NaN;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (node.getText(source) === 'OBSERVATION_PORT_TIMEOUTS.childReadyMs') return readyBudget;
    if (ts.isIdentifier(node)) return value(constants.get(node.text));
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken)
        return value(node.left) + value(node.right);
      if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken)
        return value(node.left) * value(node.right);
    }
    return NaN;
  };
  return value;
}

it('lists every benchmark file that launches a real scanning observation child', async () => {
  const scanning: string[] = [];
  for (const file of await readdir(new URL('.', import.meta.url))) {
    if (
      !/^benchmark-.*\.test\.ts$/.test(file) ||
      file === 'benchmark-child-readiness-budget.test.ts'
    )
      continue;
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    // The preflight row uses unreachable stores and refuses before measurement. Child-send and
    // child-run launch generated probe scripts; the runner/factory unit rows inject fake collectors.
    if (
      (text.includes('launchObservationChild({') && text.includes('...resolveChildEntry()')) ||
      (text.includes('describe.skipIf(!enabled)') &&
        /\b(buildProductionJudgeOptions|createProductionObservationPort)\(/.test(text))
    )
      scanning.push(file);
  }
  expect(scanning.sort()).toEqual([...files].sort());
});

it.each(files)('%s budgets every real-child readiness site and enclosing test', async (file) => {
  const source = parse(await readFile(new URL(file, import.meta.url), 'utf8'));
  const value = budgetReader(source);
  const budgets: ts.PropertyAssignment[] = [];
  const scanningTests: ts.CallExpression[] = [];
  walk(source, (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ['readyMs', 'childReadyMs'].includes(node.name.getText(source))
    )
      budgets.push(node);
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'it' &&
      /\b(lifecycle|launchObservationChild|buildWorld|runSlot)\(|options\.runChild!\(/.test(
        node.arguments[1]?.getText(source) ?? '',
      )
    )
      scanningTests.push(node);
  });
  expect(budgets.length).toBeGreaterThan(0);
  for (const budget of budgets)
    expect(value(budget.initializer), budget.getText(source)).toBe(readyBudget);
  expect(scanningTests.length).toBeGreaterThan(0);
  for (const test of scanningTests)
    expect(value(test.arguments[2]), test.arguments[0]?.getText(source)).toBeGreaterThan(
      readyBudget,
    );
});

it.each(['benchmark-production-judge-docker.test.ts', 'benchmark-production-port-docker.test.ts'])(
  '%s measures the controller installation once, in a separately budgeted beforeAll',
  async (file) => {
    const source = parse(await readFile(new URL(file, import.meta.url), 'utf8'));
    const value = budgetReader(source);
    const measurements: ts.CallExpression[] = [];
    walk(source, (node) => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'measureInstallation')
        measurements.push(node);
    });
    expect(measurements).toHaveLength(1);
    let hook: ts.Node | undefined = measurements[0];
    while (hook && !(ts.isCallExpression(hook) && hook.expression.getText(source) === 'beforeAll'))
      hook = hook.parent;
    expect(hook, 'measurement belongs to beforeAll').toBeDefined();
    expect(value((hook as ts.CallExpression | undefined)?.arguments[1])).toBeGreaterThan(
      readyBudget,
    );
  },
);
