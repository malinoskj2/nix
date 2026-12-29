import { execFile, execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { OpenedFile } from './approval.ts';
import { config, GalleryError } from './config.ts';
import { expandUser, isFile, isRecord, isSystemError, resolvedPath, sha1 } from './manifest.ts';
import type { Kind, MediaInfo } from './manifest.ts';

// ffmpeg gets the open file as its descriptor 3 and may open nothing else, so neither a changed path nor a
// reference inside the file can lead it to another one.
export async function convertFrame(source: FileHandle, { input, output, signal }: { input: string[]; output: string[]; signal?: AbortSignal }): Promise<void> {
  await new Promise<void>((done, fail) => {
    const child = spawn('ffmpeg', [
      '-nostdin', '-v', 'error', ...input, '-protocol_whitelist', 'fd', '-fd', '3', '-i', 'fd:', '-frames:v', '1', ...output,
    ], { ...(signal && { signal }), timeout: 60_000, killSignal: 'SIGKILL', stdio: ['ignore', 'ignore', 'ignore', source.fd] });
    child.once('error', error => { fail(new Error('ffmpeg could not run', { cause: error })); });
    child.once('close', code => {
      if (code === 0) done();
      else fail(new Error('ffmpeg could not convert the file'));
    });
  });
}

async function runThumbnail({ handle }: OpenedFile, { seek, target }: { seek: string[]; target: string }, signal: AbortSignal): Promise<void> {
  const source = await open(`/proc/self/fd/${handle.fd}`);
  try {
    await convertFrame(source, {
      input: ['-y', '-threads', '2', ...seek], output: ['-vf', "scale='min(640,iw)':-2", '-q:v', '5', target], signal,
    });
  } finally {
    await source.close();
  }
}

const explicitTypes = new Map([
  ['.webp', 'image/webp'], ['.avif', 'image/avif'], ['.heic', 'image/heic'], ['.svg', 'image/svg+xml'],
  ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.mov', 'video/quicktime'], ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'], ['.ogv', 'video/ogg'],
]);

const builtinTypes = [
  ['image/png', 'png'], ['image/jpeg', 'jpg jpeg jpe'], ['image/gif', 'gif'], ['image/bmp', 'bmp'],
  ['image/tiff', 'tif tiff'], ['image/heif', 'heif'], ['image/ief', 'ief'],
  ['image/vnd.microsoft.icon', 'ico'], ['image/x-cmu-raster', 'ras'], ['image/x-portable-anymap', 'pnm'],
  ['image/x-portable-bitmap', 'pbm'], ['image/x-portable-graymap', 'pgm'], ['image/x-portable-pixmap', 'ppm'],
  ['image/x-rgb', 'rgb'], ['image/x-xbitmap', 'xbm'], ['image/x-xpixmap', 'xpm'], ['image/x-xwindowdump', 'xwd'],
  ['video/x-msvideo', 'avi'], ['video/mpeg', 'mpeg m1v mpa mpe mpg'], ['video/quicktime', 'qt'], ['video/x-sgi-movie', 'movie'],
  ['image/vnd.mozilla.apng', 'apng'], ['image/jxl', 'jxl'], ['image/jp2', 'jp2'], ['video/3gpp', '3gp'],
];

function loadMimeTypes(): Map<string, string> {
  const types = new Map<string, string>(explicitTypes);
  function add(type: string, suffixes: string[]): void {
    for (const suffix of suffixes) types.set(`.${suffix}`, type);
  }

  for (const [type, suffixes] of builtinTypes) {
    if (type !== undefined && suffixes !== undefined) add(type, suffixes.split(' '));
  }
  const systemFiles = ['/etc/mime.types', '/etc/httpd/mime.types', '/etc/httpd/conf/mime.types', '/etc/apache/mime.types',
    '/etc/apache2/mime.types', '/usr/local/etc/httpd/conf/mime.types', '/usr/local/lib/netscape/mime.types',
    '/usr/local/etc/mime.types'];
  for (const file of config.mimeTypes === undefined ? systemFiles : [config.mimeTypes]) {
    try {
      const content = readFileSync(file, 'utf8');
      for (const line of content.split('\n')) {
        const [type, ...suffixes] = (line.split('#', 1)[0] ?? '').trim().split(/\s+/u);
        if (type !== undefined && type !== '') add(type, suffixes);
      }
    } catch {
      // The system MIME tables are optional.
    }
  }
  return types;
}

const mimeTypes = loadMimeTypes();
const compressed = new Set(['.gz', '.bz2', '.xz', '.Z', '.br']);

export function contentType(path: string): string {
  const suffix = extname(path);
  const match = explicitTypes.get(suffix.toLowerCase());
  if (match !== undefined) return match;
  const underlying = suffix.toLowerCase() === '.svgz' ? '.svg'
    : compressed.has(suffix) ? extname(basename(path, suffix)) : suffix;
  return mimeTypes.get(underlying) ?? mimeTypes.get(underlying.toLowerCase()) ?? 'application/octet-stream';
}

const explicitImages = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.svg', '.heic', '.tif', '.tiff']);
const explicitVideos = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.ogv', '.avi']);

function probe(path: string): MediaInfo {
  try {
    const output = execFileSync('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path,
    ], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return probeInfo(JSON.parse(output));
  } catch (error) {
    if (isSystemError(error) || error instanceof SyntaxError || (error instanceof Error && 'status' in error)) return {};
    throw error;
  }
}

