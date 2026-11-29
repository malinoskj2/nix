import { cwd } from "node:process";
import { readlink, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getSystemErrorMessage, getSystemErrorName } from "node:util";
import { readText } from "./text.ts";

export function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}

export async function readOptionalText(path: string): Promise<string | undefined> {
  try {
    return await readText(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

const unresolvedPathErrors = new Set(["ENOENT", "ENOTDIR", "EACCES", "ELOOP"]);

async function resolveComponents(path: string, base: string, links: Set<string>): Promise<string> {
  let resolved = path.startsWith("/") ? "/" : base;
  for (const component of path.split("/")) {
    if (component === "" || component === ".") continue;
    if (component === "..") {
      resolved = dirname(resolved);
      continue;
    }
    const candidate = join(resolved, component);
    resolved = await resolveComponent(candidate, links);
  }
  return resolved;
}

async function resolveComponent(path: string, links: Set<string>): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!unresolvedPathErrors.has(errorCode(error) ?? "")) throw error;
  }

  // Resolve dangling symlinks too, since an explicit output path may not exist yet.
  if (links.has(path)) return path;
  let target: string;
  try {
    target = await readlink(path);
  } catch (error) {
    const code = errorCode(error) ?? "";
    if (code === "EINVAL" || unresolvedPathErrors.has(code)) return path;
    throw error;
  }
  links.add(path);
  try {
    return await resolveComponents(target, dirname(path), links);
  } finally {
    links.delete(path);
  }
}

export async function resolvePath(path: string): Promise<string> {
  return resolveComponents(path, cwd(), new Set());
}

export function inputPath(path: string): string {
  const root = path.startsWith("//") && !path.startsWith("///") ? "//" : path.startsWith("/") ? "/" : "";
  const components = path.split("/").filter((component) => component !== "" && component !== ".");
  return (root + components.join("/")) || ".";
}

const errorTypes = new Map([
  ["ENOENT", "FileNotFoundError"],
  ["EEXIST", "FileExistsError"],
  ["EACCES", "PermissionError"],
  ["EPERM", "PermissionError"],
  ["EISDIR", "IsADirectoryError"],
  ["ENOTDIR", "NotADirectoryError"],
]);

export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if ("errno" in error && typeof error.errno === "number") {
    const path = "path" in error && typeof error.path === "string" ? error.path : undefined;
    return formatSystemError(error.errno, path);
  }
  return `${error.name}: ${error.message}`;
}

function formatSystemError(errno: number, path: string | undefined): string {
  const type = errorTypes.get(getSystemErrorName(errno)) ?? "OSError";
  const message = getSystemErrorMessage(errno);
  return `${type}: [Errno ${Math.abs(errno)}] ${message.slice(0, 1).toUpperCase()}${message.slice(1)}${path === undefined ? "" : `: '${path}'`}`;
}
