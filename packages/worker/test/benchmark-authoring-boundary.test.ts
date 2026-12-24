import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// `bench key-verification` and `bench verify-canary` handle key text the caller must never see. Their
// modules print nothing themselves (the handlers print one line of hashes or counts), log nothing and
// import no execution family; a runtime hygiene control cannot see a `console` call (vitest owns it),
// so the source is pinned here.
const dir = path.resolve(import.meta.dirname, '../src/benchmark');
const AUTHORING = [
  'authoring-shared.ts',
  'key-verification.ts',
  'key-plan-refs.ts',
  'key-calibration.ts',
  'verify-canary.ts',
  'judge-evidence-authoring.ts',
];
const FORBIDDEN_IMPORT =
  /exec-core|invocation-kernel|cli-adapters|credential-broker|\/sandbox\/|\/queues\/|dispatcher|step-engine|^postgres$|^ioredis$/;

function scan(file: string) {
  const sf = ts.createSourceFile(
    file,
    readFileSync(path.join(dir, file), 'utf8'),
    ts.ScriptTarget.ES2024,
    true,
  );
  const imports: { spec: string; dynamic: boolean }[] = [];
  const identifiers = new Set<string>();
  const processStreams: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
      imports.push({ spec: node.moduleSpecifier.text, dynamic: false });
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      ts.isStringLiteral(node.arguments[0]!)
    )
      imports.push({ spec: node.arguments[0].text, dynamic: true });
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process' &&
      ['stdout', 'stderr'].includes(node.name.text)
    )
      processStreams.push(`process.${node.name.text}`);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, identifiers, processStreams };
}

describe('authoring commands: source boundaries', () => {
  it.each(AUTHORING)('%s writes to no stream and logs nothing', (file) => {
    const { identifiers, processStreams } = scan(file);
    expect([...identifiers].filter((name) => name === 'console' || name === 'logger')).toEqual([]);
    expect(processStreams).toEqual([]);
  });

  it.each(AUTHORING)('%s imports no execution family, postgres or redis', (file) => {
    for (const { spec } of scan(file).imports)
      expect(spec, `${file}: ${spec}`).not.toMatch(FORBIDDEN_IMPORT);
  });

  it('bench-commands reaches the authoring modules only through a dynamic import', () => {
    const { imports } = scan('bench-commands.ts');
    for (const spec of [
      './key-verification.js',
      './key-plan-refs.js',
      './key-calibration.js',
      './verify-canary.js',
    ]) {
      const found = imports.filter((i) => i.spec === spec);
      expect(found.length, spec).toBeGreaterThan(0);
      expect(
        found.every((i) => i.dynamic),
        spec,
      ).toBe(true);
    }
  });
});
