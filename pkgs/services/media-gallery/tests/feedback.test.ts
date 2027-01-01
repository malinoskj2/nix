import { isolated } from './isolated-state.ts';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { ApprovedRoots, approveRoots } from '../approval.ts';
import { ReviewError } from '../review-error.ts';
import { cli, entries, fixture, object } from './fixture.ts';

after(async () => rm(isolated, { recursive: true, force: true }));

void test('a gallery link needs a host grant for its root and stays listening only about 30s after a poll', async t => {
  const f = await fixture(t);
  assert.equal((await cli(f, ['add', f.png])).code, 0);
  const { config } = await import('../config.ts');
  assert.equal(config.reviewState, join(isolated, 'review-state'));
  const { Gallery, registerIfPossible } = await import('../manifest.ts');
  const feedback = await import('../feedback.ts');
  const gallery = new Gallery(f.dir);
  registerIfPossible(gallery);
  approveRoots(new ApprovedRoots([f.root]));
  const publisher = (dispatch: string, repo = 'dragon') =>
    ({ key: { repo, change: 'art' }, recipient: { dispatch, origin: 'https://127.0.0.1:1' } });
  const owner = publisher('ctx_owner');
  const status = (status: number) => (error: unknown) => error instanceof ReviewError && error.status === status;

  assert.throws(() => feedback.linkGallery(owner, { slug: gallery.slug }), status(403));
  feedback.grantGallery(gallery, publisher('ctx_other'));
  assert.throws(() => feedback.linkGallery(owner, { slug: gallery.slug }), status(403));
  feedback.grantGallery(gallery, owner);
  assert.throws(() => feedback.linkGallery(publisher('ctx_owner', 'nix'), { slug: gallery.slug }), status(403));
  feedback.linkGallery(owner, { slug: gallery.slug });
  const link = feedback.readLink(gallery.slug) ?? assert.fail('No link');
  assert.ok(feedback.verifiedLink(gallery.slug));

  assert.throws(() => feedback.checkedRecipient(gallery.slug, link.id), status(503));
  assert.deepEqual(feedback.pollFeedback(gallery.slug, publisher('ctx_other')), { state: 'closed' });
  assert.equal(feedback.listening(link), false);
  const polled = Date.now();
  assert.equal(feedback.pollFeedback(gallery.slug, owner).state, 'linked');
  assert.doesNotThrow(() => feedback.checkedRecipient(gallery.slug, link.id, polled + 29_000));
  assert.throws(() => feedback.checkedRecipient(gallery.slug, link.id, polled + 31_000), status(503));
  assert.throws(() => feedback.checkedRecipient(gallery.slug, 'other', polled), status(409));

  const grantFile = join(isolated, 'review-state', 'gallery-grants', `${gallery.slug}.json`);
  const grant = await readFile(grantFile, 'utf8');
  await writeFile(grantFile, JSON.stringify({ ...object(grant), root: join(f.root, 'collision') }));
  assert.equal(feedback.verifiedLink(gallery.slug), undefined);
  assert.throws(() => feedback.checkedRecipient(gallery.slug, link.id, polled), status(409));
  assert.deepEqual(feedback.pollFeedback(gallery.slug, owner), { state: 'closed' });
  assert.equal(feedback.feedbackLink(gallery.slug), undefined);
  await writeFile(grantFile, grant);

  feedback.linkGallery(owner, { slug: gallery.slug });
  assert.notEqual(feedback.readLink(gallery.slug)?.id, link.id);
  assert.throws(() => feedback.checkedRecipient(gallery.slug, link.id, polled), status(409));
});

