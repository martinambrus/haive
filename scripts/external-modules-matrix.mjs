#!/usr/bin/env node
// Turns the HAIVE_EXTERNAL_MODULES repository variable ("<id>=<owner>/<repo> ...", space-separated)
// into the job matrix of .github/workflows/external-modules.yml. A malformed entry fails the run:
// the value reaches `with.repository` and `path`, so nothing unvalidated may pass.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

// Same rule as module-ci.sh and MODULE_ID_PATTERN in @haive/shared/modularity.
const ID = /^[a-z0-9][a-z0-9-]{0,22}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export function parseExternalModules(value) {
  const text = (value ?? '').replace(/^ +| +$/g, '');
  if (text === '') return [];
  const seen = new Set();
  return text.split(' ').map((entry, index) => {
    const shown = `entry ${index + 1} ${JSON.stringify(entry)}`;
    const parts = entry.split('=');
    if (parts.length !== 2) throw new Error(`${shown}: expected <id>=<owner>/<repo>`);
    const [id, repo] = parts;
    if (!ID.test(id)) throw new Error(`${shown}: invalid module id`);
    if (!REPO.test(repo)) throw new Error(`${shown}: invalid repository`);
    if (seen.has(id)) throw new Error(`${shown}: duplicate module id`);
    seen.add(id);
    return { id, repo };
  });
}

function main() {
  const out = process.env.GITHUB_OUTPUT;
  const emit = (line) => out && appendFileSync(out, `${line}\n`);
  const skip = (why) => {
    console.log(`::notice::External module check skipped: ${why}.`);
    emit('run=false');
  };
  const raw = process.env.HAIVE_EXTERNAL_MODULES ?? '';
  if (raw.trim() === '') return skip('repository variable HAIVE_EXTERNAL_MODULES is not set');
  if (process.env.HAS_TOKEN !== 'true')
    return skip(
      'secret HAIVE_MODULES_READ_TOKEN is not available to this run (fork, Dependabot or not yet added)',
    );
  let modules;
  try {
    modules = parseExternalModules(raw);
  } catch (error) {
    console.log(`::error::HAIVE_EXTERNAL_MODULES is malformed: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  emit('run=true');
  emit(`matrix=${JSON.stringify({ include: modules })}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