function probeInfo(value: unknown): MediaInfo {
  if (!isRecord(value)) return {};
  const result: MediaInfo = {};
  const stream: unknown = Array.isArray(value['streams']) ? value['streams'][0] : undefined;
  if (isRecord(stream)) {
    for (const key of ['width', 'height'] as const) {
      const dimension = stream[key];
      if (typeof dimension === 'number' && Number.isInteger(dimension)) result[key] = dimension;
    }
  }
  const format = value['format'];
  const duration = isRecord(format) ? Number(format['duration']) : 0;
  if (duration > 0 && Number.isFinite(duration)) {
    const lower = Number(duration.toFixed(2));
    // Exact halfway values must round to the nearest even hundredth.
    result.duration = duration * 8 % 2 === 1 && Math.round(lower * 100) % 2 === 1 ? lower - 0.01 : lower;
    result.duration = Number(result.duration.toFixed(2));
  }
  return result;
}

function numberField(record: Record<string, unknown>, field: string): number | undefined {
  const value = record[field];
  const number = typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number : undefined;
}

export async function clipTimeline(path: string): Promise<{ start: number; end: number } | undefined> {
  const recording = await new Promise<string | undefined>(resolve => {
    execFile('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist',
      'mov,matroska,webm,ogg,avi,mpeg,mpegts,flv', '-threads', '1',
      '-select_streams', 'v:0', '-show_entries', 'stream=start_time,duration:format=start_time,duration', '-of', 'json', path],
    { timeout: 5000, maxBuffer: 8192, killSignal: 'SIGKILL' }, (error, stdout) => { resolve(error === null ? stdout : undefined); });
  });
  if (recording === undefined) return undefined;
  const result: unknown = JSON.parse(recording);
  if (!isRecord(result)) return undefined;
  const streams = result['streams'];
  const format = result['format'];
  if (!Array.isArray(streams) || !isRecord(streams[0]) || !isRecord(format)) return undefined;
  const video = streams[0];
  const start = Math.max(0, (numberField(video, 'start_time') ?? 0) - (numberField(format, 'start_time') ?? 0));
  const duration = numberField(video, 'duration');
  const end = duration === undefined ? numberField(format, 'duration') : start + duration;
  return end !== undefined && end > start ? { start, end } : undefined;
}

export interface Media {
  path: string;
  kind: Kind;
  info: MediaInfo;
}

export function mediaFile(name: string): Media {
  const path = resolvedPath(expandUser(name));
  if (!isFile(path)) throw new GalleryError(`not a file: ${name}`);
  const type = contentType(path);
  const suffix = extname(path).toLowerCase();
  const kind = explicitImages.has(suffix) ? 'image' : explicitVideos.has(suffix) ? 'video'
    : type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : undefined;
  if (!kind) throw new GalleryError(`not an image or video: ${name}`);
  return { path, kind, info: probe(path) };
}

export class Thumbnails {
  readonly #pending = new Map<string, Promise<string | undefined>>();
  readonly #waiting: (() => void)[] = [];
  readonly #shutdown = new AbortController();
  #active = 0;

  close(): void {
    this.#shutdown.abort();
  }

  async get(directory: string, file: OpenedFile, kind: Kind): Promise<string | undefined> {
    const key = sha1(`${file.path}\0${file.stat.mtimeNs}\0${file.stat.size}`);
    const target = join(directory, `${key}.jpg`);
    const pending = this.#pending.get(target);
    if (pending) return pending;
    const job = this.#generate(file, kind, target);
    this.#pending.set(target, job);
    try {
      return await job;
    } finally {
      this.#pending.delete(target);
    }
  }

  async #generate(file: OpenedFile, kind: Kind, target: string): Promise<string | undefined> {
    if (await fileSize(target) !== undefined) return target;
    if (this.#active < 3) this.#active += 1;
    else await new Promise<void>(ready => { this.#waiting.push(ready); });

    const part = `${target.slice(0, -'.jpg'.length)}.${process.pid}.part.jpg`;
    const { signal } = this.#shutdown;
    try {
      if (await fileSize(target) !== undefined) return target;
      await mkdir(dirname(target), { recursive: true });
      const seeks = kind === 'video' ? [['-ss', '1'], []] : [[]];
      for (const seek of seeks) {
        if (signal.aborted) return undefined;
        try {
          await runThumbnail(file, { seek, target: part }, signal);
        } catch {
          continue;
        }
        if ((await fileSize(part) ?? 0) > 0) {
          await rename(part, target);
          return target;
        }
      }
      return undefined;
    } finally {
      const ready = this.#waiting.shift();
      if (ready) ready();
      else this.#active -= 1;
      await rm(part, { force: true });
    }
  }
}

const thumbnailAge = 30 * 24 * 60 * 60_000;

// The hub's thumbnails outlive the galleries they came from, so nothing else removes them.
export async function pruneThumbnails(directory: string, now = Date.now()): Promise<void> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isSystemError(error)) return;
    throw error;
  }
  for (const name of names) {
    if (!/^[0-9a-f]{40}(?:\.\d+\.part)?\.jpg$/u.test(name)) continue;
    const path = join(directory, name);
    try {
      if (now - (await stat(path)).mtimeMs > thumbnailAge) await rm(path, { force: true });
    } catch (error) {
      if (!isSystemError(error)) throw error;
    }
  }
}

async function fileSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (isSystemError(error)) return undefined;
    throw error;
  }
}
