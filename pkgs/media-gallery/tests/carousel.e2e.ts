import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { galleryServer } from '../http.ts';
import { Gallery } from '../manifest.ts';
import { cli, fixture, runTool } from './fixture.ts';
import type { Fixture } from './fixture.ts';

interface Browser {
  newContext: (options: object) => Promise<Context>;
  close: () => Promise<void>;
}
interface Context {
  newPage: () => Promise<Page>;
  newCDPSession: (page: Page) => Promise<{ send: (method: string, params: object) => Promise<unknown> }>;
  close: () => Promise<void>;
}
interface Locator {
  first: () => Locator;
  click: (options?: object) => Promise<void>;
  getAttribute: (name: string) => Promise<string | null>;
  textContent: () => Promise<string | null>;
  count: () => Promise<number>;
  isVisible: () => Promise<boolean>;
  waitFor: (options?: object) => Promise<void>;
  boundingBox: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
}
interface Page {
  goto: (url: string) => Promise<unknown>;
  goBack: () => Promise<unknown>;
  reload: () => Promise<unknown>;
  url: () => string;
  locator: (selector: string) => Locator;
  screenshot: (options: object) => Promise<unknown>;
  keyboard: { press: (key: string) => Promise<void> };
  setViewportSize: (size: { width: number; height: number }) => Promise<void>;
  evaluate: (script: string) => Promise<unknown>;
  waitForFunction: (script: string) => Promise<unknown>;
  waitForTimeout: (ms: number) => Promise<void>;
}

const require = createRequire(import.meta.url);
const { chromium } = require('sandbox-playwright') as { chromium: { launch: (options: object) => Promise<Browser> } };
const shots = process.env['MEDIA_GALLERY_SCREENSHOTS'];
const desktop = { viewport: { width: 1280, height: 900 }, locale: 'en-US', timezoneId: 'UTC' };
const phone = { ...desktop, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

async function shot(page: Page, name: string): Promise<void> {
  if (shots !== undefined) await page.screenshot({ path: join(shots, name), fullPage: true });
}

async function address(server: Server): Promise<string> {
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', () => done()); });
  const location = server.address();
  assert.ok(location !== null && typeof location === 'object');
  return `http://127.0.0.1:${location.port}/`;
}

async function add(f: Fixture, args: string[]): Promise<void> {
  const result = await cli(f, ['add', ...args]);
  assert.equal(result.code, 0, result.stderr);
}

async function image(f: Fixture, name: string, color: string): Promise<string> {
  const path = join(f.root, `${name}.png`);
  await runTool('magick', ['-size', '1600x900', `gradient:${color}-#f5f2eb`, path]);
  return path;
}

async function clip(f: Fixture): Promise<string> {
  const path = join(f.root, 'turntable.mp4');
  await runTool('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=2', '-pix_fmt', 'yuv420p', path]);
  return path;
}

async function sample(t: TestContext): Promise<{ f: Fixture; base: string; browser: Browser }> {
  const f = await fixture(t);
  for (const [section, colors] of [['River', ['#c2410c', '#3f6b1f', '#1d4ed8']], ['Bayou', ['#7c3aed', '#0f766e', '#b45309']]] as const) {
    for (const [index, color] of colors.entries()) {
      await add(f, [await image(f, `${section}-${index}`, color), '--review', '--section', section, '--caption', `${section} ${index + 1}`, '--ask', 'Keep it?']);
    }
  }
  const server = galleryServer(new Gallery(f.dir));
  t.after(() => { server.close(); });
  const base = await address(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => browser.close());
  return { f, base, browser };
}

const shownId = `(() => {
  const deck = document.querySelector('#carousel .deck');
  const left = deck.getBoundingClientRect().left;
  return [...deck.children].find(slide => Math.abs(slide.getBoundingClientRect().left - left) < 2)?.querySelector('.id').textContent;
})()`;

async function shows(page: Page, id: string): Promise<void> {
  await page.waitForFunction(`document.querySelector('#carousel .deck') && ${shownId} === '#${id}'`);
}

const slide = (id: string, selector: string): string => `#carousel article:has(#z${id}) ${selector}`;

