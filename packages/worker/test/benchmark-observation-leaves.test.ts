import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const dir = path.resolve(import.meta.dirname, '../src/benchmark');
const LEAVES = [
  'owned-call.ts',
  'private-postgres.ts',
  'observation-resources.ts',
  'scope-repo.ts',
  'docker-context.ts',
  'observation-identity.ts',
  'observation-recovery.ts',
  'retrieval-config.ts',
  'retrieval-store.ts',
  'retrieval-scope.ts',
  'retrieval-delivery.ts',
  'retrieval-run.ts',
  'retrieval-main.ts',
];
const FORBIDDEN_IMPORT =
  /exec-core|invocation-kernel|cli-adapters|dispatcher|step-engine|(^|\/)judge-[a-z-]+\.js$/;
const FORBIDDEN_CALLS = new Set([
  'acquire',
  'finish',
  'runInSandbox',
  'executePreparedInvocation',
  'fetch',
]);

function scan(file: string) {
  const text = readFileSync(path.join(dir, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2024, true);
  const imports: string[] = [];
  const calls: string[] = [];
  const strings: string[] = [];
  const visit = (node: ts.Node) => {
    // a type-only import is erased: it cannot load the module
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.importClause?.isTypeOnly
    )
      imports.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteral(node.arguments[0]!)
      )
        imports.push(node.arguments[0].text);
      const callee = node.expression;
      if (ts.isIdentifier(callee)) calls.push(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) calls.push(callee.name.text);
    }
    if (ts.isStringLiteralLike(node)) strings.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, calls, strings };
}

describe('the PR 5a leaves', () => {
  it.each(LEAVES)('%s reaches no execution family, lease or network call', (file) => {
    const found = scan(file);
    for (const spec of found.imports)
      expect(spec, `${file}: ${spec}`).not.toMatch(FORBIDDEN_IMPORT);
    for (const call of found.calls)
      expect(FORBIDDEN_CALLS.has(call), `${file}: ${call}()`).toBe(false);
  });

  it('the scan sees what it is meant to see', () => {
    expect(scan('observation-recovery.ts').imports).toContain('./credential-broker.js');
    expect(scan('observation-recovery.ts').calls).toContain('recover');
  });

  it.each(['bench-commands.ts', 'bench-runtime.ts'])(
    '%s adds no gateway or retrieval preflight refusal',
    (file) => {
      for (const s of scan(file).strings) expect(s).not.toMatch(/^(gateway|retrieval)_unwired$/);
    },
  );
});
