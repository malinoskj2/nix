import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, rmSync } from 'node:fs';
import { chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { startBrowserProxy } from './browser-egress.mts';
import { BrowserSessions } from './browser-sessions.mts';
import { listen, name, object, origin, Rejected, string } from './protocol.mts';
import type { JsonObject } from './protocol.mts';

const stateDir = string(process.argv[2]);
const runtimeDir = string(process.argv[3]);
const bots = process.argv.slice(4);
const executablePath = string(process.env['AGENT_VAULT_CHROMIUM']);
const run = promisify(execFile);
const proxy = await startBrowserProxy();
const displayDir = join(runtimeDir, 'views');
const settle = 10_000;
const qrMask = '[alt*="qr code" i], [aria-label*="qr code" i], [href^="otpauth:" i]';
const maskSelector = `input[type=password], [data-agent-vault-filled], ${qrMask}`;

interface Browser {
  context: BrowserContext;
  page: Page;
  redactions: Set<string>;
}

const browsers = new BrowserSessions<Browser>(restart => {
  process.stderr.write('agent browser startup failed\n');
  if (restart) process.exit(1);
});
process.once('SIGTERM', () => {
  void browsers.stop().then(closed => {
    if (!closed) process.stderr.write('agent browsers did not close cleanly\n');
    process.exit(closed ? 0 : 1);
  });
});

function displayClosed(): void {
  if (!browsers.stopping) process.exit(1);
}

function safeOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? origin(parsed.origin) : 'blocked';
  } catch {
    return 'blocked';
  }
}

function controlSelector(input: unknown): string {
  const selector = string(input, 512).trim();
  // Filters on input values or Playwright's text selectors can turn wait into a
  // yes/no query about a credential. Accept only structural CSS selectors.
  const structure = selector
    .replaceAll(/\[(?:id|name|type|role|data-testid)(?:=(?:"[^"\\\n\r]*"|'[^'\\\n\r]*'|[\w-]+))?\]/gi, 'x')
    .replaceAll(/:(?:first-child|last-child|nth-child\([1-9]\d{0,3}\)|nth-of-type\([1-9]\d{0,3}\))/g, '');
  if (!structure || !/^[\w#. *,>+~\t-]+$/.test(structure) || selector.includes('>>'))
    throw new Rejected('use a structural CSS selector');
  return selector;
}

async function runWithInput(command: string, args: string[], input: string | Buffer): Promise<string> {
  const child = run(command, args, { timeout: 6000, maxBuffer: 8192 });
  child.child.stdin?.on('error', () => undefined);
  child.child.stdin?.end(input);
  return (await child).stdout;
}

async function waitForDisplay(env: NodeJS.ProcessEnv): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await run('xdpyinfo', [], { env, timeout: 200 });
      return;
    } catch {
      await setTimeout(50);
    }
  }
  throw new Error('display did not start');
}

async function display(bot: string, index: number): Promise<NodeJS.ProcessEnv> {
  const id = `:${191 + index}`;
  const auth = join(stateDir, `${bot}.xauth`);
  await rm(auth, { force: true });
  await runWithInput('xauth', ['-q', '-f', auth], `add ${id} . ${randomBytes(16).toString('hex')}\n`);
  await chmod(auth, 0o600);
  const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: id, XAUTHORITY: auth, XDG_SESSION_TYPE: 'x11' };
  delete env['WAYLAND_DISPLAY'];
  const xvfb = spawn('Xvfb', [id, '-screen', '0', '1280x900x24', '-nolisten', 'tcp', '-auth', auth], { env, stdio: 'ignore' });
  xvfb.once('error', displayClosed);
  xvfb.once('exit', displayClosed);
  await waitForDisplay(env);
  const path = join(displayDir, `${bot}.vnc`);
  await rm(path, { force: true });
  const viewer = spawn('x11vnc', [
    '-unixsock', path, '-rfbport', '0', '-rfbportv6', '0', '-no6', '-noipv6',
    '-forever', '-norc', '-nopw', '-nosel', '-quiet',
  ], { env, stdio: 'ignore' });
  viewer.once('error', displayClosed);
  viewer.once('exit', displayClosed);
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await chmod(path, 0o660);
      return env;
    } catch {
      await setTimeout(100);
    }
  }
  throw new Error('browser viewer did not start');
}

