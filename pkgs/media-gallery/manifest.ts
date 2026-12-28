import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { approvedFolder, checkedStat, readChecked } from './approval.ts';
import type { ApprovedFolder } from './approval.ts';
import { config } from './config.ts';
import { storedGeneration } from './generation.ts';
import type { StoredGeneration } from './generation.ts';
import { copyNumbers, json, parseJson, setFloat } from './json.ts';

export const statuses = ['review', 'new', 'done'] as const;
export const defaultSection = 'Media';
export const annotations = ['caption', 'note', 'ask'] as const;
export type Status = typeof statuses[number];
export type Kind = 'image' | 'video';
export type Annotations = Partial<Record<typeof annotations[number], string>>;

interface Batch {
  id: number;
  title: string;
  created: number;
}

interface Section {
  name: string;
  note: string;
}

export interface MediaInfo {
  width?: number;
  height?: number;
  duration?: number;
}

export interface Item extends Annotations, MediaInfo {
  id: string;
  path: string;
  history: number[];
  kind: Kind;
  status: Status;
  added?: number;
  batch: number;
  section?: string;
  generation?: unknown;
}

export interface Manifest {
  version: number;
  title: string;
  created: number;
  updated: number;
  next_id: number;
  batches: Batch[];
  sections: Section[];
  items: Item[];
}

type ItemView = Omit<Item, 'path' | 'added' | keyof Annotations | 'section' | keyof MediaInfo | 'generation'> & Record<keyof Required<Annotations> | 'section', string | null> & StoredGeneration & {
  added: number | null;
  width: number | undefined;
  height: number | undefined;
  duration: number | undefined;
  name: string;
  size: number | null;
  v: bigint | 0;
  missing: boolean;
};

interface GalleryView extends Pick<Manifest, 'title' | 'batches' | 'created' | 'updated' | 'sections'> {
  items: ItemView[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isStatus(value: unknown): value is Status {
  return statuses.some(status => status === value);
}

export function readJson(path: string): unknown {
  return parseJson(readFileSync(path, 'utf8'));
}

// Sandboxes can write beside these files, so a fixed temporary name could be a symlink they planted.
export function replaceFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(temp, content, { flag: 'wx' });
  renameSync(temp, path);
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function isSystemError(error: unknown): boolean {
  return error instanceof Error && 'code' in error;
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (isSystemError(error)) return false;
    throw error;
  }
}

export function expandUser(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return `${homedir()}/${path.slice(2)}`;
  if (!path.startsWith('~')) return path;
  const slash = path.indexOf('/');
  const username = path.slice(1, slash === -1 ? undefined : slash);
  try {
    const entry = execFileSync('getent', ['--', 'passwd', username], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const home = entry.split(':')[5];
    if (home !== undefined && home !== '') return slash === -1 ? home : home + path.slice(slash);
  } catch {
    // Match pathlib's failure when the user's home cannot be resolved.
  }
  throw new Error('Could not determine home directory.');
}

export function resolvedPath(path: string): string {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    if (hasCode(error, 'ELOOP')) throw error;
    return resolveMissing(absolute, new Set());
  }
}

function resolveMissing(path: string, links: Set<string>): string {
  const parent = dirname(path);
  if (parent === path) return resolve(path);
  const directory = resolveMissing(parent, links);
  const name = basename(path);
  const candidate = resolve(directory, name);
  if (name === '..' || name === '.') return candidate;
  let target: string;
  try {
    target = readlinkSync(candidate);
  } catch (error) {
    if (!isSystemError(error)) throw error;
    return candidate;
  }
  if (links.has(candidate)) throw new Error(`Symlink loop from '${candidate}'`);
  links.add(candidate);
  try {
    return resolveMissing(isAbsolute(target) ? target : `${directory}/${target}`, links);
  } finally {
    links.delete(candidate);
  }
}

// Found without git, which would read a checkout's config, which can move the top elsewhere,
// and block on a FIFO planted where it expects a file.
export function repoRoot(cwd = process.cwd()): string {
  const start = resolvedPath(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) return dir;
    if (dirname(dir) === dir) return start;
  }
}

export function now(): number {
  return (performance.timeOrigin + performance.now()) / 1000;
}

export function sha1(value: string): string {
  return createHash('sha1').update(value).digest('hex');
}

