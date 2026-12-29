import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Gallery, sha1 } from '../manifest.ts';
import { cli, entries, fixture, get, mediaBytes, object, rawResponses, readObject, reservePort, runTool, spawnCli, startHub } from './fixture.ts';
import type { Fixture } from './fixture.ts';

const data = join(import.meta.dirname, 'data');
const notServed = 'gallery not served; run: media-gallery serve\n';

async function run(f: Fixture, args: string[], stdout: string, options: { code?: number; stderr?: string; stdin?: string } = {}): Promise<void> {
  const result = await cli(f, args, options.stdin === undefined ? {} : { stdin: options.stdin });
  assert.deepEqual(result, { code: options.code ?? 0, stdout, stderr: options.stderr ?? '' });
}

void test('batch waits for a slow pipe and limits the size probe to files', async t => {
  const f = await fixture(t);
  const probe = join(f.root, 'ffprobe');
  await writeFile(probe, `#!${process.execPath}
    require('node:fs').writeFileSync('probe-args', process.argv.slice(2).join(' '));
    console.log('{"streams":[{"width":42}]}');
  `, { mode: 0o755 });
  f.env['PATH'] = `${f.root}:${process.env['PATH'] ?? ''}`;
  const child = spawn(process.execPath, [join(import.meta.dirname, '../cli.ts'), 'batch', '-'], {
    env: f.env, cwd: f.root, timeout: 5000,
  });
  const closed = once(child, 'close');
  child.stdin.write('{"items":[');
  await setTimeout(300);
  child.stdin.end('{"path":"project/a.png"}]}');
  assert.deepEqual(await closed, [0, null]);
  assert.match(await readFile(join(f.root, 'probe-args'), 'utf8'), / -protocol_whitelist file .* -show_entries stream=width,height/u);
  assert.match(await readFile(f.manifest, 'utf8'), /"width":\s*42/u);
});

void test('help and error usage follow terminal width with stable CLI diagnostics', async t => {
  const f = await fixture(t);
  for (const [columns, golden] of Object.entries(await readObject(join(data, 'help.json')))) {
    f.env['COLUMNS'] = columns;
    const expected = object(JSON.stringify(golden));
    await run(f, ['--help'], String(expected['root']));
    await run(f, ['add', '--help'], String(expected['add']));
    await run(f, ['add'], '', { code: 2, stderr: String(expected['error']) });
  }
  f.env['COLUMNS'] = '80';
  const rootUsage = 'usage: media-gallery [-h] [--dir DIR]\n                     {init,batch,inline,add,mark,edit,remove,section,list,serve,url,stop,hub,review-submit,review-result,review-access,_run,review-ticket,review-notify,link,feedback-result,feedback-notify,audit,_orca} ...\n';
  await run(f, ['not-a-command'], '', { code: 2,
    stderr: `${rootUsage}media-gallery: error: argument command: invalid choice: 'not-a-command' (choose from 'init', 'batch', 'inline', 'add', 'mark', 'edit', 'remove', 'section', 'list', 'serve', 'url', 'stop', 'hub', 'review-submit', 'review-result', 'review-access', '_run', 'review-ticket', 'review-notify', 'link', 'feedback-result', 'feedback-notify', 'audit', '_orca')\n` });
  await run(f, ['list', '--bad'], '', { code: 2, stderr: `${rootUsage}media-gallery: error: unrecognized arguments: --bad\n` });
  await run(f, ['list', '--', '--foo'], '', { code: 2, stderr: `${rootUsage}media-gallery: error: unrecognized arguments: -- --foo\n` });
  await run(f, ['mark', '--done'], '', { code: 2, stderr: `${rootUsage}media-gallery: error: mark needs item ids or --all\n` });
  await run(f, ['mark'], '', { code: 2,
    stderr: 'usage: media-gallery mark [-h] [--all] (--review | --new | --done) [ids ...]\nmedia-gallery mark: error: one of the arguments --review --new --done is required\n' });
  const addUsage = String(object(JSON.stringify((await readObject(join(data, 'help.json')))['80']))['error']).split('media-gallery add: error:', 1)[0];
  await run(f, ['add', '--done', '--review', f.png], '', { code: 2,
    stderr: `${addUsage}media-gallery add: error: argument --review: not allowed with argument --done\n` });
  await run(f, ['batch'], '', { code: 1, stdin: '{"items":}', stderr: 'media-gallery: batch spec is not valid JSON: Expecting value: line 1 column 10 (char 9)\n' });
  await run(f, ['batch'], '', { code: 1, stdin: '{"items":[1,]}', stderr: 'media-gallery: batch spec is not valid JSON: Illegal trailing comma before end of array: line 1 column 12 (char 11)\n' });
  const missing = join(f.root, 'missing.png');
  await run(f, ['add', missing], '', { code: 1, stderr: `media-gallery: not a file: ${missing}\n` });
  await run(f, ['init', '--title', 'Contract'], `gallery reset: ${f.manifest}\n`);
  await run(f, ['--', 'list'], `Contract (0 items) ${f.manifest}\n${notServed}`);
  f.env['AGENT_PREVIEW_PORTS'] = '0';
  await run(f, ['serve', '--local', '--port', '٠'], '', { code: 1, stderr: 'media-gallery: no free preview port\n' });
});

