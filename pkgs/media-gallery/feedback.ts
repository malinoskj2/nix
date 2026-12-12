import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describeShape, isShapes, parseShapes, ShapeError } from './annotations.ts';
import type { Shape } from './annotations.ts';
import { config } from './config.ts';
import { hasCode, isRecord, registered, revision } from './manifest.ts';
import { deliveryRecord, pendingDelivery, publicDelivery, recipientRecord } from './notices.ts';
import type { Delivery, NoticeEntry, NoticeSource, ReviewRecipient } from './notices.ts';
import { ReviewError } from './review-error.ts';

export const gallerySlug = /^\w[\w.-]{0,127}$/u;
const feedbackId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const scopeId = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const itemLimit = 50;
const textLimit = 8000;

// Feedback goes only to the dispatch named in the host-issued ticket that linked the gallery, never to anything
// the gallery's own files say.
interface GalleryLink {
  slug: string;
  repo: string;
  change: string;
  dispatch: string;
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
}

interface FeedbackFile {
  slug: string;
  entries: FeedbackEntry[];
}

const linkDir = (): string => join(config.reviewState, 'gallery-links');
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

function linkRecord(value: unknown, slug: string): value is GalleryLink {
  return isRecord(value) && value['slug'] === slug && typeof value['repo'] === 'string' && scopeId.test(value['repo'])
    && typeof value['change'] === 'string' && scopeId.test(value['change'])
    && recipientRecord({ dispatch: value['dispatch'], origin: value['origin'] }) && typeof value['linked'] === 'string';
}

export function readLink(slug: string): GalleryLink | undefined {
  const value = readRecord(join(linkDir(), `${slugOf(slug)}.json`));
  if (value === undefined) return undefined;
  if (!linkRecord(value, slug)) throw new Error(`invalid gallery link: ${slug}`);
  return value;
}

interface Publisher {
  key: { repo: string; change: string };
  recipient: ReviewRecipient;
}

export async function linkGallery(publisher: Publisher, value: unknown, active: (dispatch: string) => Promise<boolean>): Promise<object> {
  if (!isRecord(value)) throw new ReviewError('Expected a gallery link request.');
  const slug = slugOf(value['slug']);
  const gallery = registered(slug);
  if (!gallery) throw new ReviewError('The hub has no gallery by that name. Run media-gallery serve first.', 404);
  const current = readLink(slug);
  const { dispatch, origin } = publisher.recipient;
  if (current && current.dispatch !== dispatch && await active(current.dispatch)) {
    throw new ReviewError('Another active dispatch has linked this gallery.', 409);
  }
  const link: GalleryLink = { slug, repo: publisher.key.repo, change: publisher.key.change, dispatch, origin, linked: new Date().toISOString() };
  writeRecord(linkDir(), `${slug}.json`, link);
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

function feedbackItems(slug: string, value: unknown): FeedbackItem[] {
  if (!Array.isArray(value) || value.length > itemLimit) throw new ReviewError(`Send feedback on at most ${itemLimit} items.`);
  const gallery = registered(slug);
  if (!gallery) throw new ReviewError('The hub has no gallery by that name.', 404);
  const items = gallery.read().items;
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry['id'] !== 'string') throw new ReviewError('Each feedback item names a gallery item.');
    const item = items.find(candidate => candidate.id === entry['id']);
    if (!item || seen.has(item.id)) throw new ReviewError(`#${entry['id']} is not in this gallery.`);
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

export function sendFeedback(slug: string, value: unknown): ReturnType<typeof publicEntry> {
  if (!isRecord(value)) throw new ReviewError('Expected gallery feedback.');
  const link = readLink(slugOf(slug));
  if (!link) throw new ReviewError('This gallery is not linked to an agent. Copy the feedback instead.', 409);
  const message = text(value['message'], 'The message', textLimit);
  const items = feedbackItems(slug, value['items'] ?? []);
  if (message === '' && !items.some(item => item.comment !== '' || item.shapes.length > 0)) {
    throw new ReviewError('Write a message or mark an item before sending.');
  }
  const at = new Date().toISOString();
  const entry: FeedbackEntry = {
    id: randomUUID(), at, message, items, recipient: { dispatch: link.dispatch, origin: link.origin }, delivery: pendingDelivery(at),
  };
  const file = readFeedback(slug);
  file.entries.push(entry);
  writeFeedback(file);
  return publicEntry(entry);
}

function publicEntry({ recipient: _recipient, delivery: _delivery, ...entry }: FeedbackEntry) {
  return { ...entry, notice: publicDelivery({ id: entry.id, recipient: _recipient, delivery: _delivery }) };
}

export function publicFeedback(slug: string): object {
  const gallery = registered(slugOf(slug));
  const link = readLink(slug);
  if (!gallery && !link) throw new ReviewError('Unknown gallery.', 404);
  return {
    slug,
    title: gallery?.read().title ?? slug,
    items: gallery?.view().items.map(({ id, name, caption, kind, v, size }) =>
      ({ id, name, caption, kind, rev: size === null ? null : revision(BigInt(v), BigInt(size)) })) ?? [],
    link: link ? { scope: `${link.repo}/${link.change}` } : null,
    entries: readFeedback(slug).entries.map(publicEntry),
  };
}

export function feedbackResult(slug: string, id: string): object | undefined {
  const entry = readFeedback(slugOf(slug)).entries.find(candidate => candidate.id === id);
  return entry && { ...publicEntry(entry), text: feedbackMessage(slug, entry).body };
}

export function feedbackLink(slug: string): { scope: string; origin: string } | undefined {
  try {
    const link = readLink(slug);
    return link && { scope: `${link.repo}/${link.change}`, origin: link.origin };
  } catch (error) {
    if (error instanceof ReviewError) return undefined;
    throw error;
  }
}

export function pendingFeedback(slug: string, dispatch: string): string[] {
  return readFeedback(slugOf(slug)).entries
    .filter(entry => entry.recipient.dispatch === dispatch && entry.delivery?.state === 'pending')
    .map(entry => entry.id);
}

function feedbackMessage(slug: string, entry: FeedbackEntry): { subject: string; body: string } {
  const lines = [`Gallery feedback: ${entry.recipient.origin}${feedbackPath(slug, entry.id)}`];
  if (entry.message !== '') lines.push(`Message: ${entry.message}`);
  for (const item of entry.items.slice(0, 20)) {
    const label = item.caption === '' ? item.name : `${item.name} (${item.caption})`;
    lines.push(`#${item.id} ${label}, revision ${item.rev}${item.comment === '' ? '' : `: ${item.comment}`}`);
    for (const shape of item.shapes.slice(0, 12)) lines.push(`  - ${describeShape(shape)}`);
    if (item.shapes.length > 12) lines.push(`  - ${item.shapes.length - 12} more marks`);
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
