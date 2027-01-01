import { isObject, object, Refused } from "../agent-fal/protocol.ts";

export { caller, clip, isObject, object, Refused, string } from "../agent-fal/protocol.ts";
export type { Caller, JsonObject, Log } from "../agent-fal/protocol.ts";

const MIB = 1024 * 1024;
export const MAX_LINE = MIB;
export const MAX_CODE = 64 * MIB;
export const MAX_INPUT = 256 * MIB;
export const MAX_FILE = 8 * 1024 * MIB;
export const MAX_FILES = 16;
export const MAX_SETTINGS = 64 * 1024;
export const MAX_COMMAND = 16 * 1024;
export const MAX_LIMIT = 180;
export const MAX_OUTPUTS = 64;
export const MAX_OUTPUT_BYTES = 2 * 1024 * MIB;
export const MAX_LOG = 4 * MIB;
export const SHA256 = /^[\da-f]{64}$/;
export const JOB_ID = /^c\d{1,9}-[\da-f]{8}$/;

// The job a client asked about, as opposed to a request the broker won't take.
export class UnknownJob extends Refused {}

const SEGMENT = /^[a-z\d][\w.-]{0,119}$/i;

export interface Blob {
  sha256: string;
  size: number;
}

export interface NamedBlob extends Blob {
  name: string;
}

export interface JobSpec {
  name: string;
  code: Blob | null;
  files: NamedBlob[];
  setup: string | null;
  run: string;
  input: Blob | null;
  settings: Record<string, unknown>;
  gpus: string[];
  limit: number;
}

// Up to four folders and a file name, each plain enough for any file system and shell.
export function safePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const segments = value.split("/");
  return segments.length <= 5 && segments.every((segment) => SEGMENT.test(segment));
}

// A name that is also another's folder can't be written.
export function distinctPaths(paths: readonly string[]): boolean {
  const all = new Set(paths);
  return all.size === paths.length
    && !paths.some((path) => path.split("/").slice(0, -1).some((_, depth, folders) => all.has(folders.slice(0, depth + 1).join("/"))));
}

export function safeSize(value: unknown, most: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= most;
}

function blob(value: unknown, what: string, most: number): Blob {
  const { sha256, size } = object(value);
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Refused(`${what} needs a SHA-256`);
  if (!safeSize(size, Number.MAX_SAFE_INTEGER) || size === 0) throw new Refused(`${what} needs a size`);
  if (size > most) throw new Refused(`${what} is over ${Math.floor(most / MIB)} MiB`);
  return { sha256, size };
}

function command(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Refused(`${what} needs a command`);
  if (Buffer.byteLength(value) > MAX_COMMAND || value.includes("\0")) throw new Refused(`${what} is too long. Put it into a script in the code folder`);
  return value;
}

export function parseJob(value: unknown, gpus: readonly string[]): JobSpec {
  const raw = object(value);
  const files = raw["files"] ?? [];
  if (!Array.isArray(files) || files.length > MAX_FILES) throw new Refused(`a job takes at most ${MAX_FILES} files`);
  const named = files.map((entry: unknown) => {
    const { name } = object(entry);
    if (!safePath(name)) throw new Refused("file names take A-Z a-z 0-9 . _ - and at most 4 folders");
    return { name, ...blob(entry, name, MAX_FILE) };
  });
  if (!distinctPaths(named.map(({ name }) => name))) throw new Refused("two files have the same name");
  const settings = raw["settings"] ?? {};
  if (!isObject(settings) || Buffer.byteLength(JSON.stringify(settings)) > MAX_SETTINGS) {
    throw new Refused(`settings must be a JSON object of at most ${MAX_SETTINGS / 1024} KiB`);
  }
  const wanted = raw["gpus"];
  if (!Array.isArray(wanted) || wanted.length === 0 || new Set(wanted).size !== wanted.length
    || !wanted.every((gpu): gpu is string => typeof gpu === "string" && gpus.includes(gpu))) {
    throw new Refused(`GPUs are ${gpus.join(", ")}, each at most once`);
  }
  const limit = raw["limit"];
  if (typeof limit !== "number" || !(limit > 0 && limit <= MAX_LIMIT)) throw new Refused(`the limit goes up to ${MAX_LIMIT} minutes`);
  const name = raw["name"] ?? "";
  if (typeof name !== "string" || name.length > 200 || /\p{Cc}/u.test(name)) throw new Refused("the name takes at most 200 characters");
  return {
    name,
    code: raw["code"] == null ? null : blob(raw["code"], "the code folder", MAX_CODE),
    files: named.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
    setup: raw["setup"] == null ? null : command(raw["setup"], "setup"),
    run: command(raw["run"], "run"),
    input: raw["input"] == null ? null : blob(raw["input"], "the input folder", MAX_INPUT),
    settings,
    gpus: wanted,
    limit,
  };
}

export function blobsOf(spec: Pick<JobSpec, "code" | "files" | "input">): Blob[] {
  const all = [spec.code, ...spec.files, spec.input].filter((entry) => entry !== null);
  return [...new Map(all.map(({ sha256, size }) => [sha256, { sha256, size }])).values()];
}
