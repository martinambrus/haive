import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexMcpPrelude } from '../../src/sandbox/codex-mcp.js';

/** Execute the delivered private-home prelude with a native-command stub, no credentials. */
export function runCodexInventory(
  files: Array<{ containerPath: string; content: string }>,
  failName: string,
) {
  const root = mkdtempSync(join(tmpdir(), 'private-mcp-'));
  try {
    mkdirSync(join(root, 'bin'));
    writeFileSync(
      join(root, 'inventory.json'),
      files.find((f) => f.containerPath === '/haive/codex-mcp.json')!.content,
    );
    writeFileSync(
      join(root, 'bin/codex'),
      `#!/bin/sh
if [ "$2" = list ]; then echo '[]'; exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "$FAIL_NAME" ]; then echo 'native failure' >&2; exit 7; fi
done
`,
      { mode: 0o755 },
    );
    return spawnSync(
      'sh',
      [
        '-c',
        codexMcpPrelude(root, true).replaceAll(
          '/haive/codex-mcp.json',
          join(root, 'inventory.json'),
        ),
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, FAIL_NAME: failName },
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
