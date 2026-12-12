import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli, fixture, launchHub, reservePort, runTool } from './fixture.ts';
import type { Fixture } from './fixture.ts';

interface Box { x: number; y: number; width: number; height: number }
interface Locator {
  first: () => Locator;
  selectOption: (value: object) => Promise<unknown>;
  click: (options?: object) => Promise<void>;
  fill: (value: string) => Promise<void>;
  textContent: () => Promise<string | null>;
  count: () => Promise<number>;
  waitFor: (options?: object) => Promise<void>;
  isVisible: () => Promise<boolean>;
  boundingBox: () => Promise<Box | null>;
}
interface Download { suggestedFilename: () => string }
interface Page {
  goto: (url: string) => Promise<unknown>;
  reload: () => Promise<unknown>;
  locator: (selector: string) => Locator;
  waitForLoadState: () => Promise<void>;
  waitForEvent: (event: 'download') => Promise<Download>;
  screenshot: (options: object) => Promise<unknown>;
  keyboard: { press: (key: string) => Promise<void>; down: (key: string) => Promise<void>; up: (key: string) => Promise<void> };
  mouse: { move: (x: number, y: number, options?: object) => Promise<void>; down: () => Promise<void>; up: () => Promise<void>;
    wheel: (dx: number, dy: number) => Promise<void> };
  touchscreen: { tap: (x: number, y: number) => Promise<void> };
  setViewportSize: (size: { width: number; height: number }) => Promise<void>;
  evaluate: (script: string) => Promise<unknown>;
}
interface Context {
  newPage: () => Promise<Page>;
  newCDPSession: (page: Page) => Promise<Cdp>;
  waitForEvent: (event: 'page') => Promise<Page>;
  grantPermissions: (permissions: string[]) => Promise<void>;
  close: () => Promise<void>;
}
interface Browser {
  newContext: (options: object) => Promise<Context>;
  close: () => Promise<void>;
}

const require = createRequire(import.meta.url);
const playwright: unknown = require('sandbox-playwright');
function isLauncher(value: unknown): value is { chromium: { launch: (options: object) => Promise<Browser> } } {
  return typeof value === 'object' && value !== null && 'chromium' in value;
}
if (!isLauncher(playwright)) assert.fail('sandbox-playwright has no chromium');
const { chromium } = playwright;
const shots = process.env['MEDIA_GALLERY_SCREENSHOTS'];
const seed = '18446744073709551617';

async function shot(page: Page, name: string): Promise<void> {
  if (shots !== undefined) await page.screenshot({ path: join(shots, name) });
}

async function secureHub(f: Fixture) {
  const state = join(f.root, 'review-state');
  await mkdir(state);
  const origin = `https://127.0.0.1:${await reservePort()}`;
  await writeFile(join(state, 'https.json'), JSON.stringify({ origin, sender: 'orca_session_id:11223344-5566-7788-9900-aabbccddeeff' }));
  await runTool('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(state, 'https-key.pem'), '-out', join(state, 'https-cert.pem')]);
  f.env['NODE_EXTRA_CA_CERTS'] = join(state, 'https-cert.pem');
  const orca = join(f.root, 'orca');
  await writeFile(orca, `#!${process.execPath}
const args = process.argv.slice(2);
const dispatch = args[args.indexOf('--dispatch') + 1];
if (args[1] === 'worker-show') process.stdout.write(JSON.stringify({result:{dispatch:{id:dispatch,status:'dispatched'}}}));
else process.exit(2);
`, { mode: 0o700 });
  f.env['MEDIA_GALLERY_REVIEW_ORCA'] = orca;
  return origin;
}

async function sample(f: Fixture): Promise<void> {
  const images = [];
  for (const [i, size] of ['1600x900', '900x1200'].entries()) {
    const path = join(f.root, `render-${i + 1}.png`);
    await runTool('magick', ['-size', size, `gradient:${i ? '#1d4ed8' : '#c2410c'}-#f5f2eb`, path]);
    images.push(path);
  }
  const added = await cli(f, ['add', ...images, '--review', '--caption', 'Warm grade']);
  assert.equal(added.code, 0, added.stderr);
  const generation = JSON.stringify({ model: 'flux-dev', prompt: 'a lighthouse at dusk, volumetric fog', seed,
    width: 1600, height: 900, duration: 42.5, parameters: { steps: 30, cfg: 3.5, sampler: 'euler' } });
  assert.equal((await cli(f, ['edit', '1', '--generation', generation])).code, 0);
}

async function imageBox(page: Page): Promise<Box> {
  return await page.locator('#slot img').boundingBox() ?? assert.fail('No image box');
}

async function aligned(page: Page): Promise<void> {
  const rects = await page.evaluate(`['#slot img', '#slot svg.marks'].flatMap(selector => {
    const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
    return [x, y, width, height];
  })`);
  if (!Array.isArray(rects) || rects.length !== 8 || !rects.every(value => typeof value === 'number')) assert.fail('No overlay geometry');
  for (let side = 0; side < 4; side++) assert.ok(Math.abs(Number(rects[side]) - Number(rects[side + 4])) < 1.5, `side ${side}: ${String(rects)}`);
}

async function drag(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = await imageBox(page);
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 6 });
  await page.mouse.up();
}

