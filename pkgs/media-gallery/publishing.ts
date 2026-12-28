import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { readdirSync, utimesSync } from 'node:fs';
import { access, open, readdir, readFile, readlink, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createConnection, createServer } from 'node:net';
import type { Server as TcpServer } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { approvedFolder, ApprovedRoots, approveRoots } from './approval.ts';
import { config, GalleryError } from './config.ts';
import { galleryServer, reviewServer } from './http.ts';
import { json } from './json.ts';
import { expandUser, hasCode, isFile, isRecord, isSystemError, readJson, registerIfPossible, replaceFile, resolvedPath, Gallery } from './manifest.ts';
import { pruneThumbnails } from './media.ts';
import { startDelivery } from './review-delivery.ts';
import { reviewEndpoint } from './review-endpoint.ts';

interface HubInfo {
  url: string;
  // The folders the hub serves galleries from; hubs from before it had any leave this out.
  roots?: string[];
}

interface LocalEndpoint {
  url: string;
  port: number;
}

interface ServerInfo extends LocalEndpoint {
  pid: number;
}

export const hubFresh = 90;
const fallbackPorts = Array.from({ length: 20 }, (_, offset) => 8080 + offset);

async function connect(host: string, port: number): Promise<boolean> {
  return new Promise(ready => {
    const socket = createConnection({ host, port, timeout: 1_000 });
    const finish = (result: 'connected' | 'unreachable'): void => {
      socket.destroy();
      ready(result === 'connected');
    };
    socket.once('connect', () => finish('connected'));
    socket.once('error', () => finish('unreachable'));
    socket.once('timeout', () => finish('unreachable'));
  });
}

async function listen(server: TcpServer, host: string, port: number): Promise<number> {
  const { address: bind } = await lookup(host === '' ? '0.0.0.0' : host, { family: 4 });
  await new Promise<void>((ready, fail) => {
    server.once('error', fail);
    server.listen(port, bind, () => {
      server.off('error', fail);
      ready();
    });
  });
  const address = server.address();
  if (address !== null && typeof address !== 'string') return address.port;
  throw new Error('server has no TCP address');
}

async function portFree(port: number): Promise<boolean> {
  const server = createServer();
  try {
    await listen(server, '0.0.0.0', port);
  } catch (error) {
    if (hasCode(error, 'EADDRINUSE') || hasCode(error, 'EACCES') || hasCode(error, 'ERR_SOCKET_BAD_PORT')) return false;
    throw error;
  }
  await new Promise<void>(ready => { server.close(() => ready()); });
  return true;
}

async function previewPort(): Promise<number | undefined> {
  const listed = config.previewPortList.split(/\s+/u).filter(value => /^\d+$/u.test(value)).map(Number);
  for (const port of listed.length ? listed : fallbackPorts) {
    if (await portFree(port)) return port;
  }
  return undefined;
}

async function lanAddress(): Promise<string> {
  return new Promise(ready => {
    const socket = createSocket('udp4');
    function finish(address: string): void {
      socket.close();
      ready(address);
    }
    socket.once('error', () => finish('127.0.0.1'));
    socket.connect(80, '1.1.1.1', () => finish(socket.address().address));
  });
}

