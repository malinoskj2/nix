import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { open, readlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const archiveDay = /^\d{4}-\d{2}-\d{2}$/u;

// Node doesn't export O_PATH. It names a file without opening its contents, so a check never waits on a FIFO or
// touches a device, and reopening the descriptor reaches the file that was checked whatever its path leads to by then.
const oPath = 0o10_000_000;

export function isInside(folder: string, path: string): boolean {
  const below = relative(folder, path);
  return below !== '' && below !== '..' && !below.startsWith(`..${sep}`) && !isAbsolute(below);
}

// The files one gallery may show: those in its project, and copies of the project's files that were moved to the
// archive, which keeps them at <archive>/<day>/<original absolute path> and leaves symlinks behind.
export class ApprovedFolder {
  readonly root: string;
  readonly #archive: string | undefined;

  constructor(root: string, archive?: string) {
    this.root = root;
    this.#archive = archive;
  }

  contains(realPath: string): boolean {
    if (isInside(this.root, realPath)) return true;
    if (this.#archive === undefined || !isInside(this.#archive, realPath)) return false;
    const [day = '', ...original] = relative(this.#archive, realPath).split(sep);
    return archiveDay.test(day) && isInside(this.root, `/${original.join('/')}`);
  }
}

export class ApprovedRoots {
  readonly paths: readonly string[];
  readonly #archive: string | undefined;

  constructor(paths: readonly string[], archive?: string) {
    this.paths = paths;
    this.#archive = archive;
  }

  // A gallery kept under a project's .tmp shows that project's files; any other shows only its own folder.
  folderFor(gallery: string): ApprovedFolder | undefined {
    const root = this.paths.find(path => isInside(path, gallery));
    if (root === undefined) return undefined;
    const parts = relative(root, gallery).split(sep);
    const scratch = parts.indexOf('.tmp');
    return new ApprovedFolder(scratch === -1 ? gallery : join(root, ...parts.slice(0, scratch)), this.#archive);
  }
}

const hub = { approved: new ApprovedRoots([]) };

export function approveRoots(roots: ApprovedRoots): void {
  hub.approved = roots;
}

export function approvedFolder(gallery: string): ApprovedFolder | undefined {
  return hub.approved.folderFor(gallery);
}

interface CheckedFile {
  link: string;
  path: string;
  stat: BigIntStats;
}

function isUnreachable(error: unknown): boolean {
  return error instanceof Error && 'code' in error;
}

function withChecked<T>(path: string, folder: ApprovedFolder | undefined, use: (file: CheckedFile) => T): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, oPath);
  } catch (error) {
    if (isUnreachable(error)) return undefined;
    throw error;
  }
  try {
    const link = `/proc/self/fd/${fd}`;
    const file = { link, path: readlinkSync(link), stat: fstatSync(fd, { bigint: true }) };
    if (!file.stat.isFile() || folder?.contains(file.path) === false) return undefined;
    return use(file);
  } finally {
    closeSync(fd);
  }
}

export function checkedStat(path: string, folder?: ApprovedFolder): BigIntStats | undefined {
  return withChecked(path, folder, file => file.stat);
}

export function readChecked(path: string, folder?: ApprovedFolder): string | undefined {
  return withChecked(path, folder, file => readFileSync(file.link, 'utf8'));
}

export interface OpenedFile {
  handle: FileHandle;
  path: string;
  stat: BigIntStats;
}

export async function openChecked(path: string, folder?: ApprovedFolder): Promise<OpenedFile | undefined> {
  let named: FileHandle | undefined;
  try {
    named = await open(path, oPath);
    const link = `/proc/self/fd/${named.fd}`;
    const [realPath, stat] = await Promise.all([readlink(link), named.stat({ bigint: true })]);
    if (!stat.isFile() || folder?.contains(realPath) === false) return undefined;
    return { handle: await open(link, constants.O_RDONLY | constants.O_NONBLOCK), path: realPath, stat };
  } catch (error) {
    if (isUnreachable(error)) return undefined;
    throw error;
  } finally {
    await named?.close();
  }
}
