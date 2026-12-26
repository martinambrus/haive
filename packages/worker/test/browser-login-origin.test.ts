import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../docker/ddev-runner');

// A page that lands where FAKE_LANDED says after goto, and moves on to FAKE_AFTER_USERNAME once
// the username is typed. It records what was typed into and clicked, never the typed values.
const FAKE_PUPPETEER = `
const fs = require('fs');
let url = 'about:blank';
const log = (entry) => fs.appendFileSync(process.env.FAKE_LOG, entry + '\\n');
const page = {
  bringToFront: async () => {},
  createCDPSession: async () => { throw new Error('no cdp'); },
  goto: async () => { url = process.env.FAKE_LANDED; },
  waitForSelector: async () => ({}),
  type: async (selector) => {
    log('type ' + selector);
    if (selector === '#user' && process.env.FAKE_AFTER_USERNAME) url = process.env.FAKE_AFTER_USERNAME;
  },
  waitForNavigation: async () => {},
  click: async (selector) => log('click ' + selector),
  url: () => url,
  title: async () => 'title',
};
module.exports = {
  connect: async () => ({
    pages: async () => [page],
    newPage: async () => page,
    disconnect: async () => {},
  }),
};
`;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'haive-browser-login-'));
  for (const name of ['browser-login.js', 'browser-human-tab.js'])
    await copyFile(path.join(SCRIPTS, name), path.join(dir, name));
  await mkdir(path.join(dir, 'node_modules/puppeteer-core'), { recursive: true });
  await writeFile(path.join(dir, 'node_modules/puppeteer-core/index.js'), FAKE_PUPPETEER);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function login(loginUrl: string, landed = loginUrl, afterUsername = '') {
  const logFile = path.join(dir, `log-${randomBytes(4).toString('hex')}`);
  const config = {
    loginUrl,
    usernameSelector: '#user',
    passwordSelector: '#pass',
    submitSelector: '#go',
    successCondition: { type: 'url_contains', value: '://' },
  };
  const { stdout } = await run('node', ['browser-login.js', JSON.stringify(config)], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HAIVE_APP_USERNAME: randomBytes(8).toString('hex'),
      HAIVE_APP_PASSWORD: randomBytes(8).toString('hex'),
      FAKE_LOG: logFile,
      FAKE_LANDED: landed,
      FAKE_AFTER_USERNAME: afterUsername,
    },
  });
  const result = JSON.parse(stdout.trim()) as { ok: boolean; reason: string };
  const actions = (await readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return { result, actions };
}

const SITE = 'https://shop.ddev.site/user/login';
const TYPED = ['type #user', 'type #pass', 'click #go'];

describe('browser-login types the app login only on the configured origin', () => {
  it.each([
    ['the configured page', SITE, SITE],
    ['another page of the same origin', SITE, 'https://shop.ddev.site/login?destination=/a'],
    ['https on the same host, from http', 'http://shop.ddev.site/user/login', SITE],
  ])('types into %s', async (_what, configured, landed) => {
    const { result, actions } = await login(configured, landed);
    expect(actions).toEqual(TYPED);
    expect(result.ok).toBe(true);
  });

  it.each([
    ['another host', SITE, 'https://evil.example/user/login'],
    ['another port', 'http://localhost:3000/login', 'http://localhost:4000/login'],
    ['http, from https', SITE, 'http://shop.ddev.site/user/login'],
    ['an error page', SITE, 'chrome-error://chromewebdata/'],
  ])('types nothing into %s', async (_what, configured, landed) => {
    const { result, actions } = await login(configured, landed);
    expect(actions).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not typed');
  });

  it('types no password once the username step leaves the origin', async () => {
    const { result, actions } = await login(SITE, SITE, 'https://idp.example/sso');
    expect(actions).toEqual(['type #user']);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('https://idp.example');
  });
});
