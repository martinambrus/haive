import { describe, expect, it } from 'vitest';
import { classifyBrowserEnvFailure } from './_browser-env-guard.js';

const change = (...files: string[]) => ({
  files,
  total: files.length,
  truncated: false,
  scanError: null,
  browserScan: { version: 1 as const, ordinaryEdits: true },
  changedLines: Object.fromEntries(files.map((file) => [file, 'lines 2-4'])),
});
const docs = change('README.md');
const measurement = { httpStatus: 503, referencesProse: false };
const health = { source: 'health' as const, observation: measurement, failureCount: 2 };

describe('browser repair on a prose change', () => {
  it.each(['README', 'CHANGELOG', 'README.md', 'README-fr.rst', 'changelog.TXT'])(
    'accepts a measured edit to %s with a 5xx and an error page',
    (file) => {
      expect(classifyBrowserEnvFailure(change(file), health)).toEqual({
        reason: 'prose_only_5xx',
        source: 'health',
        httpStatus: 503,
        failureIndices: [0, 1],
      });
    },
  );

  it.each([
    'bootstrap.php',
    '.ddev/config.yaml',
    'docs/README.md',
    'README.mdx',
    'README.adoc',
    'README.generated.md',
    'README.php.md',
    'README.png',
    'site/CHANGELOG',
    '.github/workflows/check.yml',
    'requirements.txt',
    'LICENSE.txt',
    'CHANGELOG.md/other.md',
  ])('keeps %s actionable', (file) => {
    expect(classifyBrowserEnvFailure(change('README.md', file), health)).toBeNull();
  });

  it.each([
    undefined,
    change(),
    { ...docs, browserScan: undefined },
    { ...docs, scanError: 'failed' },
    { ...docs, scanError: undefined },
    { ...docs, total: 2 },
    { ...docs, truncated: true },
    { ...docs, changedLines: {} },
    { ...docs, browserScan: { version: 1 as const, ordinaryEdits: false } },
    { ...docs, nestedRepositories: { 'app/': 'unborn' as const } },
  ])('requires complete versioned evidence %#', (files) => {
    expect(classifyBrowserEnvFailure(files, health)).toBeNull();
  });

  it.each([null, 200, 403, 499, 500.5, 600])(
    'cannot settle an error page, log or trace at %s',
    (httpStatus) => {
      expect(
        classifyBrowserEnvFailure(docs, { ...health, observation: { ...measurement, httpStatus } }),
      ).toBeNull();
    },
  );

  it.each([
    ['https://app.ddev.site', 'https://app.ddev.site/', true],
    ['https://app.ddev.site/', 'https://app.ddev.site', true],
    ['https://app.ddev.site', 'https://app.ddev.site/other', false],
    ['invalid', 'invalid', false],
  ] as const)('compares parsed pages %s and %s', (appUrl, requested_page, matches) => {
    const verdict = classifyBrowserEnvFailure(docs, {
      source: 'prepare',
      observation: measurement,
      appUrl,
      failures: [
        { kind: 'navigation_blocked', status: 503, requested_page, description: 'Unavailable' },
      ],
    });
    expect(verdict !== null).toBe(matches);
  });

  it.each([
    ['Unavailable', 'ParseError in /app/README.md line 12', false],
    ['readme.MD: uncaught EXCEPTION', '', false],
    ['Fatal in CHANGELOG-fr.rst', '', false],
    ['README.md', 'Error 503', true],
    ['Error 503\nREADME.md install steps', 'parse READMEXmd', true],
    ['README install steps: page returns 503', 'README.md:12', true],
    [
      'Installer returns 500 Internal Server Error, so the README.md change could not be verified',
      '',
      true,
    ],
    ['No console errors; README.md unaffected', 'sparse README.md', true],
    ['Bad gateway: HTTP error on README.md', '', true],
    ['Server Error in README.md line 3', 'Fatal error in /app/README.md', false],
  ] as const)('checks tester error lines in %j and %j', (description, evidence, matches) => {
    const appUrl = 'https://app.test/';
    const verdict = classifyBrowserEnvFailure(change('README.md', 'CHANGELOG-fr.rst'), {
      source: 'prepare',
      observation: measurement,
      appUrl,
      failures: [
        { kind: 'navigation_blocked', status: 503, requested_page: appUrl, description, evidence },
      ],
    });
    expect(verdict !== null).toBe(matches);
  });

  it('refuses evidence of content consumption', () => {
    expect(
      classifyBrowserEnvFailure(docs, {
        ...health,
        observation: { ...measurement, referencesProse: true },
      }),
    ).toBeNull();
  });
});