void test('an image-only gallery opens in Carousel, moves by arrows, keys, steps and sections, and links to the shown image', async t => {
  const { base, browser } = await sample(t);
  const context = await browser.newContext(desktop);
  const page = await context.newPage();
  await page.goto(base);
  await shows(page, '1');
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.locator('[data-view="carousel"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('a.thumb').count(), 0);
  assert.equal(await page.locator(slide('1', '.course')).textContent(), 'River');
  assert.equal(await page.locator(slide('1', '.counter')).textContent(), '1 / 6');
  await shot(page, 'carousel-desktop.png');

  await page.locator(slide('1', '.arrow[aria-label="Next image"]')).click();
  await shows(page, '2');
  await page.waitForFunction(`location.hash === '#2'`);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await shows(page, '4');
  assert.equal(await page.locator(slide('4', '.course')).textContent(), 'Bayou');
  await page.locator('#carousel nav a').first().click();
  await shows(page, '1');
  await page.keyboard.press('ArrowLeft');
  await shows(page, '6');
  await page.locator(slide('6', '.steps a')).first().click();
  await shows(page, '4');

  const still = slide('4', 'label img');
  const before = await page.locator(still).boundingBox() ?? assert.fail('No image');
  await page.locator(still).click();
  const zoomed = await page.locator(still).boundingBox() ?? assert.fail('No image');
  assert.ok(Math.abs(zoomed.width / before.width - 1.65) < 0.05, `${zoomed.width} from ${before.width}`);
  await shot(page, 'carousel-zoomed.png');
  await page.locator(still).click();

  await page.setViewportSize({ width: 800, height: 900 });
  await shows(page, '4');
  await page.reload();
  await shows(page, '4');
  const linked = await context.newPage();
  await linked.goto(`${base}#5`);
  await shows(linked, '5');
  assert.equal(await linked.locator('#viewer.open').count(), 0);
  await linked.waitForFunction(`/\\/media\\/5\\?/.test(document.querySelector('#z5 + figure img').src)`);
});

void test('the carousel opens items full size for marking up and comes back to the last one viewed', async t => {
  const { base, browser } = await sample(t);
  const page = await (await browser.newContext(desktop)).newPage();
  await page.goto(`${base}#2`);
  await shows(page, '2');
  await page.locator(slide('2', '[data-mark]')).click();
  await page.locator('#viewer.open #atools').waitFor();
  assert.match(await page.locator('#vname').textContent() ?? '', /^#2 /u);
  await page.locator('#vcomment').click();
  await page.evaluate(`(() => {
    const comment = document.querySelector('#vcomment');
    comment.value = 'Warmer';
    comment.dispatchEvent(new Event('input'));
  })()`);
  await page.locator('#adone').click();
  await page.locator('#next').click();
  await page.locator('#close').click();
  await page.locator('#viewer.open').waitFor({ state: 'detached' });
  await shows(page, '3');
  await page.waitForFunction(`location.hash === '#3'`);
  assert.match(await page.locator('#drafts-count').textContent() ?? '', /^1 item /u);

  await page.locator(slide('3', '[data-full-view]')).click();
  await page.locator('#viewer.open').waitFor();
  await page.goBack();
  await page.locator('#viewer.open').waitFor({ state: 'detached' });
  await shows(page, '3');
});

void test('the chosen view is kept for the gallery, and links open the viewer in Gallery', async t => {
  const { base, browser } = await sample(t);
  const page = await (await browser.newContext(desktop)).newPage();
  await page.goto(`${base}#3`);
  await shows(page, '3');
  await page.locator('[data-view="gallery"]').click();
  await page.locator('a.thumb').first().waitFor();
  assert.equal(await page.locator('a.thumb').count(), 6);
  assert.equal(new URL(page.url()).hash, '');
  await page.reload();
  await page.locator('a.thumb').first().waitFor();
  assert.equal(await page.locator('#carousel').isVisible(), false);
  await page.goto(`${base}#5`);
  await page.locator('#viewer.open').waitFor();
  assert.match(await page.locator('#vname').textContent() ?? '', /^#5 /u);
  await page.locator('#close').click();
  await page.locator('[data-view="carousel"]').click();
  await page.locator('#carousel .deck').waitFor();
});

void test('a video added while Carousel is open keeps the place, and the gallery then starts in Gallery', async t => {
  const { f, base, browser } = await sample(t);
  const page = await (await browser.newContext(desktop)).newPage();
  await page.goto(`${base}#4`);
  await shows(page, '4');
  await add(f, [await clip(f), '--review', '--section', 'River']);
  await page.locator('#carousel article:has(#z7)').waitFor({ state: 'attached' });
  await shows(page, '4');
  await page.goto(`${base}#7`);
  await shows(page, '7');
  await page.evaluate(`(() => {
    const video = document.querySelector('#carousel video');
    video.muted = true;
    return video.play();
  })()`);
  await add(f, [await image(f, 'late', '#1d4ed8'), '--review', '--section', 'Late']);
  await page.locator('#carousel article:has(#z8)').waitFor({ state: 'attached' });
  await shows(page, '7');
  assert.equal(await page.evaluate(`document.querySelector('#carousel video').currentTime > 0 && !document.querySelector('#carousel video').error`), true);

  const fresh = await (await browser.newContext(desktop)).newPage();
  await fresh.goto(base);
  await fresh.locator('a.thumb').first().waitFor();
  assert.equal(await fresh.locator('a.thumb').count(), 8);
  assert.equal(await fresh.locator('[data-view="gallery"]').getAttribute('aria-pressed'), 'true');
  await fresh.goto(`${base}#7`);
  await fresh.waitForFunction(`document.querySelector('#slot video')?.controls === true`);
});

void test('a phone swipes between slides, and earlier batches keep working links', async t => {
  const { f, base, browser } = await sample(t);
  const context = await browser.newContext(phone);
  const page = await context.newPage();
  await page.goto(base);
  await shows(page, '1');
  const box = await page.locator(slide('1', 'label img')).boundingBox() ?? assert.fail('No image');
  const cdp = await context.newCDPSession(page);
  const y = box.y + box.height / 2;
  const at = (moved: number): object[] => [{ x: box.x + box.width * (0.85 - moved), y }];
  // Input.synthesizeScrollGesture scrolls nothing in headless Chromium.
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
  for (let step = 1; step <= 12; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(step * 0.06) });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await shows(page, '2');
  await page.waitForFunction(`location.hash === '#2'`);
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  await shot(page, 'carousel-phone.png');

  const spec = { title: 'Pass 2', items: [{ path: await image(f, 'pass-2', '#0f766e'), status: 'review', ask: 'Better?' }] };
  const batch = await cli(f, ['batch'], { stdin: JSON.stringify(spec) });
  assert.equal(batch.code, 0, batch.stderr);
  const later = await context.newPage();
  await later.goto(base);
  await shows(later, '7');
  assert.equal(await later.locator('.group.past .carousel').count(), 0);
  await later.goto(`${base}#4`);
  await later.locator('.group.past .carousel article:has(#z4)').waitFor();
  await later.waitForFunction(`(() => {
    const deck = document.querySelector('.group.past .deck').getBoundingClientRect();
    return Math.abs(document.querySelector('#z4').closest('article').getBoundingClientRect().left - deck.left) < 2 && deck.top < innerHeight;
  })()`);
});
