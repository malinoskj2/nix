import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isShapes, marksText, parseShapes, shapeLimit, ShapeError } from './annotations.ts';
import type { Shape } from './annotations.ts';
import { config } from './config.ts';
import { draftKey } from './draft-key.js';
import { hasCode, isRecord, registered, revision } from './manifest.ts';
import type { Gallery } from './manifest.ts';
import { deliveryRecord, pendingDelivery, publicDelivery, recipientRecord } from './notices.ts';
import type { Delivery, NoticeEntry, NoticeSource, ReviewRecipient } from './notices.ts';
import { ReviewError } from './review-error.ts';

export const gallerySlug = /^\w[\w.-]{0,127}$/u;
const feedbackId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const scopeId = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const itemLimit = 50;
const textLimit = 8000;
const totalTextLimit = 60_000;
// Room for any feedback within the limits above: every character of text escaped as \uXXXX, and each item's id,
// revision and marks with their coordinates as a browser writes them.
export const feedbackBodyLimit = 6 * totalTextLimit + itemLimit * (512 + shapeLimit * 192) + 2048;
export const feedbackTooLarge = `Feedback may cover at most ${itemLimit} items with ${totalTextLimit} characters of text in all.`;
const listenWindow = 30_000;
const sentLimit = 50;
const resendWindow = 120_000;

// The host coordinator names the gallery directory a dispatch may link when it issues that dispatch's ticket. The
// shared registry and the slug are both writable or guessable from a sandbox, so a link counts only while the
// registry still points the slug at the directory the host granted, to the dispatch it granted it to.
interface GalleryGrant {
  slug: string;
  root: string;
  repo: string;
  change: string;
  dispatch: string;
  granted: string;
}

interface GalleryLink extends Omit<GalleryGrant, 'granted'> {
  id: string;
  origin: string;
  linked: string;
}

interface FeedbackItem {
  id: string;
  rev: string;
  name: string;
  caption: string;
  comment: string;
  shapes: Shape[];
}

interface FeedbackEntry {
  id: string;
  at: string;
  message: string;
  items: FeedbackItem[];
  recipient: ReviewRecipient;
  delivery?: Delivery;
  scope?: string;
  link?: string;
  submission?: string;
}

interface FeedbackFile {
  slug: string;
  entries: FeedbackEntry[];
}

const linkDir = (): string => join(config.reviewState, 'gallery-links');
const grantDir = (): string => join(config.reviewState, 'gallery-grants');
const feedbackDir = (): string => join(config.reviewState, 'gallery-feedback');

function slugOf(value: unknown): string {
  if (typeof value !== 'string' || !gallerySlug.test(value)) throw new ReviewError('Unknown gallery.', 404);
  return value;
}

function readRecord(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function writeRecord(directory: string, name: string, value: object): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, name);
  const pending = `${file}.${process.pid}.tmp`;
  writeFileSync(pending, JSON.stringify(value), { mode: 0o600 });
  renameSync(pending, file);
}

function scoped(value: Record<string, unknown>, slug: string): boolean {
  return value['slug'] === slug && typeof value['root'] === 'string' && typeof value['repo'] === 'string' && scopeId.test(value['repo'])
    && typeof value['change'] === 'string' && scopeId.test(value['change']) && typeof value['dispatch'] === 'string';
}

function grantRecord(value: unknown, slug: string): value is GalleryGrant {
  return isRecord(value) && scoped(value, slug) && typeof value['granted'] === 'string';
}

function linkRecord(value: unknown, slug: string): value is GalleryLink {
  return isRecord(value) && scoped(value, slug) && typeof value['id'] === 'string' && feedbackId.test(value['id'])
    && recipientRecord({ dispatch: value['dispatch'], origin: value['origin'] }) && typeof value['linked'] === 'string';
}

function readGrant(slug: string): GalleryGrant | undefined {
  const value = readRecord(join(grantDir(), `${slugOf(slug)}.json`));
  return grantRecord(value, slug) ? value : undefined;
}

export function readLink(slug: string): GalleryLink | undefined {
  const value = readRecord(join(linkDir(), `${slugOf(slug)}.json`));
  return linkRecord(value, slug) ? value : undefined;
}

interface Publisher {
  key: { repo: string; change: string };
  recipient: ReviewRecipient;
}

// Runs on the host, from review-ticket --gallery: the coordinator's explicit choice of gallery for one dispatch.
// A later grant for the same gallery replaces it, which retires the earlier dispatch's link.
export function grantGallery(gallery: Gallery, publisher: Publisher): GalleryGrant {
  const grant: GalleryGrant = { slug: gallery.slug, root: gallery.root, repo: publisher.key.repo, change: publisher.key.change,
    dispatch: publisher.recipient.dispatch, granted: new Date().toISOString() };
  writeRecord(grantDir(), `${grant.slug}.json`, grant);
  return grant;
}

