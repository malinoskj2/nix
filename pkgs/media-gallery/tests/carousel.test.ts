import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { altText, captionLines, defaultView, generationText, headline, nearbySteps, slideRuns } from '../carousel.js';
import { galleryServer } from '../http.ts';
import { defaultSection, Gallery } from '../manifest.ts';
import { cli, fixture, get, runTool } from './fixture.ts';
import type { Fixture } from './fixture.ts';

const MiB = 1024 * 1024;

void test('only galleries holding images and no videos start in Carousel', () => {
  const image = { kind: 'image' };
  const video = { kind: 'video' };
  assert.equal(defaultView([image, image]), 'carousel');
  assert.equal(defaultView([image, video]), 'gallery');
  assert.equal(defaultView([video]), 'gallery');
  assert.equal(defaultView([]), undefined);
});

void test('headings keep the item number apart from the caption', () => {
  assert.equal(headline({ id: '7', caption: '7. Gutter Cat', name: 'a.png' }), 'Gutter Cat');
  assert.equal(headline({ id: '7', caption: '70. Gutter Cat', name: 'a.png' }), '70. Gutter Cat');
  assert.equal(headline({ id: '7', caption: '', name: 'a.png' }), 'a.png');
  assert.equal(altText({ id: '7', caption: 'Cat', note: 'Sits.\nDodge: Left.', name: 'a.png' }), 'Cat · Sits.');
  assert.equal(altText({ id: '7', caption: 'Cat', note: null, name: 'a.png' }), 'Cat');
});

void test('captions show the question first and labelled sentences on their own lines', () => {
  assert.deepEqual(captionLines({ status: 'review', ask: 'Keep it?', note: 'Tell: Ears flatten. Dodge: Hug the left quay.\nMore: later' }), [
    { label: 'Needs review', text: 'Keep it?' }, { label: 'Tell', text: 'Ears flatten.' },
    { label: 'Dodge', text: 'Hug the left quay.' }, { label: 'More', text: 'later' },
  ]);
  assert.deepEqual(captionLines({ status: 'review', ask: '', note: '' }), [{ label: 'Needs review', text: '' }]);
  assert.deepEqual(captionLines({ status: 'done', ask: null, note: 'See https://example.com now' }), [{ label: '', text: 'See https://example.com now' }]);
  assert.match(generationText({ model: 'flux-dev', prompt: 'a cat', parameters: { steps: 30 } }), /^flux-dev · Seed unreported\na cat\n\nsteps: 30$/u);
});

void test('slides are grouped by section without losing an item, and steps stay near the current one', () => {
  const items = ['1', '2', '3', '4'].map((id, index) => ({ id, section: index % 2 ? 'B' : 'A' }));
  const review = { key: 'review', label: 'Needs review', items };
  assert.deepEqual(slideRuns([review], ['B']).map(run => [run.label, run.items.map(({ id }) => id)]), [['B', ['2', '4']], ['A', ['1', '3']]]);
  const plain = { key: 'new', label: 'New', items: [{ id: '5', section: defaultSection }] };
  assert.deepEqual(slideRuns([review, plain]).map(run => run.label), ['Needs review · A', 'Needs review · B', 'New']);
  const many = Array.from({ length: 9 }, (_, index) => ({ id: String(index + 1) }));
  const steps = (index: number) => nearbySteps(many, many[index] ?? assert.fail('No item')).join('');
  assert.deepEqual([steps(0), steps(4), steps(8)], ['12345', '34567', '56789']);
  assert.deepEqual(nearbySteps(items.slice(0, 3), items[1] ?? assert.fail('No item')), ['1', '2', '3']);
});

void test('the gallery serves the carousel module and stylesheet', async t => {
  const f = await fixture(t);
  const server = galleryServer(new Gallery(f.dir));
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', () => done()); });
  t.after(() => { server.close(); });
  const location = server.address();
  assert.ok(location !== null && typeof location === 'object');
  const base = `http://127.0.0.1:${location.port}`;
  for (const [name, type] of [['carousel.js', 'text/javascript; charset=utf-8'], ['carousel.css', 'text/css; charset=utf-8']] as const) {
    const reply = await get(base, `/${name}`);
    assert.equal(reply.headers['content-type'], type);
    assert.equal(reply.body.toString(), await readFile(join(import.meta.dirname, '..', name), 'utf8'));
  }
});

