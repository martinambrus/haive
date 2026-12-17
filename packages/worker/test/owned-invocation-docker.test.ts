import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared';
import { defaultDockerRunner, spawnAndCollect } from '../src/sandbox/docker-runner.js';

// Deliberately manual offline acceptance. It never acquires/builds an image or uses the dev stack.
describe.skipIf(process.env.OWNED_INVOCATION_DOCKER_TEST !== '1')(
  'offline owned Docker lifecycle',
  () => {
    it('uses a preloaded image and removes only its journalled container while a labelled decoy survives', async (context) => {
      const inspected = await spawnAndCollect(
        'docker',
        ['image', 'inspect', '--format', '{{.Id}}', 'node:26-bookworm-slim'],
        { timeoutMs: 3000 },
      );
      if (inspected.exitCode !== 0 || !/^sha256:[a-f0-9]{64}$/.test(inspected.stdout.trim())) {
        context.skip(
          'Preloaded node:26-bookworm-slim is absent or Docker is unavailable; no pull/build permitted',
        );
        return;
      }
      const image = inspected.stdout.trim();
      const install = `bench_offline_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      const decoyName = `${install}-decoy`;
      let decoy: string | undefined;
      const command = (args: string[]) =>
        spawnAndCollect('docker', args, {
          timeoutMs: 3000,
          supervision: { installId: install, killGraceMs: 100 },
        });
      try {
        const created = await command([
          'create',
          '--pull',
          'never',
          '--network',
          'none',
          '--name',
          decoyName,
          '--label',
          `${INSTALL_LABEL}=${install}`,
          image,
          'node',
          '-e',
          'process.exit(0)',
        ]);
        decoy = created.stdout.trim();
        expect(created.exitCode).toBe(0);
        expect(decoy).toMatch(/^[a-f0-9]{64}$/);
        const events: unknown[] = [];
        const out = await defaultDockerRunner.run({
          image,
          cmd: ['node', '-e', 'process.stdin.on("data", b => process.stdout.write(b));'],
          stdinPrompt: 'offline recorder\né🙂\n',
          network: 'none',
          pull: 'never',
          readOnly: true,
          capDrop: ['ALL'],
          securityOpt: ['no-new-privileges'],
          supervision: { installId: install, cleanupTimeoutMs: 3000, killGraceMs: 100 },
          timeoutMs: 3000,
          onLifecycle: (event) => events.push(event),
        });
        expect(out.exitCode).toBe(0);
        expect(out.stdout).toBe('offline recorder\né🙂\n');
        expect(out.cleanup?.status).toBe('verified-absent');
        expect(events).toContainEqual({ type: 'stdin-written' });
        expect(events).toContainEqual({ type: 'stdin-closed' });
        const listed = await command([
          'ps',
          '-a',
          '--no-trunc',
          '--filter',
          `label=${INSTALL_LABEL}=${install}`,
          '--format',
          '{{.ID}}',
        ]);
        expect(listed.exitCode).toBe(0);
        expect(listed.stdout.trim().split('\n')).toEqual([decoy]);
      } finally {
        // Even test-finally requires an exact owner check before removing its one decoy.
        if (decoy && /^[a-f0-9]{64}$/.test(decoy)) {
          const label = await command([
            'inspect',
            '--format',
            `{{index .Config.Labels "${INSTALL_LABEL}"}}`,
            decoy,
          ]);
          const name = await command(['inspect', '--format', '{{.Name}}', decoy]);
          if (
            label.exitCode === 0 &&
            label.stdout.trim() === install &&
            name.exitCode === 0 &&
            name.stdout.trim() === `/${decoyName}`
          ) {
            const removed = await command(['rm', '-f', decoy]);
            expect(removed.exitCode).toBe(0);
          }
        }
      }
    });
  },
);
