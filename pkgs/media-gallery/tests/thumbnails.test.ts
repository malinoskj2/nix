import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Gallery, sha1 } from '../manifest.ts';
import { cli, entries, fixture, get, readObject, runTool, startHub } from './fixture.ts';

const ppm = Buffer.concat([Buffer.from('P6\n8 8\n255\n'), Buffer.alloc(8 * 8 * 3, 134)]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff]);

async function cacheName(path: string): Promise<string> {
  const media = await stat(path, { bigint: true });
  return `${sha1(`${path}\0${media.mtimeNs}\0${media.size}`)}.jpg`;
}

void test('real image and 0.125-second video produce JPEGs and use legacy cache keys', async t => {
  const f = await fixture(t);
  const image = join(f.root, 'project/sample.ppm');
  await writeFile(image, ppm);
  await runTool('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=16x16:r=8:d=0.125',
    '-c:v', 'mpeg4', '-threads', '1', f.mp4]);
  const result = await cli(f, ['add', image, f.mp4]);
  assert.equal(result.code, 0, result.stderr);
  const video = entries((await readObject(f.manifest))['items'])[1];
  assert.deepEqual([video?.['width'], video?.['height'], video?.['duration']], [16, 16, 0.12]);
  const base = await startHub(t, f);
  const gallery = new Gallery(f.dir);
  const prefix = `/g/${gallery.slug}/thumb/`;
  for (const [id, path] of [['1', image], ['2', f.mp4]] as const) {
    const reply = await get(base, prefix + id);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['content-type'], 'image/jpeg');
    assert.deepEqual(reply.body.subarray(0, 3), jpeg);
    assert.deepEqual(reply.body, await readFile(join(f.root, 'thumbs', await cacheName(path))));
    assert.deepEqual((await get(base, prefix + id)).body, reply.body);
  }
  const before = await cacheName(image);
  await runTool('touch', ['-m', '-d', '@1700000000.123456789', image]);
  const after = await cacheName(image);
  assert.notEqual(after, before);
  assert.equal((await get(base, `${prefix}1`)).status, 200);
  assert.ok((await readdir(join(f.root, 'thumbs'))).includes(after));
});

void test('thumbnail generation caps blocked work at three, coalesces duplicates and leaves the API responsive', async t => {
  const f = await fixture(t);
  const paths = [];
  for (let index = 1; index <= 5; index += 1) {
    const path = join(f.root, `project/sample-${index}.ppm`);
    await writeFile(path, ppm);
    paths.push(path);
  }
  const added = await cli(f, ['add', ...paths]);
  assert.equal(added.code, 0, added.stderr);
  const gate = join(f.root, 'gate');
  await mkdir(gate);
  const stub = join(gate, 'ffmpeg');
  const source = await readFile(join(import.meta.dirname, 'data/ffmpeg-gate.mjs'), 'utf8');
  await writeFile(stub, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  f.env['MEDIA_GALLERY_TEST_GATE'] = gate;
  f.env['MEDIA_GALLERY_TEST_FFMPEG'] = (await runTool('sh', ['-c', 'command -v ffmpeg'])).trim();
  f.env['PATH'] = `${gate}:${f.env['PATH'] ?? ''}`;
  const base = await startHub(t, f);
  const prefix = `/g/${new Gallery(f.dir).slug}/`;
  const pending = Promise.all(['1', '1', '2', '3', '4', '5', '5'].map(async id => get(base, `${prefix}thumb/${id}`)));
  const started = async (): Promise<string[]> => (await readdir(gate)).filter(path => path.endsWith('.started'));
  try {
    const deadline = performance.now() + 3_000;
    while ((await started()).length < 3 && performance.now() < deadline) await setTimeout(20);
    assert.equal((await started()).length, 3);
    assert.equal((await get(base, `${prefix}api/gallery`)).status, 200);
    assert.equal((await started()).length, 3);
  } finally {
    await writeFile(join(gate, 'release'), '');
    const replies = await pending;
    assert.deepEqual(replies.map(reply => reply.status), [200, 200, 200, 200, 200, 200, 200]);
  }
  assert.equal((await started()).length, 5);
});
