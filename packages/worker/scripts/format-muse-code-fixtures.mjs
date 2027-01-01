// Format only captured records, then hash the formatted bytes into the source manifest.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [directory, prettier] = process.argv.slice(2);
if (!directory || !prettier) throw new Error('capture directory and Prettier executable required');
const root = resolve(directory);
// The repository config, and no ignore file: Prettier skips an ignored path silently, and a capture
// directory often sits under one (`.claude/`), so the records would stay unformatted.
const config = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.prettierrc');
const files = readdirSync(root)
  .filter((name) => name !== 'source.json')
  .sort();
const format = (names) =>
  execFileSync(
    prettier,
    [
      '--config',
      config,
      '--ignore-path',
      '/dev/null',
      '--write',
      ...names.map((name) => `${root}/${name}`),
    ],
    {
      stdio: 'inherit',
    },
  );
// Check the manifest before writing anything, so a wrong directory is refused unchanged.
const source = JSON.parse(readFileSync(`${root}/source.json`, 'utf8'));
if (JSON.stringify(files) !== JSON.stringify(Object.keys(source.files).sort())) {
  throw new Error('capture files differ from source manifest');
}
format(files);
for (const name of files) {
  source.files[name].sha256 = createHash('sha256')
    .update(readFileSync(`${root}/${name}`))
    .digest('hex');
}
source.formatting =
  'format-muse-code-fixtures.mjs: Prettier --write records, regenerate SHA256 from formatted bytes, Prettier --write source.json';
writeFileSync(`${root}/source.json`, JSON.stringify(source, null, 2) + '\n');
format(['source.json']);