function sameScope(a: Omit<GalleryGrant, 'granted'>, b: Omit<GalleryGrant, 'granted'>): boolean {
  return a.root === b.root && a.repo === b.repo && a.change === b.change && a.dispatch === b.dispatch;
}

export function verifiedLink(slug: string): { link: GalleryLink; gallery: Gallery } | undefined {
  if (!gallerySlug.test(slug)) return undefined;
  const link = readLink(slug);
  const grant = readGrant(slug);
  const gallery = registered(slug);
  if (!link || !grant || !gallery) return undefined;
  if (gallery.root !== grant.root || !sameScope(link, grant)) return undefined;
  return { link, gallery };
}

const listeners = new Map<string, { id: string; dispatch: string; at: number }>();

export function listening(link: GalleryLink, now = Date.now()): boolean {
  const heard = listeners.get(link.slug);
  return heard?.id === link.id && heard.dispatch === link.dispatch && now - heard.at < listenWindow;
}

export function linkGallery(publisher: Publisher, value: unknown): object {
  if (!isRecord(value)) throw new ReviewError('Expected a gallery link request.');
  const slug = slugOf(value['slug']);
  const gallery = registered(slug);
  if (!gallery) throw new ReviewError('The hub has no gallery by that name. Run media-gallery serve first.', 404);
  const grant = readGrant(slug);
  const { dispatch, origin } = publisher.recipient;
  const asked = { root: gallery.root, repo: publisher.key.repo, change: publisher.key.change, dispatch };
  if (!grant || !sameScope({ slug, ...asked }, grant)) {
    throw new ReviewError('The host has not granted this gallery to this dispatch. Ask the coordinator for a ticket issued with --gallery for it.', 403);
  }
  const link: GalleryLink = { slug, ...asked, id: randomUUID(), origin, linked: new Date().toISOString() };
  writeRecord(linkDir(), `${slug}.json`, link);
  listeners.delete(slug);
  return { slug, scope: `${link.repo}/${link.change}`, title: gallery.read().title, page: `${origin}${feedbackPath(slug)}` };
}

export function feedbackPath(slug: string, id?: string): string {
  return `/gallery-feedback/${slug}/${id === undefined ? '' : `#feedback-${id}`}`;
}

function itemRecord(value: unknown): value is FeedbackItem {
  return isRecord(value) && typeof value['id'] === 'string' && typeof value['rev'] === 'string' && typeof value['name'] === 'string'
    && typeof value['caption'] === 'string' && typeof value['comment'] === 'string' && isShapes(value['shapes']);
}

function entryRecord(value: unknown): value is FeedbackEntry {
  return isRecord(value) && typeof value['id'] === 'string' && feedbackId.test(value['id']) && typeof value['at'] === 'string'
    && typeof value['message'] === 'string' && Array.isArray(value['items']) && value['items'].every(itemRecord)
    && recipientRecord(value['recipient']) && (value['delivery'] === undefined || deliveryRecord(value['delivery']));
}

function readFeedback(slug: string): FeedbackFile {
  const value = readRecord(join(feedbackDir(), `${slugOf(slug)}.json`));
  if (value === undefined) return { slug, entries: [] };
  if (!isRecord(value) || value['slug'] !== slug || !Array.isArray(value['entries']) || !value['entries'].every(entryRecord)) {
    throw new Error(`invalid gallery feedback: ${slug}`);
  }
  return { slug, entries: value['entries'] };
}

function writeFeedback(file: FeedbackFile): void {
  writeRecord(feedbackDir(), `${file.slug}.json`, file);
}

function text(value: unknown, field: string, max: number): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > max) throw new ReviewError(`${field} must be text of at most ${max} characters.`);
  return value.trim();
}

function feedbackItems(gallery: Gallery, value: unknown): FeedbackItem[] {
  if (!Array.isArray(value) || value.length > itemLimit) throw new ReviewError(`Send feedback on at most ${itemLimit} items.`);
  const items = gallery.read().items;
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry['id'] !== 'string') throw new ReviewError('Each feedback item names a gallery item.');
    const item = items.find(candidate => candidate.id === entry['id']);
    if (seen.has(entry['id'])) throw new ReviewError(`#${entry['id']} is listed twice; send each item once.`);
    if (!item) throw new ReviewError(`#${entry['id']} is not in this gallery.`);
    seen.add(item.id);
    let rev: string;
    try {
      const stat = statSync(item.path, { bigint: true });
      rev = revision(stat.mtimeNs, stat.size);
    } catch {
      throw new ReviewError(`#${item.id}'s file is missing.`, 409);
    }
    if (entry['rev'] !== rev) {
      throw new ReviewError(`#${item.id} was re-rendered after you marked it. Reload the gallery and check your marks.`, 409);
    }
    let shapes: Shape[];
    try {
      shapes = parseShapes(entry['shapes']);
    } catch (error) {
      if (error instanceof ShapeError) throw new ReviewError(error.message);
      throw error;
    }
    const comment = text(entry['comment'], 'A comment', textLimit);
    return { id: item.id, rev, name: basename(item.path), caption: item.caption ?? '', comment, shapes };
  });
}