interface Cdp { send: (method: string, params: object) => Promise<unknown> }

async function touchDrag(cdp: Cdp, page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = await imageBox(page);
  const at = (x: number, y: number) => [{ x: box.x + box.width * x, y: box.y + box.height * y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(...from) });
  for (let i = 1; i <= 6; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove',
      touchPoints: at(from[0] + (to[0] - from[0]) * i / 6, from[1] + (to[1] - from[1]) * i / 6) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

const markCount = async (page: Page): Promise<number> => page.locator('#slot svg.marks g.mark:not(.draft)').count();

void test('viewer details, mark-up on desktop and mobile, drafts bound to the revision, and the HTTPS send page', async t => {
  const f = await fixture(t);
  await secureHub(f);
  await sample(f);
  const hub = await launchHub(t, f);
  const served = await cli(f, ['serve']);
  assert.equal(served.code, 0, served.stderr);
  const gallery = new URL(served.stdout.trim()).pathname;
  const browser = await chromium.launch({ headless: true });
  t.after(async () => browser.close());

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true, locale: 'en-US', timezoneId: 'UTC' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  await page.goto(`${hub.base}${gallery}#1`);
  await page.locator('#viewer.open').waitFor();
  await page.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
  assert.equal(await page.locator('#vgen').isVisible(), true);
  assert.equal(await page.locator('#vgen-model').textContent(), 'flux-dev');
  await page.locator('#vgen summary').click();
  const details = await page.locator('#vgen-list').textContent() ?? '';
  for (const text of [seed, 'a lighthouse at dusk', '1600×900', '42.5 s', 'steps', 'euler']) assert.ok(details.includes(text), `${text} in ${details}`);
  await page.locator('#vgen-list dd:has(code) button').first().click();
  assert.equal(await page.evaluate('navigator.clipboard.readText()'), seed);
  assert.equal(await page.locator('#vsend').isVisible(), false);
  await shot(page, 'details-desktop.png');

  await page.locator('#markup').click();
  await page.locator('#atools').waitFor();
  await aligned(page);
  await page.locator('[data-tool="circle"]').click();
  await drag(page, [0.3, 0.3], [0.5, 0.55]);
  await page.locator('[data-tool="arrow"]').click();
  await drag(page, [0.8, 0.8], [0.55, 0.5]);
  await page.locator('[data-tool="note"]').click();
  const box = await imageBox(page);
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.up();
  await page.locator('#anote-text').fill('Fog is too dense here');
  await page.keyboard.press('Enter');
  assert.equal(await markCount(page), 3);
  await page.locator('#aundo').click();
  assert.equal(await markCount(page), 2);
  await page.locator('[data-tool="note"]').click();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.up();
  await page.locator('#anote-text').fill('Fog is too dense here');
  await page.keyboard.press('Enter');
  assert.equal(await markCount(page), 3);
  await page.locator('#vcomment').fill('Keep the warm rim light');
  await shot(page, 'markup-desktop.png');

  await page.locator('#adone').click();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -400);
  await page.keyboard.up('Control');
  await page.evaluate('new Promise(done => setTimeout(done, 300))');
  assert.ok((await imageBox(page)).width > box.width * 1.3);
  await aligned(page);
  await shot(page, 'markup-zoomed.png');
  await page.setViewportSize({ width: 900, height: 700 });
  await page.evaluate('new Promise(done => setTimeout(done, 300))');
  await aligned(page);

  await page.reload();
  await page.locator('#viewer.open').waitFor();
  assert.equal(await markCount(page), 3);
  assert.match(await page.locator('#drafts-count').textContent() ?? '', /1 item/u);
  await page.locator('#vcopy').click();
  const copied = String(await page.evaluate('navigator.clipboard.readText()'));
  assert.match(copied, /render-1\.png/u);
  assert.match(copied, /circle around/u);
  assert.match(copied, /note at .*: Fog is too dense here/u);
  assert.match(copied, /Keep the warm rim light/u);
  const download = page.waitForEvent('download');
  await page.locator('#vexport').click();
  assert.match((await download).suggestedFilename(), /render-1.*marked\.png$/u);

  const ticket = await cli(f, ['review-ticket', 'dragon/gallery-art', 'ctx_owner']);
  assert.equal(ticket.code, 0, ticket.stderr);
  await writeFile(join(f.root, 'ticket'), ticket.stdout, { mode: 0o600 });
  const linked = await cli({ ...f, env: { ...f.env, MEDIA_GALLERY_REVIEW_TICKET: join(f.root, 'ticket') } }, ['link']);
  assert.equal(linked.code, 0, linked.stderr);
  const access = await cli(f, ['review-access']);
  await page.goto(access.stdout.trim());
  await page.goto(`${hub.base}${gallery}#1`);
  await page.locator('#viewer.open').waitFor();
  await page.locator('#vsend').waitFor();
  const opened = context.waitForEvent('page');
  await page.locator('#vsend').click();
  const send = await opened;
  await send.waitForLoadState();
  await send.locator('text=dragon/gallery-art').first().waitFor();
  await send.locator('textarea').first().fill('Two fixes before the next render.');
  await shot(send, 'send-page.png');
  await send.locator('button:has-text("Send")').first().click();
  await send.locator('.badge').first().waitFor();
  await shot(send, 'send-page-sent.png');
  await send.locator('text=Two fixes before the next render.').first().waitFor();
  assert.doesNotMatch(String(await send.evaluate('location.hash')), /draft=/u);

  const submission = { repo: 'dragon', change: 'gallery-art', title: 'Grade', options: [
    { id: 'a', label: 'Warm', assets: [{ path: join(f.root, 'render-1.png'), generation: { model: 'flux-dev', seed } }] },
    { id: 'b', label: 'Cool', assets: [join(f.root, 'render-2.png')] }] };
  const submitted = await cli({ ...f, env: { ...f.env, MEDIA_GALLERY_REVIEW_TICKET: join(f.root, 'ticket') } }, ['review-submit'],
    { stdin: JSON.stringify(submission) });
  assert.equal(submitted.code, 0, submitted.stderr);
  const reviewUrl = /^Review: (.+)$/mu.exec(submitted.stdout)?.[1] ?? assert.fail('No review URL');
  const review = await context.newPage();
  await review.goto(reviewUrl);
  await review.locator('details.compare summary').click();
  await review.locator('details.compare select').first().selectOption({ index: 1 });
  await review.locator('details.compare img').first().waitFor();
  await review.locator('details.compare button:has-text("Circle")').click();
  const still = await review.locator('details.compare img').first().boundingBox() ?? assert.fail('No still');
  await review.mouse.move(still.x + still.width * 0.3, still.y + still.height * 0.3);
  await review.mouse.down();
  await review.mouse.move(still.x + still.width * 0.5, still.y + still.height * 0.6, { steps: 6 });
  await review.mouse.up();
  await review.locator('details.compare textarea').first().fill('Lamp should glow');
  await review.locator('details.compare button:has-text("Save marked note")').click();
  await review.locator('text=Lamp should glow').first().waitFor();
  assert.match(await review.locator('body').textContent() ?? '', /circle around \(40% across, 45% down\)/u);
  await shot(review, 'review-markup.png');
  await context.close();

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'UTC' });
  const mobile = await phone.newPage();
  await mobile.goto(`${hub.base}${gallery}#2`);
  await mobile.locator('#viewer.open').waitFor();
  await mobile.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
  await mobile.locator('#markup').click();
  await aligned(mobile);
  const phoneBox = await imageBox(mobile);
  await mobile.locator('[data-tool="circle"]').click();
  await mobile.touchscreen.tap(phoneBox.x + phoneBox.width * 0.4, phoneBox.y + phoneBox.height * 0.3);
  await mobile.locator('[data-tool="arrow"]').click();
  await touchDrag(await phone.newCDPSession(mobile), mobile, [0.2, 0.8], [0.4, 0.35]);
  assert.equal(await markCount(mobile), 2);
  await shot(mobile, 'markup-mobile.png');
  await mobile.locator('#aclear').click();
  assert.equal(await markCount(mobile), 0);
  await mobile.locator('#aundo').click();
  assert.equal(await markCount(mobile), 2);
  await mobile.locator('#adone').click();
  await mobile.setViewportSize({ width: 844, height: 390 });
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  await aligned(mobile);
  await shot(mobile, 'markup-mobile-landscape.png');

  await runTool('magick', ['-size', '900x1200', 'gradient:#16a34a-#f5f2eb', join(f.root, 'render-2.png')]);
  await mobile.reload();
  await mobile.locator('#viewer.open').waitFor();
  await mobile.locator('#stale').waitFor();
  assert.equal(await markCount(mobile), 0);
  await shot(mobile, 'stale-mobile.png');
  await phone.close();
});
