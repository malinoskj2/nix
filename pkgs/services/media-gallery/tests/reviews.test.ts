import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseShapes } from '../annotations.ts';
import { draftKey } from '../draft-key.js';
import { cli, entries, fixture, get, launchHub, object, reservePort, runTool, spawnCli } from './fixture.ts';
import type { Fixture, Reply } from './fixture.ts';

const feedback = 'Keep the motion.\nRevise the framing.';
const scope = 'replace-art';

function spec(f: Fixture, repo: string, previous?: string) {
  return {
    repo, change: scope, title: `${repo} proposal`, previous,
    dispatch: 'ctx_spoofed',
    options: [{ id: 'a', label: 'Candidate A', assets: [f.png] }, { id: 'b', label: 'Candidate B', assets: [f.mp4] }],
  };
}

async function worker(f: Fixture, repo: string, previous?: string) {
  const submission = await cli(f, ['review-submit'], { stdin: JSON.stringify(spec(f, repo, previous)) });
  assert.equal(submission.code, 0, submission.stderr);
  const receipt = /^Receipt: (.+)$/mu.exec(submission.stdout)?.[1];
  if (receipt === undefined) assert.fail('No receipt');
  const round = receipt.split('/').at(-1);
  if (round === undefined) assert.fail('No round ID');
  return { round, receipt, api: `/api/reviews/${repo}/${scope}`, page: `/reviews/${repo}/${scope}/` };
}

interface HttpOptions {
  payload?: object;
  token?: string;
  range?: string;
}

