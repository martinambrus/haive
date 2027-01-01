import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CLI_INSTALL_METADATA } from '@haive/shared';
import { resolveImageTag } from '../src/sandbox/image-cache.js';
import { describe, expect, it } from 'vitest';
import { buildProviderInstallLines } from '../src/cli-versions/codegen.js';

/** The `curl -fsSL ... | ... bash ...` line for a curl-script provider. */
function curlLine(name: 'antigravity' | 'grok', version: string | null): string {
  const { lines } = buildProviderInstallLines(name, version);
  const line = lines.find((l) => l.includes('curl -fsSL'));
  expect(line, `${name} emitted no curl install line`).toBeDefined();
  return line!;
}

describe('curl-script install codegen', () => {
  // REGRESSION GUARD. `--dir /usr/local/bin` used to be hardcoded in codegen; it moved into
  // install-metadata as `installArgs` so grok could steer its own installer with an env var
  // instead. antigravity is the only pre-existing user of that branch, so if this line drifts
  // by even a byte, the refactor silently changed where an existing CLI installs.
  it('renders antigravity exactly as before the InstallSpec refactor', () => {
    expect(curlLine('antigravity', null)).toBe(
      'RUN curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin',
    );
  });

  it('does not append a version to antigravity (versionPinnable: false)', () => {
    // Even when a version is on hand: its installer is a manifest downloader with no version
    // argument, so passing one would be sent to a script that cannot honour it.
    expect(curlLine('antigravity', '1.2.3')).toBe(curlLine('antigravity', null));
  });

  it('steers grok with env vars rather than a --dir flag', () => {
    // grok validates $1 as a version and exits "Invalid version format" on a flag, so --dir
    // would break the image build outright.
    const line = curlLine('grok', null);
    expect(line).toBe(
      'RUN curl -fsSL https://x.ai/cli/install.sh | HOME=/opt/grok GROK_BIN_DIR=/usr/local/bin bash -s',
    );
    expect(line).not.toContain('--dir');
  });

  it('sets HOME so the payload is reachable by the sandbox user', () => {
    // REGRESSION GUARD for a shipped break. GROK_BIN_DIR alone only relocates the symlink;
    // DOWNLOAD_DIR is hardcoded to "$HOME/.grok/downloads". Without HOME the real binary sits
    // under root's 0700 home and the image is dead for the non-root `node` user the sandbox
    // runs as (`Cannot find module '/grok'`), while still passing every root-only smoke test.
    expect(curlLine('grok', null)).toContain('HOME=/opt/grok');
  });

  it('passes a pinned grok version as the installer positional', () => {
    expect(curlLine('grok', '1.0.3')).toBe(
      'RUN curl -fsSL https://x.ai/cli/install.sh | HOME=/opt/grok GROK_BIN_DIR=/usr/local/bin bash -s -- 1.0.3',
    );
  });

  it('disables grok auto-update via config file (it has no env knob)', () => {
    const { lines, supported } = buildProviderInstallLines('grok', null);
    expect(supported).toBe(true);
    const joined = lines.join('\n');
    expect(joined).toContain('auto_update = false');
    expect(joined).toContain('/root/.grok/config.toml');
  });
});

describe('config-file auto-update codegen', () => {
  // THE INVARIANT, and the one that actually failed in production: a Dockerfile instruction is
  // ONE physical line. The original emitter interpolated the config content raw, so grok's
  // two-line TOML split the RUN and docker parsed line 2 as an instruction —
  // `dockerfile parse error: unknown instruction: auto_update`. Asserting the general property
  // rather than grok's specific string means the next multi-line config cannot reintroduce it.
  it('never emits a line containing a newline, for any provider', () => {
    const providers = ['claude-code', 'codex', 'gemini', 'amp', 'antigravity', 'grok'] as const;
    for (const name of providers) {
      for (const version of [null, '9.9.9']) {
        for (const line of buildProviderInstallLines(name, version).lines) {
          expect(line, `${name} emitted a multi-line Dockerfile instruction`).not.toContain('\n');
        }
      }
    }
  });

  it('renders grok multi-line TOML as one RUN with an arg per line', () => {
    // `printf '%s\n'` repeats its format per operand, so two args produce two file lines.
    const line = buildProviderInstallLines('grok', null).lines.find((l) => l.includes('printf'));
    expect(line).toBe(
      "RUN mkdir -p /root/.grok && printf '%s\\n' '[cli]' 'auto_update = false' > /root/.grok/config.toml",
    );
  });

  it('leaves codex single-line content byte-identical', () => {
    // The compatibility half of the fix: one arg in, one arg out, exactly as before.
    const line = buildProviderInstallLines('codex', null).lines.find((l) => l.includes('printf'));
    expect(line).toBe(
      "RUN mkdir -p /root/.codex && printf '%s\\n' 'check_for_update_on_startup = false' > /root/.codex/config.toml",
    );
  });

  it("writes gemini's whole system settings file in one place", () => {
    // `printf >` replaces the file, so every setting gemini needs has to be in this one write:
    // a second writer (the base image once was one) loses everything this line does not carry.
    const lines = buildProviderInstallLines('gemini', null).lines.filter((l) =>
      l.includes('/etc/gemini-cli/settings.json'),
    );
    expect(lines).toEqual([
      'RUN mkdir -p /etc/gemini-cli && printf \'%s\\n\' \'{"experimental":{"enableAgents":false},"general":{"enableAutoUpdate":false,"enableAutoUpdateNotification":false},"skills":{"disabled":["skill-creator","antigravity-support"]}}\' > /etc/gemini-cli/settings.json',
    ]);
  });
});

