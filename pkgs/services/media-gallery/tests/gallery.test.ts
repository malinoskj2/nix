import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { galleryServer, parseRange } from '../http.ts';
import { defaultSection, Gallery } from '../manifest.ts';
import { hubFresh } from '../publishing.ts';
import { cli, entries, fixture, get, object, readObject, startHub } from './fixture.ts';
import type { Fixture } from './fixture.ts';

async function items(gallery: Fixture): Promise<Record<string, unknown>[]> {
  return entries((await readObject(gallery.manifest))['items']);
}

async function run(gallery: Fixture, ...args: string[]): Promise<void> {
  const result = await cli(gallery, args);
  assert.equal(result.code, 0, result.stderr);
}

void test('add assigns ids, kinds, statuses and sections', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, '--review', '--section', 'Hero', '--caption', 'first');
  await run(f, 'add', f.mp4);
  assert.deepEqual((await items(f)).map(i => [i['id'], i['kind'], i['status'], i['section']]), [
    ['1', 'image', 'review', 'Hero'], ['2', 'video', 'new', defaultSection],
  ]);
});

void test('re-adding a path keeps its id and unedited caption', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, '--review', '--caption', 'v1');
  await run(f, 'add', f.png, '--done');
  assert.deepEqual((await items(f)).map(i => [i['id'], i['status'], i['caption']]), [['1', 'done', 'v1']]);
});

void test('add rejects a file with a non-media extension', async t => {
  const f = await fixture(t);
  const text = join(f.root, 'notes.txt');
  await writeFile(text, 'x');
  assert.equal((await cli(f, ['add', text])).code, 1);
});

void test('mark all and remove update the manifest', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, f.mp4);
  await run(f, 'mark', '--all', '--done');
  assert.deepEqual(new Set((await items(f)).map(i => i['status'])), new Set(['done']));
  await run(f, 'remove', '#1');
  assert.deepEqual((await items(f)).map(i => i['id']), ['2']);
});

async function submit(f: Fixture, spec: object): Promise<number> {
  const path = join(f.root, 'spec.json');
  await writeFile(path, JSON.stringify(spec));
  return (await cli(f, ['batch', path])).code;
}

void test('a batch retires open items, preserves stable IDs and tracks history', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, '--review');
  await run(f, 'add', f.mp4);
  const third = join(f.root, 'c.png');
  await writeFile(third, 'x');
  assert.equal(await submit(f, {
    title: 'Pass 2',
    sections: { Hero: 'Warm grades' },
    items: [
      { path: third, status: 'review', section: 'Hero', ask: 'Pick one?' },
      { path: f.png, status: 'review', caption: 'v2' },
    ],
  }), 0);
  const data = await readObject(f.manifest);
  const rows = entries(data['items']);
  assert.deepEqual(rows.map(i => [i['id'], i['status']]), [['1', 'review'], ['2', 'done'], ['3', 'review']]);
  assert.deepEqual(entries(data['batches']).map(b => [b['id'], b['title']]), [[1, ''], [2, 'Pass 2']]);
  assert.deepEqual(rows.map(i => [i['batch'], i['history'], i['caption'], i['ask']]), [
    [2, [1], 'v2', ''], [1, [], '', ''], [2, [], '', 'Pick one?'],
  ]);
  assert.deepEqual(entries(data['sections']).at(-1), { name: 'Hero', note: 'Warm grades' });
});

void test('batch keep leaves earlier items open', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, '--review');
  assert.equal(await submit(f, { keep: true, items: [{ path: f.mp4, status: 'review' }] }), 0);
  assert.deepEqual((await items(f)).map(i => [i['id'], i['status']]), [['1', 'review'], ['2', 'review']]);
});

void test('invalid batches leave the manifest byte-for-byte intact', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, '--review');
  const before = await readFile(f.manifest);
  for (const spec of [
    { items: [{ path: f.mp4 }, { path: join(f.root, 'missing.png') }] },
    { items: [{ path: f.mp4, colour: 'red' }] },
    { items: [{ path: f.mp4, status: 'maybe' }] },
    { items: [] },
    { title: 'x', itmes: [] },
  ]) assert.equal(await submit(f, spec), 1, JSON.stringify(spec));
  assert.deepEqual(await readFile(f.manifest), before);
});