export function emptyManifest(title: string): Manifest {
  const timestamp = now();
  const data = { version: 1, title, created: timestamp, updated: timestamp, next_id: 1, batches: [], sections: [], items: [] };
  setFloat(data, 'created');
  setFloat(data, 'updated');
  return data;
}

function isBatch(value: unknown): value is Batch {
  return isRecord(value) && typeof value['id'] === 'number' && typeof value['title'] === 'string' && typeof value['created'] === 'number';
}

function isSection(value: unknown): value is Section {
  return isRecord(value) && typeof value['name'] === 'string' && typeof value['note'] === 'string';
}

function isItem(value: unknown): value is Item {
  if (!isRecord(value)) return false;
  value['batch'] ??= 1;
  value['history'] ??= [];
  return typeof value['id'] === 'string' && typeof value['path'] === 'string' &&
    (value['kind'] === 'image' || value['kind'] === 'video') && isStatus(value['status']) &&
    (value['added'] === undefined || typeof value['added'] === 'number') && typeof value['batch'] === 'number' &&
    (value['section'] === undefined || typeof value['section'] === 'string') &&
    annotations.every(key => value[key] === undefined || typeof value[key] === 'string') &&
    ['width', 'height', 'duration'].every(key => value[key] === undefined || typeof value[key] === 'number') &&
    Array.isArray(value['history']) && value['history'].every((id: unknown) => typeof id === 'number');
}

function isManifest(value: unknown): value is Manifest {
  if (!isRecord(value) || typeof value['created'] !== 'number' || !Array.isArray(value['items'])) return false;
  delete value['published'];
  delete value['batch'];
  if (!Object.hasOwn(value, 'batches')) {
    const legacy = { id: 1, title: '', created: value['created'] };
    copyNumbers(value, legacy);
    value['batches'] = value['items'].length ? [legacy] : [];
  }
  return typeof value['version'] === 'number' && typeof value['title'] === 'string' &&
    typeof value['updated'] === 'number' && typeof value['next_id'] === 'number' &&
    Array.isArray(value['batches']) && value['batches'].every(isBatch) &&
    Array.isArray(value['sections']) && value['sections'].every(isSection) && value['items'].every(isItem);
}

export class Gallery {
  readonly root: string;
  readonly manifest: string;
  readonly serverFile: string;
  readonly lockFile: string;
  readonly thumbs: string;
  // Set on the hub, whose galleries come from sandboxes. Without it the gallery is the caller's own.
  readonly folder: ApprovedFolder | undefined;

  constructor(root: string, folder?: ApprovedFolder) {
    this.root = resolvedPath(root);
    this.folder = folder;
    this.manifest = join(this.root, 'gallery.json');
    this.serverFile = join(this.root, 'server.json');
    this.lockFile = join(this.root, '.lock');
    this.thumbs = folder ? config.thumbs : join(this.root, '.thumbs');
  }

  get slug(): string {
    const parent = dirname(this.root);
    const named = basename(this.root) === 'gallery' && basename(parent) === '.tmp' ? dirname(parent) : this.root;
    const name = basename(named).replaceAll(/[^\w.-]+/gu, '-').replaceAll(/^[-.]+|[-.]+$/gu, '');
    return `${name || 'gallery'}-${sha1(this.root).slice(0, 6)}`;
  }

  register(): void {
    const entry = registryEntry(this.slug);
    const content = `${json({ dir: this.root })  }\n`;
    try {
      if (readFileSync(entry, 'utf8') === content) return;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    replaceFile(entry, content);
  }

  unregister(): void {
    rmSync(registryEntry(this.slug), { force: true });
  }

  // The size and mtime of an item's file, or undefined when it is missing or the gallery may not show it.
  itemStat(item: Item): { mtimeNs: bigint; size: bigint } | undefined {
    if (this.folder) return checkedStat(item.path, this.folder);
    try {
      return statSync(item.path, { bigint: true });
    } catch (error) {
      if (isSystemError(error)) return undefined;
      throw error;
    }
  }

  #manifestJson(): unknown {
    if (!this.folder) return readJson(this.manifest);
    const text = readChecked(this.manifest, this.folder);
    if (text === undefined) throw new Error(`unreadable gallery manifest: ${this.manifest}`);
    return parseJson(text);
  }

