import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isShapes, marksText, parseShapes, ShapeError } from './annotations.ts';
import type { Shape } from './annotations.ts';
import { config, GalleryError } from './config.ts';
import { parseGeneration, storedGeneration } from './generation.ts';
import type { Generation } from './generation.ts';
import { hasCode, isRecord } from './manifest.ts';
import { clipTimeline, contentType } from './media.ts';
import type { Kind } from './manifest.ts';
import { deliveryRecord, pendingDelivery, publicDelivery, recipientRecord } from './notices.ts';
import type { Delivery, NoticeEntry, NoticeSource, ReviewRecipient } from './notices.ts';
import { ReviewError } from './review-error.ts';

export { ReviewError } from './review-error.ts';
export { dispatchId, receiptLedger, recipientRecord, scopedRequestId } from './notices.ts';
export type { ReviewRecipient } from './notices.ts';

export interface ChangeKey {
  repo: string;
  change: string;
}

interface ReviewAsset {
  file: string;
  name: string;
  kind: Kind;
  generation?: unknown;
}

interface ReviewOption {
  id: string;
  label: string;
  text: string;
  assets: ReviewAsset[];
}

type Choice = { kind: 'approved'; option: string; feedback: string }
  | { kind: 'changes'; preferred: string | null; feedback: string };
// notes lists the notes the reviewer had saved when deciding, so the notice stays the same if more are added later.
type Decision = Choice & { at: string; notes?: string[] };

interface FrameNote {
  id: string;
  option: string;
  asset: string;
  time?: number;
  text: string;
  shapes?: Shape[];
}

interface Round {
  id: string;
  title: string;
  text: string;
  submitted: string;
  options: ReviewOption[];
  decision: Decision | null;
  notes: FrameNote[];
  recipient?: ReviewRecipient;
  delivery?: Delivery;
}

export interface Review extends ChangeKey {
  rounds: Round[];
}

export interface ReviewSummary extends ChangeKey {
  title: string;
  round: string;
  submitted: string;
  status: 'pending' | Choice['kind'];
}

const identifier = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const roundId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const assetFile = /^\d+-\d+\.[a-z0-9]{1,8}$/u;

export function reviewKey(repo: unknown, change: unknown): ChangeKey {
  if (!validId(repo) || !validId(change)) throw new ReviewError('Use lowercase letters, digits and hyphens for repo and change.');
  return { repo, change };
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value);
}

function string(value: unknown, field: string, max: number, kind: 'required' | 'optional' = 'required'): string {
  const required = kind === 'required';
  if (!required && value === undefined) return '';
  if (typeof value !== 'string' || value.length > max || (required && value.trim() === '')) {
    throw new ReviewError(`${field} must be ${required ? 'nonempty ' : ''}text of at most ${max} characters.`);
  }
  return value.trim();
}

function entries(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) {
    throw new ReviewError(`${field} must contain between 1 and ${max} entries.`);
  }
  return value;
}

interface Submission<T> {
  key: ChangeKey;
  title: string;
  text: string;
  previous: string | undefined;
  options: (Omit<ReviewOption, 'assets'> & { assets: T[] })[];
}

export function submissionGeneration(value: unknown, where: string): Generation | undefined {
  try {
    return parseGeneration(value, where);
  } catch (error) {
    if (error instanceof GalleryError) throw new ReviewError(error.message);
    throw error;
  }
}

export function parseSubmission<T>(value: unknown, asset: (input: unknown, generation: Generation | undefined) => T): Submission<T> {
  if (!isRecord(value)) throw new ReviewError('Expected a JSON review submission.');
  const key = reviewKey(value['repo'], value['change']);
  const options = entries(value['options'], 'options', 16).map(option => {
    if (!isRecord(option) || !validId(option['id'])) throw new ReviewError('Each option needs a lowercase id.');
    const generation = submissionGeneration(option['generation'], `option ${option['id']}`);
    return {
      id: option['id'],
      label: string(option['label'], 'option label', 160),
      text: string(option['text'], 'option text', 8000, 'optional'),
      assets: entries(option['assets'], 'option assets', 16).map(entry => asset(entry, generation)),
    };
  });
  if (new Set(options.map(option => option.id)).size !== options.length) throw new ReviewError('Option ids must be unique.');
  const previous = value['previous'];
  if (previous !== undefined && (typeof previous !== 'string' || !roundId.test(previous))) {
    throw new ReviewError('Previous must be the round ID from the change request.');
  }
  return { key, title: string(value['title'], 'title', 160), text: string(value['text'], 'round text', 8000, 'optional'), previous, options };
}

const state = (): string => join(config.reviewState, 'reviews');
const changeDir = ({ repo, change }: ChangeKey): string => join(state(), repo, change);

