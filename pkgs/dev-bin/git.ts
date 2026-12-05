import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface GitInfo {
  readonly worktree: string;
  readonly repo: string;
  readonly commit?: string;
  readonly ref?: string;
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REF = /^refs\/[\w./-]{1,240}$/;
const SMALL = 4096;
const PACKED_REFS = 16 * 1024 * 1024;

export type Readable = (path: string) => boolean;

function isErrno(error: unknown): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string";
}

async function readSmall(path: string, limit = SMALL): Promise<string | undefined> {
  let handle;
  try {
    handle = await fs.open(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) return undefined;
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch (error) {
    if (isErrno(error)) return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

async function resolveRef(gitdir: string, commondir: string, ref: string): Promise<string | undefined> {
  if (!REF.test(ref) || ref.split("/").includes("..")) return undefined;
  for (const base of [gitdir, commondir]) {
    const value = (await readSmall(join(base, ref)))?.trim();
    if (value !== undefined && SHA.test(value)) return value;
  }
  const packed = await readSmall(join(commondir, "packed-refs"), PACKED_REFS);
  for (const line of packed?.split("\n") ?? []) {
    const [sha, name] = line.split(" ");
    if (name === ref && sha !== undefined && SHA.test(sha)) return sha;
  }
  return undefined;
}

async function gitdirOf(worktree: string, dotGit: string, isFile: boolean): Promise<string | undefined> {
  if (!isFile) return dotGit;
  const match = /^gitdir: (.+)$/m.exec((await readSmall(dotGit)) ?? "");
  return match?.[1] === undefined ? undefined : resolve(worktree, match[1].trim());
}

async function describeWorktree(worktree: string, gitdir: string, readable: Readable): Promise<GitInfo> {
  const common = (await readSmall(join(gitdir, "commondir")))?.trim();
  const commondir = common ? resolve(gitdir, common) : gitdir;
  const repo = commondir.endsWith("/.git") ? dirname(commondir) : commondir;
  if (!readable(gitdir) || !readable(commondir)) return { worktree, repo };
  const head = (await readSmall(join(gitdir, "HEAD")))?.trim() ?? "";
  if (SHA.test(head)) return { worktree, repo, commit: head };
  const ref = /^ref: (\S+)$/.exec(head)?.[1];
  if (ref === undefined) return { worktree, repo };
  const commit = await resolveRef(gitdir, commondir, ref);
  return { worktree, repo, ref, ...(commit === undefined ? {} : { commit }) };
}

/** Reads the repository containing `start` from its files, never running git in it. */
export async function findGit(start: string, readable: Readable = () => true): Promise<GitInfo | undefined> {
  let directory = resolve(start);
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = join(directory, ".git");
    const info = await fs.lstat(dotGit).catch(() => undefined);
    if (info?.isDirectory() || info?.isFile()) {
      const gitdir = await gitdirOf(directory, dotGit, info.isFile());
      return gitdir === undefined ? undefined : describeWorktree(directory, gitdir, readable);
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}