void test('a retry is idempotent only on the same link, and identical content is resent once it is no longer pending or recent', async t => {
  const f = await fixture(t);
  assert.equal((await cli(f, ['add', f.png])).code, 0);
  const { Gallery, registerIfPossible } = await import('../manifest.ts');
  const feedback = await import('../feedback.ts');
  const gallery = new Gallery(f.dir);
  registerIfPossible(gallery);
  approveRoots(new ApprovedRoots([f.root]));
  const owner = { key: { repo: 'dragon', change: 'art' }, recipient: { dispatch: 'ctx_owner', origin: 'https://127.0.0.1:1' } };
  feedback.grantGallery(gallery, owner);
  const linkNow = () => {
    feedback.linkGallery(owner, { slug: gallery.slug });
    feedback.pollFeedback(gallery.slug, owner);
    return feedback.readLink(gallery.slug)?.id ?? assert.fail('No link');
  };
  const page = object(JSON.stringify(feedback.publicFeedback(gallery.slug)));
  const item = entries(page['items'])[0] ?? assert.fail('No item');
  const content = { message: 'Crop tighter', items: [{ id: item['id'], rev: item['rev'], comment: 'Ear', shapes: [] }] };
  const send = (link: string, submission: string) => feedback.sendFeedback(gallery.slug, { ...content, link, submission });

  const first = linkNow();
  const submission = randomUUID();
  const sent = send(first, submission);
  assert.equal(sent.created, true);
  assert.deepEqual(send(first, submission), { created: false, entry: sent.entry });
  assert.equal(send(first, randomUUID()).created, false);

  const second = linkNow();
  const moved = send(second, submission);
  assert.equal(moved.created, true);
  assert.notEqual(moved.entry.id, sent.entry.id);

  const file = join(isolated, 'review-state', 'gallery-feedback', `${gallery.slug}.json`);
  const stored = object(await readFile(file));
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  stored['entries'] = entries(stored['entries'])
    .map(entry => ({ ...entry, at: old, delivery: { state: 'delivered', attempts: 1, message: 'msg_done' } }));
  await writeFile(file, JSON.stringify(stored));
  assert.deepEqual(send(second, submission).entry.id, moved.entry.id);
  const resent = send(second, randomUUID());
  assert.equal(resent.created, true);
  assert.equal(send(second, randomUUID()).created, false);
});

void test('feedback names unknown and repeated items apart, caps its text as its error says and saves only for the confirmed recipient', async t => {
  const f = await fixture(t);
  assert.equal((await cli(f, ['add', f.png, f.mp4])).code, 0);
  const { Gallery, registerIfPossible } = await import('../manifest.ts');
  const feedback = await import('../feedback.ts');
  const gallery = new Gallery(f.dir);
  registerIfPossible(gallery);
  approveRoots(new ApprovedRoots([f.root]));
  const owner = { key: { repo: 'dragon', change: 'art' }, recipient: { dispatch: 'ctx_owner', origin: 'https://127.0.0.1:1' } };
  feedback.grantGallery(gallery, owner);
  feedback.linkGallery(owner, { slug: gallery.slug });
  feedback.pollFeedback(gallery.slug, owner);
  const link = feedback.readLink(gallery.slug) ?? assert.fail('No link');
  const items = entries(object(JSON.stringify(feedback.publicFeedback(gallery.slug)))['items'])
    .map(item => ({ id: item['id'], rev: item['rev'], comment: '', shapes: [] }));
  const refusal = (status: number, message: RegExp) => (error: unknown) =>
    error instanceof ReviewError && error.status === status && message.test(error.message);
  const send = (value: object, confirmed = link) => feedback.sendFeedback(gallery.slug, { link: link.id, ...value }, confirmed);

  assert.throws(() => send({ message: 'x', items: [{ ...items[0], id: '999' }] }), refusal(400, /#999 is not in this gallery/u));
  assert.throws(() => send({ message: 'x', items: [items[0], items[0]] }), refusal(400, /listed twice/u));

  const note = { type: 'note', x: 0.5, y: 0.5, text: 'n'.repeat(500) };
  const full = items.map(item => ({ ...item, comment: 'c'.repeat(8000), shapes: Array.from({ length: 40 }, () => note) }));
  assert.throws(() => send({ message: 'm'.repeat(8000), items: full }),
    refusal(413, /at most 50 items with 60000 characters of text in all\. This has 64000/u));
  const fits = send({ message: 'm'.repeat(4000), items: full });
  assert.equal(fits.created, true);
  const bytes = Buffer.byteLength(JSON.stringify({ link: link.id, submission: randomUUID(), message: '\u0001'.repeat(4000),
    items: Array.from({ length: 50 }, (_, index) => ({ id: String(index + 1000), rev: `${2 ** 61}-${2 ** 40}`, comment: '\u0001'.repeat(1120),
      shapes: Array.from({ length: 40 }, () => ({ type: 'note', x: 0.123_456_789_012_345_68, y: 0.987_654_321_098_765_4, text: '' })) })) }));
  assert.ok(bytes <= feedback.feedbackBodyLimit, `${bytes} bytes of feedback within the limits exceed the body limit`);

  assert.throws(() => send({ message: 'other' }, { ...link, dispatch: 'ctx_other' }), refusal(409, /changed/u));
  const file = join(isolated, 'review-state', 'gallery-feedback', `${gallery.slug}.json`);
  assert.equal(entries(object(await readFile(file))['entries']).length, 1);
});
