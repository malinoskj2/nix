import assert from 'node:assert/strict';
import { readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { cli, entries, fixture, get, object, startHub } from './fixture.ts';
import type { Fixture } from './fixture.ts';

async function worker(f: Fixture, repository: string, previous?: string) {
  const spec = {
    repo: repository, change: 'replace-art', title: `${repository} proposal`, text: 'Compare the candidates.',
    previous, options: [
      { id: 'a', label: 'Candidate A', assets: [f.png] },
      { id: 'b', label: 'Candidate B', text: 'Alternate motion', assets: [f.mp4] },
    ],
  };
  const submission = await cli(f, ['review-submit'], { stdin: JSON.stringify(spec) });
  assert.equal(submission.code, 0, submission.stderr);
  const receipt = /^Receipt: (.+)$/mu.exec(submission.stdout)?.[1];
  if (receipt === undefined) assert.fail('No receipt');
  const round = receipt.split('/').at(-1);
  if (round === undefined) assert.fail('No round ID');
  return { round, receipt, api: `/api/reviews/${repository}/replace-art`, url: `/reviews/${repository}/replace-art/#round-${round}` };
}

async function post(base: string, endpoint: string, payload: object, key?: string): Promise<Response> {
  return fetch(`${base}${endpoint}`, {
    method: 'POST', body: JSON.stringify(payload),
    headers: { 'Content-Type': 'application/json', ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }) },
  });
}

async function access(f: Fixture): Promise<string> {
  const result = await cli(f, ['review-access']);
  assert.equal(result.code, 0, result.stderr);
  const key = new URLSearchParams(new URL(result.stdout.trim()).hash.slice(1)).get('key');
  if (key === null) assert.fail('No reviewer key');
  return key;
}

void test('two repositories keep distinct round decisions, worker notices, history and media', async t => {
  const f = await fixture(t);
  const base = await startHub(t, f);
  const key = await access(f);
  const fakeOrca = join(f.root, 'orca');
  const delivery = join(f.root, 'delivery.jsonl');
  await writeFile(fakeOrca, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[1] === 'check') {
  process.stdout.write(JSON.stringify({ result: { dispatchId: process.env.GALLERY_DISPATCH } }));
} else if (args[1] === 'send') {
  fs.appendFileSync(process.env.GALLERY_DELIVERY, JSON.stringify({ args, body: fs.readFileSync(0, 'utf8') }) + '\\n');
} else process.exitCode = 2;
`, { mode: 0o700 });

  function submitter(name: string): Fixture {
    return { ...f, env: { ...f.env, ORCA_CLI_COMMAND: fakeOrca, ORCA_AGENT_SESSION_ID: name,
      GALLERY_DISPATCH: `ctx_${name}`, GALLERY_DELIVERY: delivery } };
  }

  const first = await worker(submitter('first'), 'dragon');
  const second = await worker(submitter('second'), 'nix');
  const inbox = entries(JSON.parse((await get(base, '/api/reviews')).body.toString()));
  assert.deepEqual(inbox.map(item => [item['repo'], item['status']]), [['dragon', 'pending'], ['nix', 'pending']]);

  const endpoint = `${first.api}/${first.round}/decision`;
  const changes = { kind: 'changes', preferred: 'b', feedback: 'Keep the motion and revise the framing.' };
  assert.equal((await post(base, endpoint, changes)).status, 403);
  const publisher = (await readFile(join(f.registry, 'review-publisher-key'), 'utf8')).trim();
  assert.equal((await post(base, endpoint, changes, publisher)).status, 403);
  assert.equal((await post(base, '/api/review-submissions', {}, key)).status, 403);
  assert.equal((await post(base, endpoint, { ...changes, preferred: 'elsewhere' }, key)).status, 400);
  assert.equal((await post(base, endpoint, changes, key)).status, 201);
  assert.equal((await post(base, endpoint, changes, key)).status, 409);

  const approved = { kind: 'approved', option: 'a' };
  assert.equal((await post(base, `${second.api}/${second.round}/decision`, approved, key)).status, 201);
  const revision = await worker(f, 'dragon', first.round);
  assert.equal((await post(base, endpoint, approved, key)).status, 409);
  const notes = `${first.api}/${first.round}/notes`;
  assert.equal((await post(base, notes, { option: 'a', asset: '0-0.png', time: .541, text: 'Wrong kind' }, key)).status, 400);
  assert.equal((await post(base, notes, { option: 'b', asset: '1-0.mp4', time: .541, text: 'Keep this frame' }, key)).status, 201);

  const page = object((await get(base, first.api)).body);
  const rounds = entries(page['rounds']);
  assert.deepEqual(rounds.map(round => [round['id'], round['decision'] === null ? 'pending' : object(JSON.stringify(round['decision']))['kind']]),
    [[first.round, 'changes'], [revision.round, 'pending']]);
  assert.equal(entries(rounds[0]?.['notes'])[0]?.['time'], .541);
  const updatedInbox = entries(JSON.parse((await get(base, '/api/reviews')).body.toString()));
  assert.deepEqual(updatedInbox.map(item => [item['repo'], item['status']]), [['nix', 'approved'], ['dragon', 'pending']]);

  const original = await readFile(f.png);
  await rm(f.png);
  await rm(f.mp4);
  await rm(join(f.root, 'project'), { recursive: true });
  assert.equal((await get(base, second.url.split('#')[0] ?? '')).status, 200);
  const media = await get(base, `/review-media/nix/replace-art/${second.round}/0-0.png`, { Range: 'bytes=3-19' });
  assert.equal(media.status, 206);
  assert.deepEqual(media.body, original.subarray(3, 20));
  assert.equal(media.headers['content-security-policy'], "sandbox; default-src 'none'");
  const result = await cli(f, ['review-result', second.receipt]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(object(result.stdout)['label'], 'Candidate A');

  const copied = join(f.root, 'review-state', 'reviews', second.receipt, '0-0.png');
  const alias = join(f.root, 'private.png');
  await symlink(copied, alias);
  assert.equal((await cli(f, ['add', alias])).code, 0);
  const legacy = await cli(f, ['serve']);
  assert.equal(legacy.code, 0, legacy.stderr);
  const legacyPath = new URL(legacy.stdout.trim()).pathname;
  assert.equal((await get(base, `${legacyPath}media/1`)).status, 404);
  assert.equal((await get(base, `${legacyPath}thumb/1`)).status, 404);

  await waitFor(async () => readFile(delivery, 'utf8').then(value => value.trim().split('\n').length === 2, () => false));
  const recipients = new Map((await readFile(delivery, 'utf8')).trim().split('\n').map(line => {
    const notice = object(line);
    const argv = notice['args'];
    if (!Array.isArray(argv)) throw new TypeError('Expected notification arguments');
    return [argv[argv.indexOf('--to') + 1], notice['body']];
  }));
  assert.match(String(recipients.get('dispatch:ctx_first')), /Candidate B\nFeedback: Keep the motion and revise the framing\./u);
  assert.match(String(recipients.get('dispatch:ctx_first')), new RegExp(first.round, 'u'));
  assert.match(String(recipients.get('dispatch:ctx_second')), /Approved option: Candidate A/u);
  assert.match(String(recipients.get('dispatch:ctx_second')), new RegExp(second.round, 'u'));
});

async function waitFor(ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await delay(50);
  }
  throw new Error('Expected both worker notifications.');
}
