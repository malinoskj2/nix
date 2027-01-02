import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { asciiJson, errorCode, isObject, parseExactIntegers } from "./json-object.js";

export const headerEnd = Buffer.from("\r\n\r\n");
export const maxHead = 65536;
const maxBody = 8 * 1024 * 1024;

interface Root {
  keys: readonly string[];
  container: string;
  host: string;
  /** Form fields that always get this value, whatever the form has. */
  fields?: Readonly<Record<string, string>>;
}

type ProcessLookup = (peer: number, pid: number) => number | undefined | Promise<number | undefined>;

export function transcriptRoots(homes: {
  codexContainer: string;
  codexHost: string;
  geminiContainer: string;
  geminiHost: string;
  grokHost: string;
}): ReadonlyMap<string, Root> {
  return new Map<string, Root>([
    [
      "/hook/codex",
      {
        keys: ["transcript_path"],
        container: join(homes.codexContainer, "sessions"),
        host: join(homes.codexHost, "sessions"),
      },
    ],
    [
      "/hook/antigravity",
      {
        keys: ["transcriptPath", "transcript_path"],
        container: homes.geminiContainer,
        host: homes.geminiHost,
      },
    ],
    // Orca finds a Grok session's transcript from its home and session ID.
    [
      "/hook/grok",
      { keys: [], container: homes.grokHost, host: homes.grokHost, fields: { grokHome: homes.grokHost } },
    ],
  ]);
}

function components(path: string): string[] {
  return path.split("/").filter((part) => part !== "" && part !== ".");
}

function mapTranscript(payload: unknown, root: Root): boolean {
  if (!isObject(payload) || root.container === root.host) return false;
  const prefix = components(root.container);
  let changed = false;
  for (const key of root.keys) {
    const path = payload[key];
    if (typeof path !== "string" || path.startsWith("/") !== root.container.startsWith("/")) continue;
    const parts = components(path);
    if (prefix.some((part, index) => parts[index] !== part)) continue;
    const relative = parts.slice(prefix.length);
    if (relative.includes("..")) continue;
    payload[key] = join(root.host, ...relative);
    changed = true;
  }
  return changed;
}

async function hostPid(peer: number, pid: number): Promise<number | undefined> {
  for (let depth = 0, current = peer; depth < 64 && current > 0; depth++) {
    let status: string;
    try {
      status = await readFile(`/proc/${current}/status`, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH") return undefined;
      throw error;
    }
    const ids = /^NSpid:\t(.+)$/m.exec(status)?.[1]?.trim().split(/\s+/);
    if (!ids || ids.length < 2) return undefined;
    if (Number(ids.at(-1)) === pid) return Number(ids[0]);
    current = Number(/^PPid:\t(\d+)$/m.exec(status)?.[1]);
  }
  return undefined;
}

async function translateProcess(value: string, peer: number, lookup: ProcessLookup): Promise<string> {
  try {
    const process = parseExactIntegers(value);
    if (!isObject(process)) return "";
    const pid = process["pid"];
    if (typeof pid !== "number" && (typeof pid !== "string" || !/^\s*[+-]?\d+\s*$/.test(pid))) return "";
    const translated = await lookup(peer, Math.trunc(Number(pid)));
    if (translated === undefined) return "";
    return asciiJson({ ...process, pid: translated });
  } catch {
    return ""; // An untranslatable process is unknown to Orca.
  }
}

interface ProcessContext {
  peer: number;
  lookup?: ProcessLookup;
}

function translatedPayload(input: string, root: Root): string | undefined {
  const payload = parseExactIntegers(input);
  return mapTranscript(payload, root) ? asciiJson(payload) : undefined;
}

async function translatedForm(
  input: string,
  root: Root,
  process?: ProcessContext,
): Promise<string | undefined> {
  const fields = new URLSearchParams(input);
  const result = new URLSearchParams();
  let changed = false;
  for (const [key, value] of fields) {
    let replacement = root.fields?.[key];
    if (key === "payload") replacement = translatedPayload(value, root);
    if (key === "agentProcess" && value && process !== undefined) {
      replacement = await translateProcess(value, process.peer, process.lookup ?? hostPid);
    }
    changed ||= replacement !== undefined;
    result.append(key, replacement ?? value);
  }
  return changed ? result.toString().replaceAll("*", "%2A").replaceAll("%7E", "~") : undefined;
}

export async function translateTranscript(
  body: Buffer,
  mime: string,
  root: Root,
  process?: ProcessContext,
): Promise<Buffer> {
  if (mime !== "application/json" && mime !== "application/x-www-form-urlencoded") return body;
  try {
    const input = new TextDecoder("utf-8", { fatal: true }).decode(body);
    const translated =
      mime === "application/json"
        ? translatedPayload(input, root)
        : await translatedForm(input, root, process);
    if (translated !== undefined) return Buffer.from(translated);
  } catch {
    // Leave invalid payload bytes intact.
  }
  return body;
}

function header(line: string): [string, string] {
  const colon = line.indexOf(":");
  if (colon === -1) return ["", ""];
  return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
}

interface RequestOptions {
  head: Buffer;
  initialBody: Buffer;
  roots: ReadonlyMap<string, Root>;
  peer: number;
  token?: string | undefined;
  read: () => Promise<Buffer | undefined>;
  sendContinue: () => void;
  lookup?: ProcessLookup;
}

export async function rewriteRequest(options: RequestOptions): Promise<Buffer> {
  const { head, initialBody, roots, peer, token, lookup = hostPid } = options;
  const [request = "", ...lines] = head.toString("latin1").split("\r\n");
  const [method, path] = request.trim().split(/\s+/, 2);
  const root = method === "POST" && path !== undefined ? roots.get(path) : undefined;
  const headers = new Map(lines.map(header));
  const rewritten: string[] = [];
  for (const line of lines) {
    const [key, value] = header(line);
    if (key === "x-orca-agent-process") {
      rewritten.push(
        `X-Orca-Agent-Process: ${await translateProcess(Buffer.from(value, "latin1").toString(), peer, lookup)}`,
      );
      continue;
    }
    rewritten.push(
      key === "x-orca-agent-hook-token" && token !== undefined ? `X-Orca-Agent-Hook-Token: ${token}` : line,
    );
  }
  const lengthHeader = headers.get("content-length");
  if (!root || headers.has("transfer-encoding") || lengthHeader === undefined) {
    return Buffer.concat([
      Buffer.from([request, ...rewritten].join("\r\n"), "latin1"),
      headerEnd,
      initialBody,
    ]);
  }
  const length = Number(lengthHeader);
  if (!/^\+?\d+$/.test(lengthHeader) || !Number.isSafeInteger(length) || length > maxBody) {
    throw new Error("hook body exceeds limit");
  }
  if (headers.get("expect")?.toLowerCase() === "100-continue") options.sendContinue();
  const chunks = [initialBody];
  let size = initialBody.length;
  while (size < length) {
    const next = await options.read();
    if (next === undefined) throw new Error("incomplete hook body");
    chunks.push(next);
    size += next.length;
  }
  const body = Buffer.concat(chunks, size);
  const mime = headers.get("content-type")?.split(";", 1)[0]?.trim() ?? "";
  const translated = await translateTranscript(body.subarray(0, length), mime, root, { peer, lookup });
  const newHeaders = rewritten.filter((line) => !["content-length", "expect"].includes(header(line)[0]));
  newHeaders.push(`Content-Length: ${translated.length}`);
  return Buffer.concat([
    Buffer.from([request, ...newHeaders].join("\r\n"), "latin1"),
    headerEnd,
    translated,
    body.subarray(length),
  ]);
}