async function chat(f: Fixture): Promise<string> {
  const folder = join(f.root, 'chat');
  await mkdir(folder);
  f.env['ORCA_CHAT_SCRATCH_DIR'] = folder;
  return folder;
}

async function stills(f: Fixture, count: number): Promise<string[]> {
  const first = join(f.root, 'still-1.png');
  await runTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180', '-frames:v', '1', first]);
  const paths = [first];
  for (let index = 2; index <= count; index++) {
    const path = join(f.root, `still-${index}.png`);
    await copyFile(first, path);
    paths.push(path);
  }
  return paths;
}

function matches(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map(match => match[1] ?? '');
}

async function pages(folder: string, stdout: string): Promise<string[]> {
  const files = matches(stdout, /^::orca-visual\{file="([\w.-]+\.html)" title="[^"]+"\}$/gmu);
  const found = [];
  for (const file of files) {
    const html = await readFile(join(folder, file), 'utf8');
    assert.ok(Buffer.byteLength(html) < 512 * 1024);
    assert.doesNotMatch(html, /<script|<a [^>]*href="(?!#c\d+")/u);
    const images = matches(html, /<img src="([^"]+)"/gu);
    assert.ok(images.length <= 32);
    assert.equal(new Set(images).size, images.length);
    let bytes = 0;
    for (const image of images) {
      assert.match(image, /^[\w.-]+\.(?:png|webp|gif)$/u);
      const { size } = await stat(join(folder, image));
      assert.ok(size <= 8 * MiB);
      bytes += size;
    }
    assert.ok(bytes <= 16 * MiB);
    for (const target of matches(html, /href="#(c\d+)"/gu)) assert.ok(html.includes(`<article id="${target}"`), target);
    found.push(html);
  }
  return found;
}

void test('54 stills fill two chat pages, split between sections, with every number and original kept', async t => {
  const f = await fixture(t);
  const folder = await chat(f);
  const paths = await stills(f, 54);
  const items = paths.map((path, index) => ({ path, status: 'review', section: `Course ${Math.floor(index / 3) + 1}`, caption: `${index + 1}. Creature "${index + 1}"` }));
  const result = await cli(f, ['inline'], { stdin: JSON.stringify({ title: 'Creatures', items }) });
  assert.equal(result.code, 0, result.stderr);
  const html = await pages(folder, result.stdout);
  assert.deepEqual(html.map(page => matches(page, /<article id="c(\d+)"/gu).length), [27, 27]);
  assert.deepEqual(html.flatMap(page => matches(page, /<article id="c(\d+)"/gu)), paths.map((_, index) => String(index + 1)));
  assert.match(html[0] ?? '', /<title>Creatures · 1–27<\/title>/u);
  assert.match(html[1] ?? '', /<title>Creatures · 28–54<\/title>/u);
  assert.match(html[0] ?? '', /<nav aria-label="Jump to section"><a href="#c1">Course 1<\/a><a href="#c4">Course 2<\/a>/u);
  assert.match(html[0] ?? '', /<h2><span class="id">#1<\/span> Creature &quot;1&quot;<\/h2>/u);
  assert.match(html[0] ?? '', /aria-label="Previous image" href="#c27"/u);
  for (const path of paths) {
    assert.ok(html.some(page => page.includes(`Original · ${path}</div>`)), path);
    assert.ok(result.stdout.includes(path), path);
  }
  assert.equal((await readdir(folder)).length, 56);
});

void test('long generation details spill onto another page instead of passing the size limit', async t => {
  const f = await fixture(t);
  const folder = await chat(f);
  const items = (await stills(f, 27)).map(path => ({ path, generation: { prompt: 'x'.repeat(20_000) } }));
  const result = await cli(f, ['inline'], { stdin: JSON.stringify({ items }) });
  assert.equal(result.code, 0, result.stderr);
  const html = await pages(folder, result.stdout);
  assert.equal(html.length, 2);
  assert.equal(html.flatMap(page => matches(page, /<article id="c(\d+)"/gu)).length, 27);
});

void test('large stills get display copies, animations stay as they are and numbering continues', async t => {
  const f = await fixture(t);
  const folder = await chat(f);
  const [small = ''] = await stills(f, 1);
  const large = join(f.root, 'large.bmp');
  await runTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=2400x1350', '-frames:v', '1', large]);
  const loop = join(f.root, 'loop.gif');
  await runTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x36:rate=5:duration=1', loop]);
  const original = await readFile(large);
  const spec = { items: [{ path: large, id: 3 }, { path: loop }, { path: small, status: 'review', ask: 'Which one?' }] };
  const result = await cli(f, ['inline', '--first', '2'], { stdin: JSON.stringify(spec) });
  assert.equal(result.code, 0, result.stderr);
  const [html = ''] = await pages(folder, result.stdout);
  assert.deepEqual(matches(html, /<article id="c(\d+)"/gu), ['4', '3', '2']);
  assert.match(html, /<b>Needs review<\/b> · Which one\?/u);
  assert.match(html, /WebP previews/u);
  const files = await readdir(folder);
  const copy = files.find(name => name.endsWith('-03.webp')) ?? assert.fail('No display copy');
  assert.equal((await runTool('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', join(folder, copy)])).trim(), '1920,1080');
  const animation = files.find(name => name.endsWith('-02.gif')) ?? assert.fail('No animation');
  assert.deepEqual(await readFile(join(folder, animation)), await readFile(loop));
  assert.deepEqual(await readFile(large), original);
});

