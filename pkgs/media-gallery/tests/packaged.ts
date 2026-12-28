import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli, fixture, get, reservePort } from './fixture.ts';

void test('the installed wrapper admits and serves mailcap image and video types', async t => {
  const binary = process.env['MEDIA_GALLERY_TEST_BINARY'];
  if (binary === undefined) throw new Error('installed media-gallery binary is required');
  const f = await fixture(t);
  delete f.env['MEDIA_GALLERY_TEMPLATE'];
  delete f.env['MEDIA_GALLERY_FONTS'];
  f.env['MEDIA_GALLERY_MIME_TYPES'] = join(f.root, 'absent-mime.types');
  const types = [
    ['animation.apng', 'image/vnd.mozilla.apng', '\x89PNG\r\n\x1a\n'], ['photo.jxl', 'image/jxl', '\xff\x0a'],
    ['photo.jp2', 'image/jp2', '\0\0\0\x0cjP  \r\n\x87\n'], ['video.3gp', 'video/3gpp', '\0\0\0\x18ftyp3gp4'],
    ['photo.avci', 'image/avci', '\0\0\0\x18ftypavci'], ['video.m4v', 'video/mp4', '\0\0\0\x18ftypM4V '],
  ] as const;
  const paths = [];
  for (const [name, , signature] of types) {
    const path = join(f.root, name);
    await writeFile(path, signature + name, 'latin1');
    paths.push(path);
  }
  const port = await reservePort();
  const base = `http://127.0.0.1:${port}`;
  f.env[`AGENT_PREVIEW_URL_${port}`] = base;
  try {
    const added = await cli(f, ['add', ...paths], { binary });
    assert.equal(added.code, 0, added.stderr);
    const start = await cli(f, ['serve', '--local', '--port', String(port)], { binary });
    assert.equal(start.code, 0, start.stderr);
    for (const [index, [name, type, signature]] of types.entries()) {
      const media = await get(base, `/media/${index + 1}`);
      assert.equal(media.status, 200);
      assert.equal(media.headers['server'], 'media-gallery Python/3.13.17');
      assert.equal(media.headers['content-type'], type);
      assert.equal(media.body.toString('latin1'), signature + name);
    }
    assert.match((await get(base, '/')).body.toString(), /<title>/u);
    const font = await get(base, '/fonts/newsreader-latin-opsz-normal.woff2');
    assert.equal(font.status, 200);
    assert.equal(font.headers['content-type'], 'font/woff2');
    assert.equal(font.body.subarray(0, 4).toString(), 'wOF2');
  } finally {
    assert.equal((await cli(f, ['stop'], { binary })).code, 0);
  }
});