  read(): Manifest {
    let data: unknown;
    try {
      data = this.#manifestJson();
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return emptyManifest(`${basename(repoRoot(dirname(this.root)))} gallery`);
      throw error;
    }
    if (!isManifest(data)) throw new Error(`invalid gallery manifest: ${this.manifest}`);
    return data;
  }

  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Edits normally mutate in place, while reset supplies a replacement manifest.
  edit(change: (data: Manifest) => Manifest | void): void {
    mkdirSync(this.root, { recursive: true });
    const fd = openSync(this.lockFile, 'w');
    try {
      // flock locks the inherited open file description, so the parent retains the lock after the helper exits.
      const lock = spawnSync('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
      if (lock.status !== 0) throw new Error('could not lock gallery', { cause: lock.error });
      const previous = this.read();
      const data = change(previous) ?? previous;
      data.updated = now();
      setFloat(data, 'updated');
      const temp = `${this.manifest}.tmp`;
      writeFileSync(temp, `${json(data, 2)}\n`);
      renameSync(temp, this.manifest);
    } finally {
      closeSync(fd);
    }
    registerIfPossible(this);
  }

  view(): GalleryView {
    const data = this.read();
    const { title, batches, created, updated, sections, items } = data;
    const view = { title, batches, created, updated, sections, items: items.map(item => viewItem(item, this.itemStat(item))) };
    copyNumbers(data, view);
    return view;
  }
}

// Names one version of an item's file, so feedback drawn on it can be told apart from a re-render at the same path.
// The page derives the same text from the v and size it receives: v reaches the browser as a double, so round it here too.
// It is a cheap guess, not a content hash: a re-render to the same size whose mtime lands on the same value (a tool that
// restores mtimes, such as cp -p, rsync -t or touch -r, a filesystem with coarse timestamps, or two writes within the
// 256 ns the double keeps of a current mtime) reads as the same revision, so marks stay on the new file. A touch with no
// change to the content reads as a new one.
export function revision(mtimeNs: bigint, size: bigint): string {
  return `${Number(mtimeNs)}-${size}`;
}

function viewItem(item: Item, stat: { mtimeNs: bigint; size: bigint } | undefined): ItemView {
  const { id, kind, section, status, caption, note, ask, added, batch, history, width, height, duration, generation } = item;
  const name = basename(item.path);
  const entry = { id, kind, section: section ?? null, status, caption: caption ?? null, note: note ?? null,
    ask: ask ?? null, added: added ?? null, batch, history, width, height, duration, ...storedGeneration(generation, `item ${id}`) };
  const view: ItemView = stat
    ? { ...entry, added: added ?? Number(stat.mtimeNs / 1000n) / 1e6, name, size: Number(stat.size), v: stat.mtimeNs, missing: false }
    : { ...entry, name, size: null, v: 0, missing: true };
  copyNumbers(item, view);
  if (added === undefined && view.added !== null) setFloat(view, 'added');
  return view;
}

function registryEntry(slug: string): string {
  return join(config.registry, 'galleries', `${slug}.json`);
}

export function registerIfPossible(gallery: Gallery): void {
  try {
    gallery.register();
  } catch (error) {
    // Local edits also work when the shared registry is unavailable.
    if (!isSystemError(error)) throw error;
  }
}

export function registered(slug: string): Gallery | undefined {
  if (!/^[\w.-]+$/u.test(slug)) return undefined;
  try {
    const text = readChecked(registryEntry(slug));
    const entry = text === undefined ? undefined : parseJson(text);
    if (!isRecord(entry) || typeof entry['dir'] !== 'string') return undefined;
    const root = resolvedPath(entry['dir']);
    const folder = approvedFolder(root);
    if (!folder) return undefined;
    const gallery = new Gallery(root, folder);
    if (gallery.slug === slug && checkedStat(gallery.manifest, folder)) return gallery;
  } catch (error) {
    if (!isSystemError(error) && !(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

export function registeredGalleries(): { gallery: Gallery; data: Manifest }[] {
  let files: string[];
  try {
    files = readdirSync(join(config.registry, 'galleries')).sort();
  } catch (error) {
    if (isSystemError(error)) return [];
    throw error;
  }
  const found = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.startsWith('.')) continue;
    const gallery = registered(basename(file, '.json'));
    if (!gallery) continue;
    try {
      found.push({ gallery, data: gallery.read() });
    } catch {
      // Ignore invalid or concurrently removed entries.
    }
  }
  return found.sort((a, b) => b.data.updated - a.data.updated);
}
