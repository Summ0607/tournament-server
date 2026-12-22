const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { handleDialog } = require('./playwright-dialogs');
const target = process.argv[2] || process.env.PLAYWRIGHT_URL;
if (!target) {
  console.error('Usage: npm run browser:open -- <http(s)://url>');
  process.exitCode = 2;
} else {
  let url;
  try {
    url = new URL(target);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported URL protocol.');
  } catch (error) {
    console.error(`Invalid browser URL: ${error.message}`);
    process.exitCode = 2;
  }

  if (url) {
    openBrowser(url).catch((error) => {
      console.error('Unable to open the Playwright browser:', error);
      process.exitCode = 1;
    });
  }
}

async function openBrowser(url) {
  const profileDirectory = process.env.PLAYWRIGHT_PROFILE_DIR ||
    path.join(os.homedir(), '.tournament-server-playwright');
  const context = await chromium.launchPersistentContext(profileDirectory, {
    channel: 'msedge',
    headless: false,
    viewport: null
  });
  const page = context.pages()[0] || await context.newPage();

  page.on('console', (message) => {
    console.log(`[browser ${message.type()}] ${message.text()}`);
  });
  page.on('pageerror', (error) => {
    console.error('[browser page error]', error);
  });
  page.on('dialog', handleDialog);

  try {
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    console.log(`Playwright opened Microsoft Edge at ${page.url()} (HTTP ${response?.status() ?? 'no response'}).`);
    console.log('Close the browser window or press Ctrl+C to exit.');
    await new Promise((resolve) => context.once('close', resolve));
  } finally {
    await context.close();
  }
}