void test('a batch that chat pages cannot show fails whole and leaves no files behind', async t => {
  const f = await fixture(t);
  const [still = ''] = await stills(f, 1);
  const spec = (items: object[]) => ({ stdin: JSON.stringify({ items }) });
  const outside = await cli(f, ['inline'], spec([{ path: still }]));
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /ORCA_CHAT_SCRATCH_DIR is not set/u);

  const folder = await chat(f);
  const broken = join(f.root, 'broken.png');
  await writeFile(broken, Buffer.alloc(MiB, 1));
  const shortened = join(f.root, 'shortened.png');
  await writeFile(shortened, (await readFile(still)).subarray(0, 12));
  for (const [items, message] of [
    [[{ path: still }, { path: f.mp4 }], /item 2 is a video/u],
    [[{ path: still, id: 4 }, { path: broken, id: '#4' }], /#4 is used twice/u],
    [[{ path: still, id: 0 }], /id must be a positive number/u],
    [[{ path: still }, { path: broken }], /item 2 is not an image that can be read/u],
    [[{ path: still }, { path: shortened }], /item 2 is not an image that can be read/u],
  ] as const) {
    const result = await cli(f, ['inline'], spec([...items]));
    assert.equal(result.code, 1);
    assert.match(result.stderr, message);
    assert.deepEqual(await readdir(folder), []);
  }
  assert.equal((await cli(f, ['batch'], spec([{ path: still, id: 4 }]))).code, 1);
  assert.equal((await cli(f, ['inline', '--first', '0'], spec([{ path: still }]))).code, 2);
});

void test('an image that names another file never gets that file onto a page', async t => {
  const f = await fixture(t);
  const folder = await chat(f);
  const [still = ''] = await stills(f, 1);
  await writeFile(join(f.root, 'private'), 'PRIVATE KEY\n'.repeat(4));
  await symlink(join(f.root, 'private'), join(f.root, 'linked.ans'));
  const crafted = join(f.root, 'crafted.png');
  await writeFile(crafted, `ffconcat version 1.0\nfile 'linked.ans'\n${'# padding\n'.repeat(MiB / 10)}`);
  assert.equal((await runTool('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', crafted])).trim(), 'ansi');
  const result = await cli(f, ['inline'], { stdin: JSON.stringify({ items: [{ path: still }, { path: crafted }] }) });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /could not make a display copy/u);
  assert.deepEqual(await readdir(folder), []);
});
