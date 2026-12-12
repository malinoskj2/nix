import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { describeShape, parseShapes } from '../annotations.ts';
import { parseGeneration } from '../generation.ts';
import { cli, entries, fixture, get, launchHub, object } from './fixture.ts';

void test('generation metadata keeps exact seeds and refuses private fields and local paths', () => {
  assert.deepEqual(parseGeneration({ model: 'flux-dev', seed: 18_446_744_073_709_551_617n, width: 1024, height: 768,
    duration: 12.5, parameters: { steps: 30, cfg: 3.5, sampler: 'euler', tiled: false } }, 'item'), {
    model: 'flux-dev', seed: '18446744073709551617', width: 1024, height: 768, duration: 12.5,
    parameters: { steps: 30, cfg: 3.5, sampler: 'euler', tiled: false } });
  assert.equal(parseGeneration({ seed: '-0042' }, 'item')?.seed, '-0042');
  assert.equal(parseGeneration(undefined, 'item'), undefined);
  for (const [value, message] of [
    [{ seed: 1.5 }, /seed/u],
    [{ seed: 2 ** 60 }, /seed/u],
    [{ model: '/home/jesse/models/flux.safetensors' }, /local path/u],
    [{ model: '~/models/x' }, /local path/u],
    [{ parameters: { lora: 'C:\\models\\x' } }, /local path/u],
    [{ parameters: { api_key: 'x' } }, /private|not allowed/u],
    [{ parameters: { sessionId: 'x' } }, /private|not allowed/u],
    [{ checkpoint: 'x' }, /unknown|not allowed|checkpoint/u],
    [{ width: 0 }, /width/u],
    [{ duration: -1 }, /duration/u],
  ] as const) assert.throws(() => parseGeneration(value, 'item'), message);
});

void test('annotation shapes are bounded fractions with readable descriptions', () => {
  const shapes = parseShapes([{ type: 'circle', x: 0.23456, y: 0.4, rx: 0.1, ry: 0.05 },
    { type: 'arrow', x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5 }, { type: 'note', x: 0.9, y: 0.9, text: 'too dark' }]);
  assert.equal(shapes[0]?.type === 'circle' ? shapes[0].x : 0, 0.2346);
  assert.match(describeShape(shapes[0] ?? assert.fail()), /circle around \(23% across, 40% down\)/u);
  assert.match(describeShape(shapes[2] ?? assert.fail()), /note at .*: too dark/u);
  assert.throws(() => parseShapes([{ type: 'circle', x: 1.5, y: 0, rx: 0.1, ry: 0.1 }]));
  assert.throws(() => parseShapes([{ type: 'arrow', x1: 0, y1: 0, x2: 1, y2: 1, color: 'red' }]));
  assert.throws(() => parseShapes(Array.from({ length: 41 }, () => ({ type: 'note', x: 0, y: 0, text: 'x' }))));
  assert.throws(() => parseShapes([{ type: 'note', x: 0, y: 0, text: 'x'.repeat(501) }]));
});

void test('add, batch and edit publish generation details without changing legacy items', async t => {
  const f = await fixture(t);
  const added = await cli(f, ['add', f.png, '--model', 'flux-dev', '--seed', '18446744073709551617', '--prompt', 'a red fox',
    '--generation', '{"width":1024,"height":768,"duration":12.5,"parameters":{"steps":30}}']);
  assert.equal(added.code, 0, added.stderr);
  const raw = await readFile(f.manifest, 'utf8');
  assert.match(raw, /"seed": "18446744073709551617"/u);
  const refused = await cli(f, ['add', f.mp4, '--model', '/home/jesse/flux.safetensors']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /local path/u);
  const legacy = await cli(f, ['add', f.mp4]);
  assert.equal(legacy.code, 0, legacy.stderr);
  const edited = await cli(f, ['edit', '1', '--seed', '7', '--generation', '{"parameters":{"cfg":3.5}}']);
  assert.equal(edited.code, 0, edited.stderr);
  const merged = entries(object(await readFile(f.manifest))['items'])[0]?.['generation'];
  assert.deepEqual(merged, { model: 'flux-dev', prompt: 'a red fox', seed: '7', width: 1024, height: 768, duration: 12.5,
    parameters: { steps: 30, cfg: 3.5 } });
  const batch = await cli(f, ['batch'], { stdin: JSON.stringify({ items: [{ path: f.png, generation: { model: 'sdxl', seed: 99 } }] }) });
  assert.equal(batch.code, 0, batch.stderr);
  const badBatch = await cli(f, ['batch'], { stdin: JSON.stringify({ items: [{ path: f.png, generation: { token: 'x' } }] }) });
  assert.equal(badBatch.code, 1);

  const hub = await launchHub(t, f);
  const served = await cli(f, ['serve']);
  assert.equal(served.code, 0, served.stderr);
  const page = new URL(served.stdout.trim()).pathname;
  const view = object((await get(hub.base, `${page}api/gallery`)).body);
  const items = entries(view['items']);
  const png = items.find(item => item['name'] === 'a.png');
  const mp4 = items.find(item => item['name'] === 'b.mp4');
  assert.deepEqual(png?.['generation'], { model: 'sdxl', seed: '99' });
  assert.equal(mp4 !== undefined && 'generation' in mp4, false);
  assert.equal('feedback' in view, false);
});

void test('review pages carry the same mark-up styles as the gallery', async () => {
  const source = await readFile(new URL('../annotate.js', import.meta.url), 'utf8');
  const styles = /export const markStyles = `([^`]+)`/u.exec(source)?.[1] ?? assert.fail('No markStyles');
  assert.ok((await readFile(new URL('../shared-review.css', import.meta.url), 'utf8')).includes(styles.trim()));
});
