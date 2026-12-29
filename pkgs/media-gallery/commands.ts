import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { stdout } from 'node:process';
import { text } from 'node:stream/consumers';
import { GalleryError } from './config.ts';
import { mergeGeneration, parseGeneration, storedGeneration } from './generation.ts';
import type { Generation } from './generation.ts';
import { orderedKeys, parseJson, setFloat } from './json.ts';
import { annotations, defaultSection, emptyManifest, expandUser, isRecord, isStatus, now, statuses } from './manifest.ts';
import type { Annotations, Gallery, Item, Manifest, Status } from './manifest.ts';
import { mediaFile } from './media.ts';
import type { Media } from './media.ts';

interface ItemOptions extends Annotations {
  section?: string;
  generation?: Generation | undefined;
}

interface AddOptions extends ItemOptions {
  title?: string;
  sectionNote: string | undefined;
  status: Status;
}

function print(line: string): void {
  stdout.write(`${line}\n`);
}

function describe(item: Item): string {
  const label = `#${item.id} ${basename(item.path)} [${item.section ?? 'None'}]`;
  return item.caption === undefined || item.caption === '' ? label : `${label} ${item.caption}`;
}

export function init(gallery: Gallery, title: string | undefined): void {
  gallery.edit(data => emptyManifest(title === undefined || title === '' ? data.title : title));
  if (existsSync(gallery.thumbs)) {
    for (const name of readdirSync(gallery.thumbs)) rmSync(join(gallery.thumbs, name), { force: true });
  }
  print(`gallery reset: ${gallery.manifest}`);
}

function ensureSection(data: Manifest, name: string, note?: string): void {
  const found = data.sections.find(section => section.name === name);
  if (!found) data.sections.push({ name, note: note ?? '' });
  else if (note !== undefined) found.note = note;
}

type ItemInBatch = Item & { section: string };

function putItem(data: Manifest, media: Media, options: ItemOptions & { status: Status }, batch: number): ItemInBatch {
  const { path, kind, info } = media;
  const previous = data.items.find(item => item.path === path);
  const section = [options.section, previous?.section].find(value => value !== undefined && value !== '') ?? defaultSection;
  if (previous && previous.batch !== batch) previous.history.push(previous.batch);
  const item = Object.assign(previous ?? { id: String(data.next_id), path, history: [] }, {
    kind, status: options.status, added: now(), batch, ...info, section,
  });
  setFloat(item, 'added');
  if (info.duration !== undefined) setFloat(item, 'duration');
  if (!previous) {
    data.next_id += 1;
    data.items.push(item);
  }
  return item;
}

export function add(gallery: Gallery, files: string[], options: AddOptions): void {
  const media = files.map(mediaFile);
  gallery.edit(data => {
    if (options.title !== undefined && options.title !== '') data.title = options.title;
    let current = data.batches.at(-1);
    if (!current) {
      current = { id: 1, title: '', created: now() };
      setFloat(current, 'created');
      data.batches.push(current);
    }
    for (const file of media) {
      const item = putItem(data, file, options, current.id);
      for (const key of annotations) item[key] = options[key] ?? item[key] ?? '';
      if (options.generation) item.generation = options.generation;
      ensureSection(data, item.section, options.sectionNote);
      print(`${describe(item)} (${options.status})`);
    }
  });
}

const batchKeys = ['title', 'keep', 'sections', 'items'];
const itemKeys = ['path', 'status', 'section', 'generation', ...annotations];
const fields = ['section', ...annotations] as const;

export interface BatchEntry {
  id?: string;
  media: Media;
  options: { status: Status; section: string; generation: Generation | undefined } & Required<Annotations>;
}

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[]): string {
  return Object.keys(record).filter(key => !allowed.includes(key)).sort().join(', ');
}

interface SpecOptions {
  ids: 'allow' | 'refuse';
}

function batchEntry(entry: unknown, index: number, { ids }: SpecOptions): BatchEntry {
  const item = `item ${index + 1}`;
  if (!isRecord(entry) || typeof entry['path'] !== 'string') throw new GalleryError(`${item} needs a "path"`);
  const unknown = unknownKeys(entry, ids === 'allow' ? ['id', ...itemKeys] : itemKeys);
  if (unknown) throw new GalleryError(`${item}: unknown keys: ${unknown}`);
  const status = 'status' in entry ? entry['status'] : 'new';
  if (!isStatus(status)) throw new GalleryError(`${item}: status must be one of ${statuses.join(', ')}`);
  const options = { status, section: '', caption: '', note: '', ask: '', generation: parseGeneration(entry['generation'], item) };
  for (const key of fields) {
    const value = key in entry ? entry[key] : '';
    if (typeof value !== 'string') throw new GalleryError(`${item}: ${key} must be a string`);
    options[key] = value;
  }
  const path = expandUser(entry['path']);
  const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  const root = absolute.startsWith('//') && !absolute.startsWith('///') ? '//' : '/';
  const spelledPath = root + absolute.split('/').filter(part => part !== '' && part !== '.').join('/');
  const given = entry['id'];
  const id = given === undefined ? undefined : typeof given === 'string' || typeof given === 'number' ? String(given).replace(/^#/u, '') : '';
  if (id !== undefined && !/^[1-9]\d{0,5}$/u.test(id)) throw new GalleryError(`${item}: id must be a positive number`);
  const media = mediaFile(spelledPath);
  return { ...(id === undefined ? {} : { id }), media, options };
}

function pythonTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  if (typeof value === 'number') return value !== 0;
  return Boolean(value);
}

export async function readSpec(file: string | undefined, options: SpecOptions): Promise<ReturnType<typeof parseSpec>> {
  const fromStdin = file === undefined || file === '' || file === '-';
  return parseSpec(fromStdin ? await text(process.stdin) : await readFile(file, 'utf8'), options);
}

