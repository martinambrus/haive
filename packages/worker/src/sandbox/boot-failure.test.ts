import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { appOutputFailureReason } from './boot-failure.js';

describe('appOutputFailureReason', () => {
  it.each([
    [
      '- Downloading symfony/error-handler (v7.2.0)',
      'Installation failed, reverting ./composer.json',
    ],
    ['Collecting http-errors==2.0', 'PHP Fatal error: ...'],
    ['webpack compiled with 0 errors', 'Error: listen EADDRINUSE'],
    ['Installing dependencies', 'npm ERR! code ELIFECYCLE'],
    ['Starting app', 'TypeError: x is not a function'],
    ['Loading composer repositories', 'Composer update failed.'],
    ['Compiling', 'Build failed.'],
  ])('selects the diagnostic after %s', (banner, diagnostic) => {
    const output = [banner, diagnostic, 'See log for details'].join('\n');
    expect(appOutputFailureReason(output, '/app')).toBe(diagnostic);
  });

  it('bounds failure matching on long words and repeated near misses', () => {
    const source = new URL('./boot-failure.ts', import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `
        import { appOutputFailureReason } from ${JSON.stringify(source)};
        const output = ['x'.repeat(200000), 'ErrorException'.repeat(15000), 'done'].join('\\n');
        if (appOutputFailureReason(output, '/app') !== 'done') throw new Error('matched a substring');
        `,
      ],
      { timeout: 3000 },
    );
  });
});