void test('a manifest written before batches were introduced can still be read', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png);
  const data = await readObject(f.manifest);
  delete data['batches'];
  for (const item of entries(data['items'])) {
    delete item['batch'];
    delete item['history'];
  }
  await writeFile(f.manifest, JSON.stringify(data));
  const { batches, items: view } = new Gallery(f.dir).view();
  assert.equal(batches.length, 1);
  assert.deepEqual(view.map(i => [i.batch, i.history]), [[1, []]]);
});

void test('items without an added time fall back to the file mtime and keep loading', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, f.mp4);
  await utimes(f.png, 1_700_000_000, 1_700_000_000.5);
  const data = await readObject(f.manifest);
  const [first, second] = entries(data['items']);
  assert.ok(first && second);
  delete first['added'];
  const kept = second['added'];
  await writeFile(f.manifest, JSON.stringify(data));
  const view = new Gallery(f.dir).view().items;
  assert.deepEqual(view.map(i => i.added), [1_700_000_000.5, kept]);
  await rm(f.png);
  assert.equal(new Gallery(f.dir).view().items[0]?.added, null);
  await run(f, 'mark', '#2', '--done');
  assert.equal(entries((await readObject(f.manifest))['items'])[0]?.['added'], undefined);
});

void test('the gallery page links each thumbnail to its original and shows when it was added', async () => {
  const page = await readFile(join(import.meta.dirname, '../gallery.html'), 'utf8');
  assert.match(page, /h\("a", \{ class: "thumb", href: mediaUrl\(it\), target: "_blank"/u);
  assert.match(page, /if \(t\.href && \(e\.button !== 0 \|\| e\.ctrlKey \|\| e\.metaKey \|\| e\.shiftKey \|\| e\.altKey\)\) return;/u);
  assert.doesNotMatch(page, /contextmenu/u);
  assert.match(page, /when\(it\.added, "when"\)/u);
  assert.match(page, /when\(it\.added, "vwhen", "added "\)/u);
});

void test('range parsing supports suffixes, open ends, clipping and unsatisfiable ranges', () => {
  assert.equal(parseRange(undefined, 100), undefined);
  assert.deepEqual(parseRange('bytes=0-', 100), [0, 99]);
  assert.deepEqual(parseRange('bytes=10-19', 100), [10, 19]);
  assert.deepEqual(parseRange('bytes=90-200', 100), [90, 99]);
  assert.deepEqual(parseRange('bytes=-10', 100), [90, 99]);
  assert.throws(() => parseRange('bytes=100-', 100), RangeError);
});

async function address(server: Server): Promise<string> {
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', () => done()); });
  const location = server.address();
  assert.ok(location !== null && typeof location === 'object');
  return `http://127.0.0.1:${location.port}`;
}

async function local(test: TestContext): Promise<{ f: Fixture; base: string }> {
  const f = await fixture(test);
  await run(f, 'add', f.png, '--review');
  await writeFile(join(f.root, 'secret.png'), 'secret');
  const server = galleryServer(new Gallery(f.dir));
  const base = await address(server);
  test.after(() => { server.close(); });
  return { f, base };
}

void test('the local server serves the gallery page', async t => {
  const { base } = await local(t);
  assert.match((await get(base, '/')).body.toString(), /<title>/u);
});

void test('the API hides paths and honors If-None-Match', async t => {
  const { base } = await local(t);
  const reply = await get(base, '/api/gallery');
  const item = entries(object(reply.body)['items'])[0];
  assert.equal(item?.['name'], 'a.png');
  assert.ok(!('path' in item));
  const tag = reply.headers.etag;
  if (tag === undefined) assert.fail('missing ETag');
  assert.equal((await get(base, '/api/gallery', { 'If-None-Match': tag })).status, 304);
});

void test('a media range returns the specified bytes', async t => {
  const { base } = await local(t);
  const reply = await get(base, '/media/1', { Range: 'bytes=8-11' });
  assert.equal(reply.status, 206);
  assert.equal(reply.headers['content-range'], 'bytes 8-11/1024');
  assert.deepEqual(reply.body, Buffer.from([8, 9, 10, 11]));
});

void test('explicit downloads set Content-Disposition', async t => {
  const { base } = await local(t);
  assert.equal((await get(base, '/media/1')).headers['content-disposition'], undefined);
  assert.equal((await get(base, '/media/1?v=1&dl=1')).headers['content-disposition'], "attachment; filename*=UTF-8''a.png");
});

void test('local media routes serve only listed files', async t => {
  const { base } = await local(t);
  for (const path of ['/media/2', '/media/..%2Fsecret.png', '/media/1/../../secret.png']) {
    assert.equal((await get(base, path)).status, 404);
  }
});

void test('the stable slug derives from the project name', async t => {
  const f = await fixture(t);
  const gallery = new Gallery(f.dir);
  assert.match(gallery.slug, /^project-[0-9a-f]{6}$/u);
  assert.equal(gallery.slug, new Gallery(f.dir).slug);
});

async function hubFixture(test: TestContext): Promise<{ f: Fixture; slug: string; base: string }> {
  const f = await fixture(test);
  await run(f, 'add', f.png, '--review');
  return { f, slug: new Gallery(f.dir).slug, base: await startHub(test, f) };
}

void test('the hub serves a registered gallery and its index entry', async t => {
  const { f, slug, base } = await hubFixture(t);
  const prefix = `/g/${slug}/`;
  assert.match((await get(base, prefix)).body.toString(), /<title>/u);
  assert.equal(entries(object((await get(base, `${prefix}api/gallery`)).body)['items'])[0]?.['name'], 'a.png');
  assert.deepEqual((await get(base, `${prefix}media/1`)).body, await readFile(f.png));
  assert.ok((await get(base, '/')).body.includes(slug));
});

void test('a gallery is gone from the hub after unregistering it', async t => {
  const { f, slug, base } = await hubFixture(t);
  await run(f, 'stop');
  assert.equal((await get(base, `/g/${slug}/api/gallery`)).status, 404);
});

void test('the hub rejects a registry entry whose slug does not match the path', async t => {
  const { f, base } = await hubFixture(t);
  await writeFile(join(f.registry, 'galleries/other-000000.json'), JSON.stringify({ dir: f.dir }));
  assert.equal((await get(base, '/g/other-000000/api/gallery')).status, 404);
});

void test('fresh or reachable heartbeats resolve and a stale dead address does not', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png, '--review');
  const url = 'http://127.0.0.1:1';
  const path = join(f.registry, 'hub.json');
  const result = async (): Promise<number> => (await cli(f, ['url'])).code;
  await mkdir(f.registry, { recursive: true });
  await writeFile(path, JSON.stringify({ url, port: 1 }));
  assert.equal(await result(), 0);
  const stale = Date.now() / 1000 - hubFresh - 10;
  await utimes(path, stale, stale);
  assert.equal(await result(), 1);
  const fresh = new Date();
  await utimes(path, fresh, fresh);
  assert.equal(await result(), 0);
  const base = await startHub(t, f);
  await writeFile(path, JSON.stringify({ url: base, port: Number(new URL(base).port) }));
  await utimes(path, stale, stale);
  const reachable = await cli(f, ['url']);
  assert.equal(reachable.code, 0, reachable.stderr);
  assert.equal(reachable.stdout, `${base}/g/${new Gallery(f.dir).slug}/\n`);
});

void test('hub discovery registers existing galleries below roots', async t => {
  const f = await fixture(t);
  await run(f, 'add', f.png);
  const slug = new Gallery(f.dir).slug;
  await rm(join(f.registry, 'galleries', `${slug}.json`));
  const discoveryRoot = join(f.root, 'discover');
  await mkdir(discoveryRoot);
  await symlink(join(f.root, 'project'), join(discoveryRoot, '.linked-project'));
  const base = await startHub(t, f, [discoveryRoot, join(f.root, 'project')]);
  assert.equal((await get(base, `/g/${slug}/api/gallery`)).status, 200);
});