void test('a dangling alias resolves to the canonical gallery and registry entry', async t => {
  const f = await fixture(t);
  const alias = join(f.root, 'alias');
  await symlink('project/.tmp/gallery', alias);
  await run(f, ['--dir', alias, 'init', '--title', 'Aliased'], `gallery reset: ${f.manifest}\n`);
  const canonical = new Gallery(f.dir);
  assert.equal(new Gallery(alias).slug, canonical.slug);
  assert.match(canonical.slug, /^project-[a-f0-9]{6}$/u);
  assert.equal(await readFile(join(f.registry, 'galleries', `${canonical.slug}.json`), 'utf8'), `{"dir": "${f.dir}"}\n`);
  await run(f, ['--dir', alias, 'list'], `Aliased (0 items) ${f.manifest}\n${notServed}`);
});

void test('hub publication registers a read-only gallery without touching its files', async t => {
  const f = await fixture(t);
  const gallery = new Gallery(f.dir);
  await run(f, ['init', '--title', 'Read-only'], `gallery reset: ${f.manifest}\n`);
  await rm(gallery.lockFile);
  await rm(join(f.registry, 'galleries', `${gallery.slug}.json`));
  const hubUrl = 'http://127.0.0.1:1';
  await writeFile(join(f.registry, 'hub.json'), `{"url": "${hubUrl}", "port": 1}\n`);
  const before = await readFile(f.manifest);
  await chmod(f.dir, 0o555);
  try {
    await run(f, ['serve'], `${hubUrl}/g/${gallery.slug}/\n`);
    assert.deepEqual(await readFile(f.manifest), before);
    assert.deepEqual(await readdir(f.dir), ['gallery.json']);
    assert.equal(await readFile(join(f.registry, 'galleries', `${gallery.slug}.json`), 'utf8'), `{"dir": "${f.dir}"}\n`);
  } finally {
    await chmod(f.dir, 0o755);
  }
});

void test('stop creates no files or directories in an empty or absent gallery', async t => {
  const f = await fixture(t);
  const output = `unpublished ${new Gallery(f.dir).slug}\n`;
  await run(f, ['stop'], output);
  await assert.rejects(readdir(f.dir), { code: 'ENOENT' });
  await mkdir(f.dir, { recursive: true });
  await run(f, ['stop'], output);
  assert.deepEqual(await readdir(f.dir), []);
});