function checkTotalText(message: string, items: FeedbackItem[]): void {
  const notes = items.flatMap(item => item.shapes).reduce((sum, shape) => sum + (shape.type === 'note' ? shape.text.length : 0), 0);
  const total = message.length + items.reduce((sum, item) => sum + item.comment.length, 0) + notes;
  if (total > totalTextLimit) {
    throw new ReviewError(`${feedbackTooLarge} This has ${total} across the message, comments and notes.`, 413);
  }
}

const itemKeys = (entry: FeedbackEntry): string[] => entry.items.map(item => draftKey(item));
interface SentKey { entry: string; key: string }

// The page names the link it showed the human; a relink since then means a different recipient, so refuse rather than
// send to an agent the human never saw. Call it again right before saving: it reads the records afresh.
export function checkedRecipient(slug: string, expected: unknown, now = Date.now()): { link: GalleryLink; gallery: Gallery } {
  const verified = verifiedLink(slugOf(slug));
  if (!verified) throw new ReviewError('This gallery is not linked to an agent the host authorized. Copy the feedback instead.', 409);
  const { link } = verified;
  if (expected !== link.id) throw new ReviewError('The agent receiving this gallery\'s feedback changed. Reload to see who will receive it.', 409);
  if (!listening(link, now)) throw new ReviewError('The agent isn\'t listening for feedback right now. Copy the feedback instead, or try again later.', 503);
  return verified;
}

const sameRecipient = (a: GalleryLink, b: GalleryLink): boolean => a.id === b.id && a.origin === b.origin && sameScope(a, b);

// confirmed is the link the caller already checked with Orca; the feedback is saved only for that same recipient.
export function sendFeedback(slug: string, value: unknown, confirmed?: GalleryLink): { created: boolean; entry: ReturnType<typeof publicEntry> } {
  if (!isRecord(value)) throw new ReviewError('Expected gallery feedback.');
  const recipient = (expected: GalleryLink | undefined): { link: GalleryLink; gallery: Gallery } => {
    const verified = checkedRecipient(slug, value['link']);
    if (expected && !sameRecipient(expected, verified.link)) {
      throw new ReviewError('The agent receiving this gallery\'s feedback changed. Reload to see who will receive it.', 409);
    }
    return verified;
  };
  const first = recipient(confirmed);
  const { gallery } = first;
  const message = text(value['message'], 'The message', textLimit);
  const items = feedbackItems(gallery, value['items'] ?? []);
  if (message === '' && !items.some(item => item.comment !== '' || item.shapes.length > 0)) {
    throw new ReviewError('Write a message or mark an item before sending.');
  }
  checkTotalText(message, items);
  // Read the link and grant again after checking the items, which another process may have changed meanwhile.
  const { link } = recipient(first.link);
  const submission = typeof value['submission'] === 'string' && feedbackId.test(value['submission']) ? value['submission'] : undefined;
  const file = readFeedback(slug);
  const keys = JSON.stringify(items.map(item => draftKey(item)));
  const now = Date.now();
  // A retry carries the same submission; identical content is a double send only while the first is still pending or
  // recent, so a deliberate resend later reaches the agent again.
  const earlier = file.entries.find(entry => entry.link === link.id && ((submission !== undefined && entry.submission === submission)
    || (entry.message === message && JSON.stringify(itemKeys(entry)) === keys
      && (entry.delivery?.state === 'pending' || now - Date.parse(entry.at) < resendWindow))));
  if (earlier) return { created: false, entry: publicEntry(earlier) };
  const at = new Date().toISOString();
  const entry: FeedbackEntry = {
    id: randomUUID(), at, message, items, recipient: { dispatch: link.dispatch, origin: link.origin }, delivery: pendingDelivery(at),
    scope: `${link.repo}/${link.change}`, link: link.id, ...(submission !== undefined && { submission }),
  };
  file.entries.push(entry);
  writeFeedback(file);
  return { created: true, entry: publicEntry(entry) };
}

function publicEntry({ recipient, delivery, scope, link: _link, submission: _submission, ...entry }: FeedbackEntry) {
  return { ...entry, to: scope ?? null, notice: publicDelivery({ id: entry.id, recipient, delivery }) };
}

