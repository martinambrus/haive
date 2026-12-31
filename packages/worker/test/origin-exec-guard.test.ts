import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const TRANSPORTS = new Set(['fetch', 'pull', 'push', 'ls-remote', 'clone']);

/** Follow argv initializers and .push additions within their lexical function.
 * This catches both inline arrays and the credential-prefixed argv our helpers build.
 * An argv returned by a helper call is invisible to this scan. */
function unvalidatedOriginCalls(
  text: string,
  definesOrigin = false,
  definesClone = false,
  definesLocalFetch = false,
  definesBundleFetch = false,
  definesScanFetch = false,
): number[] {
  const file = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true);
  const bindings = new Map<ts.Node, Map<string, ts.Node[]>>();
  const validated = new Set<string>(definesOrigin ? ['originGitRun'] : []);
  function scope(node: ts.Node): ts.Node {
    let at = node.parent;
    while (at && !ts.isFunctionLike(at) && !ts.isSourceFile(at)) at = at.parent;
    return at ?? file;
  }
  function bind(node: ts.Node, name: string, values: readonly ts.Node[]) {
    const owner = scope(node);
    const names = bindings.get(owner) ?? new Map<string, ts.Node[]>();
    names.set(name, [...(names.get(name) ?? []), ...values]);
    bindings.set(owner, names);
  }
  function collect(node: ts.Node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.endsWith('/git-push.js')
    ) {
      const imports = node.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports)) {
        for (const item of imports.elements) {
          if ((item.propertyName ?? item.name).text === 'originGitRun')
            validated.add(item.name.text);
        }
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      bind(node, node.name.text, [node.initializer]);
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'push' &&
      ts.isIdentifier(node.expression.expression)
    )
      bind(node, node.expression.expression.text, node.arguments);
    ts.forEachChild(node, collect);
  }
  collect(file);
  function strings(node: ts.Node, seen = new Set<ts.Node>()): string[] {
    if (seen.has(node)) return [];
    seen.add(node);
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isIdentifier(node)) {
      let owner = scope(node);
      for (;;) {
        const values = bindings.get(owner)?.get(node.text);
        if (values) return values.flatMap((value) => strings(value, seen));
        if (owner === file) return [];
        owner = scope(owner);
      }
    }
    if (ts.isFunctionLike(node) || ts.isPropertyAccessExpression(node)) return [];
    if (
      ts.isBinaryExpression(node) &&
      ![
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
        ts.SyntaxKind.AmpersandAmpersandToken,
      ].includes(node.operatorToken.kind)
    )
      return [];
    if (ts.isCallExpression(node) && node.expression.getText(file) !== 'hardenGitArgs') return [];
    const out: string[] = [];
    ts.forEachChild(node, (child) => {
      out.push(...strings(child, seen));
    });
    return out;
  }
  const offenders: number[] = [];
  function insideClone(node: ts.Node): boolean {
    for (let at: ts.Node | undefined = node; at; at = at.parent) {
      if (ts.isFunctionDeclaration(at) && at.name?.text === 'gitClone') {
        const first = at.body?.statements[0];
        const url = at.parameters[0]?.name;
        if (
          !definesClone ||
          !first ||
          !url ||
          !ts.isIdentifier(url) ||
          !ts.isExpressionStatement(first)
        )
          return false;
        const call = first.expression;
        return (
          ts.isCallExpression(call) &&
          ts.isIdentifier(call.expression) &&
          call.expression.text === 'assertCloneUrl' &&
          call.arguments[0]?.getText(file) === url.text
        );
      }
    }
    return false;
  }
  function insideBundleFetch(node: ts.CallExpression): boolean {
    if (
      !definesBundleFetch ||
      !ts.isIdentifier(node.expression) ||
      node.expression.text !== 'runHeldGitTool' ||
      node.arguments.length !== 4 ||
      node.arguments[3]?.kind !== ts.SyntaxKind.TrueKeyword
    )
      return false;
    let owner: ts.Node | undefined = node.parent;
    while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
    if (!owner || !ts.isFunctionDeclaration(owner) || owner.name?.text !== 'fetchGitBundle')
      return false;
    const [gitDir, bundle, ref] = owner.parameters.map((p) => p.name);
    if (
      !gitDir ||
      !bundle ||
      !ref ||
      !ts.isIdentifier(gitDir) ||
      !ts.isIdentifier(bundle) ||
      !ts.isIdentifier(ref)
    )
      return false;
    const first = owner.body?.statements[0];
    if (
      !first ||
      !ts.isExpressionStatement(first) ||
      !ts.isCallExpression(first.expression) ||
      first.expression.expression.getText(file) !== 'assertBundleRef' ||
      first.expression.arguments[0]?.getText(file) !== ref.text ||
      node.arguments[0]?.getText(file) !== gitDir.text
    )
      return false;
    const regular = owner.body?.statements[1];
    const regularCheck =
      regular && ts.isIfStatement(regular) ? regular.expression.getText(file) : '';
    if (
      !regularCheck.includes(`await ${bundle.text}.stat()`) ||
      !regularCheck.includes('.isFile()')
    )
      return false;
    const argv = node.arguments[1];
    const options = node.arguments[2];
    if (
      !argv ||
      !ts.isArrayLiteralExpression(argv) ||
      !options ||
      !ts.isObjectLiteralExpression(options)
    )
      return false;
    const prefix = [
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.file.allow=always',
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--',
    ];
    if (
      argv.elements.length !== prefix.length + 2 ||
      prefix.some((value, i) => {
        const part = argv.elements[i];
        return !part || !ts.isStringLiteralLike(part) || part.text !== value;
      })
    )
      return false;
    const descriptor = argv.elements[prefix.length];
    if (
      !descriptor ||
      !ts.isCallExpression(descriptor) ||
      descriptor.expression.getText(file) !== 'childFd' ||
      descriptor.arguments[0]?.getText(file) !== '4'
    )
      return false;
    const spec = argv.elements[prefix.length + 1];
    if (
      !spec ||
      !ts.isBinaryExpression(spec) ||
      spec.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
      spec.right.getText(file) !== ref.text ||
      !ts.isBinaryExpression(spec.left) ||
      spec.left.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
      spec.left.left.getText(file) !== ref.text ||
      !ts.isStringLiteralLike(spec.left.right) ||
      spec.left.right.text !== ':'
    )
      return false;
    const fds = options.properties.at(-1);
    return (
      !!fds &&
      ts.isPropertyAssignment(fds) &&
      fds.name.getText(file) === 'extraFds' &&
      ts.isArrayLiteralExpression(fds.initializer) &&
      fds.initializer.elements.length === 1 &&
      fds.initializer.elements[0]?.getText(file) === bundle.text
    );
  }
  function functionText(name: string): string {
    const declaration = file.statements.find(
      (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name,
    );
    return declaration
      ? ts
          .createPrinter({ removeComments: true })
          .printNode(ts.EmitHint.Unspecified, declaration, file)
      : '';
  }
  function insideScanFetch(node: ts.CallExpression): boolean {
    if (
      !definesScanFetch ||
      node.expression.getText(file) !== 'run' ||
      node.arguments.length !== 2 ||
      node.arguments[1]?.kind !== ts.SyntaxKind.TrueKeyword
    )
      return false;
    const argv = node.arguments[0];
    if (!argv || !ts.isArrayLiteralExpression(argv)) return false;
    if (
      argv.elements[0]?.getText(file) !== '...guard.argv' ||
      argv.elements[1]?.getText(file) !== '...(credential?.argv ?? [])'
    )
      return false;
    const isProbe = argv.elements[2]?.getText(file) === "'ls-remote'";
    const isListing = isProbe && argv.elements[4]?.getText(file) === "'--refs'";
    if (isListing) {
      let owner: ts.Node | undefined = node.parent;
      while (owner && !(ts.isFunctionDeclaration(owner) && owner.name?.text === 'readRefs'))
        owner = owner.parent;
      return (
        !!owner &&
        argv.elements.length === 9 &&
        argv.elements[3]?.getText(file) === "'--exit-code'" &&
        argv.elements[5]?.getText(file) === "...(ref ? [] : ['--heads', '--tags'])" &&
        argv.elements[6]?.getText(file) === "'--'" &&
        argv.elements[7]?.getText(file) === 'source.address' &&
        argv.elements[8]?.getText(file) === '...(ref ? [ref.source] : [])' &&
        functionText('readRefs').includes(
          "branch === undefined ? undefined : checkedRef({ kind: 'branch', name: branch })",
        ) &&
        functionText('readRefs').includes('withScanGitSource(workspace, options,')
      );
    }
    if (isProbe) {
      if (
        argv.elements.length !== 7 ||
        argv.elements[3]?.getText(file) !== "'--exit-code'" ||
        argv.elements[4]?.getText(file) !== "'--'" ||
        argv.elements[5]?.getText(file) !== 'source.address' ||
        argv.elements[6]?.getText(file) !== 'ref.source'
      )
        return false;
    } else {
      const fixed = [
        'fetch',
        null,
        '--no-tags',
        '--refmap=',
        '--no-recurse-submodules',
        '--no-write-fetch-head',
        '--end-of-options',
      ];
      if (
        argv.elements.length !== 11 ||
        fixed.some(
          (value, i) =>
            value !== null &&
            (!ts.isStringLiteralLike(argv.elements[i + 2]!) ||
              (argv.elements[i + 2] as ts.StringLiteral).text !== value),
        )
      )
        return false;
      if (
        argv.elements[9]?.getText(file) !== 'source.address' ||
        !/^\.\.\.refs\.map\(\(r\) => `\+\$\{r\.source\}:\$\{r\.destination\}`\)$/.test(
          argv.elements[10]!.getText(file),
        )
      )
        return false;
    }
    let owner: ts.Node | undefined = node.parent;
    while (owner && !(ts.isFunctionDeclaration(owner) && owner.name?.text === 'fetchScanRefs'))
      owner = owner.parent;
    if (!owner || !ts.isFunctionDeclaration(owner)) return false;
    const text = functionText('fetchScanRefs');
    return (
      text.includes('options.refs.map(checkedRef)') &&
      functionText('withScanGitSource').includes('storedFetchSource(options)') &&
      functionText('withScanGitSource').includes(
        'gitRemoteGuardArgs(options.owner, [source.address])',
      ) &&
      functionText('withScanGitSource').includes(
        'gitRemoteIdentity(source.address) !== source.address',
      ) &&
      text.includes('withScanGitSource(workspace, options,')
    );
  }
  function check(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const assembly = ts.isPropertyAccessExpression(callee) && callee.name.text === 'push';
      const safe =
        ts.isIdentifier(callee) && (validated.has(callee.text) || callee.text === 'hardenGitArgs');
      const args = node.arguments.flatMap((arg) => strings(arg));
      const localFetch =
        definesLocalFetch &&
        ts.isIdentifier(callee) &&
        callee.text === 'gitRun' &&
        node.arguments[3] !== undefined &&
        ts.isObjectLiteralExpression(node.arguments[3]) &&
        node.arguments[3].properties.some(
          (property) =>
            ts.isPropertyAssignment(property) &&
            property.name.getText(file) === 'allowFileTransport' &&
            property.initializer.kind === ts.SyntaxKind.TrueKeyword,
        ) &&
        args.includes('fetch') &&
        args.includes('--') &&
        !args.includes('origin');
      // `docker pull <image>`: the executable is docker and `pull` is its own first subcommand. Not
      // git, so not an origin; `docker exec <name> git pull` has `exec` there and stays flagged.
      const [executable, argv] = node.arguments;
      const dockerPull =
        executable !== undefined &&
        ts.isStringLiteralLike(executable) &&
        executable.text === 'docker' &&
        argv !== undefined &&
        ts.isArrayLiteralExpression(argv) &&
        argv.elements[0] !== undefined &&
        ts.isStringLiteralLike(argv.elements[0]) &&
        argv.elements[0].text === 'pull';
      const transport =
        args.some((arg) => TRANSPORTS.has(arg)) ||
        (args.includes('remote') && args.includes('update'));
      if (
        !assembly &&
        !safe &&
        !insideClone(node) &&
        !insideBundleFetch(node) &&
        !insideScanFetch(node) &&
        !localFetch &&
        !dockerPull &&
        transport
      )
        offenders.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, check);
  }
  check(file);
  return offenders;
}