void test('CLI editing preserves ordered section names, history and registry and heartbeats', async t => {
  const f = await fixture(t);
  await run(f, ['init', '--title', 'Contract'], `gallery reset: ${f.manifest}\n`);
  await run(f, ['add', f.png, '--review'], `#1 a.png [Media] (review)\n${notServed}`);
  const stdin = '{"title":"Next","sections":{"10":"ten","2":"two"},"items":[{"path":"project/a.png","section":"10","ask":"Which?"},{"path":"project/b.mp4"}]}';
  await run(f, ['batch', '-'], `batch 2: Next\nearlier review and new items marked done: #1\nnew    #1 a.png [10]\nnew    #2 b.mp4 [Media]\n${notServed}`, { stdin });
  const before = await readFile(f.manifest);
  await run(f, ['batch'], '', { code: 1, stdin: '{"items":[{"path":"project/a.png"},{"path":"./project/a.png"}]}',
    stderr: 'media-gallery: item 2: ./project/a.png is listed twice\n' });
  assert.deepEqual(await readFile(f.manifest), before);
  const manifest = object(before);
  assert.deepEqual(entries(manifest['sections']).map(section => section['name']), ['Media', '10', '2']);
  assert.deepEqual(entries(manifest['items']).map(item => [item['id'], item['batch'], item['history'], item['ask']]), [
    ['1', 2, [1], 'Which?'], ['2', 2, [], ''],
  ]);
  await run(f, ['edit', '#1', '--caption', 'v2'], '#1 a.png [10] v2\n');
  await run(f, ['section', '10', '--note', 'New'], '');
  await run(f, ['mark', '--all', '--review'], '#1 a.png [10] v2 -> review\n#2 b.mp4 [Media] -> review\n');
  const hub = await startHub(t, f);
  const file = await readFile(join(f.registry, 'hub.json'), 'utf8');
  const info = object(file);
  assert.equal(file, `{"url": "${String(info['url'])}", "port": ${new URL(hub).port}, "roots": ["${f.root}"]}\n`);
  const url = `${String(info['url'])}/g/${new Gallery(f.dir).slug}/`;
  await run(f, ['url'], `${url}\n`);
  await run(f, ['serve'], `${url}\n`);
  await run(f, ['remove', '#2'], '');
  const after = await readObject(f.manifest);
  assert.deepEqual(entries(after['sections']), [{ name: '10', note: 'New' }]);
  await run(f, ['list'], `Contract (1 items) ${f.manifest}\nreview b2   #1 a.png [10] v2\ngallery: ${url}\n`);
});

async function installLegacy(f: Fixture, fixtureName: string, media: string): Promise<void> {
  await mkdir(dirname(f.manifest), { recursive: true });
  const fixture = await readFile(join(data, fixtureName), 'utf8');
  await writeFile(f.manifest, fixture.replace('"<media>"', JSON.stringify(media)));
}

void test('legacy timestamp and metadata bytes, ETag, media HEAD and download remain compatible', async t => {
  const f = await fixture(t);
  const media = join(f.root, "project/Café 🎬'!.mp4");
  const content = mediaBytes('mp4', Buffer.alloc(16));
  await writeFile(media, content);
  await runTool('touch', ['-m', '-d', '@1700000000.123456789', media]);
  await installLegacy(f, 'legacy-v1.json', media);
  const base = await startHub(t, f, [f.root]);
  const route = `/g/${new Gallery(f.dir).slug}`;
  const prefix = `${route}/`;
  const expected = '{"title": "Caf\\u00e9 \\ud83c\\udfac", "batches": [{"id": 1, "title": "Original", "created": 1.0}], "created": 1.0, "updated": 2.0, "sections": [{"name": "10", "note": "ten"}, {"name": "2", "note": "two"}], "items": [{"id": "1", "kind": "video", "section": "10", "status": "review", "caption": "Caf\\u00e9", "note": "Compare", "ask": "Which?", "added": 1.0, "batch": 1, "history": [], "duration": 1.0, "name": "Caf\\u00e9 \\ud83c\\udfac\'!.mp4", "size": 16, "v": 1700000000123456789, "missing": false}]}';
  assert.equal((await get(base, route)).headers.location, prefix);
  assert.match((await get(base, '/')).body.toString(), /Café 🎬/u);
  assert.match((await get(base, prefix)).body.toString(), /<title>/u);
  const api = await get(base, `${prefix}api/gallery`);
  assert.equal(api.body.toString(), expected);
  const etag = `"${sha1(expected)}"`;
  assert.equal(api.headers.etag, etag);
  assert.equal(api.headers['cache-control'], 'no-cache');
  const fresh = await get(base, `${prefix}api/gallery`, { 'If-None-Match': etag });
  assert.equal(fresh.status, 304);
  assert.equal(fresh.body.length, 0);
  const item = `${prefix}media/1`;
  const complete = await get(base, item);
  assert.deepEqual(complete.body, content);
  assert.equal(complete.headers['cache-control'], 'private, max-age=86400');
  const head = await get(base, item, { Range: 'bytes=1-2' }, 'HEAD');
  assert.equal(head.status, 206);
  assert.equal(head.headers['content-range'], 'bytes 1-2/16');
  assert.equal(head.body.length, 0);
  const impossible = await get(base, item, { Range: 'bytes=16-' });
  assert.equal(impossible.status, 416);
  assert.equal(impossible.headers['content-range'], 'bytes */16');
  assert.equal((await get(base, `${item}?dl=`)).headers['content-disposition'], undefined);
  assert.equal((await get(base, `${item}?dl=1`)).headers['content-disposition'],
    "attachment; filename*=UTF-8''Caf%C3%A9%20%F0%9F%8E%AC%27%21.mp4");
  await writeFile(media, 'changed');
  assert.notEqual((await get(base, `${prefix}api/gallery`)).headers.etag, etag);
  await rm(media);
  assert.match((await get(base, `${prefix}api/gallery`)).body.toString(), /"size": null, "v": 0, "missing": true/u);
  assert.equal((await get(base, item)).status, 404);
});