function parseSpec(text: string, options: SpecOptions): { title: string; keep: boolean; sections: [string, string][]; entries: BatchEntry[] } {
  let spec: unknown;
  try {
    spec = parseJson(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new GalleryError(`batch spec is not valid JSON: ${message}`, { cause: error });
  }
  if (!isRecord(spec)) throw new GalleryError('batch spec must be a JSON object');
  const unknown = unknownKeys(spec, batchKeys);
  if (unknown) throw new GalleryError(`unknown batch keys: ${unknown}`);
  const rawSections = 'sections' in spec ? spec['sections'] : {};
  if (!isRecord(rawSections)) throw new GalleryError('"sections" must map section names to notes');
  const sections: [string, string][] = [];
  for (const name of orderedKeys(rawSections)) {
    const note = rawSections[name];
    if (typeof note !== 'string') throw new GalleryError('"sections" must map section names to notes');
    sections.push([name, note]);
  }
  const items: unknown = spec['items'];
  if (!Array.isArray(items) || !items.length) throw new GalleryError('"items" must be a non-empty list');
  const seen = new Set<string>();
  const entries = items.map((item: unknown, index) => {
    const entry = batchEntry(item, index, options);
    if (seen.has(entry.media.path) && isRecord(item)) {
      throw new GalleryError(`item ${index + 1}: ${String(item['path'])} is listed twice`);
    }
    seen.add(entry.media.path);
    return entry;
  });
  const title = 'title' in spec ? spec['title'] : '';
  if (typeof title !== 'string') throw new GalleryError('"title" must be a string');
  return { title, keep: pythonTruthy(spec['keep']), sections, entries };
}

export async function batch(gallery: Gallery, file: string | undefined): Promise<void> {
  const { title, keep, sections, entries } = await readSpec(file, { ids: 'refuse' });
  gallery.edit(data => {
    const retired: string[] = [];
    if (!keep) {
      for (const item of data.items) {
        if (item.status === 'done') continue;
        item.status = 'done';
        retired.push(`#${item.id}`);
      }
    }
    const id = (data.batches.at(-1)?.id ?? 0) + 1;
    const next = { id, title, created: now() };
    setFloat(next, 'created');
    data.batches.push(next);
    for (const [name, note] of sections) ensureSection(data, name, note);
    print(title ? `batch ${id}: ${title}` : `batch ${id}`);
    if (retired.length) print(`earlier review and new items marked done: ${retired.join(' ')}`);
    for (const { media, options } of entries) {
      const item = putItem(data, media, options, id);
      for (const key of annotations) item[key] = options[key];
      item.generation = options.generation;
      ensureSection(data, item.section);
      print(`${options.status.padEnd(6)} ${describe(item)}`);
    }
  });
}

function select(data: Manifest, id: string): Item {
  const item = data.items.find(entry => entry.id === id.replace(/^#+/u, ''));
  if (!item) throw new GalleryError(`no item #${id}`);
  return item;
}

export function mark(gallery: Gallery, selection: 'all' | string[], status: Status): void {
  gallery.edit(data => {
    const items = selection === 'all' ? data.items : selection.map(id => select(data, id));
    for (const item of items) {
      item.status = status;
      print(`${describe(item)} -> ${status}`);
    }
  });
}

export function edit(gallery: Gallery, id: string, options: ItemOptions): void {
  gallery.edit(data => {
    const item = select(data, id);
    for (const key of fields) {
      const value = options[key];
      if (value !== undefined) item[key] = value;
    }
    if (options.generation) {
      // Details that no longer pass are replaced rather than merged into.
      const stored = storedGeneration(item.generation, `item ${item.id}`);
      if (stored.generation_error !== undefined) print(`dropped invalid generation details (${stored.generation_error})`);
      item.generation = mergeGeneration(stored.generation, options.generation);
    }
    ensureSection(data, item.section ?? defaultSection);
    print(describe(item));
  });
}

export function remove(gallery: Gallery, ids: string[]): void {
  gallery.edit(data => {
    for (const id of ids) data.items.splice(data.items.indexOf(select(data, id)), 1);
    const used = new Set(data.items.map(item => item.section));
    data.sections = data.sections.filter(section => used.has(section.name));
  });
}

export function section(gallery: Gallery, name: string, note?: string): void {
  gallery.edit(data => ensureSection(data, name, note));
}

export function list(gallery: Gallery): void {
  const data = gallery.read();
  print(`${data.title} (${data.items.length} items) ${gallery.manifest}`);
  for (const item of data.items) {
    print(`${item.status.padEnd(6)} b${String(item.batch).padEnd(3)} ${describe(item)}`);
  }
}

export interface GenerationFlags {
  generation?: string | undefined;
  model?: string | undefined;
  prompt?: string | undefined;
  seed?: string | undefined;
}

export function generationOption(flags: GenerationFlags): Generation | undefined {
  let base: unknown;
  const spec = flags.generation;
  if (spec !== undefined) {
    const text = spec.trimStart().startsWith('{') ? spec : readFileSync(spec === '-' ? 0 : expandUser(spec), 'utf8');
    try {
      base = parseJson(text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new GalleryError(`--generation is not valid JSON: ${message}`, { cause: error });
    }
  }
  const named = { model: flags.model, prompt: flags.prompt, seed: flags.seed };
  const overrides = Object.fromEntries(Object.entries(named).filter(([, value]) => value !== undefined));
  return mergeGeneration(parseGeneration(base, '--generation'),
    parseGeneration(Object.keys(overrides).length ? overrides : undefined, 'generation flags'));
}
