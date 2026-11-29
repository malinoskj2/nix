import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { config, GalleryError } from './config.ts';
import { hasCode, isRecord } from './manifest.ts';
import { contentType } from './media.ts';
import type { Kind } from './manifest.ts';

interface ChangeKey {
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

const identifier = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const roundId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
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

export function reviewResult(key: ChangeKey, id: string): { title: string; decision: Decision | null; label: string | undefined } | undefined {
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  if (!round) return undefined;
  const choice = round.decision;
  const selected = choice?.kind === 'approved' ? choice.option : choice?.preferred;
  return { title: round.title, decision: choice, label: round.options.find(option => option.id === selected)?.label };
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

export async function storeReview({ draft, save, finish }: Upload): Promise<{ key: ChangeKey; round: string }> {
  nextRound(draft);
  await mkdir(state(), { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(state(), '.submit-'));
  const { key, title, text, options } = draft;
  const round: Round = { id: randomUUID(), title, text, submitted: '', options: [], decision: null, notes: [] };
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

export function reviewIndex(): ReviewSummary[] {
  const changes: ReviewSummary[] = [];
  for (const repo of directories(state())) {
    for (const change of directories(join(state(), repo))) {
      const latest = readReview({ repo, change })?.rounds.at(-1);
      if (!latest) continue;
      changes.push({
        repo, change, title: latest.title, round: latest.id, submitted: latest.submitted,
        status: latest.decision?.kind ?? 'pending',
      });
    }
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
  writeReview(key, review);
  return round.decision;
}

export function reviewAsset(key: ChangeKey, id: string, file: string): { path: string; asset: ReviewAsset } | undefined {
  if (!roundId.test(id) || !assetFile.test(file)) return undefined;
  const round = readReview(key)?.rounds.find(entry => entry.id === id);
  const asset = round?.options.flatMap(option => option.assets).find(entry => entry.file === file);
  return asset && { path: join(changeDir(key), id, file), asset };
}

export function addFrameNote(key: ChangeKey, id: string, value: unknown): FrameNote {
  if (!isRecord(value)) throw new ReviewError('Expected a frame note.');
  const time = value['time'];
  if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) throw new ReviewError('Invalid frame time.');
  const text = string(value['text'], 'frame note', 8000);
  const review = readReview(key);
  const round = review?.rounds.find(entry => entry.id === id);
  if (!review || !round) throw new ReviewError('Round not found.', 404);
  const option = currentOption(round, value['option']);
  const asset = option.assets.find(entry => entry.file === value['asset']);
  if (asset?.kind !== 'video') throw new ReviewError('Select a frame from this option’s clip.');
  const note = { id: randomUUID(), option: option.id, asset: asset.file, time, text };
  round.notes.push(note);
  writeReview(key, review);
  return note;
}
