import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFileNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { git, repoFixture } from '../../../../test/support/nested-repo.js';
import { populateReplay } from '../../../sandbox/browser-base-runner.js';
import { describe, it, expect, vi } from 'vitest';
import { TaskCancelledError, StepSupersededError } from '@haive/shared/step';
import {
  taskNamesFailure,
  testerFrame,
  namesException,
  resolveBase,
  errorIdentifier,
  errorSignature,
  replayUrl,
  comparePairs,
  withReplayDeadline,
  replayFailure,
  REPLAY_MS,
  COMPARISON_BODY_BYTES,
  COMPARISON_VERSION,
  comparisonCommand,
  observedPage,
} from './_browser-base-repro.js';

const citationsInProse = [
  ['GET /checkout failed at src/x.php:40', 'src/x.php:40'],
  ['GET `/checkout` failed at src/x.php:40', 'src/x.php:40'],
  ['Saw "/admin/orders" fail in src/x.php:40', 'src/x.php:40'],
  ['Opened (/checkout) and it failed in src/x.php:40', 'src/x.php:40'],
  [
    'Clicking through to /admin/orders returns a 500 error in app/Http/Controller.php:40',
    'app/Http/Controller.php:40',
  ],
  ['Uncaught Error: Class "App\\Foo" not found in /var/www/html/src/x.php:40', 'src/x.php:40'],
  ['Opened (http://localhost:3000/checkout) and saw an error in src/x.php:40', 'src/x.php:40'],
  ['and/or src/x.php:40', 'src/x.php:40'],
  ['I/O src/x.php:40', 'src/x.php:40'],
  ['N/A src/x.php:40', 'src/x.php:40'],
  ['HTTP/1.1 src/x.php:40', 'src/x.php:40'],
  ['HTTP/1.1 500 at src/x.php:40', 'src/x.php:40'],
  ['see N/A in src/x.php:40', 'src/x.php:40'],
  ['App\\Foo src/x.php:40', 'src/x.php:40'],
  ['/checkout /var/www/html/src/x.php:40', 'src/x.php:40'],
  ['/checkout <root>/src/x.php:40', 'src/x.php:40'],
  ['/checkout ./src/x.php:40', 'src/x.php:40'],
  ['/checkout  src/x.php:40', 'src/x.php:40'],
  ['/checkout\tsrc/x.php:40', 'src/x.php:40'],
  ['GET /checkout failed at vendor/lib/x.php:1 via src/x.php:40', 'src/x.php:40'],
  ['/checkout vendor/lib/x.php:1 via src/x.php:40', 'src/x.php:40'],
] as const;

const spacedPaths = [
  ['Order Service.php:4', 'Service.php:4'],
  ['My Module/handler.php:4', 'Module/handler.php:4'],
  ['src/Order & History.php:4', 'History.php:4'],
  ['src/Commande Étape Service.php:4', 'Service.php:4'],
  ['src/Order History service.php:4', 'service.php:4'],
  ['src/Order API Client.php:4', 'Client.php:4'],
  ['app/views/user profile page.php:4', 'page.php:4'],
  ['src/Order  Service.php:4', 'Service.php:4'],
  ['/var/www/html/src/Order History service.php:4', 'service.php:4'],
  ['<root>/src/Order API Client.php:4', 'Client.php:4'],
  ['/app/src/Order History service.php:4', 'service.php:4'],
  ['(/srv/app/Order History service.php:4', 'service.php:4'],
  ['`/home/dev/site/Order Service.php:4', 'Service.php:4'],
  ['/workspaces/p/src/Order History service.php:4', 'service.php:4'],
  ['/src/Order History service.php:4', 'service.php:4'],
  ['"/src/Order History service.php:4"', 'service.php:4'],
  ['(/www/site/Order History service.php:4', 'service.php:4'],
  // Unlisted roots: only the bare-file rule and the closed-wrapper check refuse these.
  ['/vagrant2/src/Order History service.php:4', 'service.php:4'],
  ['"/vagrant2/src/Order big history/service.php:4', 'history/service.php:4'],
] as const;

