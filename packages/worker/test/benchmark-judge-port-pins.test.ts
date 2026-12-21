import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { productionBenchDeps } from '../src/benchmark/bench-runtime.js';
import { JUDGE_OUTCOME_MAX_BYTES, JUDGE_PORT_TIMEOUTS } from '../src/benchmark/judge-port.js';
import { OBSERVATION_PORT_TIMEOUTS } from '../src/benchmark/observation-port.js';

const WORKER = fileURLToPath(new URL('..', import.meta.url));
const ROOT = path.resolve(WORKER, '../..');
const BENCH = path.join(WORKER, 'src/benchmark');
const JUDGE_PORT = path.join(BENCH, 'judge-port.ts');

const parse = (text: string): ts.SourceFile =>
  ts.createSourceFile('pin.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const read = (file: string): string => readFileSync(file, 'utf8');

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

// ---- control 5: exactly one runChild call, in a straight line ----

const calleeName = (e: ts.Expression): string => {
  if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) return calleeName(e.expression);
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return `${calleeName(e.expression)}.${e.name.text}`;
  return '';
};
const RUN_CHILD = /(^|\.)runChild(\.(call|apply|bind))?$/;

/** Every call of `runChild` (also through .call/.apply/.bind), and where each one sits. */
function runChildSites(text: string): Array<{ problems: string[] }> {
  const sites: Array<{ problems: string[] }> = [];
  walk(parse(text), (n) => {
    if (!ts.isCallExpression(n) || !RUN_CHILD.test(calleeName(n.expression))) return;
    const problems: string[] = [];
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (ts.isIterationStatement(p, false)) problems.push('loop');
      if (ts.isCatchClause(p)) problems.push('catch');
      const holder = p.parent;
      if (
        (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) &&
        holder &&
        (ts.isCallExpression(holder) || ts.isNewExpression(holder)) &&
        holder.arguments?.includes(p as ts.Expression)
      ) {
        problems.push('callback');
      }
    }
    sites.push({ problems });
  });
  return sites;
}

describe('C5 the single send is one straight call', () => {
  it('judge-port.ts has exactly one runChild call, outside every loop, catch clause and callback', () => {
    const sites = runChildSites(read(JUDGE_PORT));
    expect(sites).toHaveLength(1);
    expect(sites[0]!.problems).toEqual([]);
  });

  describe('the pin sees what it forbids (controls on synthetic sources)', () => {
    const wrap = (body: string) => `export async function execute(opts: any) { ${body} }`;
    it('accepts one awaited call, a guard on its existence and a try block', () => {
      const sites = runChildSites(
        wrap(
          'if (!opts.runChild) throw new Error("x"); try { return await opts.runChild!(a, b); } finally { done(); }',
        ),
      );
      expect(sites).toEqual([{ problems: [] }]);
    });
    it('accepts an immediately invoked function that is not a callback argument', () => {
      expect(runChildSites(wrap('return (async () => opts.runChild(a))();'))).toEqual([
        { problems: [] },
      ]);
    });
    it.each([
      ['a for loop', 'for (let i = 0; i < 2; i += 1) await opts.runChild(a);', 'loop'],
      ['a while loop', 'while (true) { await opts.runChild(a); }', 'loop'],
      ['a for-of loop', 'for (const x of xs) await opts.runChild(x);', 'loop'],
      ['a catch clause', 'try { await go(); } catch { await opts.runChild(a); }', 'catch'],
      ['a then callback', 'return Promise.resolve().then(() => opts.runChild(a));', 'callback'],
      ['a map callback', 'return xs.map(function (x) { return opts.runChild(x); });', 'callback'],
      ['a promise executor', 'return new Promise((r) => r(opts.runChild(a)));', 'callback'],
    ])('flags a call in %s', (_n, body, problem) => {
      const sites = runChildSites(wrap(body));
      expect(sites).toHaveLength(1);
      expect(sites[0]!.problems).toContain(problem);
    });
    it('counts two calls and the call/apply forms as calls', () => {
      expect(runChildSites(wrap('await opts.runChild(a); await opts.runChild(b);'))).toHaveLength(
        2,
      );
      expect(runChildSites(wrap('await opts.runChild.call(opts, a);'))).toHaveLength(1);
      expect(runChildSites(wrap('await runChild(a);'))).toHaveLength(1);
      expect(runChildSites(wrap('const s = opts.runChild; return typeof s;'))).toHaveLength(0);
    });
  });
});

