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
  ],
  'judge-manifest.ts': [`${MB}/graders`, `${MB}/judge`, `${MB}/pack-codec`, './judge-exec.js'],
  'judge-evidence.ts': [`${MB}/judge`, `${MB}/pack-codec`, './judge-exec.js', './settlement.js'],
  'judge-admission.ts': [
    `${MB}/graders`,
    `${MB}/judge`,
    `${MB}/pack-codec`,
    `${MB}/store`,
    './artifacts.js',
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
    const key = s === '@haive/shared' && typeOnly ? '@haive/shared:type' : s;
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
        (!!named && ts.isNamedImports(named) && named.elements.every((e) => e.isTypeOnly));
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
    ['forbidden import', "import { spawn as s } from 'node:child_process';\nexport const a = s;"],
    [
      'forbidden fs import',
      "import { readFileSync } from 'node:fs';\nexport const a = readFileSync;",
    ],
    ['SDK import', "import { A } from '@anthropic-ai/sdk';\nexport const a = A;"],
    [
      'unlisted allowed-looking import',
      `import { x } from '${MB}/store-extra';\nexport const a = x;`,
    ],
    ['unlisted sibling', "import { x } from './judge-other.js';\nexport const a = x;"],
    ['value import of shared', "import { logger } from '@haive/shared';\nexport const a = logger;"],
    ['dynamic import', "export const a = import('node:net');"],
    ['require', "export const a = require('undici');"],
  ])('control: %s is reported (judge-manifest.ts)', (_n, src) => {
    expect(scan('judge-manifest.ts', src)).not.toEqual([]);
  });

  it.each([
    ['second .execute( call', body(`${exec}\n  await deps.other.execute(2);`)],
    ['execute in a for loop', body('  for (const i of [1]) { await deps.port.execute(i); }')],
    [
      'execute in a forEach callback',
      body('  [1].forEach(async (i) => { await deps.port.execute(i); });'),
    ],
    ['execute in a catch clause', body(`  try { x(); } catch { await deps.port.execute(1); }`)],
    ['execute in a while loop', body('  while (true) { await deps.port.execute(1); break; }')],
    ['no execute call', body('')],
    ['second preflight', body(`${exec}\n  await deps.port.preflight(2);`)],
    [
      'second markObservationDispatched',
      body(`${exec}\n  await deps.j.markObservationDispatched(2);`),
    ],
    [
      'execute outside runJudgeObservation',
      clean + `export async function other(deps: any) { await deps.port.execute(1); }`,
    ],
    ['execute in a differently named function', clean.replace('runJudgeObservation', 'other')],
    ['process.env', body(exec, '', '  const k = process.env.X;')],
    ['fetch( call', body(exec, '', "  await fetch('x');")],
    ['XMLHttpRequest', body(exec, '', '  const r = new XMLHttpRequest();')],
    ['WebSocket', body(exec, '', "  const r = new WebSocket('x');")],
    ['console.', body(exec, '', "  console.log('x');")],
    ['identifier fallback', body(exec, '', '  const fallback = 1;')],
    ['identifier providers', body(exec, '', '  const providers = [];')],
    ['identifier resolveDispatch', body(exec, '', '  resolveDispatch();')],
    ['identifier spawn', body(exec, '', '  spawn();')],
  ])('control: %s is reported (judge-admission.ts)', (_n, src) => {
    expect(scan(adm, src)).not.toEqual([]);
  });

  it('control: execute in judge-exec.ts or judge-evidence.ts is reported', () => {
    expect(
      scan('judge-evidence.ts', 'export const a = (d: any) => d.port.execute(1);'),
    ).not.toEqual([]);
  });
});