const origin = 'http://localhost:3000';
const url = origin + '/install?step=1#start';
const bodyText = 'DatabaseException: missing session table';
const pageTitle = 'Database error';
function originalPage(text: string, title = pageTitle, cut = false) {
  return {
    digest: errorSignature({ bodyText: text, pageTitle: title })!,
    length: text.length,
    cut,
  };
}
const expectedRequest = {
  url,
  status: 503,
  identifier: 'DatabaseException',
  taskText: '',
  page: originalPage(bodyText),
};
const failure = {
  finalUrl: url,
  httpStatus: 503,
  identifier: 'DatabaseException',
  bodyText,
  pageTitle,
  signature: expectedRequest.page.digest,
  comparison: 1,
  healthy: false,
};
describe('browser base reproduction', () => {
  it.each([
    'app.ddev.site:8443',
    'mail.example.py:25',
    'host.example.rs:443',
    '127.0.0.1:8080',
    '[::1]:8080',
    'http://db.php:8443/',
    'https://app.ddev.site:8443/db.php:5',
    '//db.php:8443',
    'index.html:1',
    'vendor/package/db.php:5',
    'app/node_modules/lib/index.js:2',
    'core/lib/db.php:5',
    'web/core/lib/db.php:5',
    'includes/bootstrap.inc:27',
    'web/modules/system/system.module:40',
    'File "src/../db.py", line 5',
    'db.php:1.5',
    'db.php:5-2',
    'C:/var/www/html/db.php:5',
    'vendor/@scope/pkg/foo.js:34',
    'File "/unknown/db.py", line 5',
    'modules/contrib/x/db.php:5',
    'web/libraries/lib/db.php:5',
    'sites/all/modules/foo/db.php:5',
    'lib/site-packages/foo/db.py:5',
    'wp-includes/db.php:5',
    'db.php:0',
    'db.php:5abc',
    '/unknown/db.php:5',
    '../db.php:5',
    'app/../db.php:5',
    'C:\\tmp\\db.php:5',
    'File "/usr/lib/db.py", line 5',
    'File "bad", line 2',
  ])('refuses weak tester citation %s', (text) => {
    expect(testerFrame(text)).toEqual([]);
  });

  it.each([
    ['db.php:5', '/var/www/html/db.php on line 5'],
    ['app/Db.php:12', '<root>/app/Db.php(12)'],
    ['app/Db.php:12', '/haive/workdir/app/Db.php:12'],
    ['app/Db.php:12', '/repos/user/repo/app/Db.php:12'],
    ['app/Db.php:12', '/repos/user/repo/.haive/worktrees/task/app/Db.php:12'],
    ['db.py:5', 'File "db.py", line 5'],
    ['web/modules/custom/app/app.module:2', './web/modules/custom/app/app.module:2'],
    ['src/main.ts:7', 'at init (/haive/workdir/src/main.ts:7:1)'],
    ['app/db.py:5', 'File "/var/www/html/app/db.py", line 5'],
  ])('normalizes exact tester citations for %s and %s', (source, frame) => {
    expect(testerFrame(frame)).toHaveLength(1);
    expect(testerFrame(frame)).toEqual(testerFrame(source));
    expect(testerFrame(frame)).not.toEqual(testerFrame(source.toUpperCase()));
  });

  it.each([
    ['INCONCLUSIVE', 'localhost:3000', 'localhost:3000 src/other.php:2'],
    ['INCONCLUSIVE', 'vendor/shared.php:1', 'vendor/shared.php:1 src/other.php:2'],
    ['INCONCLUSIVE', 'localhost:3000 src/x.php:40', 'localhost:3000 src/other.php:2'],
    ['INCONCLUSIVE', 'vendor/shared.php:1 src/x.php:40', 'vendor/shared.php:1 src/other.php:2'],
    ['CONFIRMS', 'src/x.php:40', '<root>/src/x.php:40'],
    ['INCONCLUSIVE', 'modules/x.php:40 via index.php:3', 'index.php:3'],
    ['CONFIRMS', 'src/Core/Router.php:12', '<root>/src/Core/Router.php:12'],
    ['CONFIRMS', 'app/core/App.php:9', '/repos/user/repo/app/core/App.php:9'],
    ['INCONCLUSIVE', 'src/x.php:40 via app.js?v=abc:12:5', 'src/x.php:40'],
    ['INCONCLUSIVE', 'user.service.ts:42 via index.js:3', 'index.js:3'],
    ['INCONCLUSIVE', 'mail.example.py:25', 'index.php:3'],
    ['CONFIRMS', 'at com.example.Foo.bar(Foo.java:12)', 'Foo.java:12'],
    ['CONFIRMS', 'render(src/app.ts:4)', 'src/app.ts:4'],
    ['CONFIRMS', 'render[src/app.ts:4]', 'src/app.ts:4'],
    ['CONFIRMS', '(/repos/u/r/app/(shop)/page.tsx:5:3)', '(<root>/app/(shop)/page.tsx:5)'],
    ['INCONCLUSIVE', 'app/Db.php:40-45 via index.php:3', 'index.php:3'],
    ['CONFIRMS', 'app/Db.php:40-45 via index.php:3', 'app/Db.php:40 index.php:3'],
    ['INCONCLUSIVE', '`modules/x.php`:40 via index.php:3', 'index.php:3'],
    ['CONFIRMS', '`src/x.php`:40 via index.php:3', 'src/x.php:40 index.php:3'],
    ['CONFIRMS', '[src/x.php]:40', 'src/x.php:40'],
    ['CONFIRMS', '"src/x.php":40', 'src/x.php:40'],
    ['INCONCLUSIVE', 'Foo.cs:line 42 via index.php:3', 'index.php:3'],
    ['CONFIRMS', 'Foo.cs:line 42', 'Foo.cs:42'],
    ['CONFIRMS', 'Foo.cs:line 42 via index.php:3', 'Foo.cs:42 index.php:3'],
    ['INCONCLUSIVE', 'file:///repos/u/r/src/a.ts:3:1 via index.php:3', 'index.php:3'],
    ['CONFIRMS', 'file:///repos/u/r/src/a.ts:3:1 via index.php:3', '<root>/src/a.ts:3 index.php:3'],
    ['INCONCLUSIVE', 'application/libraries/Auth.php:40 via index.php:3', 'index.php:3'],
    ['INCONCLUSIVE', 'src/Vendor/Adapter.php:9 via index.php:3', 'index.php:3'],
    ['CONFIRMS', 'src/libraries/x.php:4', '<root>/src/libraries/x.php:4'],
    ['IGNORED', 'http://web.ddev.site:8080/x src/a.ts:3', 'src/a.ts:3'],
    ['IGNORED', 'http://web.ddev.site:8080/x via src/a.ts:3', 'src/a.ts:3'],
    ['IGNORED', 'https://db.php:8443/x via src/a.ts:3', 'src/a.ts:3'],
    ['IGNORED', 'web/libraries/x.js:1 via index.php:3', 'index.php:3'],
    ['IGNORED', 'docroot/libraries/x.js:1 via index.php:3', 'index.php:3'],
    ['INCONCLUSIVE', 'libraries/x.js:1 via index.php:3', 'index.php:3'],
    ['IGNORED', 'vendor/a/b.php:1 via index.php:3', 'index.php:3'],
  ])('%s for %s against %s', async (outcome, report, sample) => {
    const citations = testerFrame(report);
    const frames = testerFrame(sample);
    const read = async () => ({ ...failure, bodyText: sample, frames });
    const result = await comparePairs(
      { ...expectedRequest, page: undefined, testerCitations: citations },
      read,
      async (use) => use(read),
    );
    expect(result.kind).toBe(outcome === 'INCONCLUSIVE' ? 'inconclusive' : 'reproduced');
    if (outcome !== 'INCONCLUSIVE') {
      expect(errorIdentifier({ bodyText: report })).toBeTruthy();
      expect(citations).toEqual(frames);
    }
  });

  it.each([
    'mail.example.py:25',
    'host.example.rs:443',
    'db.php:5abc',
    'db.php:0',
    'db.php:1.5',
    'db.php:5-2',
    'https://db.php:8443/src/db.php:5',
    'modules/blog/view.php:40',
    'includes/db.php:5',
    'web/themes/mytheme/x.theme:6',
    'web/core/lib/db.php:5',
    '/unknown/db.php:5',
    'File "/unknown/db.py", line 5',
    'File "other folder/db.py", line 5',
    '`other folder/db.py`:5',
    'sites/all/modules/orders/x.module:4',
    'web/sites/example.com/themes/shop/x.theme:5',
    'src/weird%name/db.php:5',
    'src/Order Service.php:4',
    'src/Order History Service.php:4',
    'src/Order Service/Checkout.php:4',
    'GET /checkout src/x.php:40',
    'read/write src/x.php:40',
    'pass/fail src/x.php:40',
    'libraries/orders/Order.php:4',
    'src//nested/db.php:5',
  ])('refuses the whole report for an ambiguous source citation %s', (frame) => {
    expect(testerFrame(frame + ' via index.php:3')).toEqual([]);
  });

  it.each(citationsInProse)('keeps the tester citation in %s', (report, frame) => {
    expect(testerFrame(report)).toHaveLength(1);
    expect(testerFrame(report)).toEqual(testerFrame(frame));
  });

  it.each(spacedPaths)('refuses a spaced path %s even with another match', (frame) => {
    expect(testerFrame(frame + ' via index.php:3')).toEqual([]);
  });

  it.each([
    'app.js?v=abc:12:5',
    'express.js 42',
    'next.js 12',
    'node.js 3',
    'in app/Cart.php 245',
    'Router.php 133',
    'app/Cart.php 404',
    'Router.php 500',
    'src/app.js 404',
    '/var/www/html/src/app.js 404',
    '/checkout.php 245',
    'page.html 599',
    'app.min.js 509',
    'Foo.js 200',
    '/app/Cart.php 404',
    '/srv/app/Cart.php 500',
    '/src/Cart.php 404',
    '/workspaces/p/Cart.php 500',
    'app.js?v=0123456789abcdef0123456789abcdef:12:5',
    'page.html' + ' '.repeat(30) + '200:5',
    'Node.js v' + '1'.repeat(31) + ':5',
    'App.vue?t=1699:10:5',
    '/index.php?id=5:12:5',
    '/index.php?id=5#L40',
    'src/app.js 404:5',
    'src/Node.js 14',
    'Next.js 14:5',
    'file:///repos/u/r/a.ts?update=1:3:1',
    '**modules/x.php**:40',
    '<code>src/x.php</code>:40',
    'in Router.php line 33',
    'views/page.twig at line 5',
    "File '/x/y.py', line 5",
    'src/a.ts(12,5)',
    'src/x.php#L40',
    './src/App.tsx 12:5',
    '"file": "src/Foo.php", "line": 12',
    '"file": "src/Foo.php",\n  "line": 12',
    'src/page.cshtml:3',
    'src/page.razor:3',
    'src/app.exs:3',
    'src/App.swift:3',
    'src/App.scala:3',
    'views/page.html:3',
    'config/app.yaml:3',
  ])('rejects an unreadable citation %s even alongside a matching frame', (citation) => {
    expect(testerFrame('src/x.php:40\n' + citation)).toEqual([]);
    expect(testerFrame(citation + ' via index.php:3')).toEqual([]);
    expect(testerFrame('index.php:3\n' + citation)).toEqual([]);
  });

  it.each([
    'GET /checkout.php returned HTTP 500',
    '/index.php?id=5',
    '/index.php?id=5&view=full',
    'https://localhost/app.js?v=123',
    'Node.js v20.11.0',
    'Next.js 14',
    'Vue.js 3',
    'Nuxt.js 3.12',
    'Express.js 5',
    'app.min.js 404',
    'page.html 200',
    'https://localhost/checkout.php 503',
    // The value fills the line window exactly; the space after it ends the token.
    'app.js?v=' + '0'.repeat(29) + ' then',
  ])('keeps a project citation beside %s', (noise) => {
    const frame = 'src/x.php:40';
    expect(testerFrame(noise + ' at ' + frame)).toEqual(testerFrame(frame));
    expect(testerFrame(frame + '\n' + noise)).toEqual(testerFrame(frame));
  });

  it('scans long reports without extending the line window into distant prose', () => {
    const report = 'see app.js ' + 'x'.repeat(64_000) + ' 2 times at src/x.php:40';
    expect(testerFrame(report)).toEqual(testerFrame('src/x.php:40'));
    expect(testerFrame(report + '\napp.js?cache=abc:4')).toEqual([]);
  });

  it.each([
    'app/[id]/page.tsx:2',
    'app/(shop)/page.tsx:2',
    '+page.svelte:2',
    'views/show.html.erb:1',
    'lib/app.ex:3',
  ])('requires the full path of %s alongside the other citation', (frame) => {
    const citations = testerFrame(frame + ' via index.php:3');
    expect(citations).toHaveLength(2);
    expect(citations).toEqual(testerFrame('<root>/' + frame + ' via index.php:3'));
  });

  it.each([
    'http://localhost:3000/checkout',
    'v1.2.3',
    '12:05',
    'mail.example.com:25',
    '127.0.0.1:8080',
    'localhost:3000',
    '/unknown/vendor/lib/db.php:5',
    'node_modules/@scope/lib/index.js:2',
    'vendor/package/page.html:5',
    'modules/contrib/x/db.php:5',
    'lib/site-packages/foo/db.py:5',
    'sites/all/libraries/foo/lib.js:9',
  ])('ignores noise from %s beside a project citation', (noise) => {
    expect(testerFrame('index.php:3 via ' + noise)).toEqual(testerFrame('index.php:3'));
  });

  it('requires diagnostic evidence beyond a generic error page', () => {
    expect(errorSignature({ pageTitle: 'Error', bodyText: '503 Service Unavailable' })).toBeNull();
    const signature = errorSignature({ bodyText: 'SQLSTATE[HY000] missing database' });
    expect(signature).toMatch(/^[a-f0-9]{64}$/);
    expect(errorSignature({ bodyText: 'SQLSTATE[HY000]  missing database' })).toBe(signature);
    expect(errorSignature({ bodyText: 'SQLSTATE[HY000] other failure' })).not.toBe(signature);
  });
  it('matches the same PHP fatal across roots and request noise, preserving diagnostics', () => {
    const task = '/repos/user/repo/.haive/worktrees/task';
    const base = '/tmp/haive-replay-abc-01234567';
    const fatal = (root: string, type = 'DatabaseException', message = 'missing table', line = 8) =>
      errorSignature(
        {
          pageTitle: 'Oops',
          bodyText:
            [
              root === task
                ? '2026-12-26T10:01:02Z request=0123456789abcdef'
                : '2026-12-27T00:01:00.123+01:00 request=beefabcd-1234-4321-9876-baadbeef0000',
              'Fatal error: Uncaught ' + type + ': ' + message + ' in ' + root + '/index.php:3',
            ].join(' ') +
            '\n#0 ' +
            root +
            '/db.php(' +
            line +
            '): connect()\nFooter',
        },
        root,
      );
    const original = fatal(task);
    expect(original).toBeTruthy();
    expect(fatal(base)).toBe(original);
    expect(fatal(base, 'LogicException')).not.toBe(original);
    expect(fatal(base, undefined, 'missing column')).not.toBe(original);
    expect(fatal(base, undefined, undefined, 9)).not.toBe(original);
  });
  it.each([
    [
      'Express',
      'Error: Query failed: column "x" does not exist',
      'Error: Query failed: password authentication failed',
    ],
    ['lowercase', 'error: unknown column', 'error: missing credentials'],
    ['exception', 'Exception: unknown column', 'Exception: missing credentials'],
    ['unlabelled', 'unknown column', 'missing credentials'],
    [
      'multiline',
      'OperationalError at /x/\nquery failed\nunknown column\nDetails',
      'OperationalError at /x/\nquery failed\nmissing credentials\nDetails',
    ],
  ])('keeps the entire %s message above shared frames', (_, a, b) => {
    const trace = (message: string) =>
      errorSignature({
        bodyText: message + '\n    at query (<root>/db.js:12:11)\n    at <root>/app.js:8:3',
      });
    expect(trace(a)).toBeTruthy();
    expect(trace(b)).not.toBe(trace(a));
  });
  it('keeps the message when the first frame itself names an error', () => {
    const trace = (message: string) =>
      errorSignature({
        bodyText: message + '\n    at query.throwError (<root>/db.js:12:11)',
      });
    expect(trace('unknown column')).not.toBe(trace('missing credentials'));
  });
  it('keeps Python frames and the final traceback message', () => {
    const trace = (message: string, line = 12) =>
      errorSignature({
        bodyText: `Traceback (most recent call last):\n  File "<root>/db.py", line ${line}, in query\n    execute()\nOperationalError: query failed\n${message}`,
      });
    const first = trace('column missing');
    expect(first).toBeTruthy();
    expect(trace('credentials missing')).not.toBe(first);
    expect(trace('column missing', 13)).not.toBe(first);
  });
  it('keeps the final Python error after nine frames', () => {
    const trace = (message: string) =>
      errorSignature({
        bodyText: [
          'Traceback (most recent call last):',
          ...Array(8).fill('  File "<root>/venv/app.py", line 2529, in wsgi_app'),
          '  File "<root>/db.py", line 12, in query',
          message,
        ].join('\n'),
      });
    const first = trace('sqlite3.OperationalError: no such table: users');
    expect(first).toBeTruthy();
    expect(trace('KeyError: users')).not.toBe(first);
    expect(trace('sqlite3.OperationalError: no such table: roles')).not.toBe(first);
  });
  it('keeps messages above the stack header and final lines starting with Footer', () => {
    const trace = (column: string, footer: string) =>
      errorSignature({
        bodyText: `Query failed: column ${column} missing\nStack trace:\n#0 /var/www/db.php(12): query()\nFooter ${footer}`,
      });
    const first = trace('x', 'one');
    expect(first).toBeTruthy();
    expect(trace('y', 'one')).not.toBe(first);
    expect(trace('x', 'two')).not.toBe(first);
  });
  it('never relies on a diagnostic title alone', () => {
    const pageTitle = 'DatabaseException';
    expect(errorSignature({ pageTitle, bodyText: 'missing users' })).toBeNull();
    expect(errorSignature({ pageTitle, bodyText: 'missing roles' })).toBeNull();
  });
  it('compares the page title as well as the body', () => {
    const bodyText = 'DatabaseException Something went wrong.';
    const users = errorSignature({ pageTitle: 'DatabaseException: no such table users', bodyText });
    expect(users).toBeTruthy();
    expect(
      errorSignature({ pageTitle: 'DatabaseException: no such table roles', bodyText }),
    ).not.toBe(users);
    expect(
      errorSignature(
        { pageTitle: 'Error in /task/app.php', bodyText: 'DatabaseException in /task/app.php' },
        '/task',
      ),
    ).toBe(
      errorSignature(
        { pageTitle: 'Error in /base/app.php', bodyText: 'DatabaseException in /base/app.php' },
        '/base',
      ),
    );
  });
  it('keeps a placeholder where a volatile value was', () => {
    const missing = (id: string) =>
      errorSignature({ bodyText: "DatabaseException: user '" + id + "' not found" });
    expect(missing('5f3a9c1b8d7e6f50aa')).toBe(missing('6a4b0d2c9e8f7a61bb'));
    expect(missing('')).not.toBe(missing('5f3a9c1b8d7e6f50aa'));
  });
  it('ships the comparison version in the probe script', async () => {
    const runner = fileURLToPath(new URL('../../../../docker/ddev-runner', import.meta.url));
    const script = await readFileNoFollow(runner, 'browser-probe-connect.js');
    expect(script?.data.toString()).toContain(COMPARISON_VERSION);
  });
  it('normalizes whitespace, long numbers and space-separated timestamps across the body', () => {
    const trace = (text: string) => errorSignature({ bodyText: 'DatabaseException: ' + text });
    const first = trace('2026-12-27 00:00:01\nquery 1234567890123456 failed');
    expect(first).toBeTruthy();
    expect(trace('2026-12-27 00:00:02 query 2345678901234567 failed')).toBe(first);
    expect(trace('query 12 failed')).not.toBe(first);
  });
  it('rejects a body at the byte cap on either runner', async () => {
    const bodyText = 'DatabaseException: café';
    const bytes = Buffer.byteLength(bodyText);
    expect(errorSignature({ bodyText }, undefined, bytes + 1)).toBeTruthy();
    const signature = errorSignature({ bodyText }, undefined, bytes);
    expect(signature).toBeNull();
    const capped = { ...failure, signature };
    for (const taskCapped of [true, false]) {
      const result = await comparePairs(
        expectedRequest,
        async () => (taskCapped ? capped : failure),
        async (use) => use(async () => (taskCapped ? failure : capped)),
      );
      expect(result.kind).toBe('inconclusive');
    }
  });
  it('passes the 64 KiB default or injected cap only to a compatible probe', () => {
    expect(COMPARISON_BODY_BYTES).toBe(64 * 1024);
    expect(comparisonCommand(url, '/task')).toContain('HAIVE_COMPARE_V3');
    expect(comparisonCommand(url, '/task')).toMatch(/ 65536$/);
    expect(comparisonCommand(url, '/task', 42)).toMatch(/ 42$/);
  });
  it('quotes the comparison project root as a single shell word', () => {
    expect(comparisonCommand(url, "/repos/a b'c")).toContain(
      String.raw`--compare '/repos/a b'\''c'`,
    );
  });
  it('requires an explicit root request even in a condensed spec', () => {
    const root = origin + '/';
    const named = (text: string) => taskNamesFailure(text, root, failure.identifier);
    expect(
      named('Change src/ and / or tests. [Read `/haive/workdir/.haive/spec.md` for details.]'),
    ).toBe(false);
    for (const text of ['GET / returns 500', 'HEAD /', root + ' returns 500'])
      expect(named(text)).toBe(true);
    for (const text of ['GET /install', 'GET /.env', 'TARGET /', root + 'install'])
      expect(named(text)).toBe(false);
  });
  it.each([
    ['/', '`GET /` returns 500'],
    ['/', 'GET /.'],
    ['/', 'HEAD /,'],
    ['/', 'https://staging.example.com/'],
    ['/', 'https://staging.example.com'],
    ['/install', 'https://staging.example.com/install'],
    ['/install', 'http://127.0.0.1:3000/install'],
    ['/install', '**/install**'],
    ['/install', 'HEAD /install)'],
    ['/', 'GET `/` returns 500'],
    ['/', '**GET** `/`'],
    ['/install', 'GET `/install` returns 500'],
  ])('recognizes %s in %s', (route, text) => {
    expect(taskNamesFailure(text, origin + route, failure.identifier)).toBe(true);
  });
  it.each([
    'https://staging.example.com/other/install',
    'http://127.0.0.1:3000/installer',
    'GET /install.php',
    '**/install/more**',
  ])('rejects a different path in %s', (text) => {
    expect(taskNamesFailure(text, url, failure.identifier)).toBe(false);
  });
  it('requires a path boundary and ignores the Haive spec pointer', () => {
    expect(taskNamesFailure('Edit src/install', url, failure.identifier)).toBe(false);
    expect(
      taskNamesFailure(
        'Read `/haive/workdir/.haive/spec.md`',
        origin + '/haive/workdir',
        failure.identifier,
      ),
    ).toBe(false);
    expect(taskNamesFailure('Repair `/install`', url, failure.identifier)).toBe(true);
    expect(taskNamesFailure('Repair ' + url, url, failure.identifier)).toBe(true);
  });
  it('keeps task source locations outside the Haive artifact directory', () => {
    const identifier = errorIdentifier({ bodyText: 'db.js:12' })!;
    expect(taskNamesFailure('Fix /haive/workdir/src/db.js:12', url, identifier)).toBe(true);
    expect(taskNamesFailure('Read /haive/workdir/.haive/db.js:12', url, identifier)).toBe(false);
  });
  it('changes only the origin of a safe GET', () => {
    expect(replayUrl(url, origin, 'http://localhost:4000', 'GET')).toBe(
      'http://localhost:4000/install?step=1#start',
    );
    for (const path of [
      '/logout',
      '/delete/1',
      '/?action=save',
      '/?token=a',
      '/%64elete',
      '/submit',
      '/x?method=POST',
    ])
      expect(replayUrl(origin + path, origin, origin, 'GET')).toBeNull();
    for (const path of [
      'https://outside.invalid/x',
      'http://u@localhost:3000/x',
      '//elsewhere',
      'file:///etc',
    ])
      expect(replayUrl(path, origin, origin, 'GET')).toBeNull();
    expect(replayUrl(url, origin, origin, 'POST')).toBeNull();
    expect(comparisonCommand(url, '/repos/task')).toMatch(/grep .*&& node .* --compare/);
  });
  it.each([
    [
      'different message with the same exception and status',
      originalPage('DatabaseException: missing column'),
    ],
    ['different message of equal length', originalPage('DatabaseException: missing column userId')],
    ['different title', originalPage(bodyText, 'New failure')],
    ['legacy observation', undefined],
    ['extra text in the fresh context', originalPage('DatabaseException: missing')],
    ['shorter comparison body', originalPage(bodyText + ' ', pageTitle, true)],
  ] as const)('rejects an unconfirmed original page before boot (%s)', async (_, page) => {
    const boot = vi.fn(async () => ({ kind: 'reproduced' as const }));
    expect(await comparePairs({ ...expectedRequest, page }, async () => failure, boot)).toEqual({
      kind: 'inconclusive',
      reason: 'original failure not confirmed',
    });
    expect(boot).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'confirms the original page against the full pair (cut %s)',
    async (cut) => {
      const page = originalPage(cut ? 'DatabaseException: missing ' : bodyText, pageTitle, cut);
      const read = async () => failure;
      expect(
        await comparePairs({ ...expectedRequest, page }, read, async (use) => use(read)),
      ).toEqual({
        kind: 'reproduced',
      });
    },
  );
  it('confirms an original page that prints the project root without a trailing slash', async () => {
    const root = '/repos/u/r';
    const page = observedPage(
      { bodyText: bodyText + ' (cwd ' + root + ')', pageTitle, bodyTextLimit: 4000 },
      root,
    );
    // The comparison probe replaces the bare root itself.
    const read = async () => ({ ...failure, bodyText: bodyText + ' (cwd <root>)' });
    expect(
      await comparePairs({ ...expectedRequest, page }, read, async (use) => use(read)),
    ).toEqual({ kind: 'reproduced' });
  });
  it('also confirms status and identifier across render modes before boot', async () => {
    const original = expectedRequest;
    const read = async () => failure;
    const boot = vi.fn(async () => ({ kind: 'healthy' as const }));
    expect((await comparePairs(original, read, boot)).kind).toBe('healthy');
    boot.mockClear();
    for (const change of [
      { identifier: 'LogicException' },
      { identifier: null },
      { httpStatus: 500 },
    ]) {
      expect(
        (await comparePairs(original, async () => ({ ...failure, ...change }), boot)).kind,
      ).toBe('inconclusive');
    }
    expect(boot).not.toHaveBeenCalled();
  });
  it('checks both pairs, starting with the task runner, on one base boot', async () => {
    const order: string[] = [];
    const task = async () => {
      order.push('task');
      return failure;
    };
    const base = async () => {
      order.push('base');
      return failure;
    };
    const boot = vi.fn(async (use: (read: typeof base) => Promise<unknown>) => use(base));
    expect(await comparePairs(expectedRequest, task, boot as never)).toEqual({
      kind: 'reproduced',
    });
    expect(order).toEqual(['task', 'base', 'task', 'base']);
    expect(boot).toHaveBeenCalledOnce();
  });
  it.each([
    { comparison: undefined },
    { finalUrl: origin },
    { httpStatus: 500 },
    { signature: 'DifferentError' },
    { signature: null },
  ])('refuses mismatched and old probes %o', async (change) => {
    for (const index of [0, 1, 2, 3]) {
      let i = 0;
      const read = async () => (i++ === index ? { ...failure, ...change } : failure);
      const result = await comparePairs(expectedRequest, read, async (use) => use(read));
      expect(result.kind).toBe('inconclusive');
    }
  });
  it('distinguishes a healthy base from a conflicting pair', async () => {
    const ok = { ...failure, httpStatus: 200, healthy: true, signature: null };
    const read = async () => failure;
    expect(
      (await comparePairs(expectedRequest, read, async (use) => use(async () => ok))).kind,
    ).toBe('healthy');
    let i = 0;
    expect(
      (
        await comparePairs(expectedRequest, read, async (use) =>
          use(async () => (i++ ? ok : failure)),
        )
      ).kind,
    ).toBe('inconclusive');
  });
  it('declines DDEV without touching the runtime', async () => {
    const claim = vi.fn(async () => 'ab123456');
    expect(await replayFailure({} as never, { ddevMode: true }, claim)).toEqual({
      kind: 'skipped',
      reason: 'base replay is not available for DDEV projects yet',
    });
    expect(claim).not.toHaveBeenCalled();
  });
  it('keeps only the error class and a bounded, redacted receiver diagnostic', async () => {
    const { randomBytes } = await import('node:crypto');
    const { ReplayTransferError } = await import('../../../sandbox/browser-base-runner.js');
    const secret = randomBytes(24).toString('hex');
    const signal = new AbortController().signal;
    const failure = await withReplayDeadline(signal, async () => {
      throw new TypeError(secret);
    });
    expect(failure).toMatchObject({ kind: 'inconclusive', errorClass: 'TypeError' });
    expect(JSON.stringify(failure)).not.toContain(secret);
    const transfer = await withReplayDeadline(signal, async () => {
      throw new ReplayTransferError('ENOSPC\nPASSWORD=' + secret + '\n' + 'x'.repeat(2048));
    });
    expect(transfer).toMatchObject({
      kind: 'inconclusive',
      errorClass: 'ReplayTransferError',
      receiverStderr: expect.stringContaining('ENOSPC'),
    });
    expect(JSON.stringify(transfer)).not.toContain(secret);
    expect(JSON.stringify(transfer).length).toBeLessThan(800);
  });
  it('bounds a stuck probe and propagates cancellation and supersession', async () => {
    vi.useFakeTimers();
    try {
      expect(REPLAY_MS).toBe(600000);
      const c = new AbortController();
      const stalled = () => new Promise<never>(() => {});
      const work = withReplayDeadline(c.signal, stalled, 5);
      await vi.advanceTimersByTimeAsync(5);
      expect(await work).toMatchObject({
        kind: 'inconclusive',
        reason: expect.stringMatching(/deadline/),
      });
      for (const error of [new TaskCancelledError(), new StepSupersededError('step')]) {
        await expect(
          withReplayDeadline(c.signal, async () => {
            throw error;
          }),
        ).rejects.toBe(error);
      }
      const stopped = withReplayDeadline(c.signal, stalled);
      c.abort();
      await expect(stopped).rejects.toBeInstanceOf(TaskCancelledError);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('drives the exact installer request on two pinned runners and refuses stale evidence', async () => {
  const app = await import('../../../sandbox/app-runner.js');
  const replay = await import('../../../sandbox/browser-base-runner.js');
  const runtime = await import('./_app-runtime.js');
  const fork = await import('../../../orchestrator/fork-point-personas.js');
  const tree = await import('./_validation-snapshot.js');
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const repoPath = await mkdtemp(tmpdir() + '/base-');
  const workspace = repoPath + '/tree';
  const signal = new AbortController().signal;
  const taskId = randomUUID(),
    userId = randomUUID(),
    repositoryId = randomUUID();
  const repoSubpath = userId + '/' + repositoryId + '/tree';
  const sha = 'a'.repeat(40);
  const spec = {
    mode: 'app-runner' as const,
    repoSubpath,
    workspace,
    port: 3000,
    bootCommand: 'run',
    installCommand: 'install',
    envImageTag: 'env',
    knownUrl: origin,
  };
  const ctx = {
    repoPath,
    signal,
    taskId,
    userId,
    throwIfCancelled: () => {},
    db: {
      query: {
        taskSteps: {
          findFirst: async () => ({
            status: 'done',
            output: { baseBranch: 'main', baseCommit: sha },
          }),
        },
      },
    },
  } as never;
  const trace = (root: string) =>
    'DatabaseException: failed in ' +
    root +
    '/app.php:2\n at ' +
    root +
    '/db.php:5\nQueryException at ' +
    root +
    '/app/Db.php(12)\n at vendor/shared.php:1\n at ' +
    root +
    '/src/Order Service.php:4\nFile "' +
    root +
    '/lib/db.py", line 8\nweb/core/lib/Drupal.php:22\n' +
    'File "/usr/lib/python3.12/wsgiref/handlers.py", line 137';
  const input = {
    page: originalPage(trace('<root>'), 'Error in <root>/app.php'),
    url,
    status: 503,
    identifier: errorIdentifier({ bodyText: 'DatabaseException' })!,
    taskText: 'Improve installation',
    ddevMode: false as const,
    isErrorPage: () => false,
  };
  try {
    await mkdir(workspace);
    vi.spyOn(runtime, 'classifyRuntime').mockResolvedValue(spec);
    vi.spyOn(fork, 'resolveForkPoint').mockResolvedValue(sha);
    const snapshot = vi
      .spyOn(tree, 'readValidationSnapshot')
      .mockResolvedValue({ 'bootstrap.php': 'one' });
    vi.spyOn(replay, 'pinPrimary').mockImplementation(async (handle) => ({
      primary: { ...handle, pinnedId: 'primary', signal },
      image: 'image',
    }));
    const base = { container: 'base', pinnedId: 'base', taskId, projectDir: '/private', signal };
    const boot = vi
      .spyOn(replay, 'withBaseRunner')
      .mockImplementation(async (_input, use) => use(base));
    const exportTree = vi.spyOn(replay, 'populateReplay').mockResolvedValue(undefined);
    const launch = vi.spyOn(runtime, 'launchRecordedApp').mockResolvedValue({ answered: true });
    let sampleBody: string | undefined;
    const samples: string[] = [];
    vi.spyOn(app, 'appRunnerExec').mockImplementation(async (handle, command) => {
      if (command === 'start-browser-desktop.sh') return { exitCode: 0, output: '' };
      samples.push(handle.pinnedId + ' ' + command);
      return {
        exitCode: 0,
        output:
          'warning: runner profile unavailable\n' +
          JSON.stringify({
            passed: false,
            directGet: true,
            finalUrl: url,
            httpStatus: 503,
            comparison: 1,
            pageTitle: 'Error in ' + handle.projectDir + '/app.php',
            bodyText: sampleBody ?? trace(handle.projectDir),
          }),
      };
    });
    // A competing delivery can claim while this one checks eligibility.
    await replayFailure(ctx, input, async () => null);
    expect(boot).not.toHaveBeenCalled();
    samples.length = 0;
    const claim = vi.fn(async () => '01234567');
    const result = await replayFailure(ctx, input, claim);
    expect(result).toMatchObject({ kind: 'reproduced', baseSha: sha });
    expect(claim).toHaveBeenCalledOnce();
    expect(claim).toHaveBeenCalledBefore(boot);
    expect(samples).toEqual(
      ['primary', 'base', 'primary', 'base'].map(
        (id) =>
          id +
          ' ' +
          comparisonCommand(url, id === 'base' ? base.projectDir : '/repos/' + repoSubpath),
      ),
    );
    expect(exportTree).toHaveBeenCalledWith(base, sha, {
      repositoryRoot: repoPath,
      scope: { taskId, userId, repositoryId },
    });
    expect(launch).toHaveBeenCalledWith(expect.anything(), base, spec, {
      fresh: true,
      anyStatus: true,
    });
    // A later navigation supplied by the tester has no preparation sample.
    const cite = (file: string, taskText = input.taskText) =>
      replayFailure(
        ctx,
        {
          ...input,
          taskText,
          identifier: errorIdentifier({ bodyText: file })!,
          page: undefined,
          testerCitations: testerFrame(file),
        },
        claim,
      );
    expect((await cite('other/db.php:5')).kind).toBe('inconclusive');
    expect((await cite('Service.php:4')).kind).toBe('inconclusive');
    expect((await cite('db.php:6')).kind).toBe('inconclusive');
    expect(boot).toHaveBeenCalledOnce();
    boot.mockClear();
    for (const target of ['QueryException', 'DatabaseException', 'db.php:5', 'app/Db.php:12']) {
      const decision = await cite('app/Db.php:12', 'Fix the ' + target + ' on the users page');
      expect(decision.kind, target).toBe('inconclusive');
    }
    expect(
      (await replayFailure(ctx, { ...input, taskText: 'Fix QueryException' }, claim)).kind,
    ).toBe('inconclusive');
    expect(boot).not.toHaveBeenCalled();
    // Foreign Drupal and Python frames in each sample must leave the project frames intact.
    expect((await cite('app/Db.php:12')).kind).toBe('reproduced');
    expect((await cite('db.php:5')).kind).toBe('reproduced');
    expect(boot).toHaveBeenCalledTimes(2);
    const description = 'GET http://127.0.0.1:3000/x failed at ';
    expect((await cite(description + 'other/db.php:5')).kind).toBe('inconclusive');
    expect((await cite(description + 'app/Db.php:12')).kind).toBe('reproduced');
    expect((await cite('other/db.php:5 then app/Db.php:12')).kind).toBe('inconclusive');
    expect((await cite('vendor/shared.php:1 then other/db.php:5')).kind).toBe('inconclusive');
    expect((await cite('vendor/shared.php:1')).kind).toBe('inconclusive');
    expect((await cite('app/db.php:12')).kind).toBe('inconclusive');
    expect((await cite('db.php:5 app/Db.php:12 File "lib/db.py", line 8 db.php:5')).kind).toBe(
      'reproduced',
    );
    // A named exception must agree as well as a cited frame, and a name alone never replays.
    const named = (file: string) =>
      replayFailure(
        ctx,
        {
          ...input,
          identifier: errorIdentifier({ bodyText: file })!,
          page: undefined,
          testerCitations: testerFrame(file),
          citesException: namesException(file),
        },
        claim,
      );
    expect((await named('LogicException at app/Db.php:12')).kind).toBe('inconclusive');
    expect((await named('DatabaseException at other/db.php:5')).kind).toBe('inconclusive');
    expect((await named('DatabaseException')).kind).toBe('inconclusive');
    expect(boot).toHaveBeenCalledTimes(4);
    expect((await named('DatabaseException at app/Db.php:12')).kind).toBe('reproduced');
    expect(boot).toHaveBeenCalledTimes(5);
    for (const [sample, frame] of citationsInProse) {
      sampleBody = sample;
      expect.soft((await cite(frame)).kind, sample).toBe('reproduced');
    }
    for (const [frame, suffix] of spacedPaths) {
      sampleBody = frame + '\nindex.php:3';
      expect.soft((await cite(suffix)).kind, frame).toBe('inconclusive');
      expect.soft((await cite('index.php:3')).kind, frame).toBe('reproduced');
    }
    sampleBody = undefined;
    boot.mockClear();
    if (result.kind !== 'reproduced') throw new Error('expected a match');
    claim.mockClear();
    expect(await replayFailure(ctx, input, claim, result)).toEqual(result);
    expect(claim).not.toHaveBeenCalled();
    expect(await replayFailure(ctx, { ...input, page: undefined }, claim, result)).toEqual({
      kind: 'inconclusive',
      reason: 'original failure not confirmed',
    });
    snapshot.mockResolvedValue({ 'bootstrap.php': 'two' });
    expect((await replayFailure(ctx, input, claim, result)).kind).toBe('inconclusive');
    vi.mocked(fork.resolveForkPoint).mockResolvedValue(null);
    expect((await replayFailure(ctx, input, claim)).kind).toBe('inconclusive');
    expect(boot).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    await rm(repoPath, { recursive: true, force: true });
  }
});

it('resolves the held Git fork and streams its bytes to the shipped receiver', async () => {
  const { repo, cleanup } = await repoFixture();
  try {
    const baseCommit = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const workspace = repo + '/tree';
    await git(repo, ['worktree', 'add', '-qb', 'task', workspace]);
    await writeFileNoFollow(repo, 'tree/a.txt', 'after\n');
    await git(workspace, ['commit', '-qam', 'task edit']);
    const signal = new AbortController().signal;
    const taskId = randomUUID();
    const ctx = {
      repoPath: repo,
      taskId,
      throwIfCancelled() {},
      db: {
        query: {
          taskSteps: {
            findFirst: async () => ({ status: 'done', output: { baseBranch: 'main', baseCommit } }),
          },
        },
      },
    } as never;
    const base = await resolveBase(ctx, workspace, signal);
    expect(base.baseSha).toBe(baseCommit);
    expect(base.treeDigest).toMatch(/^[a-f0-9]{64}$/);
    const projectDir = repo + '/received';
    const receiver = fileURLToPath(
      new URL('../../../../docker/ddev-runner/browser-replay-tree.cjs', import.meta.url),
    );
    const receive = () =>
      populateReplay(
        { container: 'test', pinnedId: 'test', taskId, signal, projectDir },
        base.baseSha,
        {
          repositoryRoot: repo,
          scope: { taskId, userId: randomUUID(), repositoryId: randomUUID() },
        },
        () =>
          spawn(process.execPath, [receiver, projectDir], {
            signal,
            stdio: ['pipe', 'ignore', 'pipe'],
          }),
      );
    await receive();
    expect((await readFileNoFollow(repo, 'received/a.txt'))?.data.toString()).toBe('before\n');
    expect((await readFileNoFollow(repo, 'tree/a.txt'))?.data.toString()).toBe('after\n');
    await expect(receive()).rejects.toMatchObject({
      receiverStderr: expect.stringContaining('EEXIST'),
    });
  } finally {
    await cleanup();
  }
});