describe('origin network operations', () => {
  it('reserves scan fetch for the stored, guarded source and owned refspec after the terminator', async () => {
    const text = await readFile(
      path.join(ROOT, 'packages/worker/src/repo/scan-git-fetch.ts'),
      'utf8',
    );
    const scan = (source: string) =>
      unvalidatedOriginCalls(source, false, false, false, false, true);
    expect(scan(text)).toEqual([]);
    for (const [from, to] of [
      ["'--end-of-options'", "'--'"],
      ['options.refs.map(checkedRef)', 'options.refs'],
      ['gitRemoteGuardArgs(options.owner, [source.address])', 'uncheckedGuard()'],
      ['storedFetchSource(options)', 'uncheckedSource()'],
      ['${r.source}:${r.destination}', '${r.name}'],
    ])
      expect(
        scan(text.replace(from!, to!) + `\n// ${from}\nfunction decoy() { ${from}; }`).length,
        from,
      ).toBeGreaterThan(0);
    expect(scan(text + "\ngitRun(cwd, ['fetch', url]);").length).toBeGreaterThan(0);
  });
  it('reserves source listings for checked names through the shared scan transport', async () => {
    const source = await readFile(
      path.join(ROOT, 'packages/worker/src/repo/scan-git-ancestry.ts'),
      'utf8',
    );
    const scan = (text: string) => unvalidatedOriginCalls(text, false, false, false, false, true);
    expect(scan(source)).toEqual([]);
    for (const [from, to] of [
      ["checkedRef({ kind: 'branch', name: branch })", 'undefined'],
      ['withScanGitSource(workspace, options,', 'uncheckedTransport(workspace, options,'],
      ["'--refs'", "'--symref'"],
      ["'--',", "'--end-of-options',"],
      ['source.address', 'untrustedUrl'],
    ])
      expect(scan(source.replaceAll(from!, to!)).length, from).toBeGreaterThan(0);
  });
  it('reserves the descriptor bundle exception for its validated helper and pinned transport', () => {
    const body = `async function fetchGitBundle(gitDir, bundle, ref, options) {
      assertBundleRef(ref);
      if (!(await bundle.stat()).isFile()) throw new Error('Bundle descriptor is not a regular file');
      return runHeldGitTool(gitDir, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', childFd(4), ref + ':' + ref], { ...options, extraFds: [bundle] }, true);
    }`;
    expect(unvalidatedOriginCalls(body, false, false, false, true)).toEqual([]);
    expect(unvalidatedOriginCalls(body, false, false, false, false)).toHaveLength(1);
    for (const bad of [
      body.replace('assertBundleRef(ref);', ''),
      body.replace(/ *if \(!\(await bundle\.stat\(\)\)\.isFile\(\)\).*\n/, ''),
      body.replace('await bundle.stat()', 'await other.stat()'),
      body.replace('.isFile()', '.isDirectory()'),
      body.replace('assertBundleRef(ref);', 'assertBundleRef(other);'),
      body.replace('protocol.allow=never', 'protocol.allow=always'),
      body.replace('childFd(4)', 'remoteUrl'),
      body.replace('extraFds: [bundle]', 'extraFds: [other]'),
      body.replace('}, true)', '}, false)'),
    ])
      expect(unvalidatedOriginCalls(bad, false, false, false, true)).toHaveLength(1);
  });
  it('flags transport calls through aliases, inline argv and assembled argv', () => {
    for (const command of TRANSPORTS) {
      expect(unvalidatedOriginCalls(`run(cwd, ['${command}', 'origin']);`)).toHaveLength(1);
      expect(
        unvalidatedOriginCalls(
          `const argv = ['${command}']; argv.push('origin'); alias(cwd, argv);`,
        ),
      ).toHaveLength(1);
      expect(
        unvalidatedOriginCalls(`spawn('git', hardenGitArgs(['${command}', 'origin']));`).length,
      ).toBeGreaterThan(0);
    }
    expect(
      unvalidatedOriginCalls(
        "gitRun(cwd, ['fetch', '--', localPath, 'main'], undefined, { allowFileTransport: true });",
        false,
        false,
        true,
      ),
    ).toEqual([]);
    expect(
      unvalidatedOriginCalls(
        "import { originGitRun } from './git-push.js'; originGitRun(cwd, ['fetch', 'origin']);",
      ),
    ).toEqual([]);
  });

  it('flags implicit transports and clone calls without an origin token', () => {
    for (const argv of [
      "['fetch']",
      "['pull', '--ff-only']",
      "['push']",
      "['ls-remote']",
      "['remote', 'update']",
      "['clone', url, dest]",
    ]) {
      expect(unvalidatedOriginCalls(`run(cwd, ${argv});`), argv).toHaveLength(1);
      expect(
        unvalidatedOriginCalls(`spawn('git', hardenGitArgs(${argv}));`).length,
        argv,
      ).toBeGreaterThan(0);
    }
  });

  it('requires the local fetch exemption to opt in on that gitRun call', () => {
    for (const options of ['', ', undefined, { allowFileTransport: false }']) {
      expect(
        unvalidatedOriginCalls(
          `gitRun(cwd, ['fetch', '--', folder, 'main']${options});`,
          false,
          false,
          true,
        ),
      ).toHaveLength(1);
    }
    expect(
      unvalidatedOriginCalls(
        "gitRun(cwd, ['fetch', '--', folder, 'main'], undefined, { allowFileTransport: true });",
        false,
        false,
        true,
      ),
    ).toEqual([]);
    expect(
      unvalidatedOriginCalls(
        "gitRun(cwd, ['fetch', '--', folder], undefined, { allowFileTransport: true }); gitRun(cwd, ['fetch', '--', other]);",
        false,
        false,
        true,
      ),
    ).toHaveLength(1);
  });

  it('exempts the docker CLI own pull subcommand and nothing that merely contains the word', () => {
    expect(unvalidatedOriginCalls("exec('docker', ['pull', '--quiet', image]);")).toEqual([]);
    expect(unvalidatedOriginCalls("exec('git', ['pull', '--quiet', image]);")).toHaveLength(1);
    expect(unvalidatedOriginCalls("exec('docker', ['exec', name, 'git', 'pull']);")).toHaveLength(
      1,
    );
  });

  it('requires gitClone to validate its URL before transport', () => {
    const clone = (body: string) =>
      unvalidatedOriginCalls(`function gitClone(url, dest) { ${body} }`, false, true);
    expect(clone("spawn('git', hardenGitArgs(['clone', url, dest]));").length).toBeGreaterThan(0);
    expect(
      clone("assertCloneUrl(url); spawn('git', hardenGitArgs(['clone', url, dest]));"),
    ).toEqual([]);
    expect(
      clone("assertCloneUrl(other); spawn('git', hardenGitArgs(['clone', url, dest]));").length,
    ).toBeGreaterThan(0);
    expect(
      clone("spawn('git', hardenGitArgs(['clone', url, dest])); assertCloneUrl(url);").length,
    ).toBeGreaterThan(0);
  });

  it('finds transports behind logical fallback expressions without following arithmetic', () => {
    for (const expression of ["x || 'fetch'", "x ?? 'pull'", "c && 'push'"]) {
      expect(unvalidatedOriginCalls(`run(cwd, [${expression}]);`), expression).toHaveLength(1);
    }
    expect(
      unvalidatedOriginCalls(
        "const argv = ['push']; const insertAt = argv.length + 1; argv.splice(insertAt, 0, '--x');",
      ),
    ).toEqual([]);
  });

  it('uses originGitRun throughout server sources and operator scripts, and catches a bypass in each guarded file', async () => {
    const offenders: string[] = [];
    let guardedFiles = 0;
    const modules = await readdir(path.join(ROOT, 'modules'), { withFileTypes: true });
    const roots = [
      'packages/worker/src',
      'packages/worker/scripts',
      'packages/api/src',
      'packages/shared/src',
      ...modules
        .filter((m) => m.isDirectory() && existsSync(path.join(ROOT, 'modules', m.name, 'src')))
        .map((m) => `modules/${m.name}/src`),
    ];
    for (const root of roots) {
      for (const rel of await readdir(path.join(ROOT, root), { recursive: true })) {
        if (!rel.endsWith('.ts') || rel.endsWith('.test.ts')) continue;
        const name = `${root}/${rel}`;
        const text = await readFile(path.join(ROOT, name), 'utf8');
        for (const line of unvalidatedOriginCalls(
          text,
          name === 'packages/worker/src/repo/git-push.ts',
          name === 'packages/worker/src/repo/clone.ts',
          name === 'packages/worker/src/repo/refresh.ts',
          name === 'packages/worker/src/repo/git-tool.ts',
          name === 'packages/worker/src/repo/scan-git-fetch.ts' ||
            name === 'packages/worker/src/repo/scan-git-ancestry.ts',
        ))
          offenders.push(`${name}:${line}`);
        if (/\boriginGitRun\(/.test(text)) {
          const bypassed = text.replace(/\boriginGitRun\(/g, 'gitRun(');
          expect(unvalidatedOriginCalls(bypassed).length, name).toBeGreaterThan(0);
          guardedFiles++;
        }
      }
    }
    expect(guardedFiles).toBeGreaterThanOrEqual(9);
    expect(offenders).toEqual([]);
  });
});
