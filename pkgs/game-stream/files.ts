import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, statfs, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

const MIB = 1024 * 1024;

export interface FileLimits {
  // One file, in either direction.
  file: number;
  // Everything in the folder.
  folder: number;
  // Left free on the disk, which is the host's.
  spare: number;
}

export const FILE_LIMITS: FileLimits = { file: 512 * MIB, folder: 2048 * MIB, spare: 10 * 1024 * MIB };
const MAX_LISTED = 200;
const MAX_UPLOADS = 3;
const TICKET_MS = 60_000;
const IDLE_MS = 30_000;
const PARTIAL = /^\.upload-[0-9a-f]{16}$/;

export class FileError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// One plain visible name: no separator, no dot file, nothing a terminal or header would act on.
export function safeName(raw: string): string | null {
  const name = raw.normalize("NFC");
  if (!name || name.startsWith(".") || name.trim() !== name) return null;
  if (/[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) return null;
  return Buffer.byteLength(name) <= 200 ? name : null;
}

// "clip.png" taken: "clip (1).png", and so on.
export function numbered(name: string, n: number): string {
  if (n === 0) return name;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

export interface SharedFile {
  name: string;
  size: number;
  modified: number;
}

// The folder both sides use: pages put files in it and take out what is there.
export class FileShare {
  readonly dir: string;
  readonly limits: FileLimits;
  private readonly tickets = new Map<string, { name: string; expires: number }>();
  private readonly transfers = new Set<{ destroy(): void }>();
  private uploads = 0;
  private reserved = 0;
  private sweep: Promise<void> | null = null;

  constructor(dir: string, limits: FileLimits = FILE_LIMITS) {
    this.dir = dir;
    this.limits = limits;
  }

  private async ready(): Promise<void> {
    await mkdir(this.dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    const found = await lstat(this.dir);
    if (!found.isDirectory() || found.uid !== process.getuid?.()) throw new FileError(500, "the files folder isn't a folder of this sandbox's user");
    // Once, before any upload starts one of its own.
    this.sweep ??= readdir(this.dir).then(async (names) => {
      for (const name of names) if (PARTIAL.test(name)) await unlink(join(this.dir, name)).catch(() => {});
    });
    await this.sweep;
  }

  private async scan(): Promise<{ files: SharedFile[]; bytes: number }> {
    const files: SharedFile[] = [];
    let bytes = 0;
    for (const name of await readdir(this.dir)) {
      const found = await lstat(join(this.dir, name)).catch(() => null);
      if (!found?.isFile()) continue;
      // Uploads under way are counted by what they reserved.
      if (PARTIAL.test(name)) continue;
      bytes += found.size;
      if (safeName(name) === name) files.push({ name, size: found.size, modified: Math.round(found.mtimeMs) });
    }
    return { files, bytes };
  }

  async list(): Promise<SharedFile[]> {
    await this.ready();
    return (await this.scan()).files.sort((a, b) => b.modified - a.modified).slice(0, MAX_LISTED);
  }

  async receive(req: IncomingMessage, raw: string): Promise<SharedFile> {
    const name = safeName(raw);
    if (!name) throw new FileError(400, "that file name can't be used here");
    const declared = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(declared) || declared < 0) throw new FileError(411, "the size must be given");
    if (declared > this.limits.file) throw new FileError(413, "the file is over the size limit");
    if (this.uploads >= MAX_UPLOADS) throw new FileError(429, "too many uploads at once");
    this.uploads++;
    this.reserved += declared;
    this.transfers.add(req);
    const partial = join(this.dir, `.upload-${randomBytes(8).toString("hex")}`);
    let created = false;
    try {
      await this.ready();
      if ((await this.scan()).bytes + this.reserved > this.limits.folder) throw new FileError(413, "the files folder is full");
      const disk = await statfs(this.dir);
      if (disk.bavail * disk.bsize - this.reserved < this.limits.spare) throw new FileError(507, "the disk is nearly full");
      const out = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      let size = 0;
      const limit = this.limits.file;
      req.setTimeout(IDLE_MS, () => req.destroy(new Error("the upload stalled")));
      const counted = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > limit || size > declared) done(new FileError(413, "the file is over the size limit"));
          else done(null, chunk);
        },
      });
      await pipeline(req, counted, out.createWriteStream());
      if (size !== declared) throw new FileError(400, "the upload was cut short");
      for (let n = 0; n < 1000; n++) {
        const final = numbered(name, n);
        try {
          await link(partial, join(this.dir, final));
          return { name: final, size, modified: Date.now() };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      throw new FileError(409, "too many files with that name");
    } finally {
      if (created) await unlink(partial).catch(() => {});
      this.transfers.delete(req);
      this.uploads--;
      this.reserved -= declared;
    }
  }

  // The browser downloads by address, where the page's key must not go, so each download gets one of its own.
  async ticket(raw: unknown): Promise<string> {
    const name = typeof raw === "string" ? safeName(raw) : null;
    if (!name || name !== raw) throw new FileError(404, "no such file");
    await this.ready();
    const found = await lstat(join(this.dir, name)).catch(() => null);
    if (!found?.isFile()) throw new FileError(404, "no such file");
    if (found.size > this.limits.file) throw new FileError(413, "the file is over the size limit");
    const now = Date.now();
    for (const [id, t] of this.tickets) if (t.expires < now) this.tickets.delete(id);
    const id = randomBytes(24).toString("base64url");
    this.tickets.set(id, { name, expires: now + TICKET_MS });
    return id;
  }

  async send(res: ServerResponse, id: string): Promise<void> {
    const ticket = this.tickets.get(id);
    this.tickets.delete(id);
    if (!ticket || ticket.expires < Date.now()) throw new FileError(404, "this download link was used or has expired");
    const file = await open(join(this.dir, ticket.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!file) throw new FileError(404, "no such file");
    this.transfers.add(res);
    try {
      const found = await file.stat();
      if (!found.isFile()) throw new FileError(404, "no such file");
      if (found.size > this.limits.file) throw new FileError(413, "the file is over the size limit");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": found.size,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(ticket.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      });
      if (found.size === 0) res.end();
      else await pipeline(file.createReadStream({ start: 0, end: found.size - 1, autoClose: false }), res);
    } finally {
      this.transfers.delete(res);
      await file.close().catch(() => {});
    }
  }

  // The key turned: nothing asked for with the old one goes on.
  revoke(): void {
    this.tickets.clear();
    for (const transfer of this.transfers) transfer.destroy();
  }
}
