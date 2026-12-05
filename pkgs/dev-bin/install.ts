import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { findGit, type GitInfo, type Readable } from "./git.ts";

export const PREFIX = "dev-";
export const MANIFEST = ".dev-bin.json";
const LOCK = ".dev-bin.lock";
const TEMP = ".dev-bin-tmp.";
const MAX_SIZE = 2 ** 30;
const NAME = /^dev-[A-Za-z0-9][\w.+-]{0,59}$/;
const VERSIONED = /[-_@]v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?$/;
const LEFTOVER_SUFFIX = /^(?:[-_.@]v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+)?(?:\+[0-9A-Za-z.]+)?|\.old|\.bak|\.orig|\.prev|\.new|~)$/;
const RESERVED = new Set(["dev-bin"]);

export class Refused extends Error {}

export interface Installer {
  readonly kind: "host" | "sandbox";
  readonly user?: string;
  readonly sandbox?: string;
}

export interface Entry {
  readonly name: string;
  readonly sha256: string;
  readonly size: number;
  readonly source: string;
  readonly installedAt: string;
  readonly installedBy: Installer;
  readonly git?: GitInfo;
}

interface Manifest {
  version: 1;
  entries: Record<string, Entry>;
}

export interface SourceLimits {
  /** Real paths the source must lie under: a sandbox's own worktree. */
  readonly roots: readonly string[];
  readonly deny: readonly string[];
  /** Directories the sandbox can read, the only places provenance is read from. */
  readonly visible: readonly string[];
}

export interface InstallOptions {
  readonly dir: string;
  readonly source: string;
  readonly name?: string;
  readonly allowShadow?: boolean;
  readonly shadowDirs: readonly string[];
  readonly installer: Installer;
  readonly cwd?: string;
  readonly limits?: SourceLimits;
  readonly flock?: string;
}

