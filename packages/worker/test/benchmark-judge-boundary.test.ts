import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { TRANSPORT_MECHANISMS, isVerifiedEvidence } from '../src/cli-adapters/transport-policy.js';
import { JUDGE_TRANSPORTS } from '../src/benchmark/judge-exec.js';

// One judge observation is exactly one CLI call through the S3 runtime: no second executor,
// no direct SDK, no provider fallback. A new import must extend an allow-list here on purpose.
const MB = '@haive/module-benchmarks';
const ALLOWED: Record<string, string[]> = {
  'child-execution-refusal.ts': ['./judge-exec.js:type'],
  'judge-exec.ts': [
    'zod',
    '@haive/shared:type',
    `${MB}/contracts`,
    `${MB}/judge`,
    `${MB}/pack-codec`,
    '../cli-adapters/registry.js',
    '../cli-adapters/transport-policy.js',
    '../cli-adapters/types.js',
    '../queues/cli-exec/transport-policy-verify.js',
    './settlement.js',
    './run.js:type',
  ],
  'judge-manifest.ts': [`${MB}/graders`, `${MB}/judge`, `${MB}/pack-codec`, './judge-exec.js'],
  'judge-evidence.ts': [
    '@haive/shared',
    `${MB}/judge`,
    `${MB}/pack-codec`,
    './judge-exec.js',
    './settlement.js',
  ],
  'judge-admission.ts': [
    './child-execution-refusal.js',
    `${MB}/graders`,
    `${MB}/judge`,
    `${MB}/pack-codec`,
    `${MB}/store`,
    './artifacts.js',
    './bounded-wait.js',
    './calibration-source.js:type',
    './judge-exec.js',
    './judge-evidence.js',
    './judge-manifest.js',
  ],
};
const FORBIDDEN_SPEC =
  /^(node:)?(child_process|fs|net|http|https|dgram)(\/|$)|^(undici|node-fetch|openai)(\/|$)|\.\.\/(sandbox|orchestrator|cli-executor)\/|^@(anthropic-ai|google)\/|^\.\.\/queues\/cli-exec\//;
const FORBIDDEN_IDS = new Set([
  'resolveDispatch',
  'executePreparedInvocation',
  'createSandboxSpawner',
  'runInSandbox',
  'spawn',
  'exec',
  'execFile',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'console',
  'fallback',
  'providers',
  'candidates',
]);
const GUARDED_CALLS = new Set(['execute', 'preflight', 'markObservationDispatched']);
const LOOPS = new Set([
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.CatchClause,
]);

/** Violations of the boundary in one judge source file; empty when it keeps to the rules. */
function scan(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const allowed = new Set(ALLOWED[fileName]);
  const calls: Record<string, ts.CallExpression[]> = {};
  const spec = (s: string, typeOnly: boolean): void => {
    const key = typeOnly && allowed.has(`${s}:type`) ? `${s}:type` : s;
    if (FORBIDDEN_SPEC.test(s) && !(s === '../queues/cli-exec/transport-policy-verify.js'))
      out.push(`forbidden import ${s}`);
    else if (!allowed.has(key)) out.push(`unlisted import ${key}`);
  };
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) {
      const c = ts.isImportDeclaration(n) ? n.importClause : undefined;
      const named = c?.namedBindings;
      const typeOnly =
        !!c?.isTypeOnly ||
        (!c?.name &&
          !!named &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((e) => e.isTypeOnly));
      spec((n.moduleSpecifier as ts.StringLiteral).text, typeOnly);
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const arg = n.arguments[0];
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (callee.kind === ts.SyntaxKind.ImportKeyword || isRequire) {
        if (arg && ts.isStringLiteralLike(arg)) spec(arg.text, false);
        else out.push('non-literal import');
      }
      if (ts.isPropertyAccessExpression(callee)) (calls[callee.name.text] ??= []).push(n);
    }
    if (ts.isIdentifier(n) && FORBIDDEN_IDS.has(n.text)) out.push(`forbidden identifier ${n.text}`);
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'process' &&
      n.name.text === 'env'
    )
      out.push('process.env');
    // The call count only sees `.name(`: another way to reach the same method must not pass.
    if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      GUARDED_CALLS.has(n.argumentExpression.text)
    )
      out.push(`element access ['${n.argumentExpression.text}']`);
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const name = n.propertyName ?? n.name;
      if (ts.isIdentifier(name) && GUARDED_CALLS.has(name.text))
        out.push(`destructured ${name.text}`);
    }
    if (
      ts.isShorthandPropertyAssignment(n) &&
      GUARDED_CALLS.has(n.name.text) &&
      ts.isBinaryExpression(n.parent.parent) &&
      n.parent.parent.left === n.parent
    )
      out.push(`destructured ${n.name.text}`);
    if (
      ts.isPropertyAssignment(n) &&
      ts.isIdentifier(n.name) &&
      GUARDED_CALLS.has(n.name.text) &&
      ts.isBinaryExpression(n.parent.parent) &&
      n.parent.parent.left === n.parent
    )
      out.push(`destructured ${n.name.text}`);
    ts.forEachChild(n, visit);
  };
  visit(sf);

  const want = fileName === 'judge-admission.ts' ? 1 : 0;
  for (const name of ['execute', 'preflight', 'markObservationDispatched'])
    if ((calls[name]?.length ?? 0) !== want)
      out.push(`.${name}( called ${calls[name]?.length ?? 0} times, want ${want}`);
  for (const call of fileName === 'judge-admission.ts' ? (calls.execute ?? []) : []) {
    for (let p: ts.Node = call.parent; p; p = p.parent) {
      if (LOOPS.has(p.kind)) out.push(`execute inside ${ts.SyntaxKind[p.kind]}`);
      if (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
        if (ts.isCallExpression(p.parent)) out.push('execute inside a callback');
      }
    }
    let fn: ts.Node | undefined = call.parent;
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
    if (!fn || !ts.isFunctionDeclaration(fn) || fn.name?.text !== 'runJudgeObservation')
      out.push('execute outside runJudgeObservation');
  }
  return out;
}