// ---- control 6: not wired, and no forbidden dependency ----

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo']);
/** Every production .ts or .tsx file under packages/<x>/src and modules/<x>/src (no tests, no declarations). */
function productionSources(): string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (
        /\.tsx?$/.test(entry.name) &&
        !/\.(test|spec)\.tsx?$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts')
      ) {
        found.push(full);
      }
    }
  };
  for (const group of ['packages', 'modules']) {
    for (const pkg of readdirSync(path.join(ROOT, group), { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const src = path.join(ROOT, group, pkg.name, 'src');
      try {
        if (readdirSync(src).length > 0) visit(src);
      } catch {
        /* a package without a src directory has no production source */
      }
    }
  }
  return found;
}
const importerPattern = (module: string): RegExp =>
  new RegExp(`['"](?:[^'"]*/)?${module}(?:\\.js|\\.ts)?['"]`);
const referencing = (files: string[], pattern: RegExp, symbol?: RegExp): string[] =>
  files.filter((f) => {
    const text = read(f);
    return pattern.test(text) || (symbol?.test(text) ?? false);
  });

describe('C6 the judge port has only its production factory caller', () => {
  const sources = productionSources();

  it('scans the production tree (not an empty glob), and the importer pattern finds a real importer', () => {
    expect(sources.length).toBeGreaterThan(300);
    expect(sources).toContain(path.join(BENCH, 'judge-exec.ts'));
    for (const area of ['modules/benchmarks/src', 'packages/api/src', 'packages/web/src']) {
      expect(sources.some((f) => f.startsWith(path.join(ROOT, area)))).toBe(true);
    }
    expect(referencing(sources, importerPattern('judge-exec'))).toContain(
      path.join(BENCH, 'judge-evidence.ts'),
    );
  });

  it('the pattern flags an import, a dynamic import and the factory name in synthetic text', () => {
    const pattern = importerPattern('judge-port');
    const symbol = /\bcreateJudgePort\b/;
    expect(pattern.test(`import { x } from './judge-port.js';`)).toBe(true);
    expect(pattern.test(`await import("../benchmark/judge-port.js")`)).toBe(true);
    expect(pattern.test(`export * from './judge-port';`)).toBe(true);
    expect(pattern.test(`import { x } from './observation-port.js';`)).toBe(false);
    expect(symbol.test('const p = createJudgePort(opts);')).toBe(true);
  });

  it('planning and measurement import only their named pure judge helpers', () => {
    const others = sources.filter((f) => f !== JUDGE_PORT);
    expect(referencing(others, importerPattern('judge-port'))).toEqual([
      path.join(BENCH, 'cohort-measurement.ts'),
      path.join(BENCH, 'production-judge-port.ts'),
      path.join(BENCH, 'runtime-composition.ts'),
    ]);
    expect(
      importedFrom(read(path.join(BENCH, 'runtime-composition.ts')), './judge-port.js'),
    ).toEqual(['judgeEgressHash']);
    expect(
      importedFrom(read(path.join(BENCH, 'cohort-measurement.ts')), './judge-port.js'),
    ).toEqual(['judgeConfigSha256']);
    expect(referencing(others, /\bcreateJudgePort\b/)).toEqual([
      path.join(BENCH, 'production-judge-port.ts'),
    ]);
  });

  it('only the lazy command runtime calls or imports the production judge factory', () => {
    const others = sources.filter((f) => f !== path.join(BENCH, 'production-judge-port.ts'));
    expect(
      referencing(
        others,
        importerPattern('production-judge-port'),
        /\b(createProductionJudgePort|buildProductionJudgeOptions)\b/,
      ),
    ).toEqual([path.join(BENCH, 'run-runtime.ts')]);
  });

  it('productionBenchDeps wires nothing judge shaped', () => {
    const deps = productionBenchDeps();
    expect(Object.keys(deps).filter((k) => /judge/i.test(k))).toEqual([]);
    expect('port' in deps).toBe(false);
  });
});

// ---- control 6: what judge-port.ts may depend on ----

const FORBIDDEN_MODULES = new Set([
  'node:fs',
  'fs',
  'node:fs/promises',
  'fs/promises',
  'node:child_process',
  'child_process',
]);

const typeOnly = (d: ts.ImportDeclaration): boolean => {
  const c = d.importClause;
  if (!c) return false;
  if (c.isTypeOnly) return true;
  return (
    c.name === undefined &&
    c.namedBindings !== undefined &&
    ts.isNamedImports(c.namedBindings) &&
    c.namedBindings.elements.length > 0 &&
    c.namedBindings.elements.every((e) => e.isTypeOnly)
  );
};

/** Value dependencies the judge port must not have: node fs, child_process, process.env and console. */
function forbiddenUses(text: string): string[] {
  const found: string[] = [];
  walk(parse(text), (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      if (FORBIDDEN_MODULES.has(n.moduleSpecifier.text) && !typeOnly(n)) {
        found.push(`import ${n.moduleSpecifier.text}`);
      }
    }
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      const e = n.moduleReference.expression;
      if (ts.isStringLiteral(e) && FORBIDDEN_MODULES.has(e.text)) found.push(`require ${e.text}`);
    }
    if (ts.isCallExpression(n)) {
      const [arg] = n.arguments;
      const dynamic = n.expression.kind === ts.SyntaxKind.ImportKeyword;
      const required = ts.isIdentifier(n.expression) && n.expression.text === 'require';
      if (
        (dynamic || required) &&
        arg &&
        ts.isStringLiteralLike(arg) &&
        FORBIDDEN_MODULES.has(arg.text)
      ) {
        found.push(`${dynamic ? 'import()' : 'require'} ${arg.text}`);
      }
    }
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
      if (n.expression.text === 'process' && n.name.text === 'env') found.push('process.env');
    }
    if (
      ts.isElementAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'process'
    ) {
      found.push('process[...]');
    }
    if (ts.isIdentifier(n) && n.text === 'console') {
      const p = n.parent;
      const isMemberName = ts.isPropertyAccessExpression(p) && p.name === n;
      const isDeclaredName = ts.isPropertyAssignment(p) && p.name === n;
      if (!isMemberName && !isDeclaredName) found.push('console');
    }
  });
  return found;
}