export function within(path: string, dirs: readonly string[]): boolean {
  return dirs.some((dir) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`));
}

export function devName(raw: string): string {
  const name = raw.startsWith(PREFIX) ? raw : `${PREFIX}${raw}`;
  if (!NAME.test(name)) {
    throw new Refused(`invalid name ${JSON.stringify(name)}: use letters, digits, '.', '_', '+' and '-', starting with a letter or digit`);
  }
  if (RESERVED.has(name)) throw new Refused(`${name} is reserved`);
  if (VERSIONED.test(name)) {
    throw new Refused(`${name} looks versioned; install it under its plain name so only the newest copy exists`);
  }
  return name;
}

export function leftoverNames(name: string, files: readonly string[], managed: ReadonlySet<string>): string[] {
  return files.filter((file) => {
    if (file === name || managed.has(file)) return false;
    if (file.startsWith(`${TEMP}${name}.`)) return /^[0-9a-f]{16}$/.test(file.slice(TEMP.length + name.length + 1));
    return file.startsWith(name) && LEFTOVER_SUFFIX.test(file.slice(name.length));
  });
}

export async function findShadow(name: string, dirs: readonly string[], devBin: string): Promise<string | undefined> {
  const own = await fs.realpath(devBin).catch(() => devBin);
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!isAbsolute(dir) || seen.has(dir)) continue;
    seen.add(dir);
    if (dir === devBin || (await fs.realpath(dir).catch(() => dir)) === own) continue;
    const candidate = join(dir, name);
    try {
      await fs.access(candidate, constants.X_OK);
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch {
      // Not there.
    }
  }
  return undefined;
}

export function defaultShadowDirs(home: string, user: string, path: string | undefined): string[] {
  return [
    "/run/wrappers/bin",
    `${home}/.nix-profile/bin`,
    `${home}/.local/state/nix/profile/bin`,
    `/etc/profiles/per-user/${user}/bin`,
    "/nix/var/nix/profiles/default/bin",
    "/run/current-system/sw/bin",
    ...(path ?? "").split(":"),
  ];
}

interface OpenedSource {
  readonly handle: FileHandle;
  readonly real: string;
}

function denied(path: string, limits: SourceLimits): boolean {
  return !within(path, limits.roots) || within(path, limits.deny);
}

async function openSource(source: string, limits: SourceLimits | undefined): Promise<OpenedSource> {
  if (!isAbsolute(source)) throw new Refused(`${source} is not an absolute path`);
  const info = await fs.lstat(source).catch((error: unknown) => {
    throw new Refused(`cannot read ${source}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
  });
  if (info.isSymbolicLink()) throw new Refused(`${source} is a symlink; pass the file it points to`);
  if (!info.isFile()) throw new Refused(`${source} is not a regular file`);
  if (limits !== undefined && denied(await fs.realpath(source), limits)) {
    throw new Refused(`${source} is outside this sandbox's worktree`);
  }

  let handle: FileHandle;
  try {
    handle = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new Refused(`${source} is a symlink; pass the file it points to`);
    throw new Refused(`cannot open ${source}: ${code ?? "error"}`);
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Refused(`${source} is not a regular file`);
    if (opened.size === 0) throw new Refused(`${source} is empty`);
    if (opened.size > MAX_SIZE) throw new Refused(`${source} is larger than ${MAX_SIZE >> 20} MiB`);
    // The open file's own path, so a directory swapped for a symlink after the check can't widen it.
    const real = await fs.readlink(`/proc/self/fd/${handle.fd}`);
    if (limits !== undefined && denied(real, limits)) throw new Refused(`${source} is outside this sandbox's worktree`);
    return { handle, real };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function provenance(real: string, cwd: string | undefined, limits: SourceLimits | undefined): Promise<GitInfo | undefined> {
  const readable: Readable = limits === undefined ? () => true : (path) => within(path, limits.visible);
  const fromSource = await findGit(dirname(real), readable);
  if (cwd === undefined || !isAbsolute(cwd) || (limits !== undefined && !within(cwd, limits.visible))) return fromSource;
  const fromCwd = await findGit(cwd, readable);
  // A linked worktree builds into its main checkout's target dir, so credit the worktree that ran it.
  if (fromCwd !== undefined && fromSource !== undefined && fromCwd.repo === fromSource.repo) return fromCwd;
  return fromSource;
}

async function withLock<T>(dir: string, flock: string, action: () => Promise<T>): Promise<T> {
  const child = spawn(flock, ["-x", "-w", "120", join(dir, LOCK), "cat"], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<number | null>((resolveExit) => {
    child.once("error", () => { resolveExit(null); });
    child.once("close", resolveExit);
  });
  const held = await new Promise<boolean>((resolveHeld) => {
    child.stdout.once("data", () => { resolveHeld(true); });
    void exited.then(() => { resolveHeld(false); });
    child.stdin.write("\n");
  });
  if (!held) throw new Refused("another dev-bin install held the lock for two minutes; try again");
  try {
    return await action();
  } finally {
    child.stdin.end();
    await exited;
  }
}

async function readManifest(dir: string): Promise<Manifest> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(join(dir, MANIFEST), "utf8"));
    if (typeof value === "object" && value !== null && "entries" in value && typeof value.entries === "object" && value.entries !== null) {
      return { version: 1, entries: { ...(value.entries as Record<string, Entry>) } };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(`dev-bin: ${MANIFEST} is unreadable; starting a new one\n`);
    }
  }
  return { version: 1, entries: {} };
}

async function writeManifest(dir: string, manifest: Manifest): Promise<void> {
  const temporary = join(dir, `${TEMP}${MANIFEST}.${randomBytes(8).toString("hex")}`);
  await fs.writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644, flag: "wx" });
  await fs.rename(temporary, join(dir, MANIFEST));
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function copyInto(source: FileHandle, target: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  const output = await fs.open(target, "wx", 0o600);
  const buffer = Buffer.allocUnsafe(1 << 20);
  let size = 0;
  try {
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, size);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > MAX_SIZE) throw new Refused(`the source grew past ${MAX_SIZE >> 20} MiB while copying`);
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) {
        offset += (await output.write(chunk, offset)).bytesWritten;
      }
    }
    await output.sync();
  } finally {
    await output.close();
  }
  return { sha256: hash.digest("hex"), size };
}

