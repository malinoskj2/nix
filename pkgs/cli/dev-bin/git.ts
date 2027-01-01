import { constants, promises as fs } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface GitInfo {
  readonly worktree: string;
  readonly repo: string;
  readonly commit?: string;
  readonly ref?: string;
}

/** Whether a physical path may be read at all. */
export type Guard = (realPath: string) => boolean;

export const ANYWHERE: Guard = () => true;

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REF = /^refs\/[\w./-]{1,240}$/;
const SMALL = 4096;
const PACKED_REFS = 16 * 1024 * 1024;

function isErrno(error: unknown): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string";
}

export async function physical(path: string): Promise<string | undefined> {
  return fs.realpath(path).catch(() => undefined);
}

/** Reads a small regular file only when both its resolved path and the opened file pass the guard. */
export async function readSmall(path: string, guard: Guard, limit = SMALL): Promise<string | undefined> {
  const real = await physical(path);
  if (real === undefined || !guard(real)) return undefined;
  let handle;
  try {
    handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isErrno(error)) return undefined;
    throw error;
  }
  try {
    if (!guard(await fs.readlink(`/proc/self/fd/${handle.fd}`))) return undefined;
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) return undefined;
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function resolveRef(gitdir: string, commondir: string, ref: string, guard: Guard): Promise<string | undefined> {
  if (!REF.test(ref) || ref.split("/").includes("..")) return undefined;
  for (const base of [gitdir, commondir]) {
    const value = (await readSmall(join(base, ref), guard))?.trim();
    if (value !== undefined && SHA.test(value)) return value;
  }
  const packed = await readSmall(join(commondir, "packed-refs"), guard, PACKED_REFS);
  for (const line of packed?.split("\n") ?? []) {
    const [sha, name] = line.split(" ");
    if (name === ref && sha !== undefined && SHA.test(sha)) return sha;
  }
  return undefined;
}

async function gitdirOf(worktree: string, dotGit: string, isFile: boolean, guard: Guard): Promise<string | undefined> {
  if (!isFile) return physical(dotGit);
  const match = /^gitdir: (.+)$/m.exec((await readSmall(dotGit, guard)) ?? "");
  return match?.[1] === undefined ? undefined : physical(resolve(worktree, match[1].trim()));
}

async function describeWorktree(worktree: string, gitdir: string, guard: Guard): Promise<GitInfo | undefined> {
  if (!guard(gitdir)) return undefined;
  const common = (await readSmall(join(gitdir, "commondir"), guard))?.trim();
  const commondir = common ? await physical(resolve(gitdir, common)) : gitdir;
  if (commondir === undefined || !guard(commondir)) return undefined;
  const repo = basename(commondir) === ".git" ? dirname(commondir) : commondir;
  const head = (await readSmall(join(gitdir, "HEAD"), guard))?.trim() ?? "";
  if (SHA.test(head)) return { worktree, repo, commit: head };
  const ref = /^ref: (\S+)$/.exec(head)?.[1];
  if (ref === undefined) return { worktree, repo };
  const commit = await resolveRef(gitdir, commondir, ref, guard);
  return { worktree, repo, ref, ...(commit === undefined ? {} : { commit }) };
}

/**
 * Reads the repository containing `start` from its files, never running git in it. Provenance
 * only: every path is resolved and passed through the guard before it is touched.
 */
export async function findGit(start: string, guard: Guard = ANYWHERE): Promise<GitInfo | undefined> {
  let directory = await physical(start);
  for (let depth = 0; directory !== undefined && depth < 64; depth++) {
    if (!guard(directory)) return undefined;
    const dotGit = join(directory, ".git");
    const info = await fs.lstat(dotGit).catch(() => undefined);
    if (info?.isDirectory() || info?.isFile()) {
      const gitdir = await gitdirOf(directory, dotGit, info.isFile(), guard);
      return gitdir === undefined ? undefined : describeWorktree(directory, gitdir, guard);
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

/**
 * The main checkout of a linked worktree, only when both links agree: `<worktree>/.git` names
 * `<main>/.git/worktrees/<id>`, whose `gitdir` file names `<worktree>/.git` again, and
 * `<main>/.git` is that directory itself. `commondir` is never consulted.
 */
export async function linkedMainCheckout(worktree: string, guard: Guard): Promise<string | undefined> {
  const real = await physical(worktree);
  if (real === undefined || !guard(real)) return undefined;
  const dotGit = join(real, ".git");
  if (!(await fs.lstat(dotGit).catch(() => undefined))?.isFile()) return undefined;
  const gitdir = await gitdirOf(real, dotGit, true, guard);
  if (gitdir === undefined || !guard(gitdir)) return undefined;
  const worktrees = dirname(gitdir);
  const common = dirname(worktrees);
  if (basename(worktrees) !== "worktrees" || basename(common) !== ".git") return undefined;

  const back = (await readSmall(join(gitdir, "gitdir"), guard))?.trim();
  if (!back || (await physical(resolve(gitdir, back))) !== dotGit) return undefined;

  const main = dirname(common);
  const mainGit = join(main, ".git");
  if (!(await fs.lstat(mainGit).catch(() => undefined))?.isDirectory()) return undefined;
  if ((await physical(mainGit)) !== common || !guard(main)) return undefined;
  return main;
}
