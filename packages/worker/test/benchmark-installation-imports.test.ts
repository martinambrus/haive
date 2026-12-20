import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const worker = fileURLToPath(new URL('../src/', import.meta.url));
// The pre-regression epoch loaded installation-measurement -> cohort-inventory only, plus
// node builtins and the two installed leaf subpaths below. The root constant adds no execution IO.
const localModules = new Set([
  'benchmark/installation-measurement.ts',
  'benchmark/cohort-inventory.ts',
  'installation-root.ts',
]);
const installedLeaves = new Set(['@haive/shared/fs-safe', '@haive/module-benchmarks/pack-codec']);

it('the installation epoch loads only the inventory graph before measuring execution modules', () => {
  const visited = new Set<string>();
  const forbidden: string[] = [];
  const walkModule = (rel: string): void => {
    if (visited.has(rel)) return;
    visited.add(rel);
    const source = ts.createSourceFile(
      rel,
      readFileSync(path.join(worker, rel), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const follow = (specifier: string): void => {
      if (isBuiltin(specifier) || installedLeaves.has(specifier)) return;
      if (specifier.startsWith('.')) {
        const target = path.posix.normalize(
          path.posix.join(path.posix.dirname(rel), specifier.replace(/\.js$/, '.ts')),
        );
        if (localModules.has(target)) {
          walkModule(target);
          return;
        }
      }
      forbidden.push(`${rel} -> ${specifier}`);
    };
    const walk = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const typeOnly = ts.isImportDeclaration(node)
          ? node.importClause?.isTypeOnly ||
            (node.importClause?.namedBindings &&
              ts.isNamedImports(node.importClause.namedBindings) &&
              !node.importClause.name &&
              node.importClause.namedBindings.elements.every((item) => item.isTypeOnly))
          : node.isTypeOnly;
        if (!typeOnly) follow(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = node.arguments[0];
        if (specifier && ts.isStringLiteral(specifier)) follow(specifier.text);
        else forbidden.push(`${rel} -> nonliteral import`);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  };
  walkModule('benchmark/installation-measurement.ts');
  expect(forbidden).toEqual([]);
  expect([...visited].sort()).toEqual([...localModules].sort());
});