describe('node-owned home dirs codegen', () => {
  it("pre-creates agy's config dir owned by the sandbox user", () => {
    // A mount beneath ~/.gemini/config otherwise leaves the dir root-owned and agy cannot start.
    expect(buildProviderInstallLines('antigravity', null).lines).toContain(
      'RUN mkdir -p /home/node/.gemini/config && chown node:node /home/node/.gemini/config',
    );
  });

  it('adds no such line to any other provider', () => {
    for (const name of ['claude-code', 'codex', 'gemini', 'amp', 'grok'] as const) {
      expect(buildProviderInstallLines(name, null).lines.join('\n')).not.toContain('chown');
    }
  });
});

describe('native Muse Code artifact', () => {
  it('installs the fixture artifact with size, checksum and full-build assertions', () => {
    const { lines, supported } = buildProviderInstallLines('muse-code', null);
    expect(supported).toBe(true);
    expect(lines.filter((line) => line.startsWith('RUN '))).toMatchInlineSnapshot(`
      [
        "RUN if ! id -u node >/dev/null 2>&1; then if id -u ubuntu >/dev/null 2>&1; then usermod -l node -d /home/node -m ubuntu && groupmod -n node ubuntu; else groupadd -g 1000 node 2>/dev/null || groupadd node; useradd -u 1000 -g node -m -s /bin/bash node 2>/dev/null || useradd -g node -m -s /bin/bash node; fi; fi",
        "RUN test "$(uname -s)/$(uname -m)" = 'Linux/x86_64' || { echo 'Native artifact requires Linux x86_64' >&2; exit 1; }",
        "RUN mkdir -p '/opt/muse-code' && curl -fsSL --max-time 1500 'https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.5.5-R11585.1&file=muse-x86-linux' -o '/opt/muse-code/muse' && printf '%s\\n' 'cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af  /opt/muse-code/muse' | sha256sum -c - && test "$(stat -c %s '/opt/muse-code/muse')" = '562870904' && chmod 0755 '/opt/muse-code/muse' && reported="$('/opt/muse-code/muse' --version)" && { test "$(printf '%s\\n' "$reported" | sed -n 's/.*(\\([^()]*\\))$/\\1/p')" = '1.5.5-R11585.1' || { printf 'expected Muse Code build %s, got: %s\\n' '1.5.5-R11585.1' "$reported" >&2; exit 1; }; } && ln -sf '/opt/muse-code/muse' '/usr/local/bin/muse'",
        "RUN mkdir -p /home/node/.config/muse && chown node:node /home/node/.config/muse",
      ]
    `);
    const text = lines.join('\n');
    const manifest = JSON.parse(
      readFileSync(
        new URL('./fixtures/muse-code/1.5.5-R11585.1/download-manifest.json', import.meta.url),
        'utf8',
      ),
    ).body;
    const artifact = manifest.artifacts.x86_linux;
    expect(text).toContain(artifact.url);
    expect(text).toContain(artifact.checksum);
    expect(text).toContain(String(artifact.size));
    expect(text).toContain(manifest.version);
    expect(text).toContain('sha256sum -c -');
    expect(text).toContain('stat -c %s');
    expect(text).toContain('--version');
    expect(text).toContain('uname -s');
    expect(text).toContain('uname -m');
    expect(text).toContain('exit 1');
    expect(text).toContain('/opt/muse-code/muse');
    expect(text).not.toContain('/root');
    expect(lines).toContain('ENV MUSE_NO_AUTO_UPDATE=1');
    expect(lines).toContain(
      'RUN mkdir -p /home/node/.config/muse && chown node:node /home/node/.config/muse',
    );
    expect(buildProviderInstallLines('muse-code', '9.9.9')).toEqual({ lines, supported });
    expect(CLI_INSTALL_METADATA['muse-code']).toMatchObject({
      versionSource: { kind: 'none' },
      versionPinnable: false,
    });
  });

  it.each([
    ['Renamed banner 2.0 (1.5.5-R11585.1)', true],
    ['Muse Code 1.5.5 (wrong-build)', false],
    ['Muse Code 1.5.5', false],
    ['Muse Code 1.5.5 (1.5.5-R11585.1) extra', false],
  ])('checks only the trailing build token: %s', (reported, accepted) => {
    const line = buildProviderInstallLines('muse-code', null).lines.find((l) =>
      l.includes('reported='),
    )!;
    const assertion = line.slice(
      line.indexOf(' && ', line.indexOf('reported=')) + 4,
      line.lastIndexOf(' && ln'),
    );
    const result = spawnSync('/bin/sh', ['-c', assertion], {
      env: { ...process.env, reported },
      encoding: 'utf8',
    });
    expect(result.status).toBe(accepted ? 0 : 1);
    expect(result.stderr).toBe(
      accepted ? '' : `expected Muse Code build 1.5.5-R11585.1, got: ${reported}\n`,
    );
  });

  it('includes the artifact pin in image identity', () => {
    const params = {
      name: 'muse-code' as const,
      cliVersion: null,
      providerId: 'fixture',
      sandboxDockerfileExtra: null,
    };
    const before = resolveImageTag(params);
    expect(before).not.toBeNull();
    const install = CLI_INSTALL_METADATA['muse-code'].install;
    if (install.kind !== 'versioned-artifact') throw new Error('expected native artifact');
    const original = install.sha256;
    try {
      install.sha256 = '0'.repeat(64);
      expect(resolveImageTag(params)?.tag).not.toBe(before?.tag);
    } finally {
      install.sha256 = original;
    }
  });
});
