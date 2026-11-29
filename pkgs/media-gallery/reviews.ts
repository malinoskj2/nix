import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { config, GalleryError } from './config.ts';
import { hasCode, isRecord } from './manifest.ts';
import { clipTimeline, contentType } from './media.ts';
import type { Kind } from './manifest.ts';

export interface ChangeKey {
  repo: string;
  change: string;
}

interface ReviewAsset {
  file: string;
  name: string;
  kind: Kind;
}

interface ReviewOption {
  id: string;
  label: string;
  text: string;
  assets: ReviewAsset[];
}

type Choice = { kind: 'approved'; option: string; feedback: string }
  | { kind: 'changes'; preferred: string | null; feedback: string };
type Decision = Choice & { at: string };

export interface ReviewRecipient {
  dispatch: string;
  sender?: string;
  origin: string;
}

type NoticeMailType = 'question' | 'escalation';
interface NoticeIdentity { requestId: string; ledger: string }
type Delivery = { identity?: NoticeIdentity | undefined } & ({ state: 'pending'; attempts: number; next: number; mayHaveSent?: boolean; mailType?: NoticeMailType; error?: string }
  | { state: 'delivered'; attempts: number; message: string }
  | { state: 'undeliverable' | 'unknown'; attempts: number; error: string });

interface FrameNote {
  id: string;
  option: string;
  asset: string;
  time: number;
  text: string;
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

export class ReviewError extends GalleryError {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const deliveryWindow = 24 * 60 * 60_000;
const identifier = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const roundId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const receiptLedger = /^[0-9a-f]{64}$/u;
export const scopedRequestId = /^[0-9a-f]{8}-6d67-f[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const assetFile = /^\d+-\d+\.[a-z0-9]{1,8}$/u;
export const dispatchId = /^ctx_[a-z0-9]+$/u;

export function recipientRecord(value: unknown): value is ReviewRecipient {
  return isRecord(value) && typeof value['dispatch'] === 'string' && dispatchId.test(value['dispatch'])
    && (value['sender'] === undefined || (typeof value['sender'] === 'string' && /^orca_session_id:[0-9a-f-]{36}$/u.test(value['sender'])))
    && typeof value['origin'] === 'string' && value['origin'].startsWith('https://');
}

function deliveryRecord(value: unknown): value is Delivery {
  if (!isRecord(value) || typeof value['attempts'] !== 'number' || !Number.isSafeInteger(value['attempts'])) return false;
  const identity = value['identity'];
  if (identity !== undefined && (!isRecord(identity) || typeof identity['requestId'] !== 'string'
    || !scopedRequestId.test(identity['requestId']) || typeof identity['ledger'] !== 'string'
    || !receiptLedger.test(identity['ledger']))) return false;
  if (value['state'] === 'pending') {
    return typeof value['next'] === 'number' && Number.isFinite(value['next'])
      && (value['mayHaveSent'] === undefined || typeof value['mayHaveSent'] === 'boolean')
      && (value['mailType'] === undefined || value['mailType'] === 'question' || value['mailType'] === 'escalation')
      && (value['error'] === undefined || typeof value['error'] === 'string');
  }
  return (value['state'] === 'delivered' && typeof value['message'] === 'string')
    || ((value['state'] === 'undeliverable' || value['state'] === 'unknown') && typeof value['error'] === 'string');
}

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

export function parseSubmission<T>(value: unknown, asset: (input: unknown) => T): Submission<T> {
  if (!isRecord(value)) throw new ReviewError('Expected a JSON review submission.');
  const key = reviewKey(value['repo'], value['change']);
  const options = entries(value['options'], 'options', 16).map(option => {
    if (!isRecord(option) || !validId(option['id'])) throw new ReviewError('Each option needs a lowercase id.');
    return {
      id: option['id'],
      label: string(option['label'], 'option label', 160),
      text: string(option['text'], 'option text', 8000, 'optional'),
      assets: entries(option['assets'], 'option assets', 16).map(asset),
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
    && typeof value['time'] === 'number' && Number.isFinite(value['time']) && typeof value['text'] === 'string';
}

function decisionRecord(value: unknown): value is Decision {
  if (!isRecord(value) || typeof value['at'] !== 'string' || typeof value['feedback'] !== 'string') return false;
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

function roundResult(round: Round) {
  const choice = round.decision;
  const selected = choice?.kind === 'approved' ? choice.option : choice?.preferred;
  const { identity, ...delivery } = round.delivery ?? {};
  return {
    title: round.title,
    decision: choice,
    label: round.options.find(option => option.id === selected)?.label,
    delivery: round.delivery
      ? { ...delivery, ...(identity && { requestId: identity.requestId }) }
      : { state: round.recipient === undefined ? 'unregistered' : 'waiting' },
  };
}

export function reviewResult(key: ChangeKey, id: string): ReturnType<typeof roundResult> | undefined {
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  return round === undefined ? undefined : roundResult(round);
}

export function publicReview(key: ChangeKey): object | undefined {
  const review = readReview(key);
  if (review === undefined) return undefined;
  return { ...review, rounds: review.rounds.map(({ recipient: _recipient, delivery: _delivery, ...round }) => round) };
}
function writeReview(key: ChangeKey, review: Review): void {
  const file = manifestFile(key);
  const pending = `${file}.tmp`;
  writeFileSync(pending, JSON.stringify(review));
  renameSync(pending, file);
}

export function uploadedAsset(name: string, index: string): ReviewAsset {
  const file = `${index}${extname(name).toLowerCase()}`;
  const type = contentType(file);
  const kind = type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : undefined;
  if (!assetFile.test(file) || kind === undefined) throw new ReviewError(`Unsupported review asset: ${name}`);
  return { file, name, kind };
}

export interface IncomingAsset {
  name: string;
  size: number;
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
        const entry = uploadedAsset(asset.name, `${index}-${assetIndex}`);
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
  round.decision = { ...parseChoice(value, round), at: new Date().toISOString() };
  if (round.recipient !== undefined) round.delivery = {
    state: 'pending', attempts: 0, next: round.recipient.sender === undefined ? Date.parse(round.decision.at) + deliveryWindow : Date.now(), mayHaveSent: false,
  };
  writeReview(key, review);
  return round.decision;
}

export function reviewAsset(key: ChangeKey, id: string, file: string): { path: string; asset: ReviewAsset } | undefined {
  if (!roundId.test(id) || !assetFile.test(file)) return undefined;
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  const asset = round?.options.flatMap(option => option.assets).find(entry => entry.file === file);
  return asset && { path: join(changeDir(key), id, file), asset };
}

export async function addFrameNote(key: ChangeKey, id: string, value: unknown): Promise<FrameNote> {
  if (!isRecord(value)) throw new ReviewError('Expected a frame note.');
  const time = value['time'];
  if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) throw new ReviewError('Invalid frame time.');
  const text = string(value['text'], 'frame note', 8000);
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  if (!round) throw new ReviewError('Round not found.', 404);
  const option = currentOption(round, value['option']);
  const asset = option.assets.find(entry => entry.file === value['asset']);
  if (asset?.kind !== 'video') throw new ReviewError('Select a frame from this option’s clip.');
  const timeline = await clipTimeline(join(changeDir(key), id, asset.file));
  if (timeline === undefined || time < timeline.start || time >= timeline.end) {
    throw new ReviewError('Frame time must fall within the clip’s video timeline.');
  }

  const review = readReview(key);
  const current = review?.rounds.find(entry => entry.id === id);
  if (!review || !current) throw new ReviewError('Round not found.', 404);
  const note = { id: randomUUID(), option: option.id, asset: asset.file, time, text };
  current.notes.push(note);
  writeReview(key, review);
  return note;
}

export interface ReviewNotice {
  key: ChangeKey;
  round: string;
  attempts: number;
  mayHaveSent: boolean;
  expired: boolean;
  dispatch: string;
  identity?: NoticeIdentity | undefined;
  legacy: boolean;
  message: { subject: string; body: string };
}

export function claimNotice(now: number): ReviewNotice | undefined {
  for (const review of storedReviews()) {
    const key = { repo: review.repo, change: review.change };
    for (const round of review.rounds) {
      const { delivery } = round;
      if (delivery?.state !== 'pending' || delivery.next > now) continue;
      const notice = noticeFor(key, round, delivery, now);
      if (!notice) continue;
      const { mayHaveSent } = notice;
      const attempts = mayHaveSent ? delivery.attempts + 1 : delivery.attempts;
      const backoff = Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
      round.delivery = { ...delivery, attempts, next: now + backoff, mayHaveSent };
      writeReview(key, review);
      return { ...notice, attempts };
    }
  }
  return undefined;
}

export type NoticeOutcome = { kind: 'delivered'; message: string }
  | { kind: 'retry' | 'undeliverable' | 'unknown'; code: string };

function updateNotice(notice: ReviewNotice, update: (delivery: Extract<Delivery, { state: 'pending' }>) => Delivery): void {
  const review = readReview(notice.key);
  const round = review?.rounds.find(entry => entry.id === notice.round);
  if (!review || !round || round.delivery?.state !== 'pending' || round.delivery.attempts !== notice.attempts) return;
  const updated = update(round.delivery);
  if (updated === round.delivery) return;
  round.delivery = updated;
  writeReview(notice.key, review);
}


export function recordNotice(notice: ReviewNotice, outcome: NoticeOutcome): void {
  updateNotice(notice, delivery => {
    const { attempts, identity } = delivery;
    if (outcome.kind === 'delivered') return { state: 'delivered', attempts, identity, message: outcome.message };
    if (outcome.kind !== 'retry') return { state: outcome.kind, attempts, identity, error: outcome.code };
    return delivery.error === outcome.code ? delivery : { ...delivery, error: outcome.code };
  });
}

function noticeFor(key: ChangeKey, round: Round, delivery: Extract<Delivery, { state: 'pending' }>, now: number): ReviewNotice | undefined {
  const { recipient, decision } = round;
  if (!recipient || !decision) return undefined;
  return {
    key, round: round.id, attempts: delivery.attempts, identity: delivery.identity,
    dispatch: recipient.dispatch, legacy: recipient.sender !== undefined,
    message: workerMessage(key, round, decision),
    mayHaveSent: delivery.mayHaveSent === true || delivery.attempts > 0,
    expired: now - Date.parse(decision.at) >= deliveryWindow,
  };
}

function workerRound(key: ChangeKey, id: string, dispatch: string): { review: Review; round: Round } {
  const review = readReview(key);
  const round = review?.rounds.find(entry => entry.id === id);
  if (!review || !round || round.recipient?.dispatch !== dispatch) throw new ReviewError('The ticket does not cover this round.', 403);
  if (round.recipient.sender !== undefined) throw new ReviewError('Historical notice is lookup-only. Use review-result.', 409);
  return { review, round };
}

function workerMessage(key: ChangeKey, round: Round, decision: Decision): { subject: string; body: string } {
  const approved = decision.kind === 'approved';
  const label = roundResult(round).label;
  const selected = label === undefined ? '' : `\n${approved ? 'Approved option' : 'Preferred starting option'}: ${label}`;
  const feedback = decision.feedback === '' ? '' : `\nFeedback: ${decision.feedback}`;
  return {
    subject: approved ? 'Gallery review approved' : 'Gallery changes requested',
    body: `Review: ${round.recipient?.origin ?? ''}${reviewPath(key, round.id)}${selected}${feedback}`,
  };
}

export function workerNoticeState(key: ChangeKey, id: string, dispatch: string): ReviewNotice | { state: 'waiting' | 'closed' } {
  const { round } = workerRound(key, id, dispatch);
  const { delivery, decision } = round;
  if (decision === null) return { state: 'waiting' };
  if (delivery?.state !== 'pending') return { state: 'closed' };
  return noticeFor(key, round, delivery, Date.now()) ?? { state: 'closed' };
}

export function candidateNoticeId(key: ChangeKey, id: string, dispatch: string): string {
  const { round } = workerRound(key, id, dispatch);
  if (!round.decision) throw new ReviewError('This round is waiting for a decision.', 409);
  const deadline = Math.floor((Date.parse(round.decision.at) + deliveryWindow) / 1000).toString(16);
  return `${deadline}-6d67-f${id.slice(15)}`;
}

export function grantWorkerNotice(notice: ReviewNotice, identity: NoticeIdentity): object {
  const { review, round } = workerRound(notice.key, notice.round, notice.dispatch);
  const { decision, delivery } = round;
  if (!decision || delivery?.state !== 'pending') return { state: 'closed' };
  if (Date.now() - Date.parse(decision.at) >= deliveryWindow) return { state: 'pending' };
  if (delivery.identity === undefined) {
    // A previous-version attempt must only be looked up under its original ID.
    if (delivery.mayHaveSent === true || delivery.attempts > 0) return { state: 'pending' };
    round.delivery = { ...delivery, identity, mayHaveSent: true, attempts: delivery.attempts + 1, next: Date.now() };
    writeReview(notice.key, review);
  } else if (delivery.identity.requestId !== identity.requestId || delivery.identity.ledger !== identity.ledger) {
    return { state: 'pending' };
  }
  return { state: 'send', ...identity, ...workerMessage(notice.key, round, decision) };
}
