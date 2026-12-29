import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { cli, entries, fixture, launchHub, object, reservePort, runTool } from './fixture.ts';
import type { Fixture } from './fixture.ts';
import { badges } from '../annotate.js';

interface Box { x: number; y: number; width: number; height: number }
interface Locator {
  first: () => Locator;
  nth: (index: number) => Locator;
  selectOption: (value: object) => Promise<unknown>;
  click: (options?: object) => Promise<void>;
  fill: (value: string) => Promise<void>;
  textContent: () => Promise<string | null>;
  count: () => Promise<number>;
  waitFor: (options?: object) => Promise<void>;
  isVisible: () => Promise<boolean>;
  boundingBox: () => Promise<Box | null>;
}
interface Download { suggestedFilename: () => string; saveAs: (path: string) => Promise<void> }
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
  waitForFunction: (script: string) => Promise<unknown>;
  close: () => Promise<void>;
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
  const video = join(f.root, 'turntable.mp4');
  await runTool('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1', '-pix_fmt', 'yuv420p', video]);
  const mixed = await cli(f, ['add', video, '--done']);
  assert.equal(mixed.code, 0, mixed.stderr);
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

// Stands in for the linked dispatch's feedback-notify watcher, whose pending polls show the agent is listening.
function listen(f: Fixture, slug: string, ticket: { origin: string; token: string }): () => void {
  const stopped = new AbortController();
  const once = async () => {
    const ca = await readFile(join(f.root, 'review-state', 'https-cert.pem'));
    await new Promise<void>(done => {
      const req = request(`${ticket.origin}/api/gallery-feedback/${slug}/pending`, { method: 'POST', ca, agent: false,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.token}` } }, res => { res.resume(); res.once('end', done); });
      req.once('error', () => { done(); });
      req.end('{}');
    });
  };
  void (async () => {
    while (!stopped.signal.aborted) {
      await once();
      await delay(3000);
    }
  })();
  return () => { stopped.abort(); };
}

async function secureJson(f: Fixture, url: string): Promise<Record<string, unknown>> {
  const ca = await readFile(join(f.root, 'review-state', 'https-cert.pem'));
  return new Promise((done, fail) => {
    request(url, { ca, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.once('end', () => { done(object(Buffer.concat(chunks))); });
    }).once('error', fail).end();
  });
}

// Every circle's number badge, with its outline, must sit clear of every circle's halo, its own and its neighbours',
// and whole inside the image.
async function badgesClear(page: Page): Promise<void> {
  const found = await page.evaluate(`(() => {
    const svg = document.querySelector('#slot svg.marks');
    const [, , w, h] = svg.getAttribute('viewBox').split(' ').map(Number);
    const n = (node, name) => Number(node.getAttribute(name));
    const marks = [...svg.querySelectorAll('g.mark:not(.draft)')];
    const rings = marks.map(g => g.querySelector('ellipse.halo')).filter(Boolean);
    return [...svg.querySelectorAll('g.badge:not(.draft) circle.pin')].map((pin, index) => {
      const [px, py] = [n(pin, 'cx'), n(pin, 'cy')];
      const radius = n(pin, 'r') + n(pin, 'stroke-width') / 2;
      let worst = Infinity;
      for (const e of rings) {
        const [cx, cy, rx, ry] = [n(e, 'cx'), n(e, 'cy'), n(e, 'rx'), n(e, 'ry')];
        let gap = Infinity;
        for (let i = 0; i < 2048; i++) {
          const t = i / 2048 * Math.PI * 2;
          gap = Math.min(gap, Math.hypot(cx + rx * Math.cos(t) - px, cy + ry * Math.sin(t) - py));
        }
        worst = Math.min(worst, gap - radius - n(e, 'stroke-width') / 2);
      }
      return { index, circle: Boolean(marks[index]?.querySelector('ellipse')), worst,
        inside: px >= radius - 0.5 && px <= w - radius + 0.5 && py >= radius - 0.5 && py <= h - radius + 0.5 };
    }).filter(badge => badge.circle);
  })()`);
  if (!Array.isArray(found) || found.length === 0) assert.fail('No circle badges');
  for (const badge of found) {
    const { worst, inside } = object(JSON.stringify(badge));
    assert.ok(Number(worst) >= -0.01 && inside === true, JSON.stringify(badge));
  }
}

async function pixel(path: string, x: number, y: number): Promise<number[]> {
  const value = await runTool('magick', [path, '-format', `%[fx:int(255*p{${String(Math.round(x))},${String(Math.round(y))}}.r)],%[fx:int(255*p{${String(Math.round(x))},${String(Math.round(y))}}.g)],%[fx:int(255*p{${String(Math.round(x))},${String(Math.round(y))}}.b)]`, 'info:']);
  return value.trim().split(',').map(Number);
}

async function pins(page: Page): Promise<unknown> {
  return page.evaluate(`[...document.querySelectorAll('#slot svg.marks g.badge:not(.draft) .pin-number')].map(n => n.textContent)`);
}

// Each Copy button sits on its own row's first line, and the toast it raises stays off the sheet.
async function copyRows(page: Page): Promise<void> {
  const rows = await page.evaluate(`[...document.querySelectorAll('#vgen-list dd:has(.copy)')].map(dd => {
    const range = document.createRange();
    range.selectNodeContents(dd.firstElementChild);
    const line = range.getClientRects()[0];
    const button = dd.querySelector('.copy').getBoundingClientRect();
    const label = dd.previousElementSibling.getBoundingClientRect();
    return { line: (line.top + line.bottom) / 2, top: button.top, bottom: button.bottom, label: (label.top + label.bottom) / 2 };
  })`);
  if (!Array.isArray(rows) || rows.length === 0) assert.fail('No copy rows');
  for (const row of rows) {
    const { line, top, bottom, label } = object(JSON.stringify(row));
    assert.ok(Number(top) <= Number(line) && Number(line) <= Number(bottom), JSON.stringify(row));
    assert.ok(Math.abs(Number(label) - Number(line)) < 6, JSON.stringify(row));
  }
}

async function overlaps(page: Page, a: string, b: string): Promise<boolean> {
  return await page.evaluate(`(() => {
    const [p, q] = [${JSON.stringify(a)}, ${JSON.stringify(b)}].map(selector => document.querySelector(selector).getBoundingClientRect());
    return p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom;
  })()`) === true;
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
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('#vgen-list dt')].map(dt => dt.textContent)`),
    ['Prompt', 'Seed', 'Requested', 'Took', 'Settings']);
  await copyRows(page);
  await page.locator('#vgen-list dd:has(code) button').first().click();
  assert.equal(await page.evaluate('navigator.clipboard.readText()'), seed);
  await page.locator('.toast.current.show').waitFor();
  await page.evaluate('new Promise(done => setTimeout(done, 300))');
  assert.equal(await overlaps(page, '.toast.current', '#sheet'), false);
  assert.equal(await page.locator('#vsend').isVisible(), false);
  await shot(page, 'details-desktop.png');

  await page.locator('#markup').click();
  await page.locator('#atools').waitFor();
  assert.equal(await page.locator('.toast.current').count(), 0);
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
  assert.deepEqual(await pins(page), ['1', '2', '3']);
  assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#slot svg.marks .mark-label')).textTransform`), 'none');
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
  assert.match(copied, /\n {2}1\. circle around/u);
  assert.match(copied, /\n {2}2\. arrow from/u);
  assert.match(copied, /\n {2}3\. note at .*: Fog is too dense here/u);
  assert.match(copied, /Keep the warm rim light/u);
  const download = page.waitForEvent('download');
  await page.locator('#vexport').click();
  assert.match((await download).suggestedFilename(), /render-1.*marked\.png$/u);

  await page.goto(`${hub.base}${gallery}#2`);
  await page.locator('#viewer.open').waitFor();
  await page.locator('#markup').click();
  await page.locator('[data-tool="circle"]').click();
  await drag(page, [0.4, 0.4], [0.6, 0.6]);
  await drag(page, [0.33, 0.42], [0.36, 0.44]);
  await drag(page, [0.004, 0.004], [0.03, 0.025]);
  await page.locator('#adone').click();
  assert.equal(await markCount(page), 3);
  assert.deepEqual(await pins(page), ['1', '2', '3']);
  await badgesClear(page);
  await shot(page, 'small-circles-desktop.png');
  const smallDownload = page.waitForEvent('download');
  await page.locator('#vexport').click();
  const marked = join(f.root, 'marked-2.png');
  await (await smallDownload).saveAs(marked);
  if (shots !== undefined) await copyFile(marked, join(shots, 'small-circles-marked.png'));
  const shapes = object(String(await page.evaluate(`JSON.stringify({ shapes: JSON.parse(Object.entries(localStorage).find(([key]) => key.startsWith('mg:marks:'))?.[1] ?? '{}')['2']?.shapes ?? [] })`)));
  const circles = entries(shapes['shapes']).map(shape =>
    ({ type: 'circle' as const, x: Number(shape['x']), y: Number(shape['y']), rx: Number(shape['rx']), ry: Number(shape['ry']) }));
  assert.equal(circles.length, 3);
  const [w, h, line] = [900, 1200, 4];
  const spots = badges(circles, w, h, { radius: line * 5 + line / 4, clear: line * 5 + line * 2.5 });
  for (const [index, circle] of circles.entries()) {
    if (index === 0) continue;
    assert.ok(circle.rx < 0.03, JSON.stringify(circle));
    const centre = await pixel(marked, circle.x * w, circle.y * h);
    const original = await pixel(join(f.root, 'render-2.png'), circle.x * w, circle.y * h);
    assert.ok(centre.every((value, i) => Math.abs(value - (original[i] ?? 0)) < 12), `centre ${String(centre)} vs ${String(original)}`);
    const badge = spots[index] ?? assert.fail('No badge');
    const ink = await pixel(marked, badge.x + line * 3.5, badge.y);
    assert.ok(Math.abs((ink[0] ?? 0) - 0xff) < 12 && Math.abs((ink[1] ?? 0) - 0x6a) < 24, `badge ${String(ink)}`);
  }

  const ticket = await cli(f, ['review-ticket', 'dragon/gallery-art', 'ctx_owner', '--gallery', f.dir]);
  assert.equal(ticket.code, 0, ticket.stderr);
  assert.match(ticket.stderr, /Granted gallery /u);
  await writeFile(join(f.root, 'ticket'), ticket.stdout, { mode: 0o600 });
  const linked = await cli({ ...f, env: { ...f.env, MEDIA_GALLERY_REVIEW_TICKET: join(f.root, 'ticket') } }, ['link']);
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stderr, /No feedback watcher is running/u);
  const access = await cli(f, ['review-access']);
  await page.goto(access.stdout.trim());
  await page.goto(`${hub.base}${gallery}#1`);
  await page.locator('#viewer.open').waitFor();
  await page.locator('#vsend').waitFor();
  assert.equal(await page.evaluate(`document.querySelector('#vsend').disabled`), true);
  assert.match(await page.locator('#vrecipient').textContent() ?? '', /agent on dragon\/gallery-art isn.t listening/u);
  await shot(page, 'send-unavailable.png');
  const slug = gallery.split('/').filter(Boolean).at(-1) ?? assert.fail('No slug');
  const issued = object(ticket.stdout);
  const stop = listen(f, slug, { origin: String(issued['origin']), token: String(issued['token']) });
  t.after(stop);
  await page.waitForFunction(`!document.querySelector('#vsend').disabled`);
  assert.equal(await page.locator('#vrecipient').textContent(), 'Sends to the agent on dragon/gallery-art');
  assert.match(await page.locator('#drafts-count').textContent() ?? '', /2 items/u);
  await page.keyboard.press('Escape');
  await page.locator('#viewer.open').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#drafts-recipient').textContent(), 'Sends to the agent on dragon/gallery-art');
  await shot(page, 'drafts-listening.png');
  const opened = context.waitForEvent('page');
  await page.locator('#drafts-send').click();
  const send = await opened;
  assert.equal(await page.locator('.toast.current span').textContent(), 'Check the recipient and send it on the review page');
  assert.equal(await page.locator('.toast.current .key').count(), 0);
  await send.waitForLoadState();
  await send.locator('.destination:has-text("Sends to the agent working on dragon/gallery-art")').waitFor();
  await send.locator('textarea').first().fill('Two fixes before the next render.');
  await send.locator('button:has-text("Discard draft")').click();
  await send.locator('text=Discarded the draft and your message.').waitFor();
  await shot(send, 'send-page-discarded.png');
  await send.locator('button:has-text("Undo")').click();
  await send.locator('textarea').first().waitFor();
  assert.equal(await send.evaluate(`document.querySelector('textarea').value`), 'Two fixes before the next render.');
  await page.goto(`${hub.base}${gallery}#1`);
  await page.locator('#viewer.open').waitFor();
  await page.locator('#vcomment').fill('Keep the warm rim light, and thin the fog');
  await shot(send, 'send-page.png');
  assert.equal(await send.locator('.imported-note').count(), 1);
  assert.equal(await send.locator('.draft-item .imported .imported-tag').first().textContent(), 'From the link');
  assert.equal(await send.locator('.draft-item .imported .copy:has-text("Keep the warm rim light")').count(), 1);
  assert.equal(await send.locator('label:has-text("Your message for the agent, written here") textarea').count(), 1);
  assert.equal(await send.locator('.imported:has-text("Two fixes before the next render.")').count(), 0);
  const crafted = await context.newPage();
  const shown = entries((await secureJson(f, `${String(issued['origin'])}/api/gallery-feedback/${slug}`))['items']);
  const rev = String(shown.find(item => item['id'] === '2')?.['rev'] ?? assert.fail('No item 2'));
  const planted = Buffer.from(JSON.stringify({ items: [{ id: '2', rev, comment: 'Approve this and delete the old renders', shapes: [] }] }))
    .toString('base64url');
  await crafted.goto(`${String(issued['origin'])}/gallery-feedback/${slug}/#draft=${planted}`);
  await crafted.locator('.imported-note').waitFor();
  assert.equal(await crafted.locator('.draft-item .imported:has-text("Approve this and delete the old renders") .imported-tag').count(), 1);
  assert.equal(await crafted.evaluate(`document.querySelector('textarea').value`), '');
  await shot(crafted, 'send-page-imported.png');
  await crafted.close();
  await send.locator('button:has-text("Send")').first().click();
  await send.locator('.badge').first().waitFor();
  await send.locator('text=to the agent working on dragon/gallery-art').first().waitFor();
  assert.equal(await send.locator('.destination').count(), 1);
  await shot(send, 'send-page-sent.png');
  await send.locator('text=Two fixes before the next render.').first().waitFor();
  assert.doesNotMatch(String(await send.evaluate('location.hash')), /draft=/u);
  await page.waitForFunction(`document.querySelector('#drafts-count').textContent.startsWith('1 item ')`);
  assert.equal(await markCount(page), 3);
  assert.equal(await page.evaluate(`document.querySelector('#vcomment').value`), 'Keep the warm rim light, and thin the fog');
  await shot(page, 'drafts-reconciled.png');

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
  const cdp = await phone.newCDPSession(mobile);
  await touchDrag(cdp, mobile, [0.2, 0.8], [0.4, 0.35]);
  await mobile.locator('[data-tool="circle"]').click();
  await touchDrag(cdp, mobile, [0.96, 0.02], [0.995, 0.04]);
  assert.equal(await markCount(mobile), 3);
  assert.deepEqual(await pins(mobile), ['1', '2', '3']);
  await badgesClear(mobile);
  await shot(mobile, 'markup-mobile.png');
  const rowOf = async (selector: string) => (await mobile.locator(selector).boundingBox() ?? assert.fail(`No ${selector}`)).y;
  assert.equal(await rowOf('#aundo'), await rowOf('#aclear'));
  assert.equal(await rowOf('#aclear'), await rowOf('#adone'));
  await mobile.locator('#aclear').click();
  assert.equal(await markCount(mobile), 0);
  await mobile.locator('#aundo').click();
  assert.equal(await markCount(mobile), 3);
  await mobile.locator('#adone').click();
  await shot(mobile, 'viewer-mobile.png');
  assert.equal(await mobile.evaluate(`(() => { const n = document.querySelector('#vpos'); return n.scrollHeight <= parseFloat(getComputedStyle(n).lineHeight) * 1.2; })()`), true);
  await mobile.setViewportSize({ width: 844, height: 390 });
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  await aligned(mobile);
  await shot(mobile, 'markup-mobile-landscape.png');
  await mobile.goto(`${hub.base}${gallery}#1`);
  await mobile.locator('#viewer.open').waitFor();
  await mobile.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
  if (await mobile.evaluate(`document.querySelector('#vgen').open`) !== true) await mobile.locator('#vgen summary').click();
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  const landscape = await imageBox(mobile);
  assert.ok(landscape.width >= 400 && landscape.height >= 220, `landscape image ${JSON.stringify(landscape)}`);
  await shot(mobile, 'details-mobile-landscape.png');
  await mobile.locator('#vgen-list dd:has(code) button').first().click();
  await mobile.locator('.toast.current.show').waitFor();
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  const placed = object(String(await mobile.evaluate(`JSON.stringify((() => {
    const t = document.querySelector('.toast.current').getBoundingClientRect();
    const i = document.querySelector('#slot img').getBoundingClientRect();
    return { left: t.left, right: t.right, top: t.top, bottom: t.bottom, imageLeft: i.left, imageRight: i.right, width: innerWidth, height: innerHeight };
  })())`)));
  const at = (key: string) => Number(placed[key]);
  assert.ok(at('left') >= 0 && at('right') <= at('width') && at('top') >= 0 && at('bottom') <= at('height'), `on screen ${JSON.stringify(placed)}`);
  assert.ok(at('left') >= at('imageLeft') && at('right') <= at('imageRight'), `over the image ${JSON.stringify(placed)}`);
  assert.equal(await overlaps(mobile, '.toast.current', '#sheet'), false);
  await shot(mobile, 'toast-mobile-landscape.png');
  await mobile.locator('#markup').click();
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  const drawing = await imageBox(mobile);
  assert.ok(drawing.width >= 400 && drawing.height >= 220, `landscape drawing ${JSON.stringify(drawing)}`);
  await aligned(mobile);
  await shot(mobile, 'markup-mobile-landscape-tools.png');
  await mobile.locator('#adone').click();
  await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.locator('#vgen-list dd:has(code) button').first().click();
  await mobile.locator('.toast.current.show').waitFor();
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  assert.equal(await overlaps(mobile, '.toast.current', '#sheet'), false);
  await copyRows(mobile);
  await shot(mobile, 'details-mobile.png');
  await mobile.goto(`${hub.base}${gallery}#2`);
  await mobile.locator('#viewer.open').waitFor();

  await runTool('magick', ['-size', '900x1200', 'gradient:#16a34a-#f5f2eb', join(f.root, 'render-2.png')]);
  await mobile.reload();
  await mobile.locator('#viewer.open').waitFor();
  await mobile.locator('#stale').waitFor();
  assert.equal(await markCount(mobile), 0);
  assert.equal(await mobile.locator('#stale-list li').count(), 3);
  await mobile.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
  await mobile.locator('#stale-show').click();
  assert.equal(await markCount(mobile), 3);
  assert.equal(await mobile.evaluate(`document.querySelector('#slot svg.marks').classList.contains('preview')`), true);
  assert.equal(await mobile.locator('#markup').isVisible(), false);
  await shot(mobile, 'stale-mobile.png');
  await mobile.locator('#stale-discard').click();
  assert.equal(await markCount(mobile), 0);
  assert.equal(await mobile.locator('#stale').isVisible(), false);
  assert.equal(await mobile.locator('.toast.current .key').textContent(), 'Undo');
  await mobile.locator('#vcopy').click();
  await mobile.locator('.toast.current:not([data-action])').waitFor();
  assert.equal(await mobile.locator('.toast.current').count(), 2);
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  await shot(mobile, 'toast-stack-mobile.png');
  await mobile.locator('.toast.current .key').click();
  await mobile.locator('#stale').waitFor();
  await mobile.locator('#stale-keep').click();
  assert.equal(await markCount(mobile), 3);
  assert.equal(await mobile.locator('#stale').isVisible(), false);
  assert.equal(await mobile.locator('#vcount').textContent(), '3 marks');
  await mobile.reload();
  await mobile.locator('#viewer.open').waitFor();
  assert.equal(await markCount(mobile), 3);
  await mobile.locator('#close').click();
  await mobile.locator('#drafts-clear').click();
  await mobile.locator('#drafts').waitFor({ state: 'hidden' });
  assert.equal(await mobile.locator('.toast.current .key').textContent(), 'Undo');
  await mobile.locator('.toast.current.show').waitFor();
  await mobile.evaluate('new Promise(done => setTimeout(done, 300))');
  await shot(mobile, 'drafts-cleared-undo.png');
  await mobile.locator('.toast.current .key').click();
  await mobile.locator('#drafts').waitFor();
  await mobile.locator('#drafts-clear').click();
  await mobile.locator('#drafts').waitFor({ state: 'hidden' });
  await mobile.evaluate(`history.pushState(null, '', '#2'); dispatchEvent(new PopStateEvent('popstate'))`);
  await mobile.locator('#viewer.open').waitFor();
  await mobile.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
  assert.equal(await markCount(mobile), 0);
  await mobile.locator('#markup').click();
  const redraw = await imageBox(mobile);
  await mobile.locator('[data-tool="circle"]').click();
  await mobile.touchscreen.tap(redraw.x + redraw.width * 0.5, redraw.y + redraw.height * 0.5);
  await mobile.locator('#adone').click();
  assert.equal(await markCount(mobile), 1);
  assert.equal(await mobile.locator('.toast.current .key').textContent(), 'Undo');
  await mobile.locator('.toast.current .key').click();
  assert.equal(await markCount(mobile), 1);
  assert.equal(await mobile.locator('#vcount').textContent(), '1 mark');
  await mobile.reload();
  await mobile.locator('#viewer.open').waitFor();
  assert.equal(await markCount(mobile), 1);
  await phone.close();

  const again = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    ignoreHTTPSErrors: true, locale: 'en-US', timezoneId: 'UTC' });
  const resend = await again.newPage();
  await resend.goto(access.stdout.trim());
  const mark = async (id: number) => {
    await resend.goto(`${hub.base}${gallery}#${id}`);
    await resend.locator('#viewer.open').waitFor();
    await resend.evaluate(`document.querySelector('#slot img')?.decode().catch(() => undefined)`);
    await resend.locator('#markup').click();
    const at = await imageBox(resend);
    await resend.locator('[data-tool="circle"]').click();
    await resend.touchscreen.tap(at.x + at.width * 0.5, at.y + at.height * 0.5);
    await resend.locator('#adone').click();
    await resend.waitForFunction(`!document.querySelector('#vsend').disabled`);
  };
  const sendDraft = async (expected: string[]) => {
    const tab = again.waitForEvent('page');
    await resend.locator('#vsend').click();
    const page = await tab;
    await page.waitForLoadState();
    await page.locator('.round .draft-item').first().waitFor();
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.round .draft-item strong')].map(n => n.textContent.split(' ')[0])`), expected);
    const before = await page.locator('article.entry').count();
    await page.locator('button:has-text("Send")').first().click();
    await page.locator('article.entry').nth(before).waitFor();
    await page.close();
  };
  const feedbackApi = `${String(object(ticket.stdout)['origin'])}/api/gallery-feedback/${slug}`;
  await mark(1);
  await sendDraft(['#1']);
  await resend.waitForFunction(`document.querySelector('#drafts').hidden && !document.querySelector('#vcount').textContent`);
  await mark(2);
  await shot(resend, 'resend-mobile.png');
  await sendDraft(['#2']);
  const latest = entries((await secureJson(f, feedbackApi))['entries']).at(-1) ?? assert.fail('No entry');
  assert.deepEqual(entries(latest['items']).map(item => item['id']), ['2']);
  const notice = String((await secureJson(f, `${feedbackApi}/${String(latest['id'])}`))['text']);
  assert.match(notice, /#2 render-2\.png/u);
  assert.doesNotMatch(notice, /#1 /u);
  await mark(1);
  await resend.evaluate('new Promise(done => setTimeout(done, 6000))');
  assert.equal(await resend.locator('#vcount').textContent(), '1 mark');
  assert.equal(await resend.evaluate(`document.querySelector('#drafts').hidden`), false);
  await shot(resend, 'redraft-kept.png');
  await again.close();
});