export function reviewPath(key: ChangeKey, round?: string): string {
  return `/reviews/${key.repo}/${key.change}/${round === undefined ? '' : `#round-${round}`}`;
}

function manifestFile(key: ChangeKey): string {
  return join(changeDir(key), 'review.json');
}

function reviewAssetRecord(value: unknown): value is ReviewAsset {
  return isRecord(value) && typeof value['file'] === 'string' && assetFile.test(value['file'])
    && typeof value['name'] === 'string' && (value['kind'] === 'image' || value['kind'] === 'video');
}

function reviewOptionRecord(value: unknown): value is ReviewOption {
  return isRecord(value) && validId(value['id']) && typeof value['label'] === 'string' && typeof value['text'] === 'string'
    && Array.isArray(value['assets']) && value['assets'].length > 0 && value['assets'].every(reviewAssetRecord);
}

function frameNoteRecord(value: unknown): value is FrameNote {
  return isRecord(value) && typeof value['id'] === 'string' && roundId.test(value['id'])
    && validId(value['option']) && typeof value['asset'] === 'string' && assetFile.test(value['asset'])
    && (value['time'] === undefined || (typeof value['time'] === 'number' && Number.isFinite(value['time'])))
    && typeof value['text'] === 'string' && (value['shapes'] === undefined || isShapes(value['shapes']));
}

function decisionRecord(value: unknown): value is Decision {
  if (!isRecord(value) || typeof value['at'] !== 'string' || typeof value['feedback'] !== 'string') return false;
  const notes = value['notes'];
  if (notes !== undefined && !(Array.isArray(notes) && notes.every(id => typeof id === 'string' && roundId.test(id)))) return false;
  return value['kind'] === 'approved' ? validId(value['option'])
    : value['kind'] === 'changes' && (value['preferred'] === null || validId(value['preferred']));
}

function roundRecord(value: unknown): value is Round {
  return isRecord(value) && typeof value['id'] === 'string' && roundId.test(value['id'])
    && typeof value['title'] === 'string' && typeof value['text'] === 'string' && typeof value['submitted'] === 'string'
    && Array.isArray(value['options']) && value['options'].length > 0 && value['options'].every(reviewOptionRecord)
    && (value['decision'] === null || decisionRecord(value['decision']))
    && (value['recipient'] === undefined || recipientRecord(value['recipient']))
    && (value['delivery'] === undefined || deliveryRecord(value['delivery']))
    && Array.isArray(value['notes']) && value['notes'].every(frameNoteRecord);
}

function reviewRecord(value: unknown): value is Review {
  return isRecord(value) && validId(value['repo']) && validId(value['change'])
    && Array.isArray(value['rounds']) && value['rounds'].length > 0 && value['rounds'].every(roundRecord);
}

