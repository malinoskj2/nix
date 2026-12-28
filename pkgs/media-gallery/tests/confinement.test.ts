import assert from 'node:assert/strict';
import { link, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ApprovedFolder, ApprovedRoots } from '../approval.ts';
import { Gallery } from '../manifest.ts';
import { openMedia } from '../served-media.ts';
import { cli, entries, fixture, get, mediaBytes, object, runTool, startHub } from './fixture.ts';
import type { Fixture } from './fixture.ts';

const secret = 'DUMMY-SECRET';
const secretImage = mediaBytes('png', Buffer.from(`........${secret}`));

async function publish(dir: string, paths: readonly string[], registry: string): Promise<string> {
  const items = paths.map((path, index) => ({ id: String(index + 1), path, kind: 'image', status: 'new' }));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'gallery.json'), JSON.stringify({
    version: 1, title: 'Planted', created: 1, updated: 1, next_id: items.length + 1, batches: [], sections: [], items,
  }));
  const { slug } = new Gallery(dir);
  await mkdir(join(registry, 'galleries'), { recursive: true });
  await writeFile(join(registry, 'galleries', `${slug}.json`), JSON.stringify({ dir }));
  return slug;
}

async function confined(test: TestContext): Promise<Fixture & { projects: string; outside: string; outsideImage: string }> {
  const f = await fixture(test);
  const projects = join(f.root, 'project');
  const outside = join(f.root, 'private/id_dummy');
  const outsideImage = join(f.root, 'private/photo.png');
  await mkdir(dirname(outside));
  await writeFile(outside, secret);
  await writeFile(outsideImage, secretImage);
  return { ...f, projects, outside, outsideImage };
}

async function refuses(base: string, slug: string, id: string): Promise<void> {
  for (const route of ['media', 'thumb']) {
    for (const method of ['GET', 'HEAD']) {
      const reply = await get(base, `/g/${slug}/${route}/${id}`, {}, method);
      assert.equal(reply.status, 404, `${route} ${id}`);
      assert.ok(!reply.body.includes(secret));
    }
  }
}

void test('the hub refuses paths outside the project, symlink escapes and files that are not media', async t => {
  const f = await confined(t);
  const file = (name: string): string => join(f.projects, name);
  await symlink(f.outsideImage, file('link.png'));
  await symlink(dirname(f.outsideImage), file('folder'));
  await writeFile(file('notes.txt'), secret);
  await writeFile(file('key.png'), secret);
  await writeFile(file('key.svg'), `<!-- ${secret} -->`);
  await writeFile(file('image.txt'), secretImage);
  await mkdir(file('directory.png'));
  await runTool('mkfifo', [file('pipe.png')]);
  const slug = await publish(f.dir, [
    f.outside, f.outsideImage, file('link.png'), file('folder/photo.png'), `${f.projects}/../private/photo.png`,
    file('notes.txt'), file('key.png'), file('key.svg'), file('image.txt'), file('directory.png'), file('pipe.png'), '/dev/zero', f.png,
  ], f.registry);
  const base = await startHub(t, f);
  for (let id = 1; id <= 12; id += 1) await refuses(base, slug, String(id));
  assert.deepEqual((await get(base, `/g/${slug}/media/13`)).body, await readFile(f.png));

  const items = entries(object((await get(base, `/g/${slug}/api/gallery`)).body)['items']);
  assert.deepEqual(items.slice(0, 5).map(item => [item['size'], item['v'], item['missing']]), Array.from({ length: 5 }, () => [null, 0, true]));
});

void test('the hub serves no gallery whose folder or manifest is outside its roots', async t => {
  const f = await confined(t);
  const rogue = join(f.root, 'rogue/.tmp/gallery');
  const rogueSlug = await publish(rogue, [f.outsideImage], f.registry);
  await symlink(rogue, join(f.projects, 'alias'));
  await writeFile(join(f.registry, 'galleries', `${rogueSlug}.json`), JSON.stringify({ dir: join(f.projects, 'alias') }));
  const linked = join(f.projects, 'linked/.tmp/gallery');
  const linkedSlug = await publish(linked, [], f.registry);
  await rm(join(linked, 'gallery.json'));
  await symlink(join(rogue, 'gallery.json'), join(linked, 'gallery.json'));
  const slug = await publish(f.dir, [f.png], f.registry);
  await mkdir(join(f.projects, 'found/.tmp'), { recursive: true });
  await symlink(rogue, join(f.projects, 'found/.tmp/gallery'));

  const base = await startHub(t, f, [f.projects]);
  for (const refused of [rogueSlug, linkedSlug]) {
    for (const path of ['', 'api/gallery', 'media/1']) assert.equal((await get(base, `/g/${refused}/${path}`)).status, 404);
  }
  const index = (await get(base, '/')).body.toString();
  assert.ok(index.includes(slug));
  assert.ok(!index.includes(rogueSlug) && !index.includes(linkedSlug));

  const other = await cli(f, ['--dir', rogue, 'serve']);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /only serves galleries under/u);
  const mixed = await cli(f, ['add', f.outsideImage]);
  assert.match(mixed.stderr, /the hub can't show #2: /u);
});

void test('without roots the hub serves nothing', async t => {
  const f = await confined(t);
  const slug = await publish(f.dir, [f.png], f.registry);
  assert.equal((await get(await startHub(t, f, []), `/g/${slug}/media/1`)).status, 404);
});

void test('a symlink swapped after the check still yields the checked file', async t => {
  const f = await confined(t);
  const path = join(f.projects, 'swap.png');
  await symlink(f.png, path);
  const media = await openMedia(path, new ApprovedFolder(f.projects)) ?? assert.fail('refused');
  try {
    await symlink(f.outsideImage, `${path}.next`);
    await rename(`${path}.next`, path);
    assert.equal(media.path, f.png);
    assert.deepEqual(await media.handle.readFile(), await readFile(f.png));
  } finally {
    await media.handle.close();
  }
  assert.equal(await openMedia(path, new ApprovedFolder(f.projects)), undefined);
});