const dir = fileURLToPath(new URL('../src/benchmark/', import.meta.url));
const FILES = Object.keys(ALLOWED);

describe('judge executor boundary', () => {
  const sources = new Map<string, string>();
  beforeAll(() => {
    for (const f of FILES) sources.set(f, readFileSync(dir + f, 'utf8'));
  });

  it.each(FILES)('%s keeps to the import allow-list and the forbidden-API rules', (f) => {
    expect(sources.get(f)!.length).toBeGreaterThan(0);
    expect(scan(f, sources.get(f)!)).toEqual([]);
  });

  it('pins the judge transports, each with a verified tools-off mechanism', () => {
    expect([...JUDGE_TRANSPORTS]).toEqual(['claude-code', 'ollama-claude']);
    for (const t of JUDGE_TRANSPORTS) {
      const claim = TRANSPORT_MECHANISMS[t].toolsOff;
      expect(claim !== null && isVerifiedEvidence(claim.evidence)).toBe(true);
    }
  });
});

describe('controls: the scanner bites on synthetic violations', () => {
  const adm = 'judge-admission.ts';
  const body = (inner: string, pre = '', before = ''): string =>
    `import { sha256 } from '${MB}/pack-codec';\n${pre}\n` +
    `export async function runJudgeObservation(deps: any) {\n${before}\n` +
    `  await deps.port.preflight(1);\n  await deps.judges.markObservationDispatched(1);\n${inner}\n}\n`;
  const exec = '  await deps.port.execute(1);';
  const clean = body(exec);

  it('control: a clean synthetic source reports nothing', () => {
    expect(scan(adm, clean)).toEqual([]);
  });

  it.each([
    "import type { ProofRefusalDetail } from './run.js';",
    "import { type ProofRefusalDetail } from './run.js';",
    "import type * as RunTypes from './run.js';",
  ])('control: type-only run import passes: %s', (source) => {
    expect(scan('judge-exec.ts', source)).toEqual([]);
  });

  it.each([
    "import { runSlot } from './run.js';",
    "import { type ProofRefusalDetail, runSlot } from './run.js';",
    "import runSlot, { type ProofRefusalDetail } from './run.js';",
    "import * as run from './run.js';",
    "import './run.js';",
    "import {} from './run.js';",
    "const run = import('./run.js');",
    "const run = require('./run.js');",
  ])('control: value run import fails: %s', (source) => {
    expect(scan('judge-exec.ts', source)).toContain('unlisted import ./run.js');
  });

  it('control: a shared default import stays a value import with type-only named specifiers', () => {
    expect(
      scan('judge-exec.ts', "import shared, { type CacheTtl } from '@haive/shared';"),
    ).toContain('unlisted import @haive/shared');
  });

  it.each([
    [
      'forbidden import',
      "import { spawn as s } from 'node:child_process';\nexport const a = s;",
      'forbidden import node:child_process',
    ],
    [
      'forbidden fs import',
      "import { readFileSync } from 'node:fs';\nexport const a = readFileSync;",
      'forbidden import node:fs',
    ],
    [
      'SDK import',
      "import { A } from '@anthropic-ai/sdk';\nexport const a = A;",
      'forbidden import @anthropic-ai/sdk',
    ],
    [
      'unlisted allowed-looking import',
      `import { x } from '${MB}/store-extra';\nexport const a = x;`,
      `unlisted import ${MB}/store-extra`,
    ],
    [
      'unlisted sibling',
      "import { x } from './judge-other.js';\nexport const a = x;",
      'unlisted import ./judge-other.js',
    ],
    [
      'value import of shared',
      "import { logger } from '@haive/shared';\nexport const a = logger;",
      'unlisted import @haive/shared',
    ],
    ['dynamic import', "export const a = import('node:net');", 'forbidden import node:net'],
    ['require', "export const a = require('undici');", 'forbidden import undici'],
  ])('control: %s is reported (judge-manifest.ts)', (_n, src, violation) => {
    expect(scan('judge-manifest.ts', src)).toContain(violation);
  });

  it.each([
    [
      'second .execute( call',
      body(`${exec}\n  await deps.other.execute(2);`),
      '.execute( called 2 times, want 1',
    ],
    [
      'execute in a for loop',
      body('  for (const i of [1]) { await deps.port.execute(i); }'),
      'execute inside ForOfStatement',
    ],
    [
      'execute in a forEach callback',
      body('  [1].forEach(async (i) => { await deps.port.execute(i); });'),
      'execute inside a callback',
    ],
    [
      'execute in a catch clause',
      body(`  try { x(); } catch { await deps.port.execute(1); }`),
      'execute inside CatchClause',
    ],
    [
      'execute in a while loop',
      body('  while (true) { await deps.port.execute(1); break; }'),
      'execute inside WhileStatement',
    ],
    ['no execute call', body(''), '.execute( called 0 times, want 1'],
    [
      'second preflight',
      body(`${exec}\n  await deps.port.preflight(2);`),
      '.preflight( called 2 times, want 1',
    ],
    [
      'second markObservationDispatched',
      body(`${exec}\n  await deps.j.markObservationDispatched(2);`),
      '.markObservationDispatched( called 2 times, want 1',
    ],
    [
      'execute outside runJudgeObservation',
      clean + `export async function other(deps: any) { await deps.port.execute(1); }`,
      'execute outside runJudgeObservation',
    ],
    [
      'execute in a differently named function',
      clean.replace('runJudgeObservation', 'other'),
      'execute outside runJudgeObservation',
    ],
    ['process.env', body(exec, '', '  const k = process.env.X;'), 'process.env'],
    ['fetch( call', body(exec, '', "  await fetch('x');"), 'forbidden identifier fetch'],
    [
      'XMLHttpRequest',
      body(exec, '', '  const r = new XMLHttpRequest();'),
      'forbidden identifier XMLHttpRequest',
    ],
    [
      'WebSocket',
      body(exec, '', "  const r = new WebSocket('x');"),
      'forbidden identifier WebSocket',
    ],
    ['console.', body(exec, '', "  console.log('x');"), 'forbidden identifier console'],
    [
      'identifier fallback',
      body(exec, '', '  const fallback = 1;'),
      'forbidden identifier fallback',
    ],
    [
      'identifier providers',
      body(exec, '', '  const providers = [];'),
      'forbidden identifier providers',
    ],
    [
      'identifier resolveDispatch',
      body(exec, '', '  resolveDispatch();'),
      'forbidden identifier resolveDispatch',
    ],
    ['identifier spawn', body(exec, '', '  spawn();'), 'forbidden identifier spawn'],
    [
      'element access execute',
      body(exec, '', "  await deps.port['execute'](2);"),
      "element access ['execute']",
    ],
    [
      'element access preflight',
      body(exec, '', "  await deps.port['preflight'](2);"),
      "element access ['preflight']",
    ],
    [
      'element access markObservationDispatched',
      body(exec, '', "  await deps.judges['markObservationDispatched'](2);"),
      "element access ['markObservationDispatched']",
    ],
    [
      'destructured execute',
      body(exec, '', '  const { execute } = deps.port;'),
      'destructured execute',
    ],
    [
      'destructured preflight with a rename',
      body(exec, '', '  const { preflight: p } = deps.port;'),
      'destructured preflight',
    ],
    [
      'destructuring assignment of markObservationDispatched',
      body(exec, '', '  let m; ({ markObservationDispatched: m } = deps.judges);'),
      'destructured markObservationDispatched',
    ],
    [
      'shorthand destructuring assignment of execute',
      body(exec, '', '  let execute; ({ execute } = deps.port);'),
      'destructured execute',
    ],
  ])('control: %s is reported (judge-admission.ts)', (_n, src, violation) => {
    expect(scan(adm, src)).toContain(violation);
  });

  it('control: other destructuring and element access stay clean', () => {
    expect(
      scan(adm, body(exec, '', "  const { other } = deps.port; await deps.port['other'](1);")),
    ).toEqual([]);
  });

  it('control: execute in judge-exec.ts or judge-evidence.ts is reported', () => {
    expect(scan('judge-evidence.ts', 'export const a = (d: any) => d.port.execute(1);')).toContain(
      '.execute( called 1 times, want 0',
    );
  });
});
