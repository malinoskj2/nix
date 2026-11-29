import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { cli, entries, fixture, get, launchHub, object, reservePort, runTool } from './fixture.ts';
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

async function subscriber(f: Fixture, repo: string, id: string): Promise<Fixture> {
  const ticket = await cli(f, ['review-ticket', `${repo}/${scope}`, `ctx_${id}`]);
  assert.equal(ticket.code, 0, ticket.stderr);
  const path = join(f.root, `ticket-${id}`);
  await writeFile(path, ticket.stdout, { mode: 0o600 });
  return { ...f, env: { ...f.env, MEDIA_GALLERY_REVIEW_TICKET: path, MEDIA_GALLERY_REVIEW_STATE: join(f.root, 'worker-private') } };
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
if (args[1] === 'worker-show') {
  const status = fs.existsSync(root + '/' + dispatch + '-settled') ? 'completed' : 'dispatched';
  process.stdout.write(JSON.stringify({result:{dispatch:{id:dispatch,status}}}));
} else if (args[1] === 'send') {
  const id = args[args.indexOf('--retry-request') + 1];
  const to = args[args.indexOf('--to') + 1];
  const body = fs.readFileSync(0, 'utf8');
  const log = root + '/attempts.jsonl';
  const prior = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map(JSON.parse) : [];
  fs.appendFileSync(log, JSON.stringify({id,to,body,args}) + '\\n');
  if (to === 'dispatch:ctx_first' && !prior.some(attempt => attempt.id === id)) process.exit(75);
  const receipt = root + '/accepted-' + id;
  if (!fs.existsSync(receipt)) {
    fs.writeFileSync(receipt, JSON.stringify({to,body}), {flag:'wx'});
    fs.appendFileSync(root + '/delivery.jsonl', JSON.stringify({id,to,body}) + '\\n');
    if (to === 'dispatch:ctx_first') process.exit(75);
  } else if (fs.readFileSync(receipt,'utf8') !== JSON.stringify({to,body})) {
    process.stderr.write('mutation_request_conflict: mismatched request');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({result:{message:{id:'msg_'+id}}}));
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

  await waitFor(async () => (await lines(runtime.delivery)).some(event => event['id'] === first.round));
  await legacy.stop();
  legacy = await launchHub(t, f);
  assert.equal((await secure.get(endpoint, { payload: changes, token: key })).status, 409);
  const approved = { kind: 'approved', option: 'a' };
  assert.equal((await secure.get(`${second.api}/${second.round}/decision`, { payload: approved, token: key })).status, 201);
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
  await waitFor(async () => {
    const delivery = object((await secure.get(`${revision.api}/${revision.round}`)).body)['delivery'];
    return object(JSON.stringify(delivery))['state'] === 'undeliverable';
  });
  await waitFor(async () => {
    const delivery = object((await secure.get(`${first.api}/${first.round}`)).body)['delivery'];
    return object(JSON.stringify(delivery))['state'] === 'delivered';
  });

  const attempts = await lines(runtime.attempts);
  assert.equal(attempts.filter(event => event['id'] === first.round).length, 3);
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
