import { readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { errorCode } from "./json-object.js";

function linkTarget(candidate: string): string | undefined {
  try {
    return readlinkSync(candidate);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EINVAL") return undefined;
    throw error;
  }
}

function existingPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

export function physicalPath(path: string): string {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  const existing = existingPath(absolute);
  if (existing !== undefined) return existing;
  let resolved = "/";
  let links = 0;
  const pending = absolute.split("/").reverse();
  for (let component = pending.pop(); component !== undefined; component = pending.pop()) {
    if (component === "" || component === ".") continue;
    if (component === "..") {
      resolved = dirname(resolved);
      continue;
    }
    const candidate = resolved === "/" ? `/${component}` : `${resolved}/${component}`;
    const target = linkTarget(candidate);
    if (target === undefined) {
      resolved = candidate;
      continue;
    }
    links++;
    if (links > 40) throw new Error(`Too many symlinks in ${path}`);
    if (isAbsolute(target)) resolved = "/";
    pending.push(...target.split("/").reverse());
  }
  return resolved;
}