async function start(bot: string, index: number): Promise<Browser> {
  const env = await display(bot, index);
  const context = await chromium.launchPersistentContext(join(stateDir, bot), {
    executablePath, env, headless: false, chromiumSandbox: true, handleSIGTERM: false, timeout: 20_000,
    acceptDownloads: false, serviceWorkers: 'block', viewport: { width: 1240, height: 780 },
    proxy: { server: `http://127.0.0.1:${proxy}`, bypass: '<-loopback>' },
    args: ['--disable-gpu', '--disable-quic', '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-features=MediaRouter'],
  });
  context.setDefaultTimeout(settle);
  context.on('close', displayClosed);
  await context.route(/.*/, route => {
    const request = route.request();
    const site = safeOrigin(request.url());
    if (request.isNavigationRequest())
      process.stderr.write(`${JSON.stringify({ op: 'browser-navigation-request', bot, origin: site })}\n`);
    if (site === 'blocked') return route.abort();
    return route.continue();
  });
  const page = context.pages()[0] ?? await context.newPage();
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) process.stderr.write(`${JSON.stringify({
      op: 'navigate', bot, origin: safeOrigin(frame.url()),
    })}\n`);
  });
  page.on('requestfailed', request => {
    if (!request.isNavigationRequest()) return;
    const site = safeOrigin(request.url());
    const error = request.failure()?.errorText.match(/^net::ERR_[A-Z0-9_]+$/)?.[0];
    process.stderr.write(`${JSON.stringify({ op: 'navigation-failed', bot, origin: site, error })}\n`);
  });
  context.on('page', popup => {
    void popup.close().catch(() => undefined);
  });
  return { context, page, redactions: new Set() };
}