export function readReview(key: ChangeKey): Review | undefined {
  try {
    const review: unknown = JSON.parse(readFileSync(manifestFile(key), 'utf8'));
    if (!reviewRecord(review) || review.repo !== key.repo || review.change !== key.change) {
      throw new Error(`invalid review manifest: ${manifestFile(key)}`);
    }
    return review;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function decisionNotes(round: Round): FrameNote[] {
  const included = round.decision?.notes;
  return included === undefined ? [] : round.notes.filter(note => included.includes(note.id));
}

function roundResult(round: Round) {
  const choice = round.decision;
  const selected = choice?.kind === 'approved' ? choice.option : choice?.preferred;
  const { identity, ...delivery } = round.delivery ?? {};
  const notes = decisionNotes(round);
  return {
    title: round.title,
    decision: choice,
    label: round.options.find(option => option.id === selected)?.label,
    delivery: round.delivery
      ? { ...delivery, ...(identity && { requestId: identity.requestId }) }
      : { state: round.recipient === undefined ? 'unregistered' : 'waiting' },
    ...(notes.length > 0 && { notes }),
  };
}

export function reviewResult(key: ChangeKey, id: string): ReturnType<typeof roundResult> | undefined {
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  return round === undefined ? undefined : roundResult(round);
}

export function publicReview(key: ChangeKey): object | undefined {
  const review = readReview(key);
  if (review === undefined) return undefined;
  return {
    ...review,
    rounds: review.rounds.map(({ recipient: _recipient, delivery: _delivery, options, ...round }) => ({
      ...round,
      options: options.map(option => ({ ...option, assets: option.assets.map(({ generation, ...asset }) =>
        ({ ...asset, ...storedGeneration(generation, `round ${round.id} ${asset.name}`) })) })),
      notice: publicDelivery({ id: round.id, recipient: _recipient, delivery: _delivery }),
    })),
  };
}

function writeReview(key: ChangeKey, review: Review): void {
  const file = manifestFile(key);
  const pending = `${file}.tmp`;
  writeFileSync(pending, JSON.stringify(review));
  renameSync(pending, file);
}

export function uploadedAsset(name: string, index: string, generation?: Generation): ReviewAsset {
  const file = `${index}${extname(name).toLowerCase()}`;
  const type = contentType(file);
  const kind = type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : undefined;
  if (!assetFile.test(file) || kind === undefined) throw new ReviewError(`Unsupported review asset: ${name}`);
  return { file, name, kind, ...(generation && { generation }) };
}

export interface IncomingAsset {
  name: string;
  size: number;
  generation?: Generation | undefined;
}

interface Upload {
  draft: Submission<IncomingAsset>;
  recipient: ReviewRecipient;
  save: (path: string, size: number) => Promise<void>;
  finish: () => Promise<void>;
}

function nextRound(draft: Upload['draft']): Review {
  const { key, previous } = draft;
  const review = readReview(key) ?? { ...key, rounds: [] };
  const latest = review.rounds.at(-1);
  if (latest?.id !== previous || (latest !== undefined && latest.decision?.kind !== 'changes')) {
    throw new ReviewError('A revision must name the latest round with a request for changes in previous.', 409);
  }
  return review;
}

function publish(draft: Upload['draft'], round: Round, stage: string): void {
  const review = nextRound(draft);
  const folder = changeDir(draft.key);
  mkdirSync(folder, { recursive: true });
  const destination = join(folder, round.id);
  renameSync(stage, destination);
  try {
    review.rounds.push(round);
    writeReview(draft.key, review);
  } catch (error) {
    renameSync(destination, stage);
    throw error;
  }
}

export async function storeReview({ draft, recipient, save, finish }: Upload): Promise<{ key: ChangeKey; round: string }> {
  nextRound(draft);
  await mkdir(state(), { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(state(), '.submit-'));
  const { key, title, text, options } = draft;
  const round: Round = { id: randomUUID(), title, text, submitted: '', options: [], decision: null, notes: [], recipient };
  try {
    for (const [index, { assets, ...option }] of options.entries()) {
      const captured: ReviewAsset[] = [];
      for (const [assetIndex, asset] of assets.entries()) {
        const entry = uploadedAsset(asset.name, `${index}-${assetIndex}`, asset.generation);
        await save(join(stage, entry.file), asset.size);
        captured.push(entry);
      }
      round.options.push({ ...option, assets: captured });
    }
    await finish();
    round.submitted = new Date().toISOString();
    publish(draft, round, stage);
    return { key, round: round.id };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function directories(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory() && validId(entry.name)).map(entry => entry.name);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
}

function* storedReviews(): Generator<Review> {
  for (const repo of directories(state())) {
    for (const change of directories(join(state(), repo))) {
      const review = readReview({ repo, change });
      if (review !== undefined) yield review;
    }
  }
}

export function reviewIndex(): ReviewSummary[] {
  const changes: ReviewSummary[] = [];
  for (const { repo, change, rounds } of storedReviews()) {
    const latest = rounds.at(-1);
    if (!latest) continue;
    changes.push({
      repo, change, title: latest.title, round: latest.id, submitted: latest.submitted,
      status: latest.decision?.kind ?? 'pending',
    });
  }
  return changes.sort((first, second) => first.submitted.localeCompare(second.submitted));
}

function currentOption(round: Round, id: unknown): ReviewOption {
  const option = round.options.find(entry => entry.id === id);
  if (!option) throw new ReviewError('Select an option from this round.');
  return option;
}

function parseChoice(value: unknown, round: Round): Choice {
  if (!isRecord(value)) throw new ReviewError('Expected a review decision.');
  const kind = value['kind'];
  if (kind === 'approved') {
    return { kind, option: currentOption(round, value['option']).id, feedback: string(value['feedback'], 'feedback', 8000, 'optional') };
  }
  if (kind === 'changes') {
    const preferred = value['preferred'];
    return {
      kind, preferred: preferred === undefined || preferred === null ? null : currentOption(round, preferred).id,
      feedback: string(value['feedback'], 'feedback', 8000),
    };
  }
  throw new ReviewError('Select Approve or Request changes.');
}

export function decideReview(key: ChangeKey, id: string, value: unknown): Decision {
  const review = readReview(key);
  const round = review?.rounds.at(-1);
  if (!review || !round) throw new ReviewError('Review not found.', 404);
  if (round.id !== id || round.decision) throw new ReviewError('This round has already been reviewed or replaced.', 409);
  round.decision = { ...parseChoice(value, round), at: new Date().toISOString(), notes: round.notes.map(note => note.id) };
  if (round.recipient !== undefined) round.delivery = round.recipient.sender === undefined
    ? pendingDelivery(round.decision.at) : { state: 'pending', attempts: 0, next: Date.now(), mayHaveSent: false };
  writeReview(key, review);
  return round.decision;
}

export function reviewAsset(key: ChangeKey, id: string, file: string): { path: string; asset: ReviewAsset } | undefined {
  if (!roundId.test(id) || !assetFile.test(file)) return undefined;
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  const asset = round?.options.flatMap(option => option.assets).find(entry => entry.file === file);
  return asset && { path: join(changeDir(key), id, file), asset };
}

function noteShapes(value: unknown): Shape[] {
  try {
    return parseShapes(value);
  } catch (error) {
    if (error instanceof ShapeError) throw new ReviewError(error.message);
    throw error;
  }
}

async function noteTime(path: string, kind: ReviewAsset['kind'], time: unknown): Promise<number | undefined> {
  if (kind === 'image') {
    if (time !== undefined) throw new ReviewError('An image note has no frame time.');
    return undefined;
  }
  if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) throw new ReviewError('Invalid frame time.');
  const timeline = await clipTimeline(path);
  if (timeline === undefined || time < timeline.start || time >= timeline.end) {
    throw new ReviewError('Frame time must fall within the clip’s video timeline.');
  }
  return time;
}

export async function addFrameNote(key: ChangeKey, id: string, value: unknown): Promise<FrameNote> {
  if (!isRecord(value)) throw new ReviewError('Expected a frame note.');
  const shapes = noteShapes(value['shapes']);
  const text = string(value['text'], 'note', 8000, shapes.length ? 'optional' : 'required');
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  if (!round) throw new ReviewError('Round not found.', 404);
  const option = currentOption(round, value['option']);
  const asset = option.assets.find(entry => entry.file === value['asset']);
  if (!asset) throw new ReviewError('Select media from this option.');
  const time = await noteTime(join(changeDir(key), id, asset.file), asset.kind, value['time']);
  if (asset.kind === 'image' && !shapes.length) throw new ReviewError('Mark the image before saving a note on it.');

  const review = readReview(key);
  const current = review?.rounds.find(entry => entry.id === id);
  if (!review || !current) throw new ReviewError('Round not found.', 404);
  const note: FrameNote = { id: randomUUID(), option: option.id, asset: asset.file, text,
    ...(time !== undefined && { time }), ...(shapes.length > 0 && { shapes }) };
  current.notes.push(note);
  writeReview(key, review);
  return note;
}

function noteLine(round: Round, note: FrameNote, link: string): string {
  const option = round.options.find(entry => entry.id === note.option);
  const asset = option?.assets.find(entry => entry.file === note.asset);
  const where = [option?.label, asset?.name, note.time === undefined ? undefined : `${note.time.toFixed(3)} s`].filter(Boolean).join(' · ');
  const marks = marksText(note.shapes ?? [], '\n    ').join('');
  return `\n  - ${where}${note.text === '' ? '' : `: ${note.text}`} (${link}#note-${note.id})${marks}`;
}

function workerMessage(key: ChangeKey, round: Round, decision: Decision): { subject: string; body: string } {
  const approved = decision.kind === 'approved';
  const label = roundResult(round).label;
  const selected = label === undefined ? '' : `\n${approved ? 'Approved option' : 'Preferred starting option'}: ${label}`;
  const feedback = decision.feedback === '' ? '' : `\nFeedback: ${decision.feedback}`;
  const link = `${round.recipient?.origin ?? ''}${reviewPath(key)}`;
  const notes = decisionNotes(round);
  const shown = notes.slice(0, 12).map(note => noteLine(round, note, link)).join('');
  const more = notes.length > 12 ? `\n  - ${notes.length - 12} more on the review page` : '';
  return {
    subject: approved ? 'Gallery review approved' : 'Gallery changes requested',
    body: `Review: ${round.recipient?.origin ?? ''}${reviewPath(key, round.id)}${selected}${feedback}${notes.length ? `\nNotes:${shown}${more}` : ''}`,
  };
}

function reviewContainer(container: string): ChangeKey {
  const [repo, change] = container.split('/');
  return reviewKey(repo, change);
}

export const reviewNotices: NoticeSource = {
  name: 'review',
  *containers() {
    for (const review of storedReviews()) yield `${review.repo}/${review.change}`;
  },
  open: container => {
    const key = reviewContainer(container);
    const review = readReview(key);
    if (!review) return undefined;
    const round = (entry: NoticeEntry): Round | undefined => review.rounds.find(candidate => candidate === entry);
    return {
      entries: review.rounds,
      save: () => { writeReview(key, review); },
      raised: entry => round(entry)?.decision?.at,
      message: entry => {
        const found = round(entry);
        if (!found?.decision) throw new ReviewError('This round is waiting for a decision.', 409);
        return workerMessage(key, found, found.decision);
      },
    };
  },
};

export function reviewContainerOf(key: ChangeKey): string {
  return `${key.repo}/${key.change}`;
}