function client(origin: string, ca: Buffer) {
  return async (path: string, { payload, token, range }: HttpOptions = {}): Promise<Reply> => new Promise((done, fail) => {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers['Authorization'] = `Bearer ${token}`;
    if (range !== undefined) headers['Range'] = range;
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    const req = request(`${origin}${path}`, { ca, headers, agent: false, method: payload === undefined ? 'GET' : 'POST' }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      response.once('error', fail);
      response.once('end', () => { done({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }); });
    });
    req.once('error', fail);
    req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
}

async function access(f: Fixture): Promise<string> {
  const result = await cli(f, ['review-access']);
  assert.equal(result.code, 0, result.stderr);
  const key = new URLSearchParams(new URL(result.stdout.trim()).hash.slice(1)).get('key');
  if (key === null) assert.fail('No reviewer key');
  return key;
}

async function subscriber(f: Fixture, repo: string, id: string, gallery?: string): Promise<Fixture> {
  const ticket = await cli(f, ['review-ticket', `${repo}/${scope}`, `ctx_${id}`, ...gallery === undefined ? [] : ['--gallery', gallery]]);
  assert.equal(ticket.code, 0, ticket.stderr);
  const path = join(f.root, `ticket-${id}`);
  await writeFile(path, ticket.stdout, { mode: 0o600 });
  return { ...f, env: { ...f.env, MEDIA_GALLERY_REVIEW_TICKET: path, MEDIA_GALLERY_REVIEW_STATE: join(f.root, 'worker-private'),
    FAKE_DISPATCH: `ctx_${id}` } };
}

function workerContext(f: Fixture): Fixture {
  return { ...f, env: { ...f.env, ORCA_CLI_COMMAND: f.env['MEDIA_GALLERY_REVIEW_ORCA'] } };
}

async function secureFixture(f: Fixture) {
  const state = join(f.root, 'review-state');
  await mkdir(state);
  const origin = `https://127.0.0.1:${await reservePort()}`;
  const sender = 'orca_session_id:11223344-5566-7788-9900-aabbccddeeff';
  await writeFile(join(state, 'https.json'), JSON.stringify({ origin, sender }));
  const certificate = join(state, 'https-cert.pem');
  await runTool('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(state, 'https-key.pem'), '-out', certificate]);
  f.env['NODE_EXTRA_CA_CERTS'] = certificate;
  await runTool('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=64x64:r=30', '-t', '2', '-threads', '1',
    '-pix_fmt', 'yuv420p', f.mp4]);
  return { origin, sender, get: client(origin, await readFile(certificate)) };
}

async function fakeRuntime(f: Fixture) {
  const executable = join(f.root, 'orca');
  const delivery = join(f.root, 'delivery.jsonl');
  const attempts = join(f.root, 'attempts.jsonl');
  f.env['MEDIA_GALLERY_REVIEW_ORCA'] = executable;
  f.env['FAKE_ORCA_ROOT'] = f.root;
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const root = process.env.FAKE_ORCA_ROOT;
const dispatch = args[args.indexOf('--dispatch') + 1];
const output = result => process.stdout.write(JSON.stringify({result}));
if (args[1] === 'check') {
  output({dispatchId:process.env.FAKE_DISPATCH});
} else if (args[1] === 'worker-show') {
  const status = fs.existsSync(root + '/' + dispatch + '-settled') ? 'completed' : 'dispatched';
  output({dispatch:{id:dispatch,status}});
} else if (args[1] === 'request-show') {
  const id = args[args.indexOf('--request') + 1];
  const ledger = process.env.FAKE_LEDGER ?? (fs.existsSync(root + '/new-ledger') ? 'b' : 'a');
  const scoped = id.includes('-6d67-f') && !fs.existsSync(root + '/stock-orca');
  const show = state => output({requestId:id, ...(scoped ? {galleryReceiptLedger:ledger.repeat(64)} : {}), ...state});
  if (fs.existsSync(root + '/rejected-' + id)) {
    show({state:'completed',method:'orchestration.send',
      receipt:{message:{id:'msg_rejection'},lifecycle:{action:'rejected',code:'sender_not_assignee'}}});
  } else if (fs.existsSync(root + '/accepted-' + id)) {
    const accepted = JSON.parse(fs.readFileSync(root + '/accepted-' + id, 'utf8'));
    show({state:'completed',method:'orchestration.send',receipt:{message:{id:'msg_'+id,to_handle:accepted.to,body:accepted.body,subject:accepted.subject,type:accepted.type}}});
  } else if (fs.existsSync(root + '/pending-' + id)) {
    show({state:'pending',method:'orchestration.send'});
  } else show({state:'absent'});
} else if (args[1] === 'send') {
  const id = args[args.indexOf('--retry-request') + 1];
  const to = args[args.indexOf('--to') + 1];
  if (args.includes('--from') || to !== 'dispatch:'+process.env.FAKE_DISPATCH) process.exit(3);
  const expectedLedger = fs.existsSync(root + '/new-ledger') ? 'b' : 'a';
  const payload = JSON.parse(args[args.indexOf('--payload') + 1]);
  if (payload.galleryReceiptLedger !== expectedLedger.repeat(64)) process.exit(6);
  const body = fs.readFileSync(0).toString('utf8');
  const subject = args[args.indexOf('--subject') + 1];
  const type = args[args.indexOf('--type') + 1];
  const log = root + '/attempts.jsonl';
  const prior = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map(JSON.parse) : [];
  fs.appendFileSync(log, JSON.stringify({id,to,body,args}) + '\\n');
  if (fs.existsSync(root + '/' + process.env.FAKE_DISPATCH + '-settled')) process.exit(4);
  const first = !prior.some(attempt => attempt.id === id);
  if (to === 'dispatch:ctx_first' && first) {
    process.stderr.write(JSON.stringify({error:{code:'runtime_unavailable',data:{requestSent:false}}}));
    process.exit(75);
  }
  if (to === 'dispatch:ctx_second' && first) {
    fs.writeFileSync(root + '/pending-' + id, '');
    process.exit(75);
  }
  if (to === 'dispatch:ctx_uncertain') process.exit(75);
  if (to === 'dispatch:ctx_rejected') {
    fs.writeFileSync(root + '/rejected-' + id, '');
    process.exit(75);
  }
  const receipt = root + '/accepted-' + id;
  if (!fs.existsSync(receipt)) {
    fs.writeFileSync(receipt, JSON.stringify({to,body,subject,type}), {flag:'wx'});
    fs.appendFileSync(root + '/delivery.jsonl', JSON.stringify({id,to,body}) + '\\n');
    if (to === 'dispatch:ctx_first' || to === 'dispatch:ctx_aftercommit') process.exit(75);
  } else if (fs.readFileSync(receipt,'utf8') !== JSON.stringify({to,body,subject,type})) {
    process.stderr.write('mutation_request_conflict: mismatched request');
    process.exit(2);
  }
  output({message:{id:'msg_'+id}});
} else process.exit(2);
`, { mode: 0o700 });
  return { delivery, attempts };
}

async function lines(path: string): Promise<Record<string, unknown>[]> {
  return readFile(path, 'utf8').then(value => value.trim().split('\n').filter(Boolean).map(object), () => []);
}

async function waitFor(ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 16_000;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await delay(50);
  }
  assert.fail('Expected review delivery state did not arrive');
}

async function stopWatcher(watcher: ChildProcess): Promise<void> {
  if (watcher.exitCode !== null || watcher.signalCode !== null) return;
  const exited = once(watcher, 'exit');
  watcher.kill();
  await exited;
}

void test('HTTPS review notices remain scoped and recover after failures and restarts', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  let legacy = await launchHub(t, f);
  const key = await access(f);
  const dragon = await subscriber(f, 'dragon', 'first');
  const nix = await subscriber(f, 'nix', 'second');
  const expired = await subscriber(f, 'dragon', 'settled');

  const forged = await cli(dragon, ['review-submit'], { stdin: JSON.stringify(spec(f, 'elsewhere')) });
  assert.match(forged.stderr, /ticket does not cover this repository/u);
  const badTicket = join(f.root, 'plaintext-ticket');
  await writeFile(badTicket, JSON.stringify({ origin: legacy.base, token: 'a'.repeat(43) }));
  const plaintext = await cli({ ...f, env: { ...f.env, MEDIA_GALLERY_REVIEW_TICKET: badTicket } },
    ['review-submit'], { stdin: JSON.stringify(spec(f, 'dragon')) });
  assert.match(plaintext.stderr, /Expected an HTTPS review origin/u);
  await writeFile(join(f.registry, 'hub.json'), JSON.stringify({ url: 'http://127.0.0.1:1' }));
  const first = await worker(dragon, 'dragon');
  const second = await worker(nix, 'nix');
  assert.equal((await get(legacy.base, first.page)).headers.location, `${secure.origin}${first.page}`);
  assert.equal((await get(legacy.base, first.api, { Authorization: `Bearer ${key}` })).status, 404);
  assert.equal((await get(legacy.base, `${first.api}/${first.round}/decision`, {}, 'POST')).status, 501);
  await assert.rejects(client(secure.origin, Buffer.alloc(0))(first.api));
  assert.deepEqual(entries(JSON.parse((await secure.get('/api/reviews')).body.toString())).map(row => row['repo']), ['dragon', 'nix']);

  await legacy.stop();
  legacy = await launchHub(t, f);
  const endpoint = `${first.api}/${first.round}/decision`;
  const changes = { kind: 'changes', preferred: 'b', feedback };
  assert.equal((await secure.get(endpoint, { payload: changes })).status, 403);
  const publisher = object(await readFile(join(f.root, 'ticket-first')))['token'];
  assert.equal((await secure.get(endpoint, { payload: changes, token: String(publisher) })).status, 403);
  assert.equal((await secure.get('/api/review-submissions', { payload: {}, token: key })).status, 403);
  assert.equal((await secure.get(endpoint, { payload: changes, token: key })).status, 201);

  const stranger = await cli(workerContext(nix), ['review-notify', first.receipt]);
  assert.match(stranger.stderr, /Notice access denied/u);
  const watcher = spawnCli(workerContext(dragon), ['review-notify', first.receipt]);
  t.after(async () => stopWatcher(watcher));
  await waitFor(async () => (await lines(runtime.delivery)).some(event => event['to'] === 'dispatch:ctx_first'));
  await stopWatcher(watcher);
  await legacy.stop();
  legacy = await launchHub(t, f);
  const resumed = await cli(workerContext(dragon), ['review-notify', first.receipt]);
  assert.equal(resumed.code, 0, resumed.stderr);
  await writeFile(join(f.root, 'ctx_first-settled'), '');
  assert.equal((await secure.get(endpoint, { payload: changes, token: key })).status, 409);
  const approved = { kind: 'approved', option: 'a' };
  assert.equal((await secure.get(`${second.api}/${second.round}/decision`, { payload: approved, token: key })).status, 201);
  const settledTicket = await cli(dragon, ['review-submit'], { stdin: JSON.stringify(spec(f, 'dragon', first.round)) });
  assert.match(settledTicket.stderr, /dispatch has settled/u);
  const revision = await worker(expired, 'dragon', first.round);
  const page = object((await secure.get(first.api)).body);
  const rounds = entries(page['rounds']);
  assert.equal(rounds[0]?.['recipient'], undefined);
  assert.equal(rounds[1]?.['decision'], null);
  const notes = `${first.api}/${first.round}/notes`;
  const note = { option: 'b', asset: '1-0.mp4', time: .541, text: 'Keep this frame' };
  assert.equal((await secure.get(notes, { payload: { ...note, time: 999_999 }, token: key })).status, 400);
  assert.equal((await secure.get(notes, { payload: note, token: key })).status, 201);
  assert.equal(entries(entries(object((await secure.get(first.api)).body)['rounds'])[0]?.['notes'])[0]?.['time'], .541);

  await writeFile(join(f.root, 'ctx_settled-settled'), '');
  assert.equal((await secure.get(`${revision.api}/${revision.round}/decision`, { payload: approved, token: key })).status, 201);
  const staleWatcher = await cli(workerContext(expired), ['review-notify', revision.receipt]);
  assert.match(staleWatcher.stderr, /dispatch has settled/u);
  const secondWatcher = await cli(workerContext(nix), ['review-notify', second.receipt]);
  assert.equal(secondWatcher.code, 0, secondWatcher.stderr);
  await waitFor(async () => {
    const delivery = await deliveryStatus(secure.get, first);
    return delivery['state'] === 'delivered' && String(delivery['message']).startsWith('msg_');
  });
  await waitFor(async () => (await deliveryStatus(secure.get, second))['state'] === 'delivered');

  const attempts = await lines(runtime.attempts);
  assert.equal(attempts.filter(event => event['to'] === 'dispatch:ctx_first').length, 2);
  assert.equal(attempts.filter(event => event['to'] === 'dispatch:ctx_second').length, 2);
  for (const to of ['dispatch:ctx_first', 'dispatch:ctx_second']) {
    assert.equal(new Set(attempts.filter(event => event['to'] === to).map(event => event['id'])).size, 1);
  }
  for (const event of attempts) {
    const args = event['args'];
    if (!Array.isArray(args)) assert.fail('No relay arguments');
    assert.equal(args[args.indexOf('--type') + 1], 'question');
  }
  assert.equal(attempts.some(event => event['to'] === 'dispatch:ctx_settled' || event['to'] === 'dispatch:ctx_spoofed'), false);
  const delivered = await lines(runtime.delivery);
  assert.equal(delivered.length, 2);
  assert.match(String(delivered.find(event => event['to'] === 'dispatch:ctx_first')?.['body']),
    /Preferred starting option: Candidate B\nFeedback: Keep the motion\.\nRevise the framing\./u);
  const secondDelivery = delivered.find(event => event['to'] === 'dispatch:ctx_second');
  assert.match(String(secondDelivery?.['body']), /Approved option: Candidate A/u);
  assert.match(String(secondDelivery?.['body']), new RegExp(second.round, 'u'));

  const original = await readFile(f.png);
  await rm(f.png);
  await rm(f.mp4);
  await rm(join(f.root, 'project'), { recursive: true });
  const media = await secure.get(`/review-media/nix/${scope}/${second.round}/0-0.png`, { range: 'bytes=3-19' });
  assert.equal(media.status, 206);
  assert.deepEqual(media.body, original.subarray(3, 20));
  const result = await cli(nix, ['review-result', second.receipt]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(object(result.stdout)['label'], 'Candidate A');

  const copied = join(f.root, 'review-state', 'reviews', second.receipt, '0-0.png');
  const alias = join(f.root, 'private.png');
  await symlink(copied, alias);
  assert.equal((await cli(f, ['add', alias])).code, 0);
  const published = await cli(f, ['serve']);
  assert.equal(published.code, 0, published.stderr);
  const legacyPath = new URL(published.stdout.trim()).pathname;
  assert.equal((await get(legacy.base, `${legacyPath}media/1`)).status, 404);
  assert.equal((await get(legacy.base, `${legacyPath}thumb/1`)).status, 404);
});

async function deliveryStatus(
  request: ReturnType<typeof client>,
  review: { api: string; round: string },
): Promise<Record<string, unknown>> {
  const result = object((await request(`${review.api}/${review.round}`)).body);
  return object(JSON.stringify(result['delivery']));
}

void test('a settled notice with no confirmed acceptance expires without another send', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  const hub = await launchHub(t, f);
  const key = await access(f);
  const publisher = await subscriber(f, 'dragon', 'uncertain');
  const round = await worker(publisher, 'dragon');
  const decision = `${round.api}/${round.round}/decision`;
  assert.equal((await secure.get(decision, { payload: { kind: 'approved', option: 'a' }, token: key })).status, 201);
  const watcher = spawnCli(workerContext(publisher), ['review-notify', round.receipt]);
  t.after(async () => stopWatcher(watcher));
  await waitFor(async () => (await lines(runtime.attempts)).length === 1);
  await stopWatcher(watcher);
  await hub.stop();

  const manifest = join(f.root, 'review-state', 'reviews', 'dragon', scope, 'review.json');
  const review = object(await readFile(manifest));
  const [saved] = entries(review['rounds']);
  assert.ok(saved);
  const delivery = object(JSON.stringify(saved['delivery']));
  saved['delivery'] = { ...delivery, next: 0 };
  const value = object(JSON.stringify(saved['decision']));
  value['at'] = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  saved['decision'] = value;
  await writeFile(manifest, JSON.stringify(review));
  await writeFile(join(f.root, 'ctx_uncertain-settled'), '');
  await launchHub(t, f);
  await waitFor(async () => (await deliveryStatus(secure.get, round))['state'] === 'unknown');
  assert.equal((await deliveryStatus(secure.get, round))['error'], 'acceptance_unconfirmed');
  assert.equal((await lines(runtime.attempts)).length, 1);
  assert.equal((await lines(runtime.delivery)).length, 0);
});

void test('a durable Orca rejection is distinguishable from accepted feedback', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  await launchHub(t, f);
  const key = await access(f);
  const publisher = await subscriber(f, 'dragon', 'rejected');
  const round = await worker(workerContext(publisher), 'dragon');
  const decision = `${round.api}/${round.round}/decision`;
  assert.equal((await secure.get(decision, { payload: { kind: 'approved', option: 'a' }, token: key })).status, 201);
  await waitFor(async () => (await deliveryStatus(secure.get, round))['state'] === 'undeliverable');
  assert.equal((await deliveryStatus(secure.get, round))['error'], 'sender_not_assignee');
  assert.equal((await lines(runtime.attempts)).length, 1);
  assert.equal((await lines(runtime.delivery)).length, 0);
});

void test('the service only reads old send receipts and never declares a chat as its sender', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  const hub = await launchHub(t, f);
  const key = await access(f);
  const known = await worker(await subscriber(f, 'dragon', 'known'), 'dragon');
  const ambiguous = await worker(await subscriber(f, 'nix', 'ambiguous'), 'nix');
  for (const item of [known, ambiguous]) {
    const endpoint = `${item.api}/${item.round}/decision`;
    assert.equal((await secure.get(endpoint, { payload: { kind: 'approved', option: 'a' }, token: key })).status, 201);
  }
  await hub.stop();
  for (const item of [known, ambiguous]) {
    const [repo = ''] = item.receipt.split('/');
    const path = join(f.root, 'review-state', 'reviews', repo, scope, 'review.json');
    const review = object(await readFile(path));
    const [round] = entries(review['rounds']);
    assert.ok(round);
    round['recipient'] = { ...object(JSON.stringify(round['recipient'])), sender: secure.sender };
    round['delivery'] = { state: 'pending', attempts: 1, next: 0, mayHaveSent: item === known };
    await writeFile(path, JSON.stringify(review));
  }
  await writeFile(join(f.root, `accepted-${known.round}`), JSON.stringify({ to: 'dispatch:ctx_known' }));
  await launchHub(t, f);
  await waitFor(async () => (await deliveryStatus(secure.get, known))['state'] === 'delivered');
  await waitFor(async () => (await deliveryStatus(secure.get, ambiguous))['error'] === 'acceptance_unconfirmed');
  assert.equal((await lines(runtime.attempts)).length, 0);
});

void test('missing and invalid TLS material and a busy TLS port leave legacy HTTP available', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const certPath = join(f.root, 'review-state', 'https-cert.pem');
  const cert = await readFile(certPath);
  await rm(certPath);
  const missing = await launchHub(t, f);
  assert.equal((await get(missing.base, '/')).status, 200);
  assert.equal((await get(missing.base, '/reviews/')).status, 404);
  assert.equal((await get(missing.base, '/api/review-submissions', {}, 'POST')).status, 501);
  assert.match(missing.logs(), /review HTTPS unavailable/u);
  await missing.stop();

  await writeFile(certPath, 'Invalid PEM');
  const invalid = await launchHub(t, f);
  assert.equal((await get(invalid.base, '/')).status, 200);
  assert.equal((await get(invalid.base, '/reviews/')).status, 404);
  assert.match(invalid.logs(), /review HTTPS unavailable/u);
  await invalid.stop();

  await writeFile(certPath, cert);
  const occupied = createServer();
  await new Promise<void>((ready, reject) => {
    occupied.once('error', reject);
    occupied.listen(Number(new URL(secure.origin).port), '127.0.0.1', ready);
  });
  t.after(() => { occupied.close(); });
  const busy = await launchHub(t, f);
  assert.equal((await get(busy.base, '/')).status, 200);
  assert.equal((await get(busy.base, '/reviews/')).status, 404);
  assert.match(busy.logs(), /review HTTPS unavailable.*EADDRINUSE/u);
});

void test('a fresh accepted notice reconciles after the original dispatch settles and the hub restarts', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  const hub = await launchHub(t, f);
  const key = await access(f);
  const publisher = await subscriber(f, 'dragon', 'aftercommit');
  const round = await worker(publisher, 'dragon');
  const endpoint = `${round.api}/${round.round}`;
  const token = String(object(await readFile(join(f.root, 'ticket-aftercommit')))['token']);
  const dispatch = 'ctx_aftercommit';
  assert.equal((await secure.get(`${endpoint}/decision`, { payload: { kind: 'changes', preferred: 'b', feedback }, token: key })).status, 201);
  const claim = object((await secure.get(`${endpoint}/notice`, { payload: { action: 'claim', dispatch }, token })).body);
  await hub.stop();

  // Orca accepted the worker's send, but neither the worker nor the hub got the response.
  const child = spawn(f.env['MEDIA_GALLERY_REVIEW_ORCA'] ?? '', [
    'orchestration', 'send', '--to', `dispatch:${dispatch}`,
    '--type', 'question', '--subject', String(claim['subject']),
    '--payload', JSON.stringify({ galleryReceiptLedger: claim['ledger'] }), '--retry-request', String(claim['requestId']),
  ], { env: { ...f.env, FAKE_DISPATCH: dispatch }, stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(String(claim['body']));
  assert.deepEqual(await once(child, 'exit'), [75, null]);
  await writeFile(join(f.root, `${dispatch}-settled`), '');
  await launchHub(t, f);
  await waitFor(async () => (await deliveryStatus(secure.get, round))['state'] === 'delivered');
  assert.equal((await deliveryStatus(secure.get, round))['message'], `msg_${String(claim['requestId'])}`);
  assert.equal((await lines(runtime.delivery)).length, 1);
  assert.equal((await lines(runtime.attempts)).length, 1);
  const saved = await cli(publisher, ['review-result', round.receipt]);
  assert.equal(object(JSON.stringify(object(saved.stdout)['decision']))['feedback'], feedback);
});

void test('a persisted grant interrupted before invoking Orca resumes the same request', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  const hub = await launchHub(t, f);
  const key = await access(f);
  const publisher = await subscriber(f, 'dragon', 'beforestart');
  const round = await worker(publisher, 'dragon');
  const endpoint = `${round.api}/${round.round}`;
  const token = String(object(await readFile(join(f.root, 'ticket-beforestart')))['token']);
  const dispatch = 'ctx_beforestart';
  assert.equal((await secure.get(`${endpoint}/decision`, { payload: { kind: 'approved', option: 'a' }, token: key })).status, 201);
  const first = object((await secure.get(`${endpoint}/notice`, { payload: { action: 'claim', dispatch }, token })).body);
  assert.equal(first['state'], 'send');
  assert.equal((await lines(runtime.attempts)).length, 0);
  await hub.stop();
  await launchHub(t, f);
  const resumed = await cli(workerContext(publisher), ['review-notify', round.receipt]);
  assert.equal(resumed.code, 0, resumed.stderr);
  const attempts = await lines(runtime.attempts);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.['id'], first['requestId']);
  assert.equal((await lines(runtime.delivery)).length, 1);
  assert.equal((await deliveryStatus(secure.get, round))['state'], 'delivered');
});

void test('a publisher cannot attest a receipt, reset a grant or substitute a different ledger', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  await launchHub(t, f);
  const key = await access(f);
  const publisher = await subscriber(f, 'dragon', 'trust');
  const round = await worker(publisher, 'dragon');
  const endpoint = `${round.api}/${round.round}`;
  const token = String(object(await readFile(join(f.root, 'ticket-trust')))['token']);
  const dispatch = 'ctx_trust';
  assert.equal((await secure.get(`${endpoint}/decision`, { payload: { kind: 'approved', option: 'a' }, token: key })).status, 201);
  await writeFile(join(f.root, 'stock-orca'), '');
  const post = async (action: string, extra: object = {}) => secure.get(`${endpoint}/notice`, { payload: { action, dispatch, ...extra }, token });
  assert.equal(object((await post('claim')).body)['state'], 'pending');
  assert.equal((await deliveryStatus(secure.get, round))['error'], 'receipt_ledger_unavailable');
  await rm(join(f.root, 'stock-orca'));
  const claim = object((await post('claim')).body);
  assert.equal(claim['state'], 'send');
  assert.equal((await post('record', { state: 'delivered', message: 'msg_forged' })).status, 400);
  assert.equal((await post('record', { state: 'retry', unsent: true })).status, 400);
  const suppliedReceipt = { state: 'delivered', message: 'msg_forged', unsent: true };
  assert.equal(object((await post('reconcile', suppliedReceipt)).body)['state'], 'pending');
  const same = object((await post('claim')).body);
  assert.equal(same['requestId'], claim['requestId']);
  const fakeReceipt = join(f.root, `accepted-${String(claim['requestId'])}`);
  await writeFile(fakeReceipt, JSON.stringify({ to: 'dispatch:ctx_someone_else' }));
  assert.equal(object((await post('reconcile')).body)['state'], 'pending');
  await writeFile(fakeReceipt, JSON.stringify({ to: `dispatch:${dispatch}`, subject: claim['subject'], body: 'different', type: 'question' }));
  assert.equal(object((await post('reconcile')).body)['state'], 'pending');
  await writeFile(fakeReceipt, JSON.stringify({ to: `dispatch:${dispatch}`, subject: claim['subject'], body: claim['body'], type: 'question' }));
  await writeFile(join(f.root, 'new-ledger'), '');
  assert.equal(object((await post('reconcile')).body)['state'], 'pending');
  await rm(fakeReceipt);
  assert.equal(object((await post('claim')).body)['state'], 'pending');
  assert.equal((await lines(runtime.attempts)).length, 0);
  assert.equal((await deliveryStatus(secure.get, round))['state'], 'pending');
});

void test('review generation details and marked image notes reach the decision notice', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  await launchHub(t, f);
  const key = await access(f);
  const publisher = await subscriber(f, 'dragon', 'marks');
  const submission = { ...spec(f, 'dragon'), options: [
    { id: 'a', label: 'Candidate A', generation: { model: 'flux-dev', seed: 18_446_744_073_709_551_617n },
      assets: [{ path: f.png, generation: { prompt: 'a red fox', parameters: { steps: 30 } } }] },
    { id: 'b', label: 'Candidate B', assets: [f.mp4] }] };
  const json = JSON.stringify(submission, (_, value: unknown) => typeof value === 'bigint' ? `@@${value.toString()}@@` : value)
    .replaceAll(/"@@(\d+)@@"/gu, '$1');
  const submitted = await cli(publisher, ['review-submit'], { stdin: json });
  assert.equal(submitted.code, 0, submitted.stderr);
  const receipt = /^Receipt: (.+)$/mu.exec(submitted.stdout)?.[1] ?? assert.fail('No receipt');
  const round = receipt.split('/').at(-1) ?? assert.fail('No round');
  const api = `/api/reviews/dragon/${scope}`;
  const page = object((await secure.get(api)).body);
  const asset = entries(entries(entries(page['rounds'])[0]?.['options'])[0]?.['assets'])[0];
  assert.deepEqual(asset?.['generation'], { model: 'flux-dev', prompt: 'a red fox', seed: '18446744073709551617', parameters: { steps: 30 } });

  const stored = join(f.root, 'review-state', 'reviews', 'dragon', scope, 'review.json');
  const review = object(await readFile(stored));
  const video = entries(entries(entries(review['rounds'])[0]?.['options'])[1]?.['assets'])[0] ?? assert.fail('No video asset');
  video['generation'] = { seed: 1.5 };
  await writeFile(stored, JSON.stringify(review));
  const flagged = entries(object((await secure.get(api)).body)['rounds'])[0];
  const assets = entries(entries(flagged?.['options']).flatMap(option => entries(option['assets'])));
  assert.deepEqual(assets[0]?.['generation'], asset['generation']);
  assert.equal('generation' in (assets[1] ?? {}), false);
  assert.match(String(assets[1]?.['generation_error']), /seed must be an integer/u);

  const notes = `${api}/${round}/notes`;
  const shapes = [{ type: 'circle', x: .25, y: .4, rx: .1, ry: .1 }, { type: 'arrow', x1: .1, y1: .1, x2: .3, y2: .3 }];
  const imageNote = { option: 'a', asset: '0-0.png', shapes, text: 'Fix the ear' };
  assert.equal((await secure.get(notes, { payload: imageNote })).status, 403);
  assert.equal((await secure.get(notes, { payload: { ...imageNote, time: 1 }, token: key })).status, 400);
  assert.equal((await secure.get(notes, { payload: { ...imageNote, shapes: [{ type: 'circle', x: 2, y: 0, rx: .1, ry: .1 }] }, token: key })).status, 400);
  assert.equal((await secure.get(notes, { payload: imageNote, token: key })).status, 201);
  assert.equal((await secure.get(notes, { payload: { option: 'b', asset: '1-0.mp4', time: .5, shapes: [shapes[0]] }, token: key })).status, 201);
  assert.equal((await secure.get(`${api}/${round}/decision`, { payload: { kind: 'approved', option: 'a' }, token: key })).status, 201);
  const decided = entries(object((await secure.get(api)).body)['rounds'])[0];
  assert.equal(entries(decided?.['notes']).length, 2);
  assert.equal(object(JSON.stringify(decided?.['notice']))['state'], 'waiting');

  const watcher = await cli(workerContext(publisher), ['review-notify', receipt]);
  assert.equal(watcher.code, 0, watcher.stderr);
  const body = String((await lines(runtime.delivery))[0]?.['body']);
  assert.match(body, /Approved option: Candidate A/u);
  assert.match(body, /Notes:\n.*Candidate A.*Fix the ear.*circle around \(25% across, 40% down\)/su);
  assert.match(body, /arrow from/u);
  const result = object((await cli(publisher, ['review-result', receipt])).stdout);
  assert.equal(entries(result['notes']).length, 2);
});

void test('gallery feedback goes only to the dispatch the host granted the gallery, while its watcher listens', async t => {
  const f = await fixture(t);
  const secure = await secureFixture(f);
  const runtime = await fakeRuntime(f);
  const hub = await launchHub(t, f);
  const key = await access(f);
  assert.equal((await cli(f, ['add', f.png, '--model', 'flux-dev', '--seed', '42'])).code, 0);
  const served = await cli(f, ['serve']);
  assert.equal(served.code, 0, served.stderr);
  const gallery = new URL(served.stdout.trim()).pathname;
  const slug = gallery.split('/').filter(Boolean).at(-1) ?? assert.fail('No slug');
  const view = async () => object((await get(hub.base, `${gallery}api/gallery`)).body);
  const link = async () => object(JSON.stringify((await view())['feedback'] ?? null));
  assert.equal('feedback' in await view(), false);
  const item = entries((await view())['items'])[0] ?? assert.fail('No item');
  const rev = `${String(item['v'])}-${String(item['size'])}`;
  const send = `/api/gallery-feedback/${slug}`;
  const shapes = [{ type: 'circle', x: .5, y: .2, rx: .1, ry: .1 }, { type: 'note', x: .5, y: .3, text: 'here' }];
  const draft = { message: 'Tighten the crop', items: [{ id: item['id'], rev, comment: 'Ear is clipped', shapes }] };
  assert.equal((await secure.get(send, { payload: draft, token: key })).status, 409);

  const ungranted = await subscriber(f, 'dragon', 'owner');
  const refused = await cli(ungranted, ['link']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /has not granted this gallery to this dispatch/u);
  const other = await subscriber(f, 'nix', 'other', f.dir);
  assert.equal((await cli(ungranted, ['link'])).code, 1);
  const owner = await subscriber(f, 'dragon', 'owner', f.dir);
  assert.equal((await cli(other, ['link'])).code, 1);
  const linked = await cli(owner, ['link']);
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, new RegExp(`^linked ${slug} to dragon/${scope}\nfeedback: ${secure.origin}/gallery-feedback/${slug}/\n$`, 'u'));
  assert.match(linked.stderr, /No feedback watcher is running/u);
  const first = await link();
  assert.deepEqual({ ...first, id: undefined }, { slug, sent: [], id: undefined, scope: `dragon/${scope}`, origin: secure.origin, listening: false });
  assert.match(String(first['id']), /^[\da-f-]{36}$/u);
  assert.doesNotMatch(JSON.stringify(await view()), /ctx_|token|key/u);
  const linkedDraft = { ...draft, link: first['id'] };
  assert.equal((await secure.get(send, { payload: linkedDraft, token: key })).status, 503);

  assert.equal((await secure.get(send, { payload: linkedDraft })).status, 403);
  assert.equal((await secure.get(send, { payload: linkedDraft, token: String(object(await readFile(join(f.root, 'ticket-owner')))['token']) })).status, 403);
  assert.ok((await get(hub.base, send, { 'Content-Type': 'application/json' }, 'POST')).status >= 400);
  const otherToken = String(object(await readFile(join(f.root, 'ticket-other')))['token']);
  assert.deepEqual(object((await secure.get(`${send}/pending`, { payload: {}, token: otherToken })).body), { state: 'closed' });
  assert.equal((await link())['listening'], false);

  const watcher = spawnCli(workerContext(owner), ['feedback-notify']);
  t.after(async () => stopWatcher(watcher));
  await waitFor(async () => (await link())['listening'] === true);
  assert.equal((await secure.get(send, { payload: { ...linkedDraft, link: randomUUID() }, token: key })).status, 409);
  assert.equal((await secure.get(send, { payload: { ...linkedDraft, link: undefined }, token: key })).status, 409);
  const stale = { ...linkedDraft, items: [{ ...draft.items[0], rev: '1-1' }] };
  assert.equal((await secure.get(send, { payload: stale, token: key })).status, 409);
  const note = { type: 'note', x: .5, y: .5, text: '雪'.repeat(500) };
  const large = { ...stale, items: [{ ...stale.items[0], comment: '雪'.repeat(8000), shapes: Array.from({ length: 40 }, () => note) }] };
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > 65_536);
  assert.equal((await secure.get(send, { payload: large, token: key })).status, 409);
  const huge = await secure.get(send, { payload: { ...linkedDraft, message: 'x'.repeat(1_000_000) }, token: key });
  assert.equal(huge.status, 413);
  assert.match(huge.body.toString(), /at most 50 items with 60000 characters of text in all/u);
  assert.equal((await secure.get(send, { payload: { ...linkedDraft, items: [{ ...draft.items[0], id: 999 }] }, token: key })).status, 400);
  assert.equal((await secure.get(send, { payload: { link: first['id'], items: [] }, token: key })).status, 400);
  const twice = await secure.get(send, { payload: { ...linkedDraft, items: [draft.items[0], draft.items[0]] }, token: key });
  assert.equal(twice.status, 400);
  assert.match(twice.body.toString(), /listed twice/u);

  const submission = randomUUID();
  const sent = await secure.get(send, { payload: { ...linkedDraft, submission }, token: key });
  assert.equal(sent.status, 201, sent.body.toString());
  const id = String(object(sent.body)['id']);
  assert.equal(object(sent.body)['to'], `dragon/${scope}`);
  const retried = await secure.get(send, { payload: { ...linkedDraft, submission }, token: key });
  assert.equal(retried.status, 200);
  assert.equal(object(retried.body)['id'], id);
  const again = await secure.get(send, { payload: { ...linkedDraft, submission: randomUUID() }, token: key });
  assert.equal(again.status, 200);
  assert.equal(object(again.body)['id'], id);
  const edited = { ...linkedDraft, items: [{ ...draft.items[0], comment: 'Ear is still clipped' }] };
  const second = await secure.get(send, { payload: edited, token: key });
  assert.equal(second.status, 201);
  assert.notEqual(object(second.body)['id'], id);
  assert.equal((await secure.get(`${send}/${id}/notice`, { payload: { action: 'claim' }, token: otherToken })).status, 403);
  const sentKeys = entries((await link())['sent']);
  const firstKey = draftKey({ id: String(item['id']), rev, comment: 'Ear is clipped', shapes: parseShapes(shapes) });
  assert.deepEqual(sentKeys.filter(sent => sent['key'] === firstKey).map(sent => sent['entry']), [id]);
  const secondKey = draftKey({ id: String(item['id']), rev, comment: 'Ear is still clipped', shapes: parseShapes(shapes) });
  assert.deepEqual(sentKeys.filter(sent => sent['key'] === secondKey).map(sent => sent['entry']), [object(second.body)['id']]);

  await waitFor(async () => (await lines(runtime.delivery)).length === 2);
  const delivered = (await lines(runtime.delivery))[0] ?? assert.fail('No delivery');
  assert.equal(delivered['to'], 'dispatch:ctx_owner');
  const body = String(delivered['body']);
  assert.match(body, new RegExp(`^Gallery feedback for dragon/${scope}:`, 'u'));
  assert.match(body, /Tighten the crop/u);
  assert.match(body, /Ear is clipped\n {2}1\. circle around \(50% across, 20% down\), 20% wide\n {2}2\. note at \(50% across, 30% down\): here/u);
  assert.match(body, new RegExp(`media-gallery feedback-result ${slug}/${id}`, 'u'));
  await waitFor(async () => entries(object((await secure.get(send)).body)['entries'])
    .every(entry => object(JSON.stringify(entry['notice']))['state'] === 'delivered'));
  const result = await cli(owner, ['feedback-result', `${slug}/${id}`]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(entries(object(result.stdout)['items'])[0]?.['comment'], 'Ear is clipped');

  const grantFile = join(f.root, 'review-state', 'gallery-grants', `${slug}.json`);
  const grant = await readFile(grantFile, 'utf8');
  await writeFile(grantFile, JSON.stringify({ ...object(grant), root: join(f.root, 'elsewhere') }));
  assert.equal((await secure.get(send, { payload: { ...edited, message: 'unverified' }, token: key })).status, 409);
  assert.equal('id' in await link(), false);
  assert.equal((await cli(owner, ['link'])).code, 1);
  await writeFile(grantFile, grant);

  const next = await subscriber(f, 'dragon', 'next', f.dir);
  assert.equal((await cli(next, ['link'])).code, 0);
  const relinked = await link();
  assert.notEqual(relinked['id'], first['id']);
  assert.equal(relinked['listening'], false);
  assert.equal((await secure.get(send, { payload: { ...edited, message: 'stale recipient' }, token: key })).status, 409);
  assert.equal((await secure.get(send, { payload: { ...edited, message: 'not heard', link: relinked['id'] }, token: key })).status, 503);
  const ownerToken = String(object(await readFile(join(f.root, 'ticket-owner')))['token']);
  assert.deepEqual(object((await secure.get(`${send}/pending`, { payload: {}, token: ownerToken })).body), { state: 'closed' });
  if (watcher.exitCode === null) await once(watcher, 'exit');
  assert.equal((await lines(runtime.delivery)).length, 2);
});
