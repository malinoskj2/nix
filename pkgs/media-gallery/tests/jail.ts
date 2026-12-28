import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Gallery } from '../manifest.ts';
import { cli, fixture, get, mediaBytes, reservePort, runTool } from './fixture.ts';
import type { Fixture } from './fixture.ts';

const binary = process.env['MEDIA_GALLERY_TEST_BINARY'] ?? assert.fail('installed media-gallery binary is required');

async function homeFixture(t: TestContext): Promise<Fixture & { home: string; archive: string; project: string }> {
  const f = await fixture(t);
  const home = join(f.root, 'home');
  const project = join(home, 'projects/p');
  const dir = join(project, '.tmp/gallery');
  await mkdir(project, { recursive: true });
  const env = { ...f.env, HOME: home, XDG_RUNTIME_DIR: join(f.root, 'run'), MEDIA_GALLERY_DIR: dir,
    MEDIA_GALLERY_REGISTRY: join(home, '.local/state/media-gallery') };
  return { ...f, home, project, dir, env, archive: join(f.root, 'archive') };
}

async function startJail(t: TestContext, f: Fixture, args: string[]): Promise<{ base: string; pid: number; logs: () => string }> {
  const port = await reservePort();
  const child = spawn(join(dirname(binary), 'media-gallery-hub'), [String(port), ...args], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(done => {
      child.once('exit', () => { done(); });
      child.kill();
    });
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 200 && !logs.includes('media-gallery hub on '); attempt += 1) {
    assert.equal(child.exitCode, null, logs);
    await delay(50);
  }
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    const command = (await readFile(join('/proc', name, 'cmdline'), 'utf8').catch(() => '')).split('\0');
    if (command[0]?.endsWith('/node') === true && command.includes('hub') && command.includes(String(port))) return { base, pid: Number(name), logs: () => logs };
  }
  return assert.fail(`no hub process: ${logs}`);
}

void test('the jailed hub serves galleries but sees only its roots and its own state', async t => {
  const f = await homeFixture(t);
  const secret = 'DUMMY-SECRET';
  await mkdir(join(f.home, '.ssh'));
  await writeFile(join(f.home, '.ssh/id_dummy'), secret);
  await writeFile(join(f.home, 'photo.png'), mediaBytes('png', Buffer.from(`........${secret}`)));
  const still = join(f.project, 'still.png');
  const clip = join(f.project, 'clip.mp4');
  await runTool('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x48:d=1', '-frames:v', '1', still]);
  await runTool('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x48:r=8:d=2', '-c:v', 'mpeg4', '-threads', '1', clip]);
  const archived = join(f.archive, '2026-12-23', f.project, 'old');
  await mkdir(archived, { recursive: true });
  await writeFile(join(archived, 'old.png'), await readFile(still));
  await symlink(archived, join(f.project, 'old'));
  assert.equal((await cli(f, ['add', still, clip])).code, 0);
  const manifest = join(f.dir, 'gallery.json');
  await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('"items": [', `"items": [
    {"id": "old", "path": "${join(f.project, 'old/old.png')}", "kind": "image", "status": "done"},
    {"id": "bad", "path": "${join(f.home, 'photo.png')}", "kind": "image", "status": "done"},`));
  await mkdir(join(f.root, 'run/media-gallery-orca'), { recursive: true });
  const hub = await startJail(t, f, [f.archive, join(f.home, 'projects'), join(f.home, 'absent')]);
  assert.match(hub.logs(), /no .*\/absent/u);

  const prefix = `/g/${new Gallery(f.dir).slug}/`;
  const video = await readFile(clip);
  assert.deepEqual((await get(hub.base, `${prefix}media/1`)).body, await readFile(still));
  assert.deepEqual((await get(hub.base, `${prefix}media/old`)).body, await readFile(still));
  const seek = await get(hub.base, `${prefix}media/2`, { Range: 'bytes=100-199' });
  assert.deepEqual([seek.status, seek.body], [206, video.subarray(100, 200)]);
  for (const id of ['1', '2', 'old']) {
    const thumb = await get(hub.base, `${prefix}thumb/${id}`);
    assert.equal(thumb.headers['content-type'], 'image/jpeg', hub.logs());
  }
  assert.equal((await get(hub.base, `${prefix}media/bad`)).status, 404);
  assert.deepEqual((await readdir(f.dir)).sort(), ['.lock', 'gallery.json']);
  assert.equal((await readdir(join(f.home, '.cache/media-gallery'))).length, 3);

  const view = join('/proc', String(hub.pid), 'root');
  assert.deepEqual((await readdir(join(view, f.home))).sort(), ['.cache', '.local', 'projects']);
  assert.deepEqual((await readdir(join(view, f.home, '.local/state'))).sort(), ['media-gallery', 'media-gallery-reviews']);
  assert.deepEqual((await readdir(view)).filter(name => !['dev', 'proc', 'nix', 'etc'].includes(name)), [f.root.split('/')[1]]);
  for (const path of [f.project, f.archive, join(f.root, 'run/media-gallery-orca'), f.home, '/', '/nix/store']) {
    await assert.rejects(writeFile(join(view, path, 'planted'), ''), { code: 'EROFS' }, path);
  }
  const environment = (await readFile(join('/proc', String(hub.pid), 'environ'), 'utf8')).split('\0').map(entry => entry.split('=')[0]);
  assert.ok(!environment.includes('XDG_RUNTIME_DIR') && environment.includes('MEDIA_GALLERY_REVIEW_SOCKET'), environment.join(' '));
});

void test('the jailed hub starts without the archive', async t => {
  const f = await homeFixture(t);
  const still = join(f.project, 'still.png');
  await writeFile(still, await readFile(f.png));
  assert.equal((await cli(f, ['add', still])).code, 0);
  const hub = await startJail(t, f, [join(f.root, 'unmounted'), join(f.home, 'projects')]);
  assert.equal((await get(hub.base, `/g/${new Gallery(f.dir).slug}/media/1`)).status, 200);
});
