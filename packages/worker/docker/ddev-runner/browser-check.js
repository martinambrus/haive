// Headless-Chrome validation of a running app, executed INSIDE the DDEV runner
// (where the project's <name>.ddev.site URL resolves). Prints a JSON report of
// console/network errors. Invoked by 08a-browser-verify via `node
// /opt/browser-check.js <url>`. puppeteer-core + chromium are baked into the
// runner image. Certificates are checked, DDEV's mkcert CA trusted.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

// Chromium reads trust from the user's NSS database, which `mkcert -install` does not create, so
// the CA is imported here, as start-browser-desktop.sh does. A container without mkcert has no CA
// to add; a certificate Chromium refuses shows in the report.
function trustMkcert() {
  let caroot;
  try {
    caroot = execFileSync('mkcert', ['-CAROOT'], { encoding: 'utf8' }).trim();
  } catch {
    return;
  }
  try {
    const db = path.join(process.env.HOME, '.pki', 'nssdb');
    fs.mkdirSync(db, { recursive: true });
    if (!fs.existsSync(path.join(db, 'cert9.db'))) {
      execFileSync('certutil', ['-d', `sql:${db}`, '-N', '--empty-password']);
    }
    const ca = path.join(caroot, 'rootCA.pem');
    const trust = ['-A', '-t', 'C,,', '-n', 'haive-mkcert', '-i', ca];
    execFileSync('certutil', ['-d', `sql:${db}`, ...trust]);
  } catch (err) {
    console.error('mkcert CA not trusted: ' + err.message);
  }
}

async function run() {
  const url = process.argv[2];
  if (!url) {
    console.error('usage: node browser-check.js <url>');
    process.exit(1);
  }

  trustMkcert();
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/chromium',
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      // localhost aside, a bad certificate is refused.
      '--allow-insecure-localhost',
    ],
  });

  const page = await browser.newPage();
  const consoleMessages = [];
  const networkErrors = [];

  page.on('console', (msg) => {
    consoleMessages.push({ level: msg.type(), text: msg.text() });
  });
  page.on('requestfailed', (req) => {
    networkErrors.push(req.url() + ' ' + (req.failure()?.errorText || 'unknown'));
  });

  let httpStatus = null;
  try {
    const resp = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    httpStatus = resp ? resp.status() : null;
  } catch (err) {
    consoleMessages.push({ level: 'error', text: 'Navigation failed: ' + err.message });
  }

  const title = await page.title().catch(() => null);
  await browser.close();

  const errors = consoleMessages.filter((m) => m.level === 'error').map((m) => m.text);
  const warnings = consoleMessages.filter((m) => m.level === 'warning').map((m) => m.text);
  // Only 5xx (server crash, e.g. PHP memory exhaustion) is a hard fail; 4xx like
  // 401/403/404 are legitimate for login-gated apps and must not fail the check.
  const httpBad = httpStatus !== null && httpStatus >= 500;

  console.log(
    JSON.stringify({
      pageTitle: title,
      httpStatus: httpStatus,
      consoleErrors: errors.slice(0, 50),
      consoleWarnings: warnings.slice(0, 50),
      networkErrors: networkErrors.slice(0, 50),
      passed: errors.length === 0 && networkErrors.length === 0 && !httpBad,
    }),
  );
}

run().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
