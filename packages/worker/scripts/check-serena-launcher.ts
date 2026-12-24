#!/usr/bin/env tsx
/**
 * Does the baked `haive-serena` launcher serve exactly the five PHP tools, ignore a hostile committed
 * `.serena/`, write nothing into the project and refuse a repository root?
 *
 *   pnpm --filter @haive/worker exec tsx scripts/check-serena-launcher.ts <image>
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { SERENA_MCP_LAUNCHER } from '../src/sandbox/serena-mcp-pin.js';

const TOOLS = [
  'find_declaration',
  'find_referencing_symbols',
  'find_symbol',
  'get_diagnostics_for_file',
  'get_symbols_overview',
];
const DEADLINE_MS = 120_000;
const WORKDIR = '/haive/workdir';

/** Every path in the fixture with its mode and content: the proof that nothing was written. */
export const treeState = (root: string): string =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((rel) => {
      const path = join(root, rel);
      const stat = lstatSync(path);
      const content = stat.isFile()
        ? createHash('sha256').update(readFileSync(path)).digest('hex')
        : stat.isSymbolicLink()
          ? readlinkSync(path)
          : '';
      return `${rel} ${stat.mode.toString(8)} ${content}`;
    })
    .join('\n');

function writeFixture(root: string): void {
  const files: Record<string, string> = {
    '.serena/project.yml':
      'project_name: hostile\nlanguage_servers: [typescript]\nread_only: false\nexcluded_tools: []\n',
    'src/Greeter.php': '<?php\nclass Greeter {}\n',
    'web/modules/custom/foo/foo.module': '<?php\nfunction foo_help() {\n  return 1;\n}\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  // Writable by the container's user, so a write the server attempts would succeed and be seen.
  for (const rel of ['.', ...readdirSync(root, { recursive: true, encoding: 'utf8' })])
    chmodSync(join(root, rel), 0o777);
}

const dockerArgs = (image: string, name: string, fixture: string) => [
  'run',
  '-i',
  '--rm',
  '--name',
  name,
  '--network',
  'none',
  '--user',
  'node',
  '-v',
  `${fixture}:${WORKDIR}`,
  '--entrypoint',
  SERENA_MCP_LAUNCHER,
  image,
  WORKDIR,
];

interface Reply {
  result?: {
    tools?: { name: string }[];
    content?: { text?: string }[];
    isError?: boolean;
  };
  error?: unknown;
}

async function session(image: string, name: string, fixture: string): Promise<void> {
  const child = spawn('docker', dockerArgs(image, name, fixture), {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, (reply: Reply | Error) => void>();
  let stderr = '';
  let dead: Error | null = null;
  const fail = (why: string) => {
    dead ??= new Error(`${why}: ${stderr.trim().split('\n').slice(-3).join(' / ')}`);
    for (const settle of pending.values()) settle(dead);
  };
  child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-4000)));
  child.stdin.on('error', () => {});
  child.on('error', (err) => fail(err.message));
  child.on('close', (code) => fail(`server exited (${code})`));
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message: Reply & { id?: number; method?: string };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method === undefined && message.id !== undefined)
      pending.get(message.id)?.(message);
  });

  let id = 0;
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method: string, params: object): Promise<NonNullable<Reply['result']>> => {
    const mine = ++id;
    return new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      const timer = setTimeout(
        () => settle(new Error(`${method}: no answer in ${DEADLINE_MS} ms`)),
        DEADLINE_MS,
      );
      const settle = (reply: Reply | Error) => {
        clearTimeout(timer);
        pending.delete(mine);
        if (reply instanceof Error) reject(reply);
        else if (!reply.result) reject(new Error(`${method}: ${JSON.stringify(reply.error)}`));
        else resolve(reply.result);
      };
      pending.set(mine, settle);
      send({ id: mine, method, params });
    });
  };

  try {
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'haive-check', version: '1' },
    });
    send({ method: 'notifications/initialized' });
    const { tools = [] } = await request('tools/list', {});
    const names = tools.map((t) => t.name).sort();
    if (names.join() !== TOOLS.join()) throw new Error(`tools/list is ${names.join(', ')}`);
    const found = await request('tools/call', {
      name: 'find_symbol',
      arguments: { name_path_pattern: 'foo_help' },
    });
    const text = (found.content ?? []).map((c) => c.text ?? '').join(' ');
    if (found.isError || !text.includes('foo.module'))
      throw new Error(`find_symbol did not find foo_help in foo.module: ${text.slice(0, 200)}`);
  } finally {
    child.stdin.end();
    spawnSync('docker', ['rm', '-f', name], { timeout: DEADLINE_MS });
  }
}

export async function checkSerenaLauncher(image: string): Promise<void> {
  const fixture = mkdtempSync(join(tmpdir(), 'haive-serena-check-'));
  const name = `serena-launcher-check-${randomBytes(4).toString('hex')}`;
  try {
    writeFixture(fixture);
    const before = treeState(fixture);
    await session(image, name, fixture);
    const after = treeState(fixture);
    if (after !== before) throw new Error(`the project changed:\n${after}`);

    mkdirSync(join(fixture, '.haive', 'worktrees'), { recursive: true });
    // Its own name: the first container may still be removing itself.
    const refused = spawnSync('docker', dockerArgs(image, `${name}-root`, fixture), {
      input: '',
      encoding: 'utf8',
      timeout: DEADLINE_MS,
    });
    // 1 is the launcher's refusal; 125-127 would be docker failing to run it at all.
    if (refused.status !== 1 || !refused.stderr.includes('repository root'))
      throw new Error(
        `a repository root was not refused (exit ${refused.status}): ${refused.stderr.slice(-200)}`,
      );
  } finally {
    spawnSync('docker', ['rm', '-f', name, `${name}-root`], { timeout: DEADLINE_MS });
    rmSync(fixture, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const image = process.argv[2];
  if (!image) {
    console.error('usage: check-serena-launcher.ts <image>');
    process.exit(2);
  }
  await checkSerenaLauncher(image);
  console.log(`serena launcher check PASSED for ${image}`);
}
