import { describe, expect, it } from 'vitest';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import {
  CODEX_WEB_SEARCH_DISABLED,
  CODEX_WEB_SEARCH_KEY,
  TRANSPORT_MECHANISMS,
  type PolicyTransport,
} from '../src/cli-adapters/transport-policy.js';

// Opt-in attestation (acceptance control 8): names an ALREADY-PRESENT image whose CLI builds must still
// spell the mechanisms the registry claims. Skipped without S3C_POLICY_IMAGE. Never pulls, builds,
// mounts, uses a network, or touches a haive-* container.
const IMAGE = process.env.S3C_POLICY_IMAGE;
const FLAG = /(?<![\w-])--[A-Za-z][\w-]*/g;
const CODEX_HOME = '/tmp/s3c-codex-home';

interface CliTarget {
  label: string;
  argv: string[];
  transports: PolicyTransport[];
}

const CLIS: CliTarget[] = [
  { label: 'claude', argv: ['claude'], transports: ['claude-code', 'ollama-claude'] },
  { label: 'codex exec', argv: ['codex', 'exec'], transports: ['codex-exec'] },
  { label: 'codex app-server', argv: ['codex', 'app-server'], transports: ['codex-app-server'] },
  { label: 'gemini', argv: ['gemini'], transports: ['gemini'] },
  { label: 'agy', argv: ['agy'], transports: ['antigravity'] },
];

function run(args: string[], env: string[] = []) {
  return spawnAndCollect(
    'docker',
    [
      'run',
      '--rm',
      '--pull',
      'never',
      '--network',
      'none',
      '--label',
      'haive.bench.owner=s3c',
      ...env.flatMap((e) => ['-e', e]),
      IMAGE as string,
      ...args,
    ],
    { timeoutMs: 20000 },
  );
}

async function imagePresent(): Promise<boolean> {
  const inspected = await spawnAndCollect('docker', ['image', 'inspect', IMAGE as string], {
    timeoutMs: 20000,
  });
  return inspected.exitCode === 0;
}

describe.skipIf(!IMAGE)('transport policy mechanisms in the sandbox image', () => {
  for (const cli of CLIS) {
    it(`${cli.label} --help still spells every shipped-help flag the registry claims`, async (context) => {
      if (!(await imagePresent())) {
        context.skip('image absent');
        return;
      }
      const help = await run([...cli.argv, '--help']);
      const text = `${help.stdout}\n${help.stderr}`;
      if (help.exitCode !== 0 || text.trim() === '') {
        context.skip(`${cli.label} not in the image`);
        return;
      }
      for (const transport of cli.transports) {
        for (const [capability, claim] of Object.entries(TRANSPORT_MECHANISMS[transport])) {
          if (!claim || claim.evidence !== 'shipped-help') continue;
          for (const flag of claim.spelling.match(FLAG) ?? []) {
            expect(
              text.includes(flag),
              `${transport} ${capability}: ${flag} missing from \`${cli.argv.join(' ')} --help\``,
            ).toBe(true);
          }
        }
      }
    });
  }

  it('codex strict config accepts web_search disabled and rejects a bad value and an unknown key', async (context) => {
    if (!(await imagePresent())) {
      context.skip('image absent');
      return;
    }
    const probe = (override: string) =>
      run(
        [
          'sh',
          '-c',
          `mkdir -p ${CODEX_HOME} && exec codex app-server --strict-config --print-startup-config -c '${override}'`,
        ],
        [`CODEX_HOME=${CODEX_HOME}`],
      );
    const help = await run(['codex', '--help']);
    if (help.exitCode !== 0 || `${help.stdout}${help.stderr}`.trim() === '') {
      context.skip('codex not in the image');
      return;
    }
    const accepted = await probe(`${CODEX_WEB_SEARCH_KEY}="${CODEX_WEB_SEARCH_DISABLED}"`);
    expect(
      accepted.exitCode,
      `codex-app-server web: ${CODEX_WEB_SEARCH_KEY} disabled accepted`,
    ).toBe(0);
    const bogus = await probe(`${CODEX_WEB_SEARCH_KEY}="bogus"`);
    expect(bogus.exitCode, `codex-app-server web: bogus value rejected`).not.toBe(0);
    const unknown = await probe(`${CODEX_WEB_SEARCH_KEY}_nope="x"`);
    expect(
      unknown.exitCode,
      `codex-app-server web: unknown key rejected under --strict-config`,
    ).not.toBe(0);
  });
});
