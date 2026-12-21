import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { Refused } from "./protocol.ts";
import type { SocketReader } from "./protocol.ts";

export const MAX_LFS_OBJECTS = 10_000;
export const MAX_LFS_TOTAL = 4 * 1024 * 1024 * 1024;
const MAX_POINTER = 1024;
const OID = /^[0-9a-f]{64}$/;
const VERSION = "https://git-lfs.github.com/spec/v1";

export interface LfsObject {
  readonly oid: string;
  readonly size: number;
}

// Parsed the way git-lfs reads a pointer: sorted "key value" lines after the version line.
export function parsePointer(data: Buffer): LfsObject | undefined {
  if (data.length === 0 || data.length > MAX_POINTER || data[data.length - 1] !== 10) return undefined;
  const lines = data.toString("latin1").slice(0, -1).split("\n");
  if (lines[0] !== `version ${VERSION}`) return undefined;
  let oid: string | undefined;
  let size: number | undefined;
  let previous = "";
  for (const line of lines.slice(1)) {
    const match = /^([a-z0-9.-]+) (\S+)$/.exec(line);
    if (match === null) return undefined;
    const [, key = "", value = ""] = match;
    if (key <= previous) return undefined;
    previous = key;
    if (key === "oid") {
      if (!value.startsWith("sha256:") || !OID.test(value.slice(7))) return undefined;
      oid = value.slice(7);
    } else if (key === "size") {
      if (!/^(0|[1-9]\d{0,15})$/.test(value)) return undefined;
      size = Number(value);
    }
  }
  if (oid === undefined || size === undefined || !Number.isSafeInteger(size)) return undefined;
  return { oid, size };
}

export function objectPath(directory: string, oid: string): string {
  return join(directory, oid.slice(0, 2), oid.slice(2, 4), oid);
}

// Reads blobs through the caller's git, so the client can use safe-git and the broker plain git.
export async function pointersIn(
  revList: () => Promise<string>,
  catFile: (args: readonly string[], input: string) => Promise<Buffer>,
): Promise<LfsObject[]> {
  const ids = (await revList()).split("\n").filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  if (ids.length === 0) return [];
  const small = (await catFile(["--batch-check=%(objecttype) %(objectname) %(objectsize)"], `${ids.join("\n")}\n`))
    .toString("utf8").split("\n").flatMap((line) => {
      const [type, id, size] = line.split(" ");
      return type === "blob" && id !== undefined && Number(size) > 0 && Number(size) <= MAX_POINTER ? [id] : [];
    });
  if (small.length === 0) return [];
  const batch = await catFile(["--batch"], `${small.join("\n")}\n`);
  const found = new Map<string, LfsObject>();
  let offset = 0;
  while (offset < batch.length) {
    const newline = batch.indexOf(10, offset);
    if (newline < 0) break;
    const [, type, size] = batch.subarray(offset, newline).toString("utf8").split(" ");
    const length = Number(size);
    if (type !== "blob" || !Number.isInteger(length)) throw new Refused("git cat-file returned unexpected output");
    const pointer = parsePointer(batch.subarray(newline + 1, newline + 1 + length));
    if (pointer !== undefined) {
      const known = found.get(pointer.oid);
      if (known !== undefined && known.size !== pointer.size) {
        throw new Refused(`LFS pointers name ${pointer.oid} with two different sizes`);
      }
      found.set(pointer.oid, pointer);
    }
    offset = newline + 1 + length + 1;
  }
  return [...found.values()].sort((a, b) => a.oid.localeCompare(b.oid));
}

export async function fileDigest(path: string): Promise<LfsObject> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { oid: hash.digest("hex"), size };
}

export function lfsManifest(value: unknown): LfsObject[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LFS_OBJECTS) {
    throw new Refused(`lfs must list at most ${MAX_LFS_OBJECTS} objects`);
  }
  const seen = new Set<string>();
  let total = 0;
  return value.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Refused("bad LFS object entry");
    const { oid, size } = entry as Record<string, unknown>;
    if (typeof oid !== "string" || !OID.test(oid) || seen.has(oid)) throw new Refused("bad or repeated LFS object id");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new Refused("bad LFS object size");
    seen.add(oid);
    total += size;
    if (total > MAX_LFS_TOTAL) throw new Refused(`LFS objects over ${MAX_LFS_TOTAL >> 30} GiB in one push; push fewer commits at a time`);
    return { oid, size };
  });
}

// Reads each listed object after the bundle and keeps it only when its content matches its id and size.
export async function receiveObjects(reader: Pick<SocketReader, "bundle">, objects: readonly LfsObject[], directory: string): Promise<void> {
  for (const object of objects) {
    const path = join(directory, object.oid);
    const file = await open(path, "wx", 0o600);
    try {
      await reader.bundle(object.size, file);
    } finally {
      await file.close();
    }
    const digest = await fileDigest(path);
    if (digest.oid !== object.oid || digest.size !== object.size || (await stat(path)).size !== object.size) {
      throw new Refused(`LFS object ${object.oid} doesn't match its content`);
    }
  }
}