export function publicFeedback(slug: string): object {
  const verified = verifiedLink(slugOf(slug));
  const gallery = registered(slug);
  const entries = readFeedback(slug).entries;
  if (!gallery && entries.length === 0) throw new ReviewError('Unknown gallery.', 404);
  const shown = verified?.gallery ?? gallery;
  return {
    slug,
    title: shown?.read().title ?? slug,
    items: shown?.view().items.map(({ id, name, caption, kind, v, size }) =>
      ({ id, name, caption, kind, rev: size === null ? null : revision(BigInt(v), BigInt(size)) })) ?? [],
    link: verified ? { id: verified.link.id, scope: `${verified.link.repo}/${verified.link.change}`, listening: listening(verified.link) } : null,
    entries: entries.map(publicEntry),
  };
}

export function feedbackResult(slug: string, id: string): object | undefined {
  const entry = readFeedback(slugOf(slug)).entries.find(candidate => candidate.id === id);
  return entry && { ...publicEntry(entry), text: feedbackMessage(slug, entry).body };
}

// What the plain-HTTP gallery page may know: who would receive feedback, whether they're listening, and keys for the
// drafts the hub has saved with the entry that saved each, so the page can drop exactly those. No dispatch, ticket or reviewer key.
export function feedbackLink(slug: string): { slug: string; sent: SentKey[]; id?: string; scope?: string; origin?: string; listening?: boolean } | undefined {
  if (!gallerySlug.test(slug)) return undefined;
  const verified = verifiedLink(slug);
  const sent = readFeedback(slug).entries.slice(-sentLimit).flatMap(entry => itemKeys(entry).map(key => ({ entry: entry.id, key })));
  if (!verified && sent.length === 0) return undefined;
  if (!verified) return { slug, sent };
  const { link } = verified;
  return { slug, sent, id: link.id, scope: `${link.repo}/${link.change}`, origin: link.origin, listening: listening(link) };
}

// A pending poll from the linked dispatch's watcher is what shows the agent is listening.
export function pollFeedback(slug: string, publisher: Publisher): { state: 'linked'; pending: string[] } | { state: 'closed' } {
  const verified = verifiedLink(slugOf(slug));
  const { dispatch } = publisher.recipient;
  if (!verified) return { state: 'closed' };
  const { link } = verified;
  if (link.dispatch !== dispatch || link.repo !== publisher.key.repo || link.change !== publisher.key.change) return { state: 'closed' };
  listeners.set(slug, { id: link.id, dispatch, at: Date.now() });
  return { state: 'linked', pending: pendingFeedback(slug, dispatch) };
}

function pendingFeedback(slug: string, dispatch: string): string[] {
  return readFeedback(slugOf(slug)).entries
    .filter(entry => entry.recipient.dispatch === dispatch && entry.delivery?.state === 'pending')
    .map(entry => entry.id);
}

function feedbackMessage(slug: string, entry: FeedbackEntry): { subject: string; body: string } {
  const lines = [`Gallery feedback${entry.scope === undefined ? '' : ` for ${entry.scope}`}: ${entry.recipient.origin}${feedbackPath(slug, entry.id)}`];
  if (entry.message !== '') lines.push(`Message: ${entry.message}`);
  for (const item of entry.items.slice(0, 20)) {
    const label = item.caption === '' ? item.name : `${item.name} (${item.caption})`;
    lines.push(`#${item.id} ${label}, revision ${item.rev}${item.comment === '' ? '' : `: ${item.comment}`}`);
    lines.push(...marksText(item.shapes, '  ', 12));
  }
  if (entry.items.length > 20) lines.push(`${entry.items.length - 20} more items on the feedback page`);
  lines.push(`Full record: media-gallery feedback-result ${slug}/${entry.id}`);
  return { subject: 'Gallery feedback', body: lines.join('\n') };
}

function feedbackSlugs(): string[] {
  try {
    return readdirSync(feedbackDir()).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))
      .filter(name => gallerySlug.test(name));
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
}

export const feedbackNotices: NoticeSource = {
  name: 'gallery feedback',
  containers: feedbackSlugs,
  open: slug => {
    const file = readFeedback(slug);
    const entry = (candidate: NoticeEntry): FeedbackEntry | undefined => file.entries.find(found => found === candidate);
    return {
      entries: file.entries,
      save: () => { writeFeedback(file); },
      raised: candidate => entry(candidate)?.at,
      message: candidate => {
        const found = entry(candidate);
        if (!found) throw new ReviewError('Feedback not found.', 404);
        return feedbackMessage(slug, found);
      },
    };
  },
};

export function feedbackReceipt(value: string): { slug: string; id: string } {
  const [slug, id, extra] = value.split('/');
  if (slug === undefined || !gallerySlug.test(slug) || id === undefined || !feedbackId.test(id) || extra !== undefined) {
    throw new ReviewError('Expected feedback in slug/id form.');
  }
  return { slug, id };
}
