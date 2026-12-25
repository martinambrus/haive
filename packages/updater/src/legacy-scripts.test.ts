import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LEGACY_SCRIPT_HASHES,
  normaliseScript,
  recogniseLegacyScript,
  type LegacyScriptName,
} from './legacy-scripts.js';

const NAMES: LegacyScriptName[] = ['haive', 'uninstall.sh', 'haive.ps1', 'uninstall.ps1'];
const DIR = join(import.meta.dirname, '../test/fixtures/legacy-scripts');
const DC = 'DC="docker compose -f docker-compose.yml -f docker-compose.run.yml';

const fixtures = readdirSync(DIR).map((file) => {
  const [, name, sha] = /^(.+)\.([0-9a-f]{12})$/.exec(file) ?? [];
  return { file, name: name as LegacyScriptName, sha, text: readFileSync(join(DIR, file), 'utf8') };
});

// The fixtures hold the CPU `haive` only: the installer writes a GPU one by adding its overlay here.
const variants = fixtures.flatMap((f) => {
  if (f.name !== 'haive') return [f];
  expect(f.text.split(`${DC}"`)).toHaveLength(2);
  return [
    f,
    ...['gpu', 'vulkan'].map((gpu) => ({
      ...f,
      file: `${f.file} (${gpu})`,
      text: f.text.replace(`${DC}"`, `${DC} -f docker-compose.${gpu}.yml"`),
    })),
  ];
});

const recognise = (name: LegacyScriptName, text: string) =>
  recogniseLegacyScript(name, Buffer.from(text));
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

describe('legacy helper scripts', () => {
  it('lists exactly the hashes of every script an installer wrote', () => {
    for (const name of NAMES) {
      const hashes = variants
        .filter((f) => f.name === name)
        .map((f) => hash(normaliseScript(name, Buffer.from(f.text))!.text));
      expect([...LEGACY_SCRIPT_HASHES[name]].sort(), name).toEqual(hashes.sort());
    }
    expect(NAMES.map((name) => LEGACY_SCRIPT_HASHES[name].size)).toEqual([36, 9, 10, 10]);
  });

  it('keeps each fixture under the hash it is named after', () => {
    for (const f of fixtures) {
      const normalised = normaliseScript(f.name, Buffer.from(f.text))!.text;
      expect(hash(normalised).slice(0, 12), f.file).toBe(f.sha);
    }
  });

  it('recognises a script an editor or a Windows checkout re-encoded', () => {
    for (const { file, name, text } of variants) {
      const crlf = text.replaceAll('\n', '\r\n');
      for (const changed of [text, crlf, `\uFEFF${text}`, `${text}\n\n\n`, `\uFEFF${crlf}\r\n\r\n`])
        expect(recognise(name, changed).recognised, file).toBe(true);
    }
  });

  const naming = variants.filter(
    (f) => f.name === 'haive' && f.text.includes('/releases/download/'),
  );

  it('recognises a fork install and returns its repository', () => {
    // Six public texts name the repository, each with three GPU variants.
    expect(naming).toHaveLength(18);
    for (const { file, text } of naming) {
      expect(recognise('haive', text), file).toEqual({
        recognised: true,
        repo: 'martinambrus/haive',
      });
      const fork = text.replace('martinambrus/haive', 'someone/fork');
      expect(recognise('haive', fork), file).toEqual({ recognised: true, repo: 'someone/fork' });
    }
  });

  it('refuses an edited script', () => {
    for (const { file, name, text } of variants) {
      const middle = text.length >> 1;
      const edited = `${text.slice(0, middle)}~${text.slice(middle + 1)}`;
      expect(recognise(name, edited), file).toEqual({ recognised: false });
      expect(recognise(name, `${text} `), file).toEqual({ recognised: false });
    }
  });

  it('refuses a manifest from another host or a slug that is not one', () => {
    for (const { file, text } of naming) {
      for (const [from, to] of [
        ['https://github.com/', 'https://gitlab.com/'],
        ['https://github.com/', 'https://github.com.example.org/'],
        ['martinambrus/haive', 'some"one/fork'],
        ['martinambrus/haive', 'some one/fork'],
        ['martinambrus/haive', 'someone/fork/extra'],
      ] as const) {
        const changed = Buffer.from(text.replace(from, to));
        expect(normaliseScript('haive', changed), `${file} ${to}`).toBeNull();
        expect(recogniseLegacyScript('haive', changed)).toEqual({ recognised: false });
      }
    }
  });

  it('recognises a script only under its own name', () => {
    for (const { file, name, text } of variants)
      for (const other of NAMES.filter((n) => n !== name))
        expect(recognise(other, text).recognised, `${file} as ${other}`).toBe(false);
  });
});
