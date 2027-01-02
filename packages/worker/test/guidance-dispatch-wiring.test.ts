import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const parse = (rel: string): ts.SourceFile =>
  ts.createSourceFile(
    rel,
    readFileSync(new URL(`../src/step-engine/${rel}`, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );

function find<T extends ts.Node>(root: ts.Node, match: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (match(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

const callsTo =
  (name: string) =>
  (node: ts.Node): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;

function functionNamed(source: ts.SourceFile, name: string): ts.FunctionDeclaration {
  const [fn, ...rest] = find(
    source,
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  expect(fn, `function ${name}`).toBeDefined();
  expect(rest).toHaveLength(0);
  return fn!;
}

/** The initializer node of an object literal's property; a shorthand property is its own name. */
function propNode(node: ts.Node | undefined, name: string): ts.Node | undefined {
  expect(node && ts.isObjectLiteralExpression(node)).toBe(true);
  for (const property of (node as ts.ObjectLiteralExpression).properties) {
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name)
      return property.name;
    if (ts.isPropertyAssignment(property) && property.name.getText() === name)
      return property.initializer;
  }
  return undefined;
}

/** Property name to initializer text. */
function props(node: ts.Node | undefined, source: ts.SourceFile): Record<string, string> {
  expect(node && ts.isObjectLiteralExpression(node)).toBe(true);
  const out: Record<string, string> = {};
  for (const property of (node as ts.ObjectLiteralExpression).properties) {
    if (ts.isShorthandPropertyAssignment(property)) out[property.name.text] = property.name.text;
    else if (ts.isPropertyAssignment(property))
      out[property.name.getText(source)] = property.initializer.getText(source);
  }
  return out;
}

const IDENTITY = {
  taskStepId: 'current.id',
  round: 'current.round',
  rerunGeneration: 'current.rerunGeneration ?? 0',
};

describe('learned guidance reaches the singleton dispatch it records', () => {
  const source = parse('step-runner.ts');
  const phase = functionNamed(source, 'resolveLlmPhase');

  it('passes the captured dispatch identity from the step runner to learned guidance', () => {
    const calls = find(phase, callsTo('augmentPromptWithLearnedGuidance'));
    expect(calls).toHaveLength(1);
    const args = calls[0]!.arguments;
    expect(args.slice(0, 4).map((arg) => arg.getText(source))).toEqual([
      'db',
      'params.taskId',
      'stepDef.metadata.id',
      'p',
    ]);
    expect(args).toHaveLength(5);
    expect(args[4]!.getText(source)).toBe('guidance');
    const [guidance] = find(
      phase,
      (node): node is ts.VariableDeclaration =>
        ts.isVariableDeclaration(node) && node.name.getText(source) === 'guidance',
    );
    const init = guidance!.initializer!;
    expect(callsTo('pendingGuidance')(init)).toBe(true);
    expect(props((init as ts.CallExpression).arguments[0], source)).toEqual(IDENTITY);
    const [record] = find(
      phase,
      (node): node is ts.CallExpression =>
        ts.isCallExpression(node) && node.expression.getText(source) === 'guidance.record',
    );
    const insert = find(phase, callsTo('insertDispatchRun'))[0]!;
    for (const name of [
      'resolveTaskDispatch',
      'enforceLocalModelGuard',
      'deferPreFormContinuation',
    ]) {
      const last = find(phase, callsTo(name))
        .filter((call) => call.end < insert.pos)
        .at(-1);
      expect(record!.pos, name).toBeGreaterThan(last!.end);
    }
    expect(record?.arguments[0]?.getText(source)).toBe('plan.providerName');
    expect(record!.end).toBeLessThan(insert.pos);
  });

  it('assigns the augmented prompt to the variable the provider plan is made from', () => {
    const augment = find(phase, callsTo('augmentSingletonPrompt'));
    expect(augment).toHaveLength(1);
    const call = augment[0]!;
    expect(call.arguments[0]!.getText(source)).toBe('prompt');
    // `prompt = await augmentSingletonPrompt(prompt, ...)`: the result must not be dropped or
    // kept under another name, or the event would name lessons the agent never received.
    const assignment = call.parent.parent;
    expect(ts.isAwaitExpression(call.parent)).toBe(true);
    expect(ts.isBinaryExpression(assignment)).toBe(true);
    const binary = assignment as ts.BinaryExpression;
    expect(binary.operatorToken.kind).toBe(ts.SyntaxKind.EqualsToken);
    expect(binary.left.getText(source)).toBe('prompt');
    // The learned-guidance reader is one of the readers that call applies, in order.
    expect(propNode(call.arguments[1], 'guidance')?.getText(source)).toContain(
      'augmentPromptWithLearnedGuidance(',
    );

    // The request's prompt comes from the shared request builder: the step runner hands it the
    // augmented prompt as `text`, and the builder puts `text` in `input.prompt`.
    const plans = find(phase, callsTo('resolveTaskDispatch'));
    expect(plans).toHaveLength(1);
    const request = plans[0]!.arguments[2];
    expect(request && ts.isObjectLiteralExpression(request)).toBe(true);
    const builders = (request as ts.ObjectLiteralExpression).properties.filter(
      (property): property is ts.SpreadAssignment =>
        ts.isSpreadAssignment(property) && callsTo('llmRequestFields')(property.expression),
    );
    expect(builders).toHaveLength(1);
    const builderArgs = (builders[0]!.expression as ts.CallExpression).arguments[1];
    expect(propNode(builderArgs, 'text')?.getText(source)).toBe('prompt');
    expect(propNode(request, 'input')).toBeUndefined();

    const seam = parse('dispatch-request.ts');
    const builder = functionNamed(seam, 'llmRequestFields');
    const returned = find(builder, (node): node is ts.ReturnStatement =>
      ts.isReturnStatement(node),
    );
    expect(returned).toHaveLength(1);
    const input = propNode(returned[0]!.expression, 'input');
    expect(propNode(input, 'prompt')?.getText(seam)).toBe('args.text');
  });

  it('derives every later write to the prompt from the augmented one', () => {
    const writes = find(
      phase,
      (node): node is ts.BinaryExpression =>
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.left.getText(source) === 'prompt',
    );
    expect(writes.length).toBeGreaterThan(0);
    // The claim-notice retry loop rebuilds the prompt from a const copy taken after augmentation.
    // A copy taken before it (the plan chat's base prompt) never counts as derived.
    const augment = find(phase, callsTo('augmentSingletonPrompt'))[0]!;
    const names = new Set([
      'prompt',
      ...constCopiesOf('prompt')
        .filter((copy) => copy.pos > augment.end)
        .map((copy) => copy.name.getText(source)),
    ]);
    for (const write of writes) {
      const reads = find(
        write.right,
        (node): node is ts.Identifier => ts.isIdentifier(node) && names.has(node.text),
      );
      expect(reads, write.getText(source)).not.toHaveLength(0);
    }
  });

  it('records the invocation on the step row the guidance identity names, with that prompt', () => {
    const inserts = find(phase, callsTo('insertDispatchRun'));
    expect(inserts).toHaveLength(1);
    const insert = inserts[0]!;
    expect(insert.arguments[2]!.getText(source)).toBe(IDENTITY.taskStepId);
    const row = props(insert.arguments[4], source);
    expect(row.taskStepId).toBe(IDENTITY.taskStepId);
    // A const alias of the plan keeps its narrowed type inside the insert closure.
    const owners = ['plan', ...constCopiesOf('plan').map((copy) => copy.name.getText(source))];
    const owner = String(row.prompt).split('.')[0]!;
    expect(owners).toContain(owner);
    expect(row.prompt).toBe(`${owner}.effectivePrompt ?? unsealPersonaMarkers(prompt)`);
  });

  function constCopiesOf(name: string): ts.VariableDeclaration[] {
    return find(
      phase,
      (node): node is ts.VariableDeclaration =>
        ts.isVariableDeclaration(node) &&
        node.initializer?.getText(source) === name &&
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0,
    );
  }
});