export async function ensureDir(dir: string): Promise<void> {
  if (!isAbsolute(dir)) throw new Refused(`DEV_BIN must be an absolute path, not ${dir}`);
  await fs.mkdir(dir, { recursive: true, mode: 0o755 });
  if ((await fs.lstat(dir)).isSymbolicLink()) throw new Refused(`DEV_BIN ${dir} must be a directory, not a symlink`);
}

export async function install(options: InstallOptions): Promise<Entry> {
  const { dir, limits } = options;
  const source = resolve(options.source);
  const name = devName(options.name ?? basename(source));
  await ensureDir(dir);
  const opened = await openSource(source, limits);
  try {
    if (!options.allowShadow) {
      const shadowed = await findShadow(name, options.shadowDirs, dir);
      if (shadowed !== undefined) {
        throw new Refused(`${name} would shadow ${shadowed}; pick another --name, or pass --allow-shadow if that is intended`);
      }
    }
    const git = await provenance(opened.real, options.cwd, limits);

    return await withLock(dir, options.flock ?? "flock", async () => {
      const temporary = join(dir, `${TEMP}${name}.${randomBytes(8).toString("hex")}`);
      let entry: Entry;
      try {
        const { sha256, size } = await copyInto(opened.handle, temporary);
        await fs.chmod(temporary, 0o755);
        await fs.rename(temporary, join(dir, name));
        entry = {
          name,
          sha256,
          size,
          source: opened.real,
          installedAt: new Date().toISOString(),
          installedBy: options.installer,
          ...(git === undefined ? {} : { git }),
        };
      } catch (error) {
        await fs.unlink(temporary).catch(() => undefined);
        throw error;
      }

      const manifest = await readManifest(dir);
      manifest.entries[name] = entry;
      await removeLeftovers(dir, name, manifest);
      await writeManifest(dir, manifest);
      await syncDirectory(dir);
      return entry;
    });
  } finally {
    await opened.handle.close();
  }
}

async function removeLeftovers(dir: string, name: string, manifest: Manifest): Promise<string[]> {
  const files = await fs.readdir(dir);
  const leftovers = leftoverNames(name, files, new Set(Object.keys(manifest.entries)));
  for (const file of leftovers) {
    const info = await fs.lstat(join(dir, file)).catch(() => undefined);
    if (info !== undefined && !info.isDirectory()) await fs.unlink(join(dir, file));
  }
  return leftovers;
}

export async function remove(dir: string, raw: string, flock = "flock"): Promise<boolean> {
  const name = raw.startsWith(PREFIX) ? raw : `${PREFIX}${raw}`;
  await ensureDir(dir);
  return withLock(dir, flock, async () => {
    const manifest = await readManifest(dir);
    const known = name in manifest.entries;
    manifest.entries = Object.fromEntries(Object.entries(manifest.entries).filter(([key]) => key !== name));
    const removed = await fs.unlink(join(dir, name)).then(() => true, () => false);
    await removeLeftovers(dir, name, manifest);
    await writeManifest(dir, manifest);
    return known || removed;
  });
}

export interface Listing {
  readonly entries: readonly (Entry & { readonly state: "ok" | "missing" | "modified" })[];
  readonly unmanaged: readonly string[];
}

export async function list(dir: string): Promise<Listing> {
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  const manifest = await readManifest(dir);
  const entries: Listing["entries"][number][] = [];
  for (const entry of Object.values(manifest.entries).sort((a, b) => a.name.localeCompare(b.name))) {
    const info = await fs.lstat(join(dir, entry.name)).catch(() => undefined);
    const state = info === undefined ? "missing" as const : info.isFile() && info.size === entry.size ? "ok" as const : "modified" as const;
    entries.push({ ...entry, state });
  }
  const unmanaged = files.filter((file) => !file.startsWith(".") && !(file in manifest.entries)).sort();
  return { entries, unmanaged };
}
