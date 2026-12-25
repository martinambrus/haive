// Every helper script HEAD's installers write is one the updater will recognise later, so an edit to
// a generator needs its new hash in legacy-scripts.ts (and its fixture) before it can ship.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { recogniseLegacyScript } from '../../packages/updater/src/legacy-scripts.ts';
import { HAS_PWSH, installPs1, installSh } from './static-legacy.mjs';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'legacy-scripts-head-'));
after(() => rmSync(root, { recursive: true, force: true }));

const assertRecognised = (dir, names) => {
  for (const name of names)
    assert.equal(
      recogniseLegacyScript(name, readFileSync(join(dir, name))).recognised,
      true,
      `${name} from HEAD's installer is not in packages/updater/src/legacy-scripts.ts`,
    );
};

describe('sh', { skip: process.platform === 'win32' && 'install.sh needs a POSIX shell' }, () => {
  for (const channel of [false, true])
    for (const overlay of ['none', 'gpu', 'vulkan'])
      it(`recognises the ${channel ? 'channel' : 'public'} scripts, overlay ${overlay}`, () => {
        assertRecognised(installSh(root, { channel, overlay }).dir, ['haive', 'uninstall.sh']);
      });
});

// The PowerShell renders are pinned on Linux only: the macOS job measures bash 3.2 and BSD sed.
// ci.yml's script job skips them; platform-checks' installer-controls runs them on the pinned image.
const pwshSkipped = process.env.HAIVE_INSTALLER_SKIP_PWSH === '1';
const skipPs1 =
  process.platform === 'darwin'
    ? 'PowerShell renders are pinned on Linux'
    : pwshSkipped
      ? 'pwsh skipped'
      : !HAS_PWSH && 'no PowerShell';

if (process.env.CI && process.platform === 'linux' && !pwshSkipped)
  it('CI requires a PowerShell harness', () => assert.ok(HAS_PWSH));

describe('ps1', { skip: skipPs1 }, () => {
  for (const channel of [false, true])
    it(`recognises the ${channel ? 'channel' : 'public'} scripts`, () => {
      assertRecognised(installPs1(root, { channel }).dir, ['haive.ps1', 'uninstall.ps1']);
    });
});
