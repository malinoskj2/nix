import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isMedia, signatureBytes } from '../signature.ts';
import { runTool } from './fixture.ts';

void test('encoded images and videos are recognized', async t => {
  const root = await mkdtemp(join(tmpdir(), 'media-signature-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const stills = ['png', 'jpg', 'gif', 'bmp', 'tiff', 'ppm', 'apng'];
  const clips = ['mp4', 'mov', 'mkv', 'avi', 'mpg', 'ts', '3gp'];
  await Promise.all([...stills, ...clips].map(async format => {
    const path = join(root, `sample.${format}`);
    await runTool('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=176x144:r=25:d=0.4', '-threads', '1',
      ...stills.includes(format) ? ['-frames:v', '1'] : [], ...format === '3gp' ? ['-c:v', 'h263'] : format === 'mp4' ? ['-c:v', 'mpeg4'] : [], path]);
    assert.ok(isMedia((await readFile(path)).subarray(0, signatureBytes)), format);
  }));
});

void test('SVG needs an svg root, and text, keys, archives and scripts are not media', () => {
  for (const text of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '\u{feff}<?xml version="1.0"?>\n<!-- by hand -->\n<svg>', '<!DOCTYPE svg PUBLIC "x">']) {
    assert.ok(isMedia(Buffer.from(text)), text);
  }
  for (const text of ['', 'RIFF', 'BM', '-----BEGIN OPENSSH PRIVATE KEY-----', '{"accessToken":"dummy"}', 'KEY=value\n', '#!/bin/sh\n', '<!-- <svg> --><html>',
    '<!-- <svg>', '<html><svg>', '#EXTM3U\nfile:///x', 'ffconcat version 1.0', 'P1 key', '\x7fELF', 'PK\x03\x04', 'SQLite format 3\0']) {
    assert.ok(!isMedia(Buffer.from(text, 'latin1')), text);
  }
});