async function runningServer(gallery: Gallery): Promise<ServerInfo | undefined> {
  try {
    const info = readJson(gallery.serverFile);
    if (!isRecord(info)) return undefined;
    const { pid, port, url } = info;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 ||
      typeof port !== 'number' || typeof url !== 'string') return undefined;
    process.kill(pid, 0);
    if (await connect('127.0.0.1', port)) return { pid, port, url };
  } catch (error) {
    if (!isSystemError(error) && !(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

async function ownsListener(gallery: Gallery, pid: number, port: number): Promise<boolean> {
  const proc = `/proc/${pid}`;
  const args = (await readFile(join(proc, 'cmdline'), 'utf8')).split('\0');
  if (args.at(-1) === '') args.pop();
  const script = basename(args.at(-6) ?? '');
  const expected = ['--dir', gallery.root, '_run', '--port', String(port)];
  if (!['cli.ts', 'media_gallery.py'].includes(script) ||
    !expected.every((value, index) => args.at(index - expected.length) === value)) return false;
  const sockets = await readFile(join(proc, 'net/tcp'), 'utf8');
  const portHex = port.toString(16).toUpperCase().padStart(4, '0');
  const listeners = new Set<string>();
  for (const line of sockets.split('\n')) {
    const [, address, , state, , , , , , inode] = line.trim().split(/\s+/u);
    if (address?.endsWith(`:${portHex}`) === true && state === '0A' && inode !== undefined) {
      listeners.add(`socket:[${inode}]`);
    }
  }
  if (listeners.size === 0) return false;
  for (const fd of await readdir(join(proc, 'fd'))) {
    try {
      if (listeners.has(await readlink(join(proc, 'fd', fd)))) return true;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }
  return false;
}

async function canStop(gallery: Gallery, info: ServerInfo): Promise<boolean> {
  try {
    return await ownsListener(gallery, info.pid, info.port);
  } catch (error) {
    if (isSystemError(error)) return false;
    throw error;
  }
}

export async function hub(): Promise<HubInfo | undefined> {
  try {
    const path = join(config.registry, 'hub.json');
    const info = readJson(path);
    if (!isRecord(info) || typeof info['url'] !== 'string') return undefined;
    const { url } = info;
    const roots = Array.isArray(info['roots']) ? info['roots'].filter(root => typeof root === 'string') : undefined;
    const found: HubInfo = { url, ...(roots && { roots }) };
    // Sandboxes trust the heartbeat because their egress proxy blocks probes to the hub.
    if (Date.now() - (await stat(path)).mtimeMs < hubFresh * 1000) return found;
    const target = new URL(url.startsWith('//') ? `http:${url}` : url.replace(/^[a-z][a-z\d+.-]*:/iu, 'http:'));
    const hostname = target.hostname.replaceAll(/^\[|\]$/gu, '');
    if (await connect(hostname, Number(target.port) || 80)) return found;
  } catch (error) {
    if (!isSystemError(error) && !(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

function hubUrl(gallery: Gallery, info: HubInfo): string {
  return `${info.url.replace(/\/+$/u, '')}/g/${gallery.slug}/`;
}

function isServedBy(info: HubInfo, gallery: Gallery): boolean {
  return info.roots === undefined || new ApprovedRoots(info.roots).folderFor(gallery.root) !== undefined;
}

function warnUnserved(info: HubInfo, gallery: Gallery): void {
  const folder = new ApprovedRoots(info.roots ?? []).folderFor(gallery.root);
  if (!folder) return;
  const outside = gallery.read().items.filter(item => !folder.contains(item.path)).map(item => `#${item.id}`);
  if (outside.length === 0) return;
  process.stderr.write(`media-gallery: the hub can't show ${outside.join(', ')}: this gallery may only show files under ${folder.root}\n`);
}

async function galleryUrl(gallery: Gallery): Promise<string | undefined> {
  const info = await hub();
  if (!info || !isServedBy(info, gallery)) return (await runningServer(gallery))?.url;
  warnUnserved(info, gallery);
  return hubUrl(gallery, info);
}

export async function hintUrl(gallery: Gallery): Promise<void> {
  const url = await galleryUrl(gallery);
  process.stdout.write(url === undefined ? 'gallery not served; run: media-gallery serve\n' : `gallery: ${url}\n`);
}

export async function printUrl(gallery: Gallery): Promise<void> {
  const url = await galleryUrl(gallery);
  if (url === undefined) throw new GalleryError('not served; run: media-gallery serve');
  process.stdout.write(`${url}\n`);
}

async function started(child: ChildProcess, log: string): Promise<void> {
  return new Promise((ready, fail) => {
    const deadline = setTimeout(() => {
      child.kill();
      fail(new GalleryError('server did not start'));
    }, 10_000);
    const exited = (): void => {
      clearTimeout(deadline);
      fail(new GalleryError(`server exited; see ${log}`));
    };
    child.once('exit', exited);
    child.once('error', exited);
    child.once('message', () => {
      clearTimeout(deadline);
      child.off('exit', exited);
      child.off('error', exited);
      ready();
    });
  });
}

export async function serve(gallery: Gallery, options: { local: boolean; port: number | undefined }): Promise<void> {
  try {
    await access(gallery.manifest);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    gallery.edit(() => undefined);
  }
  const published = options.local ? undefined : await hub();
  if (published) {
    if (!isServedBy(published, gallery)) {
      throw new GalleryError(`the hub only serves galleries under ${published.roots?.join(', ')}; `
        + 'keep this one in a repository there, or use serve --local');
    }
    gallery.register();
    warnUnserved(published, gallery);
    process.stdout.write(`${hubUrl(gallery, published)}\n`);
    return;
  }
  const lock = await open(gallery.lockFile, 'a');
  try {
    await takeLock(lock);
    await serveLocked(gallery, options);
  } finally {
    await lock.close();
  }
}

async function takeLock(lock: FileHandle): Promise<void> {
  await new Promise<void>((done, fail) => {
    // The parent's open file description retains the flock after the helper exits.
    const helper = spawn('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'inherit', lock.fd] });
    helper.once('error', fail);
    helper.once('exit', code => {
      if (code === 0) done();
      else fail(new Error('could not lock gallery publishing'));
    });
  });
}

async function serveLocked(gallery: Gallery, options: { local: boolean; port: number | undefined }): Promise<void> {
  gallery.register();
  const existing = await runningServer(gallery);
  if (existing) {
    process.stdout.write(`${existing.url}\n`);
    return;
  }
  if (!options.local) {
    process.stderr.write("media-gallery: the gallery hub isn't running, so this link only lasts while this session's " +
      'server does (start it on the host: systemctl --user start media-gallery)\n');
  }
  const port = options.port === undefined || options.port === 0 ? await previewPort() : options.port;
  if (port === undefined || port === 0) throw new GalleryError('no free preview port');

  const url = config.previewUrl(port) ?? `http://${await lanAddress()}:${port}`;
  await startLocal(gallery, { port, url });
  process.stdout.write(`${url}\n`);
}

async function startLocal(gallery: Gallery, info: LocalEndpoint): Promise<void> {
  const log = join(gallery.root, 'server.log');
  const logFile = await open(log, 'a');
  const child = spawn(process.execPath, [join(import.meta.dirname, 'cli.ts'), '--dir', gallery.root, '_run', '--port', String(info.port)],
    { detached: true, stdio: ['ignore', logFile.fd, logFile.fd, 'ipc'] });
  const temp = `${gallery.serverFile}.${process.pid}.tmp`;
  let installed = false;
  try {
    await Promise.all([started(child, log), logFile.close()]);
    if (child.pid === undefined) throw new Error('gallery server has no PID');
    await writeFile(temp, `${json({ pid: child.pid, port: info.port, url: info.url })}\n`);
    await rename(temp, gallery.serverFile);
    installed = true;
    await new Promise<void>((done, fail) => {
      child.send('published', error => {
        if (error) fail(error);
        else done();
      });
    });
    child.unref();
  } catch (error) {
    child.kill();
    await rm(temp, { force: true });
    if (installed) await rm(gallery.serverFile, { force: true });
    throw error;
  }
}

export async function stop(gallery: Gallery): Promise<void> {
  const lock = await openForStop(gallery);
  if (!lock) {
    unpublish(gallery);
    return;
  }
  try {
    await takeLock(lock);
    await stopLocked(gallery);
  } finally {
    await lock.close();
  }
}

async function openForStop(gallery: Gallery): Promise<FileHandle | undefined> {
  try {
    return await open(gallery.lockFile, 'r+');
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  try {
    await access(gallery.serverFile);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
  return open(gallery.lockFile, 'a');
}

async function stopLocked(gallery: Gallery): Promise<void> {
  const info = await runningServer(gallery);
  if (info && await canStop(gallery, info)) {
    try {
      process.kill(info.pid, 'SIGTERM');
      process.stdout.write(`stopped ${info.url}\n`);
      const deadline = performance.now() + 2_000;
      while (performance.now() < deadline && await canStop(gallery, info)) await delay(25);
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) throw error;
    }
  }
  await rm(gallery.serverFile, { force: true });
  unpublish(gallery);
}

function unpublish(gallery: Gallery): void {
  gallery.unregister();
  process.stdout.write(`unpublished ${gallery.slug}\n`);
}

export function galleryFolders(roots: readonly string[]): string[] {
  return roots.flatMap(root => [...foldersBelow(root, 2)]);
}

function* foldersBelow(root: string, depth: number): Generator<string> {
  const directory = join(root, '.tmp', 'gallery');
  if (isFile(join(directory, 'gallery.json'))) yield directory;
  if (depth === 0) return;

  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) yield* foldersBelow(join(root, entry.name), depth - 1);
    }
  } catch (error) {
    if (!isSystemError(error)) throw error;
  }
}

function discover(roots: readonly string[]): void {
  for (const directory of galleryFolders(roots)) {
    const gallery = new Gallery(directory);
    if (approvedFolder(gallery.root)) registerIfPossible(gallery);
  }
}

function publishHub(url: string, port: number, roots: readonly string[]): void {
  const path = join(config.registry, 'hub.json');
  try {
    const current = readJson(path);
    if (isRecord(current) && current['url'] === url && json(current['roots']) === json(roots)) {
      const now = new Date();
      utimesSync(path, now, now);
      return;
    }
  } catch {
    // A missing or invalid heartbeat gets replaced below.
  }
  replaceFile(path, `${json({ url, port, roots })}\n`);
  process.stdout.write(`media-gallery hub on ${url}\n`);
}

function shutdown(server: Pick<Server, 'close' | 'closeAllConnections'>, cleanup: () => void): void {
  process.once('SIGTERM', () => {
    cleanup();
    server.close();
    server.closeAllConnections();
  });
}

interface HubOptions {
  bind: string;
  port: number;
  url: string | undefined;
  roots: string[];
  archive: string | undefined;
}

async function startReviewListener(bind: string, stopping: AbortSignal): Promise<string | undefined> {
  try {
    const review = reviewEndpoint();
    if (review === undefined) return undefined;
    const [cert, key] = await Promise.all([
      readFile(join(config.reviewState, 'https-cert.pem')),
      readFile(join(config.reviewState, 'https-key.pem')),
    ]);
    const secure = reviewServer({ cert, key });
    await listen(secure, bind, Number(new URL(review.origin).port || 443));
    if (stopping.aborted) {
      secure.close();
      secure.closeAllConnections();
      return undefined;
    }
    shutdown(secure, () => undefined);
    return review.origin;
  } catch (error) {
    process.stderr.write(`media-gallery: review HTTPS unavailable: ${String(error)}\n`);
    return undefined;
  }
}

export async function runHub(options: HubOptions): Promise<void> {
  const roots = options.roots.map(root => resolvedPath(expandUser(root)));
  approveRoots(new ApprovedRoots(roots, options.archive === undefined ? undefined : resolvedPath(expandUser(options.archive))));
  discover(roots);
  const review: { origin: string | undefined } = { origin: undefined };
  const server = galleryServer(undefined, () => review.origin);
  const port = await listen(server, options.bind, options.port);
  let timer: NodeJS.Timeout | undefined;
  const stopping = new AbortController();
  const prune = (): void => {
    pruneThumbnails(config.thumbs).catch((error: unknown) => { process.stderr.write(`media-gallery: ${String(error)}\n`); });
  };
  prune();
  const pruning = setInterval(prune, 24 * 60 * 60_000);
  const stopDelivery = startDelivery();
  shutdown(server, () => {
    stopping.abort();
    stopDelivery();
    clearTimeout(timer);
    clearInterval(pruning);
  });
  review.origin = await startReviewListener(options.bind, stopping.signal);
  if (stopping.signal.aborted) return;
  async function publish(): Promise<void> {
    try {
      const address = options.bind === '' || options.bind === '0.0.0.0' ? await lanAddress() : options.bind;
      const url = options.url === undefined || options.url === '' ? `http://${address}:${port}` : options.url;
      if (!stopping.signal.aborted) publishHub(url, port, roots);
    } catch (error) {
      process.stderr.write(`media-gallery: ${String(error)}\n`);
    }
    if (!stopping.signal.aborted) timer = setTimeout(() => void publish(), 30_000);
  }
  await publish();
}

export async function runLocal(gallery: Gallery, port: number): Promise<void> {
  const server = galleryServer(gallery);
  await listen(server, '0.0.0.0', port);
  shutdown(server, () => undefined);
  if (process.send) {
    const abandon = (): void => {
      server.close();
      server.closeAllConnections();
    };
    process.once('disconnect', abandon);
    process.once('message', (message: unknown) => {
      if (message !== 'published') return;
      process.off('disconnect', abandon);
      process.disconnect();
    });
    process.send('ready');
  }
}
