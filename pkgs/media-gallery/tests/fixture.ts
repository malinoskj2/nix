import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isRecord } from '../manifest.ts';

const cliScript = join(import.meta.dirname, '../cli.ts');

export interface Fixture {
  root: string;
  registry: string;
  dir: string;
  manifest: string;
  png: string;
  mp4: string;
  env: NodeJS.ProcessEnv;
}

const signatures = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  mp4: Buffer.from('\0\0\0\x18ftypmp42', 'latin1'),
};

// Bytes the hub takes for that format, though no decoder would.
export function mediaBytes(format: keyof typeof signatures, content: Buffer): Buffer {
  const signature = signatures[format];
  return Buffer.concat([signature, content.subarray(signature.length)]);
}

export async function fixture(test: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'media-gallery-'));
  test.after(async () => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'project/.tmp/gallery');
  const registry = join(root, 'registry');
  const png = join(root, 'project/a.png');
  const mp4 = join(root, 'project/b.mp4');
  const env = {
    ...process.env,
    COLUMNS: '80',
    MEDIA_GALLERY_DIR: dir,
    MEDIA_GALLERY_REGISTRY: registry,
    MEDIA_GALLERY_THUMBS: join(root, 'thumbs'),
    MEDIA_GALLERY_REVIEW_STATE: join(root, 'review-state'),
    ORCA_CHAT_SCRATCH_DIR: undefined,
    ORCA_CLI_COMMAND: undefined,
    ORCA_AGENT_SESSION_ID: undefined,
    ORCA_TERMINAL_HANDLE: undefined,
    MEDIA_GALLERY_TEMPLATE: join(import.meta.dirname, '../gallery.html'),
    MEDIA_GALLERY_FONTS: join(root, 'fonts'),
  };
  await mkdir(join(root, 'project'));
  const bytes = Array.from({ length: 1024 }, (_, i) => i % 256);
  await writeFile(png, mediaBytes('png', Buffer.from(bytes)));
  await writeFile(mp4, mediaBytes('mp4', Buffer.concat(Array.from({ length: 10 }, () => Buffer.from(bytes)))));
  return { root, dir, registry, png, mp4, manifest: join(dir, 'gallery.json'), env };
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

export async function cli(fixture: Fixture, args: string[], options: { stdin?: string; binary?: string } = {}): Promise<Result> {
  const binary = options.binary ?? process.env['MEDIA_GALLERY_TEST_BINARY'];
  const bin = binary ?? process.execPath;
  const argv = binary === undefined ? [cliScript, ...args] : args;
  return new Promise((done, fail) => {
    const child = execFile(bin, argv, { env: fixture.env, cwd: fixture.root, timeout: 12_000 }, (error, stdout, stderr) => {
      if (!error) done({ code: 0, stdout, stderr });
      else if (typeof error.code === 'number') done({ code: error.code, stdout, stderr });
      else fail(new Error('gallery CLI did not complete', { cause: error }));
    });
    child.stdin?.end(options.stdin);
  });
}

export async function runTool(bin: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile(bin, args, { timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
      if (error) fail(new Error(`fixture command failed: ${bin}`, { cause: error }));
      else done(stdout);
    });
  });
}
export async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('port reservation failed');
  await new Promise<void>(done => { server.close(() => done()); });
  return address.port;
}

type RawRequest = string | { chunks: string[]; replies: number };

export async function rawResponses(base: string, requests: RawRequest[]): Promise<string[]> {
  const { hostname, port } = new URL(base);
  return new Promise((done, fail) => {
    const socket = createConnection({ host: hostname, port: Number(port), timeout: 5_000 });
    socket.setNoDelay();
    let buffered = Buffer.alloc(0);
    const replies: string[] = [];
    const expected = requests.reduce((total, request) => total + (typeof request === 'string' ? 1 : request.replies), 0);
    let sent = 0;
    let awaiting = 0;
    async function sendNext(): Promise<void> {
      const request = requests[sent++];
      if (request === undefined) return;
      if (typeof request === 'string') {
        awaiting += 1;
        socket.write(request);
        return;
      }
      awaiting += request.replies;
      for (const [index, chunk] of request.chunks.entries()) {
        if (index > 0) await delay(25);
        if (!socket.destroyed) socket.write(chunk);
      }
    }
    socket.once('error', fail);
    socket.once('timeout', () => { socket.destroy(new Error('raw HTTP timed out')); });
    socket.once('end', () => {
      if (replies.length !== expected) fail(new Error(`socket closed after ${replies.length} replies`));
      else done(replies);
    });
    socket.once('connect', () => { void sendNext(); });
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length > 0) {
        const headerEnd = buffered.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const header = buffered.subarray(0, headerEnd).toString('latin1');
        const length = Number(/^Content-Length: (\d+)\r?$/imu.exec(header)?.[1] ?? 0);
        const end = headerEnd + 4 + length;
        if (buffered.length < end) break;
        replies.push(buffered.subarray(0, end).toString('utf8'));
        buffered = buffered.subarray(end);
      }
      if (replies.length === awaiting && sent < requests.length) void sendNext();
    });
  });
}

export function spawnCli(fixture: Fixture, args: string[]): ChildProcess {
  const binary = process.env['MEDIA_GALLERY_TEST_BINARY'];
  return spawn(binary ?? process.execPath, binary === undefined ? [cliScript, ...args] : args, { env: fixture.env, cwd: fixture.root, stdio: ['ignore', 'pipe', 'pipe'] });
}

export async function startHub(test: TestContext, fixture: Fixture, roots = [fixture.root]): Promise<string> {
  return (await launchHub(test, fixture, roots)).base;
}

export async function launchHub(test: TestContext, fixture: Fixture, roots = [fixture.root]): Promise<{ base: string; stop: () => Promise<void>; logs: () => string }> {
  const child = spawnCli(fixture, ['hub', '--bind', '127.0.0.1', '--port', '0', '--discover', ...roots]);
  async function stop(): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(done => {
      child.once('exit', () => done());
      child.kill();
    });
  }
  test.after(stop);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
  return new Promise((done, fail) => {
    const timeout = setTimeout(() => fail(new Error('hub did not start')), 5_000);
    child.once('error', fail);
    child.once('exit', code => {
      clearTimeout(timeout);
      fail(new Error(`hub exited with status ${code}`));
    });
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!stdout.includes('\n')) return;
      clearTimeout(timeout);
      const published = /^media-gallery hub on (.*)$/mu.exec(stdout)?.[1];
      if (published === undefined) fail(new Error(`unexpected hub output: ${stdout}`));
      else done({ base: `http://127.0.0.1:${new URL(published).port}`, stop, logs: () => stderr });
    });
  });
}

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export async function get(base: string, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Reply> {
  return new Promise((done, fail) => {
    const url = new URL(base);
    const req = request({ hostname: url.hostname, port: url.port, path, headers, method, agent: false, timeout: 5_000 }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      response.once('error', fail);
      response.once('end', () => done({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    req.once('error', fail);
    req.once('timeout', () => { req.destroy(new Error('gallery request timed out')); });
    req.end();
  });
}

export function object(text: string | Buffer): Record<string, unknown> {
  const value: unknown = JSON.parse(text.toString());
  if (!isRecord(value)) throw new Error('expected a JSON object');
  return value;
}

export async function readObject(path: string): Promise<Record<string, unknown>> {
  return object(await readFile(path));
}

export function entries(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error('expected a list of objects');
  return value;
}