function redact(browser: Browser, value: string): string {
  const uris = 'otpauth://[^\\s"\'<>]+';
  const values = [...browser.redactions].sort((a, b) => b.length - a.length)
    .map(value => value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const secret = new RegExp([uris, ...values].join('|'), 'gi');
  return value.replaceAll(secret, '[hidden]').slice(0, 65_536);
}

function recordSecret(browser: Browser, value: string): void {
  browser.redactions.add(value);
  if (browser.redactions.size > 512) {
    // Close the live page before dropping any redaction.
    displayClosed();
    throw new Rejected('browser is stopping');
  }
}

async function fill(browser: Browser, message: JsonObject): Promise<void> {
  const site = origin(message['origin']);
  if (!Array.isArray(message['fields']) || message['fields'].length < 1 || message['fields'].length > 3)
    throw new Rejected('invalid fill fields');
  const fields = message['fields'].map(item => {
    const row = object(item);
    const kind = row['kind'];
    if (kind !== 'username' && kind !== 'password' && kind !== 'totp') throw new Rejected('invalid fill field');
    return { kind, selector: controlSelector(row['selector']), value: string(row['value']) };
  });
  for (const field of fields) recordSecret(browser, field.value);
  await browser.page.mainFrame().evaluate(({ site, fields }) => {
    if (location.protocol !== 'https:' || window.origin !== site || location.origin !== site || window.top !== window)
      throw new Error('credential origin mismatch');
    const inputs = fields.map(field => {
      const nodes = document.querySelectorAll(field.selector);
      const input = nodes.item(0);
      if (nodes.length !== 1 || !(input instanceof HTMLInputElement) || input.disabled ||
          input.readOnly || !input.getClientRects().length) throw new Error('invalid credential input');
      if (field.kind === 'password' ? input.type !== 'password' :
        !['text', 'email', 'tel', 'number', 'password'].includes(input.type)) throw new Error('invalid input type');
      return { input, value: field.value };
    });
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('invalid credential input');
    for (const {input, value} of inputs) {
      if (!input.isConnected) throw new Error('credential input changed');
      input.setAttribute('data-agent-vault-filled', '');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, { site, fields });
}

async function capture(browser: Browser, message: JsonObject): Promise<string> {
  const site = origin(message['origin']);
  const selector = controlSelector(message['selector']);
  const handle = await browser.page.mainFrame().waitForSelector(`css=${selector}`, { strict: true, timeout: settle });
  if (!handle) throw new Rejected('TOTP setup element missing');
  try {
    const contents = await handle.evaluate((element, site) => {
      if (location.protocol !== 'https:' || window.origin !== site || location.origin !== site || window.top !== window ||
          element.ownerDocument !== document) throw new Error('credential origin mismatch');
      element.setAttribute('data-agent-vault-filled', '');
      const candidates = [element.getAttribute('href'), element.textContent,
        element instanceof HTMLInputElement ? element.value : null];
      return candidates.find(value => value?.trim().startsWith('otpauth://'))?.trim() ?? null;
    }, site);
    const raw = contents ?? await runWithInput('zbarimg', ['--quiet', '--raw', '-'],
      await handle.screenshot({ timeout: settle }));
    const uri = string(raw.trim(), 2048);
    const parsed = new URL(uri);
    if (parsed.protocol !== 'otpauth:' || parsed.hostname !== 'totp')
      throw new Rejected('TOTP setup code required');
    const seed = string(parsed.searchParams.get('secret'), 512);
    recordSecret(browser, seed);
    return uri;
  } finally {
    await handle.dispose();
  }
}

async function action(browser: Browser, message: JsonObject): Promise<unknown> {
  const page = browser.page;
  const op = message['op'];
  switch (op) {
    case 'navigate': {
      const url = new URL(string(message['url']));
      if (safeOrigin(url.href) === 'blocked' || url.username || url.password)
        throw new Rejected('public HTTPS navigation is required');
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: settle });
      return { origin: safeOrigin(page.url()) };
    }
    case 'click': {
      await page.locator(`css=${controlSelector(message['selector'])}`).click();
      return { origin: safeOrigin(page.url()) };
    }
    case 'type':
      await page.locator(`css=${controlSelector(message['selector'])}`).fill(string(message['text']));
      return null;
    case 'wait':
      await page.locator(`css=${controlSelector(message['selector'])}`).waitFor();
      return null;
    case 'text':
      return redact(browser, await page.locator('body').innerText());
    case 'tree':
      return redact(browser, await page.locator('body').ariaSnapshot({ timeout: settle }));
    case 'screenshot':
      return (await page.screenshot({ mask: page.frames().map(frame => frame.locator(maskSelector)),
        animations: 'disabled', timeout: settle })).toString('base64');
    case 'fill':
      await fill(browser, message);
      return null;
    case 'capture':
      return capture(browser, message);
    default:
      throw new Rejected('unknown browser operation');
  }
}

mkdirSync(displayDir, { recursive: true, mode: 0o2750 });
chmodSync(displayDir, 0o2750);
const active = new Set<string>();
const socket = join(runtimeDir, 'control.sock');
rmSync(socket, { force: true });
await listen(socket, 0o600, async message => {
  const bot = name(message['bot']);
  const index = bots.indexOf(bot);
  if (browsers.stopping || index < 0 || active.has(bot)) throw new Rejected('browser unavailable');
  active.add(bot);
  try {
    const browser = await browsers.get(bot, () => start(bot, index));
    if (browsers.stopping) throw new Rejected('browser unavailable');
    return await action(browser, message);
  } finally {
    active.delete(bot);
  }
});
const gid = Number(process.env['AGENT_VAULT_CONTROL_GID']);
const uid = process.getuid?.();
if (uid === undefined || !Number.isSafeInteger(gid) || gid <= 0) throw new Error('invalid control socket group');
chownSync(socket, uid, gid);
chmodSync(socket, 0o660);
