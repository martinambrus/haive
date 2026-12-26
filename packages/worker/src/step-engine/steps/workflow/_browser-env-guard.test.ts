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

  it('refuses evidence of content consumption', () => {
    expect(
      classifyBrowserEnvFailure(docs, {
        ...health,
        observation: { ...measurement, referencesProse: true },
      }),
    ).toBeNull();
  });
});
