// Headless-style validation probe against the HEADED browser of the runner's
// desktop (started by start-browser-desktop.sh): connects to the local CDP
// endpoint, opens a tab, navigates, collects console/network errors + title,
// prints the same JSON report as browser-check.js — and then DISCONNECTS
// without closing the browser, so the user keeps the live session in the VNC
// panel. Invoked by 08a-browser-verify (interactive mode) via
// `node /opt/browser-probe-connect.js <url>`.
const puppeteer = require('puppeteer-core');
const { recordHumanTab } = require('./browser-human-tab.js');

const bodyTextLimit = 4000;

async function run() {
  const url = process.argv[2];
  if (!url) {
    console.error('usage: node browser-probe-connect.js <url>');
    process.exit(1);
  }

  const comparison = process.argv[3] === '--compare';
  const projectDir = process.argv[4];
  if (comparison && !projectDir) throw new Error('comparison requires a project root');

  const comparisonBytes = Number(process.argv[5]);
  if (comparison && (!Number.isSafeInteger(comparisonBytes) || comparisonBytes <= 0))
    throw new Error('comparison requires a byte limit');

  const browser = await puppeteer.connect({
    browserURL: 'http://127.0.0.1:9222',
    defaultViewport: null,
  });

  let context;
  try {
    let page;
    if (comparison) {
      // HAIVE_COMPARE_V3. A separate cookie jar and a background target. Never
      // navigate, focus, record or close an existing tab, even on failure.
      context = await browser.createBrowserContext();
      const session = await browser.target().createCDPSession();
      await session.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId: context.id,
        background: true,
      });
      const target = await browser.waitForTarget(
        (t) => t.browserContext() === context && t.type() === 'page',
      );
      page = await target.page();
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      let allowed = false;
      const requested = new URL(url);
      requested.hash = '';
      page.on('request', (req) => {
        const first =
          !allowed &&
          req.method() === 'GET' &&
          req.isNavigationRequest() &&
          req.frame() === page.mainFrame() &&
          req.url() === requested.href;
        if (first) allowed = true;
        void (first ? req.continue() : req.abort()).catch(() => {});
      });
    } else {
      // Reuse the desktop's existing (about:blank) tab so the user lands ON the app
      // in the VISIBLE window. browser.newPage() would navigate a background tab and
      // leave about:blank in front. bringToFront foregrounds it; we leave it open.
      const existingPages = await browser.pages();
      page = existingPages.length > 0 ? existingPages[0] : await browser.newPage();
      await page.bringToFront().catch(() => {});
      // This call is what MAKES a tab the human's, so record it here: the tab sweep keeps the
      // recorded one and no page-side signal can tell it apart (see browser-human-tab.js).
      await recordHumanTab(page);
    }
    const consoleMessages = [];
    const networkErrors = [];

    page.on('console', (msg) => {
      consoleMessages.push({ level: msg.type(), text: msg.text() });
    });
    page.on('requestfailed', (req) => {
      networkErrors.push(req.url() + ' ' + (req.failure()?.errorText || 'unknown'));
    });

    // goto can time out waiting for network idle after the document arrived.
    // Subrequests and iframe navigations must not replace the main document status.
    let documentStatus = null;
    page.on('response', (response) => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        // A redirect can be the last response if its target never answers. A 304 is the
        // document's own answer (the reused tab has a cache), so only redirect hops are skipped.
        const status = response.status();
        if (![301, 302, 303, 307, 308].includes(status)) documentStatus = status;
      }
    });
    let navigation = 'settled';
    let httpStatus = null;
    let directGet = false;
    try {
      const resp = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
      httpStatus = resp ? resp.status() : null;
      directGet =
        !!resp &&
        resp.request().method() === 'GET' &&
        !resp.request().redirectChain().length &&
        page.url() === new URL(url).href;
    } catch (err) {
      const timedOut =
        typeof puppeteer.TimeoutError === 'function'
          ? err instanceof puppeteer.TimeoutError
          : err.name === 'TimeoutError';
      navigation = timedOut ? 'timeout' : 'failed';
      if (navigation === 'timeout') httpStatus = documentStatus;
      // Keep the cause even when the page already filled the console error budget.
      consoleMessages.unshift({ level: 'error', text: 'Navigation failed: ' + err.message });
    }

    const title = await page.title().catch(() => null);
    // Rendered text of the page, truncated. Lets the worker tell an app that WORKS from one whose
    // page IS an error at HTTP 200 — a caught database error renders a full error page with a
    // stack trace and a 200 status, and neither the status nor the container log sees it.
    // innerText, not innerHTML: markup would drown the signal and blow the budget.
    const bodyText = await page
      .evaluate(() => (document.body ? document.body.innerText : ''))
      .catch(() => '');

    // Never return a partial comparison body. Measure after replacing the project root.
    let reportedBody;
    if (comparison) {
      const normalized = bodyText.replaceAll(projectDir, '<root>');
      if (Buffer.byteLength(normalized) < comparisonBytes) reportedBody = normalized;
    } else {
      reportedBody = (bodyText || '').slice(0, bodyTextLimit);
    }
    const errors = consoleMessages.filter((m) => m.level === 'error').map((m) => m.text);
    const warnings = consoleMessages.filter((m) => m.level === 'warning').map((m) => m.text);

    console.log(
      JSON.stringify({
        directGet,
        ...(comparison ? { comparison: 1, finalUrl: page.url() } : { bodyTextLimit }),
        pageTitle: title,
        bodyText: reportedBody,
        navigation,
        httpStatus,
        consoleErrors: errors.slice(0, 50),
        consoleWarnings: warnings.slice(0, 50),
        networkErrors: networkErrors.slice(0, 50),
        passed: errors.length === 0 && networkErrors.length === 0,
      }),
    );
  } finally {
    await context?.close();
    await browser.disconnect();
  }
}

run().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
