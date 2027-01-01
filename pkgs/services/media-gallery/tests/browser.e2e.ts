import assert from 'node:assert/strict';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { galleryServer } from '../http.ts';
import { Gallery } from '../manifest.ts';
import { cli, fixture, readObject, runTool } from './fixture.ts';
import type { Fixture } from './fixture.ts';

interface Browser {
  newContext: (options: object) => Promise<Context>;
  close: () => Promise<void>;
}
interface Context {
  newPage: () => Promise<Page>;
  waitForEvent: (event: 'page') => Promise<Page>;
  pages: () => Page[];
  close: () => Promise<void>;
}
interface Locator {
  first: () => Locator;
  nth: (index: number) => Locator;
  click: (options?: object) => Promise<void>;
  getAttribute: (name: string) => Promise<string | null>;
  textContent: () => Promise<string | null>;
  count: () => Promise<number>;
  waitFor: (options?: object) => Promise<void>;
}
interface Page {
  goto: (url: string) => Promise<unknown>;
  url: () => string;
  locator: (selector: string) => Locator;
  waitForLoadState: () => Promise<void>;
  screenshot: (options: object) => Promise<unknown>;
  keyboard: { press: (key: string) => Promise<void> };
  close: () => Promise<void>;
  evaluate: (script: string) => Promise<unknown>;
}

const require = createRequire(import.meta.url);
const { chromium } = require('sandbox-playwright') as { chromium: { launch: (options: object) => Promise<Browser> } };
const shots = process.env['MEDIA_GALLERY_SCREENSHOTS'];

async function loaded(page: Page): Promise<void> {
  await page.evaluate(`Promise.all([...document.querySelectorAll('.thumb img')].map(img => {
    img.loading = 'eager';
    return img.decode().catch(() => undefined);
  }))`);
}

async function address(server: Server): Promise<string> {
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', () => done()); });
  const location = server.address();
  assert.ok(location !== null && typeof location === 'object');
  return `http://127.0.0.1:${location.port}/`;
}

async function sample(f: Fixture): Promise<void> {
  const colors = ['#c2410c', '#3f6b1f', '#1d4ed8', '#7c3aed', '#0f766e'];
  const images = [];
  for (const [i, color] of colors.entries()) {
    const path = join(f.root, `render-${i + 1}.png`);
    await runTool('magick', ['-size', i % 2 ? '1600x900' : '900x1200', `gradient:${color}-#f5f2eb`, path]);
    images.push(path);
  }
  const video = join(f.root, 'turntable.mp4');
  await runTool('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=2', '-pix_fmt', 'yuv420p', video]);
  const add = async (args: string[]): Promise<void> => { assert.equal((await cli(f, ['add', ...args])).code, 0); };
  await add([images[0] ?? '', images[1] ?? '', '--review', '--section', 'Hero', '--caption', 'Warm grade', '--ask', 'Which grade reads better?']);
  await add([images[2] ?? '', video, '--section', 'Turntable']);
  await add([images[3] ?? '', images[4] ?? '', '--done', '--section', 'Archive']);
  const data = await readObject(f.manifest);
  const items = data['items'] as Record<string, unknown>[];
  const legacy = items.at(-1);
  if (legacy) delete legacy['added'];
  await utimes(images[4] ?? '', 1_700_000_000, 1_700_000_000);
  await writeFile(f.manifest, JSON.stringify(data));
}

void test('cards link to their originals, open the viewer on a plain click and show when they were added', async t => {
  const f = await fixture(t);
  await sample(f);
  const server = galleryServer(new Gallery(f.dir));
  t.after(() => { server.close(); });
  const base = await address(server);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', timezoneId: 'UTC' });
  const page = await context.newPage();
  await page.goto(base);
  const thumb = page.locator('a.thumb').first();
  await thumb.waitFor();
  assert.equal(await page.locator('a.thumb').count(), 6);

  const href = await thumb.getAttribute('href');
  assert.match(href ?? '', /^media\/1\?v=\d+$/u);
  assert.equal(await thumb.getAttribute('target'), '_blank');
  const original = await readFile(join(f.root, 'render-1.png'));
  const served = Buffer.from(await (await fetch(new URL(href ?? '', base))).arrayBuffer());
  assert.deepEqual(served, original);

  const stamp = page.locator('.card time.when').first();
  assert.match(await stamp.textContent() ?? '', /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/u);
  assert.match(await stamp.getAttribute('title') ?? '', /^Added \w+day, \w+ \d{1,2}, \d{4} at \d{1,2}:\d{2}:\d{2}\s[AP]M UTC$/u);
  assert.match(await stamp.getAttribute('datetime') ?? '', /^\d{4}-\d\d-\d\dT/u);
  const legacy = page.locator('a.thumb[data-open="6"] ~ .info time.when');
  assert.equal(await legacy.getAttribute('datetime'), new Date(1_700_000_000_000).toISOString());
  await loaded(page);
  if (shots) await page.screenshot({ path: join(shots, 'gallery-desktop.png'), fullPage: true });

  const opened = context.waitForEvent('page');
  await thumb.click({ modifiers: ['ControlOrMeta'] });
  const tab = await opened;
  await tab.waitForLoadState();
  assert.equal(tab.url(), new URL(href ?? '', base).href);
  await tab.close();
  assert.equal(await page.locator('#viewer.open').count(), 0);

  const middle = context.waitForEvent('page');
  await page.locator('a.thumb').nth(1).click({ button: 'middle' });
  await (await middle).close();
  assert.equal(await page.locator('#viewer.open').count(), 0);

  await thumb.click();
  await page.locator('#viewer.open').waitFor();
  assert.equal(context.pages().length, 1);
  assert.match(page.url(), /#1$/u);
  assert.match(await page.locator('#vmeta time.vwhen').textContent() ?? '', /^added [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/u);
  await page.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
  if (shots) await page.screenshot({ path: join(shots, 'viewer-desktop.png') });
  await page.keyboard.press('Escape');
  await context.close();

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'UTC' });
  const mobile = await phone.newPage();
  await mobile.goto(base);
  await mobile.locator('a.thumb').first().waitFor();
  assert.equal(await mobile.locator('.card time.when').count(), 6);
  await loaded(mobile);
  if (shots) await mobile.screenshot({ path: join(shots, 'gallery-mobile.png'), fullPage: true });
  await mobile.locator('a.thumb').first().click();
  await mobile.locator('#viewer.open').waitFor();
  assert.equal(phone.pages().length, 1);
  await mobile.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
  if (shots) await mobile.screenshot({ path: join(shots, 'viewer-mobile.png') });
  await phone.close();
});