void test('editing a pre-batches fixture upgrades only legacy fields and keeps unknown data', async t => {
  const f = await fixture(t);
  await installLegacy(f, 'legacy-pre-batches.json', f.png);
  const legacy = await readFile(f.manifest, 'utf8');
  await writeFile(f.manifest, legacy.replace('"published": true,', '"published": true, "unknown": {"10": 1.0, "2": 2},'));
  await run(f, ['edit', '#1', '--note', 'new'], '#1 a.png [Media]\n');
  const serialized = await readFile(f.manifest, 'utf8');
  const saved = object(serialized);
  assert.equal(Object.hasOwn(saved, 'published'), false);
  assert.equal(Object.hasOwn(saved, 'batch'), false);
  assert.deepEqual(entries(saved['batches']), [{ id: 1, title: '', created: 1 }]);
  const item = entries(saved['items'])[0];
  assert.equal(item?.['batch'], 1);
  assert.deepEqual(item['history'], []);
  assert.match(serialized, /"unknown": \{\n {4}"10": 1\.0,\n {4}"2": 2/u);
});

void test('raw HTTP keeps the legacy connection envelope over a reused socket', async t => {
  const f = await fixture(t);
  const base = await startHub(t, f);
  const [first, second] = await rawResponses(base, [
    'GET /favicon.ico HTTP/1.0\r\nConnection: keep-alive\r\n\r\n',
    'GET /favicon.ico HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
  ]);
  const [defaultClose] = await rawResponses(base, ['GET /favicon.ico HTTP/1.0\r\n\r\n']);
  for (const reply of [first, second, defaultClose]) {
    assert.match(reply ?? '', /^HTTP\/1\.1 200 OK\r\nServer: media-gallery Python\/3\.13\.17\r\nDate: .* GMT\r\nContent-Type: image\/x-icon\r\nContent-Length: 0\r\n\r\n$/u);
  }
  for (const method of ['POST', 'GALLERY-UNKNOWN']) {
    const [reply] = await rawResponses(base, [`${method} / HTTP/1.1\r\nHost: localhost\r\n\r\n`]);
    assert.ok(reply?.startsWith(`HTTP/1.1 501 Unsupported method ('${method}')\r\n`));
    assert.match(reply ?? '', /\r\nConnection: close\r\n/u);
  }
});

void test('unknown and CONNECT requests receive ordered 501 responses across writes', async t => {
  const f = await fixture(t);
  await run(f, ['init'], `gallery reset: ${f.manifest}\n`);
  const base = await startHub(t, f);
  const page = `GET /g/${new Gallery(f.dir).slug}/ HTTP/1.1\r\nHost: localhost\r\n\r\n`;
  const unknown = 'GALLERY-UNKNOWN / HTTP/1.1\r\nHost: localhost\r\n\r\n';
  const connect = 'CONNECT localhost:80 HTTP/1.1\r\nHost: localhost:80\r\n\r\n';
  for (const [method, request] of [['GALLERY-UNKNOWN', unknown], ['CONNECT', connect]] as const) {
    for (const chunks of [[page + request], [page + request.slice(0, 1), request.slice(1, 6), request.slice(6, -2), request.slice(-2)]]) {
      const [first, error] = await rawResponses(base, [{ chunks, replies: 2 }]);
      assert.match(first ?? '', /^HTTP\/1\.1 200 OK\r\n/u);
      assert.match(first ?? '', /<title>/u);
      assert.ok(error?.startsWith(`HTTP/1.1 501 Unsupported method ('${method}')\r\n`));
      assert.match(error ?? '', /\r\nConnection: close\r\n/u);
      assert.ok(error?.includes(`<p>Message: Unsupported method ('${method}').</p>`));
    }
  }
});

async function running(base: string): Promise<boolean> {
  return get(base, '/favicon.ico').then(() => true, () => false);
}

void test('concurrent detached publication and stop leave only the recorded listener', async t => {
  const f = await fixture(t);
  const ports = [await reservePort(), await reservePort()] as const;
  for (const port of ports) f.env[`AGENT_PREVIEW_URL_${port}`] = `http://127.0.0.1:${port}`;
  const [left, right] = await Promise.all([
    cli(f, ['serve', '--local', '--port', String(ports[0])]),
    cli(f, ['serve', '--local', '--port', String(ports[1])]),
  ]);
  try {
    assert.equal(left.code, 0, left.stderr);
    assert.deepEqual(left, right);
    const published = left.stdout.trim();
    assert.ok(await running(published));
    const file = join(f.dir, 'server.json');
    const record = await readFile(file, 'utf8');
    const { pid, port, url } = object(record);
    assert.equal(typeof pid, 'number');
    assert.equal(Number.isInteger(pid), true);
    assert.equal(port, Number(new URL(published).port));
    assert.equal(url, published);
    assert.equal(record, `{"pid": ${String(pid)}, "port": ${String(port)}, "url": "${published}"}\n`);
    await run(f, ['url'], `${published}\n`);
    await run(f, ['serve', '--local'], `${published}\n`);
    assert.equal(await readFile(file, 'utf8'), record);
    assert.deepEqual((await readdir(f.dir)).sort(), ['.lock', 'gallery.json', 'server.json', 'server.log']);

    const [stopped, restarted] = await Promise.all([
      cli(f, ['stop']), cli(f, ['serve', '--local', '--port', String(ports[0])]),
    ]);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.equal(restarted.code, 0, restarted.stderr);
    const present = (await readdir(f.dir)).includes('server.json');
    const active = present ? (await readObject(file))['url'] : null;
    for (const port of ports) {
      const url = `http://127.0.0.1:${port}`;
      assert.equal(await running(url), active === url);
    }
    const slug = new Gallery(f.dir).slug;
    const warning = typeof active === 'string' ? `stopped ${active}\n` : '';
    await run(f, ['stop'], `${warning}unpublished ${slug}\n`);
    await run(f, ['stop'], `unpublished ${slug}\n`);
    assert.ok(!(await readdir(f.dir)).includes('server.json'));
    for (const port of ports) assert.equal(await running(`http://127.0.0.1:${port}`), false);
  } finally {
    await cli(f, ['stop']);
  }
});

void test('lookup reuses a reachable stale record and stop leaves its unrelated listener running', async t => {
  const f = await fixture(t);
  await run(f, ['init'], `gallery reset: ${f.manifest}\n`);
  const file = join(f.dir, 'server.json');
  const occupied = createServer(socket => { socket.end(); });
  await new Promise<void>(done => { occupied.listen(0, '0.0.0.0', () => done()); });
  try {
    const address = occupied.address();
    if (address === null || typeof address === 'string') assert.fail('missing busy port');
    const url = `http://127.0.0.1:${address.port}`;
    const record = `{"pid": ${process.pid}, "port": ${address.port}, "url": "${url}"}\n`;
    await writeFile(file, record);
    await run(f, ['url'], `${url}\n`);
    await run(f, ['serve', '--local'], `${url}\n`);
    assert.equal(await readFile(file, 'utf8'), record);
    await run(f, ['stop'], `unpublished ${new Gallery(f.dir).slug}\n`);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.equal(occupied.listening, true);
    await run(f, ['url'], '', { code: 1, stderr: 'media-gallery: not served; run: media-gallery serve\n' });
    await run(f, ['serve', '--local', '--port', String(address.port)], '', { code: 1,
      stderr: `media-gallery: server exited; see ${join(f.dir, 'server.log')}\n` });
    assert.equal(occupied.listening, true);
  } finally {
    occupied.close();
  }
});

void test('an independent _run server record is recognized by url and stop', async t => {
  const f = await fixture(t);
  await run(f, ['init'], `gallery reset: ${f.manifest}\n`);
  const port = await reservePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawnCli(f, ['--dir', f.dir, '_run', '--port', String(port)]);
  const exited = once(child, 'exit');
  try {
    for (let attempt = 0; attempt < 40 && !(await running(base)); attempt += 1) await setTimeout(25);
    assert.ok(await running(base));
    await writeFile(join(f.dir, 'server.json'), `{"pid": ${child.pid}, "port": ${port}, "url": "${base}"}\n`);
    await run(f, ['serve', '--local'], `${base}\n`);
    assert.equal(await readFile(join(f.dir, 'server.json'), 'utf8'), `{"pid": ${child.pid}, "port": ${port}, "url": "${base}"}\n`);
    await run(f, ['url'], `${base}\n`);
    await run(f, ['stop'], `stopped ${base}\nunpublished ${new Gallery(f.dir).slug}\n`);
    assert.deepEqual(await exited, [0, null]);
  } finally {
    child.kill();
    await exited;
  }
});

void test('local start and stop wait for the existing manifest flock', async t => {
  const f = await fixture(t);
  await run(f, ['init'], `gallery reset: ${f.manifest}\n`);
  const gallery = new Gallery(f.dir);
  const port = await reservePort();
  const base = `http://127.0.0.1:${port}`;
  f.env[`AGENT_PREVIEW_URL_${port}`] = base;
  try {
    for (const step of [
      { args: ['serve', '--local', '--port', String(port)], before: false, after: `${base}\n` },
      { args: ['stop'], before: true, after: `stopped ${base}\nunpublished ${gallery.slug}\n` },
    ]) {
      const holder = spawn('flock', [gallery.lockFile, process.execPath, '-e',
        'process.stdout.write("locked"); process.stdin.resume()']);
      const exited = once(holder, 'exit');
      try {
        await once(holder.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
        const pending = run(f, step.args, step.after);
        assert.equal(await Promise.race([pending.then(() => 'finished'), setTimeout(250, 'waiting')]), 'waiting');
        assert.equal((await readdir(f.dir)).includes('server.json'), step.before);
        holder.stdin.end();
        await pending;
      } finally {
        holder.stdin.end();
        await exited;
      }
    }
    assert.deepEqual((await readdir(f.dir)).sort(), ['.lock', 'gallery.json', 'server.log']);
  } finally {
    await cli(f, ['stop']);
  }
});

void test('independent Node writers wait on the real manifest flock', async t => {
  const f = await fixture(t);
  await mkdir(f.dir, { recursive: true });
  const holder = spawn('flock', [join(f.dir, '.lock'), process.execPath, '-e',
    'process.stdout.write("locked"); process.stdin.resume()']);
  const exited = once(holder, 'exit');
  try {
    await once(holder.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
    const writers = Promise.all([cli(f, ['add', f.png]), cli(f, ['add', f.mp4])]);
    assert.equal(await Promise.race([writers.then(() => 'wrote'), setTimeout(250, 'waiting')]), 'waiting');
    await assert.rejects(readFile(f.manifest), { code: 'ENOENT' });
    holder.stdin.end();
    for (const result of await writers) assert.equal(result.code, 0, result.stderr);
  } finally {
    holder.stdin.end();
    await exited;
  }
  const saved = await readObject(f.manifest);
  const items = entries(saved['items']);
  assert.deepEqual(items.map(i => i['id']), ['1', '2']);
  assert.deepEqual(new Set(items.map(i => i['path'])), new Set([f.png, f.mp4]));
});
