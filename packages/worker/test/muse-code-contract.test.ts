import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  downloadReferences,
  pins,
  helpPins,
  requireCurl,
  requireDownload,
  verifyHash,
  verifyHelp,
} from '../scripts/muse-code-verify.mjs';

describe('Muse probe refusal controls (synthetic inputs)', () => {
  it('drops shell fragments from download URLs', () => {
    expect(
      downloadReferences(
        'https://api.meta.ai/muse-launcher.sh https://api.meta.ai/muse-launcher.sh} https://$download_host/ https://*) https://%s\\n',
      ),
    ).toEqual(['https://api.meta.ai/muse-launcher.sh']);
  });

  it('refuses a payload changed during the offline phase (synthetic IO)', async () => {
    let lists = 0;
    const writes: string[] = [];
    const reads: string[] = [];
    vi.doMock('node:child_process', () => ({
      spawnSync: () => ({
        status: 0,
        stdout: `sample\tbuilt-in\t${lists++ === 2 ? 'on' : 'off'}\tdescription\tbuilt-in\n`,
        stderr: '',
      }),
    }));
    vi.doMock('node:fs', () => ({
      mkdirSync: () => {},
      readdirSync: () => [],
      statSync: () => {
        throw new Error('unexpected stat');
      },
      writeFileSync: (path: string) => {
        writes.push(path);
      },
      readFileSync: (path: string) => {
        reads.push(path);
        if (path === '/proc/net/route') return 'header\n';
        if (path.endsWith('/source.json')) return JSON.stringify({ payloadName: 'muse-bin-test' });
        if (path.endsWith('/version.json')) return JSON.stringify({ stdout: 'test' });
        return Buffer.from('modified payload');
      },
    }));
    const previous = process.argv[2];
    process.argv[2] = 'offline';
    try {
      await expect(import('../scripts/muse-code-capture.mjs')).rejects.toThrow('checksum mismatch');
      expect(writes).toContain('/tmp/contract/home-after-offline.json');
      expect(reads.at(-1)).toBe('/tmp/muse-empty-home/.local/bin/muse-bin-test');
      expect(writes).not.toContain('/tmp/contract/source.json');
    } finally {
      if (previous === undefined) delete process.argv[2];
      else process.argv[2] = previous;
      vi.doUnmock('node:fs');
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('refuses absent curl', () => {
    expect(() => requireCurl(false)).toThrow('curl is required');
    expect(() => requireCurl(true)).not.toThrow();
  });

  it.each([0, 204, 301, 404, 500])('refuses HTTP %i', (status) => {
    expect(() => requireDownload(status)).toThrow('download HTTP');
    expect(() => requireDownload(200)).not.toThrow();
  });

  it('refuses modified bytes with the original checksum', () => {
    const bytes = randomBytes(32);
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(verifyHash(bytes, hash)).toBe(hash);
    expect(() => verifyHash(Buffer.concat([bytes, Buffer.from('changed')]), hash)).toThrow(
      'checksum mismatch',
    );
  });

  it('refuses fake help even when the subprocess claimed success', () => {
    expect(() => verifyHelp('fake help', ['--provider', '--contributor-mode'])).toThrow(
      'help missing',
    );
    expect(() => verifyHelp('--provider --contributor-mode', ['--provider'])).not.toThrow();
    expect(() =>
      verifyHelp('--provider --contributor-mode', ['--provider'], helpPins.exec),
    ).toThrow('checksum mismatch');
  });
});

const root = new URL('./fixtures/muse-code/1.5.5-R11585.1/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), 'utf8');
const record = (name: string) => JSON.parse(read(`${name}.json`));

describe('Muse Code 1.5.5 (1.5.5-R11585.1), Linux x64, no credentials', () => {
  it('pins installer, launcher and native payload separately', () => {
    verifyHash(
      read('source.json'),
      'dbda6bd9ec1e552ec761ac362e46b33406e0fd64245584678f14879ab8ad2b4f',
    );
    const source = record('source');
    expect(source.hashes).toEqual(pins);
    expect(source.version).toBe('Muse Code 1.5.5 (1.5.5-R11585.1)');
    expect(source.platform).toBe('linux');
    expect(source.architecture).toBe('x64');
    expect(source.synthetic).toBe(false);
    expect(source.payloadName).toBe('muse-bin-1.5.5-R11585.1');
    for (const [file, info] of Object.entries(source.files)) {
      const fixture = info as { sha256: string; synthetic: boolean };
      expect(fixture.synthetic).toBe(false);
      expect(verifyHash(read(file), fixture.sha256)).toBe(fixture.sha256);
    }
  });

  it('lists every fixture in the manifest and only well-formed download URLs', () => {
    const source = record('source');
    expect(
      readdirSync(root)
        .filter((name) => name !== 'source.json' && name !== 'jsonl')
        .sort(),
    ).toEqual(Object.keys(source.files).sort());
    for (const value of source.downloadReferences) {
      expect(downloadReferences(value)).toEqual([value]);
    }
  });

  it.each(Object.keys(helpPins))('pins captured %s output', (name) => {
    const result = record(name);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(() => verifyHelp(result.stdout, [], helpPins[name])).not.toThrow();
  });

  it('pins the advertised execution flags and effort list', () => {
    const text = record('exec').stdout;
    verifyHelp(text, [
      '--json',
      '--prompt-file',
      '--api-key-stdin',
      '--provider',
      '--model',
      '--contributor-mode <on|off>',
      '--reasoning-effort',
      '--effort',
      'none|minimal|low|medium|high|xhigh|max|ultra',
      '--disable-web-tools',
      '--disable-reminders',
      '--disable-request-user-input',
      '--no-foreign-personal-context',
      '--max-model-steps',
      '--approval-mode',
      '--approval-judge',
      '--disable-write',
      '--disable-shell',
      '--trust-workspace',
      '--disable-sandbox',
    ]);
    expect(record('help').stdout).toContain('--echo-delay-ms');
    expect(text).not.toContain('--echo-delay-ms');
    expect(JSON.parse(record('version-json').stdout)).toEqual({
      version: '1.5.5',
      logFormatGeneration: 1,
    });
  });

  it('captures an empty HOME and help-time writes without claiming credential paths', () => {
    expect(record('home-empty')).toEqual([]);
    const before = record('home-before-help') as { path: string }[];
    const after = record('home-after-help') as { path: string }[];
    expect(before.some((file) => file.path === '.local/bin/muse')).toBe(true);
    expect(after.some((file) => file.path === '.local/bin/muse-bin-1.5.5-R11585.1')).toBe(true);
    const marker = '.local/bin/.muse-update-checked-at';
    expect(before.some((file) => file.path === marker)).toBe(false);
    expect(after.some((file) => file.path === marker)).toBe(true);
    expect(after.some((file) => file.path.endsWith('/auth.json'))).toBe(false);
    expect(record('offline-network').routes.trim().split('\n')).toHaveLength(1);
  });

  it('pins offline schema export, skill controls and rejected execution options', () => {
    const checks = record('offline');
    for (const name of ['echo-plain', 'echo-contributor-off']) {
      expect(checks[name].status).toBe(0);
      expect(checks[name].stdout).toBe('echo: T1055 local echo only\n');
      expect(checks[name].command).toContain('echo');
    }
    expect(checks['echo-contributor-off'].command).toContain('--contributor-mode');
    expect(checks['echo-contributor-off'].command).toContain('off');
    expect(checks['skills-disable-builtin'].status).toBe(0);
    const skill = checks['skills-disable-builtin'].command[3];
    expect(
      checks['skills-list'].stdout
        .split('\n')
        .map((line: string) => line.split('\t').slice(0, 3).join('\t')),
    ).toContain(`${skill}\tbuilt-in\ton`);
    expect(checks['skills-disable-builtin'].stdout).toContain(`${skill}\tbuilt-in\toff`);
    expect(checks['skills-list-after-disable'].status).toBe(0);
    expect(
      checks['skills-list-after-disable'].stdout
        .split('\n')
        .map((line: string) => line.split('\t').slice(0, 3).join('\t')),
    ).toContain(`${skill}\tbuilt-in\toff`);
    expect(checks.schema.status).toBe(0);
    expect(checks['schema-export'].status).toBe(0);
    expect(record('schema-export-files').map((file: { path: string }) => file.path)).toEqual([
      'manifest.json',
      'msp.schema.json',
    ]);
    expect(checks['skills-list'].status).toBe(0);
    expect(checks['skills-list'].stdout).toContain('NAME\tSCOPE\tACTIVATION');
    expect(checks['skills-disable'].status).toBe(1);
    expect(checks['skills-disable'].stderr).toContain('skill not found');
    expect(checks['echo-exec-delay'].status).toBe(2);
    expect(checks['echo-exec-delay'].stderr).toContain("unexpected argument '--echo-delay-ms'");
    expect(checks['invalid-contributor'].status).toBe(2);
    expect(checks['invalid-contributor'].stderr).toContain('expected on|off');
    expect(checks['invalid-effort'].status).toBe(2);
    expect(checks['invalid-effort'].stderr).toContain('unsupported reasoning effort');
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      expect(checks[`effort-${effort}`].status).toBe(2);
      expect(checks[`effort-${effort}`].stderr).toContain(
        '--reasoning-effort is not supported with --provider echo',
      );
    }
  });
});