/** The names a source declares itself (function, variable, class) at any depth. */
function declaredNames(text: string): Set<string> {
  const names = new Set<string>();
  walk(parse(text), (n) => {
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) names.add(n.name.text);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) names.add(n.name.text);
  });
  return names;
}

function importedFrom(text: string, from: string): string[] {
  const names: string[] = [];
  walk(parse(text), (n) => {
    if (!ts.isImportDeclaration(n) || !ts.isStringLiteral(n.moduleSpecifier)) return;
    if (n.moduleSpecifier.text !== from || typeOnly(n)) return;
    const b = n.importClause?.namedBindings;
    if (b && ts.isNamedImports(b)) {
      for (const e of b.elements) if (!e.propertyName) names.push(e.name.text);
    }
  });
  return names;
}

describe('C6 what the judge port depends on', () => {
  it('judge-port.ts has no process.env, console, child_process or node:fs value dependency', () => {
    expect(forbiddenUses(read(JUDGE_PORT))).toEqual([]);
  });

  describe('the scan sees what it forbids (controls on synthetic sources)', () => {
    it.each([
      ['a node:fs value import', `import { readFileSync } from 'node:fs';`, 'import node:fs'],
      ['a bare fs import', `import fs from 'fs';`, 'import fs'],
      [
        'a node:fs/promises import',
        `import * as f from 'node:fs/promises';`,
        'import node:fs/promises',
      ],
      [
        'a child_process import',
        `import { spawn } from 'node:child_process';`,
        'import node:child_process',
      ],
      ['a dynamic fs import', `const f = await import('node:fs');`, 'import() node:fs'],
      ['a require of fs', `const f = require('node:fs');`, 'require node:fs'],
      ['process.env', `const k = process.env.HOME;`, 'process.env'],
      ['console', `console.log('x');`, 'console'],
    ])('flags %s', (_n, source, expected) => {
      expect(forbiddenUses(source)).toContain(expected);
    });
    it('allows a type-only node:fs import and a member that is merely named env', () => {
      expect(
        forbiddenUses(
          `import type { Stats } from 'node:fs';\nimport { type Dirent } from 'node:fs';\nconst a = obj.env; const c = { console: 1 };`,
        ),
      ).toEqual([]);
    });
  });

  it('observation-port.ts imports within and settleWithin from bounded-wait.js and declares neither', () => {
    const text = read(path.join(BENCH, 'observation-port.ts'));
    expect(importedFrom(text, './bounded-wait.js').sort()).toEqual(['settleWithin', 'within']);
    const declared = declaredNames(text);
    expect(declared.has('within')).toBe(false);
    expect(declared.has('settleWithin')).toBe(false);
  });

  it('bounded-wait.ts is the one declaration of both, and judge-port.ts declares neither', () => {
    const declared = declaredNames(read(path.join(BENCH, 'bounded-wait.ts')));
    expect(declared.has('within')).toBe(true);
    expect(declared.has('settleWithin')).toBe(true);
    const port = declaredNames(read(JUDGE_PORT));
    expect(port.has('within')).toBe(false);
    expect(port.has('settleWithin')).toBe(false);
  });

  it('the helper scan sees an import and a local declaration (control)', () => {
    const src = `import { within, settleWithin as s } from './bounded-wait.js';\nasync function settleWithin() {}`;
    expect(importedFrom(src, './bounded-wait.js')).toEqual(['within']);
    expect(declaredNames(src).has('settleWithin')).toBe(true);
    expect(importedFrom(src, './other.js')).toEqual([]);
  });

  it('pins the port deadlines and the outcome cap', () => {
    expect(JUDGE_PORT_TIMEOUTS).toEqual({
      checkMs: 10_000,
      proveMs: 300_000,
      leaseMs: 120_000,
      holdMs: 300_000,
      releaseMs: 60_000,
      childReadyMs: 600_000,
      childCleanupMs: 30_000,
    });
    expect(JUDGE_PORT_TIMEOUTS.childReadyMs).toBe(OBSERVATION_PORT_TIMEOUTS.childReadyMs);
    expect(JUDGE_OUTCOME_MAX_BYTES).toBe(1024 * 1024);
  });
});
