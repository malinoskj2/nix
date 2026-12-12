import { isolated } from './isolated-state.ts';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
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
