import { isolated } from './isolated-state.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { after, test } from 'node:test';

after(async () => rm(isolated, { recursive: true, force: true }));

void test('the lookup service answers only the two reads, and the hub reaches Orca through it', async t => {
  const path = join(isolated, 'lookup.sock');
  const orca = join(isolated, 'orca');
  const calls = join(isolated, 'calls');
  await writeFile(orca, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');
process.stdout.write('{"result":{"dispatch":{"id":"ctx_a1","status":"dispatched"}}}');
`, { mode: 0o700 });
  const service = createServer({ allowHalfOpen: true }, socket => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../cli.ts'), '_orca'], {
      env: { ...process.env, MEDIA_GALLERY_REVIEW_ORCA: orca }, stdio: ['pipe', 'pipe', 'inherit'],
    });
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  await new Promise<void>(done => { service.listen(path, () => done()); });
  t.after(() => { service.close(); });

  process.env['MEDIA_GALLERY_REVIEW_SOCKET'] = path;
  process.env['MEDIA_GALLERY_REVIEW_ORCA'] = join(isolated, 'not-reachable');
  const { dispatchState } = await import('../review-delivery.ts');
  const { hostOrca } = await import('../orca-lookup.ts');
  assert.equal(await dispatchState('ctx_a1'), 'active');
  assert.equal((await hostOrca({ command: 'request-show', id: '11223344-5566-7788-9900-aabbccddeeff' })).ok, true);
  const allowed = 'orchestration worker-show --dispatch ctx_a1 --json --full --environment local\n'
    + 'orchestration request-show --request 11223344-5566-7788-9900-aabbccddeeff --json --full --environment local\n';
  assert.equal(await readFile(calls, 'utf8'), allowed);

  for (const id of ['ctx_a1 --environment work', '--help', 'ctx_a1\n']) assert.equal((await hostOrca({ command: 'worker-show', id })).ok, false);
  const refused = createConnection({ path });
  refused.end(JSON.stringify({ command: 'send', id: 'ctx_a1' }));
  assert.match(await text(refused), /"ok":false/u);
  assert.equal(await readFile(calls, 'utf8'), allowed);

  service.close();
  await rm(path, { force: true });
  assert.equal(await dispatchState('ctx_a1'), 'unknown');
});
