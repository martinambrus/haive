import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('passes the captured dispatch identity from the step runner to learned guidance', () => {
  const source = ts.createSourceFile(
    'step-runner.ts',
    readFileSync(new URL('../src/step-engine/step-runner.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const calls: ts.CallExpression[] = [];
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'augmentPromptWithLearnedGuidance'
    )
      calls.push(node);
    ts.forEachChild(node, visit);
  }
  const phase = source.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'resolveLlmPhase',
  );
  expect(phase).toBeDefined();
  visit(phase!);
  expect(calls).toHaveLength(1);
  const args = calls[0]!.arguments;
  expect(args.slice(0, 4).map((arg) => arg.getText(source))).toEqual([
    'db',
    'params.taskId',
    'stepDef.metadata.id',
    'p',
  ]);
  expect(args).toHaveLength(5);
  const dispatch = args[4]!;
  expect(ts.isObjectLiteralExpression(dispatch)).toBe(true);
  if (!ts.isObjectLiteralExpression(dispatch)) return;
  expect(
    Object.fromEntries(
      dispatch.properties.map((property) => {
        expect(ts.isPropertyAssignment(property)).toBe(true);
        const assignment = property as ts.PropertyAssignment;
        return [assignment.name.getText(source), assignment.initializer.getText(source)];
      }),
    ),
  ).toEqual({
    taskStepId: 'current.id',
    round: 'current.round',
    rerunGeneration: 'current.rerunGeneration ?? 0',
  });
});
