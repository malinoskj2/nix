import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { errorCode, errorMessage } from "./json-object.js";
import { display, refuse } from "./runner-domain.js";

const O_PATH = 0x200000; // Linux open(2); Node's constants do not include O_PATH.
type Kind = "dir" | "file" | "any";

function pathParts(path: unknown): string[] {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) {
    refuse(`not an absolute path: ${display(path)}`);
  }
  if (path === "/") return [];
  const parts = path.slice(1).split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    refuse(`path must be normalized, without . or .. or //: ${path}`);
  }
  return parts;
}

function startsWith(parts: string[], prefix: string[]): boolean {
  return prefix.every((part, index) => parts[index] === part);
}

function descriptor(fd: number): string {
  return `/proc/self/fd/${fd}`;
}

function openBeneath(root: number, parts: string[], kind: Kind, shown: string): number {
  let fd = openSync(descriptor(root), O_PATH | constants.O_DIRECTORY);
  try {
    for (const [index, part] of parts.entries()) {
      const directory = index < parts.length - 1 || kind === "dir" ? constants.O_DIRECTORY : 0;
      const child = openSync(`${descriptor(fd)}/${part}`, O_PATH | constants.O_NOFOLLOW | directory);
      closeSync(fd);
      fd = child;
    }
    const stat = fstatSync(fd);
    if (kind === "dir" && !stat.isDirectory()) refuse(`not a directory: ${shown}`);
    if (kind === "file" && !stat.isFile()) refuse(`not a regular file: ${shown}`);
    if (kind === "any" && !stat.isDirectory() && !stat.isFile()) refuse(`not a file or directory: ${shown}`);
    return fd;
  } catch (error) {
    closeSync(fd);
    const code = errorCode(error);
    if (code === "ELOOP" || code === "ENOTDIR")
      refuse(`${shown}: a component is a symlink or not a directory`);
    if (code !== undefined) refuse(`${shown}: ${errorMessage(error)}`);
    throw error;
  }
}

export class Pins {
  readonly worktree: string;
  readonly root: string;
  private readonly worktreeParts: string[];
  private readonly rootParts: string[];
  private fd: number | undefined;

  constructor(worktree: string, roots: string[], denied: string[]) {
    this.worktree = worktree;
    this.worktreeParts = pathParts(worktree);
    for (const path of denied) {
      const parts = pathParts(path);
      if (startsWith(this.worktreeParts, parts) || startsWith(parts, this.worktreeParts)) {
        refuse(`sandboxes may only read ${path}`);
      }
    }
    const root = roots.find((candidate) => {
      const parts = pathParts(candidate);
      return this.worktreeParts.length > parts.length && startsWith(this.worktreeParts, parts);
    });
    if (root === undefined) refuse(`worktree must be inside one of: ${roots.join(", ")}`);
    this.root = root;
    this.rootParts = pathParts(root);
    const fd = openSync(root, O_PATH | constants.O_DIRECTORY);
    try {
      this.fd = openBeneath(fd, this.worktreeParts.slice(this.rootParts.length), "dir", worktree);
    } finally {
      closeSync(fd);
    }
    try {
      lstatSync(`${descriptor(this.fd)}/.git`);
    } catch {
      this.close();
      refuse(`not a Git worktree (no .git): ${worktree}`);
    }
  }

  inside(path: unknown): string[] {
    const parts = pathParts(path);
    if (!startsWith(parts, this.worktreeParts))
      refuse(`path outside the worktree ${this.worktree}: ${display(path)}`);
    return parts.slice(this.worktreeParts.length);
  }

  private open(path: unknown, kind: Kind): number {
    if (this.fd === undefined) throw new Error("Worktree descriptor is closed");
    return openBeneath(this.fd, this.inside(path), kind, String(path));
  }

  subpath(path: unknown, kind: Kind = "any"): string {
    closeSync(this.open(path, kind));
    return pathParts(path).slice(this.rootParts.length).join("/");
  }

  read(path: unknown, limit = 1 << 20): Buffer {
    const fd = this.open(path, "file");
    try {
      const opened = openSync(descriptor(fd), constants.O_RDONLY);
      try {
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < buffer.length) {
          const count = readSync(opened, buffer, length, buffer.length - length, null);
          if (count === 0) break;
          length += count;
        }
        if (length > limit) refuse(`${String(path)}: larger than ${limit} bytes`);
        return buffer.subarray(0, length);
      } finally {
        closeSync(opened);
      }
    } finally {
      closeSync(fd);
    }
  }

  close(): void {
    if (this.fd === undefined) return;
    closeSync(this.fd);
    this.fd = undefined;
  }
}
