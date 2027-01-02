import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HAS_PWSH, runPwsh } from './static-legacy.mjs';

const script = readFileSync(new URL('../../install/install.sh', import.meta.url), 'utf8');
const portInUse = script.match(/^port_in_use\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];
const ports = [
  '0.0.0.0:3000->3000/tcp, [::]:3000->3000/tcp',
  '8080/tcp, 0.0.0.0:8025-8027->9000-9002/tcp, [::]:18025-18026->8025-8026/tcp',
  '127.0.0.1:13002->3002/tcp',
].join('\n');
const taken = [3000, 8025, 8026, 8027, 18025, 18026, 13002];
const free = [3002, 8024, 8028, 8080, 9000, 9001, 9002, 18027];

// Docker Desktop publishes container ports from its engine VM, so the host's listener table
// (ss) lists nothing while docker reports the port taken.
function probe(port) {
  assert.ok(portInUse, 'port_in_use not found in install.sh');
  const bin = mkdtempSync(join(tmpdir(), 'install-ports-'));
  try {
    writeFileSync(join(bin, 'ss'), '#!/bin/sh\nexit 0\n');
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$PORTS"\n');
    chmodSync(join(bin, 'ss'), 0o755);
    chmodSync(join(bin, 'docker'), 0o755);
    const r = spawnSync('/bin/sh', ['-c', `${portInUse}port_in_use ${port}`], {
      cwd: bin,
      env: { PATH: `${bin}:/usr/bin:/bin`, PORTS: ports },
    });
    return r.status;
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test('a port docker publishes counts as taken even when ss lists no listener', () => {
  assert.equal(probe(3000), 0);
});

test('a port neither ss nor docker reports stays free', () => {
  assert.equal(probe(3002), 1);
});

test('sh checks the entire published range and ignores container ports', () => {
  for (const port of taken) assert.equal(probe(port), 0, `published port ${port}`);
  for (const port of free) assert.equal(probe(port), 1, `free port ${port}`);
});

const skipPwsh =
  process.env.HAIVE_INSTALLER_SKIP_PWSH === '1' || (!process.env.CI && !HAS_PWSH)
    ? 'pwsh unavailable or skipped'
    : false;

test(
  'ps1 checks the entire published range and ignores container ports',
  { skip: skipPwsh },
  (t) => {
    const source = readFileSync(new URL('../../install/install.ps1', import.meta.url), 'utf8');
    const probePs1 = source.match(/^function Test-PortInUse\b[\s\S]*?\n\}/m)?.[0];
    assert.ok(probePs1);
    const command = `
    function Get-NetTCPConnection {}
    function Invoke-Native { [pscustomobject]@{ Output = '${ports}' } }
    ${probePs1}
    foreach ($port in @(${[...taken, ...free].join(',')})) {
      if (Test-PortInUse $port) { $port }
    }`;
    const root = mkdtempSync(join(tmpdir(), 'install-ports-ps1-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const result = runPwsh({ root, bin: root, command });
    assert.equal(result.status, 0);
    assert.deepEqual(result.stdout.trim().split(/\s+/).map(Number), taken);
  },
);