void test('requests racing a symlink swap never return the outside file', async t => {
  const f = await confined(t);
  const path = join(f.projects, 'race.png');
  await symlink(f.png, path);
  const slug = await publish(f.dir, [path], f.registry);
  const base = await startHub(t, f);
  const inside = await readFile(f.png);
  const race = { running: true, swaps: 0 };
  const swapping = (async () => {
    while (race.running) {
      await symlink(race.swaps % 2 === 0 ? f.outsideImage : f.png, `${path}.next`);
      await rename(`${path}.next`, path);
      race.swaps += 1;
    }
  })();
  const seen = { served: 0, refused: 0 };
  try {
    const deadline = performance.now() + 1500;
    while (performance.now() < deadline) {
      for (const reply of await Promise.all(Array.from({ length: 8 }, async () => get(base, `/g/${slug}/media/1`)))) {
        if (reply.status === 200) {
          assert.deepEqual(reply.body, inside);
          seen.served += 1;
        } else {
          assert.equal(reply.status, 404);
          seen.refused += 1;
        }
      }
    }
  } finally {
    race.running = false;
    await swapping;
  }
  assert.ok(seen.served > 0 && seen.refused > 0, JSON.stringify({ ...seen, swaps: race.swaps }));
});

void test('a normal image and video gallery opens, seeks and downloads', async t => {
  const f = await fixture(t);
  await runTool('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x48:r=8:d=2', '-c:v', 'mpeg4', '-threads', '1', f.mp4]);
  await runTool('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x48:d=1', '-frames:v', '1', f.png]);
  await link(f.png, join(f.root, 'project/copy.png'));
  assert.equal((await cli(f, ['add', f.png, f.mp4, join(f.root, 'project/copy.png')])).code, 0);
  const prefix = `/g/${new Gallery(f.dir).slug}/`;
  const base = await startHub(t, f);
  const video = await readFile(f.mp4);
  assert.deepEqual((await get(base, `${prefix}media/1`)).body, await readFile(f.png));
  const seek = await get(base, `${prefix}media/2`, { Range: `bytes=${video.length - 100}-` });
  assert.equal(seek.status, 206);
  assert.equal(seek.headers['content-type'], 'video/mp4');
  assert.deepEqual(seek.body, video.subarray(-100));
  for (const id of ['1', '2', '3']) assert.equal((await get(base, `${prefix}thumb/${id}`)).headers['content-type'], 'image/jpeg');
});

void test('files moved to the archive show only in the project they came from', () => {
  const roots = new ApprovedRoots(['/home/a/projects'], '/mnt/archive');
  const folder = roots.folderFor('/home/a/projects/p/.tmp/x/gallery') ?? assert.fail('refused');
  assert.equal(folder.root, '/home/a/projects/p');
  assert.ok(folder.contains('/mnt/archive/2026-12-23/home/a/projects/p/.tmp/a.png'));
  for (const path of ['/mnt/archive/2026-12-23/home/a/projects/other/a.png', '/mnt/archive/home/a/projects/p/a.png',
    '/mnt/archive/latest/home/a/projects/p/a.png', '/mnt/other/2026-12-23/home/a/projects/p/a.png', '/home/a/projects/p-2/a.png',
    '/home/a/projects/p', '(unreachable)/home/a/projects/p/a.png']) assert.ok(!folder.contains(path), path);
  assert.equal(roots.folderFor('/home/a/projects/p/shots')?.root, '/home/a/projects/p/shots');
  for (const dir of ['/home/a/projects', '/home/a', '/home/a/projects-2/p/.tmp/gallery']) assert.equal(roots.folderFor(dir), undefined);
});

void test('audit lists outside registry and manifest paths and changes nothing', async t => {
  const f = await confined(t);
  await symlink(f.outsideImage, join(f.projects, 'link.png'));
  await publish(f.dir, [f.png, f.outside, join(f.projects, 'link.png'), join(f.projects, '.env')], f.registry);
  const rogue = join(f.root, 'rogue/.tmp/gallery');
  await publish(rogue, [f.outside], f.registry);
  const gone = join(f.root, 'gone/.tmp/gallery');
  await writeFile(join(f.registry, 'galleries/gone.json'), JSON.stringify({ dir: gone }));
  await publish(join(f.projects, 'sub/.tmp/gallery'), ['/etc/\u001b[31mx.png'], f.registry);
  await rm(join(f.registry, 'galleries', `${new Gallery(join(f.projects, 'sub/.tmp/gallery')).slug}.json`));

  const state = async (): Promise<string> => runTool('find', [f.root, '-printf', '%p %T@ %s\\n']);
  const before = await state();
  const result = await cli(f, ['audit', '--discover', f.projects]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await state(), before);
  const lines = result.stdout.trimEnd().split('\n');
  assert.ok(!result.stdout.includes(secret));
  assert.ok(!result.stdout.includes('\u001b'));
  const count = (kind: string): number => lines.filter(line => line.startsWith(`${kind}\t`)).length;
  assert.deepEqual([count('gallery outside'), count('item outside'), count('item not media')], [2, 4, 1], result.stdout);
  assert.ok(lines.some(line => line.endsWith(`"${join(f.projects, 'link.png')}" -> "${f.outsideImage}"`)));
  assert.match(lines.at(-1) ?? '', /^checked 3 registry entries, 3 manifests and 6 items: 7 findings; 1 galleries have no readable manifest$/u);
});
