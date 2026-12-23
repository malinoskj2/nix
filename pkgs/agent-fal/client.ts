import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isObject, MAX_UPLOAD, MAX_UPLOADS, object, Refused, string, usd } from "./protocol.ts";
import type { FileFrame, JsonObject } from "./protocol.ts";

const HELP = `usage: fal <command> [options]

Run fal.ai models through the host's fal broker, which holds the key, prices each
request and enforces the spend caps. Use fal only when the user asked for fal or a
fal-hosted model in this request.

commands:
  models                                list known prices, caps and today's spend
  run <endpoint> [input options] [--out DIR] [--timeout S] [--resubmit]
                                        submit, wait, then download the outputs
  submit <endpoint> [input options] [--resubmit]
                                        submit and print the request id
  status <request-id> [--logs]          the request's queue state
  result <request-id> [--out DIR]       download a finished request's outputs
    --manifest                          save result.json and list numbered URLs without downloads
    --output N                          download only URL N from the result (numbered from 1)
  cancel <request-id>                   cancel a queued request
  list [--limit N]                      recent submits through the broker

input options:
  --input FILE        the model input as a JSON object (- reads stdin); a string
                      value "@file:PATH" uploads that file and passes its URL
  --file KEY=PATH     upload PATH as input KEY (KEY[] appends to a list)
  --set KEY=VALUE     set input KEY (VALUE parsed as JSON, else a string)

Files read and written must be inside the current Git worktree (or the current
directory outside one). Outputs go to <worktree>/.tmp/fal/<request-id>/ by default.
`;

const TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".wav": "audio/wav", ".mp3": "audio/mpeg",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".obj": "model/obj", ".fbx": "application/octet-stream",
  ".stl": "model/stl", ".usdz": "model/vnd.usdz+zip", ".usd": "application/octet-stream", ".usda": "application/octet-stream", ".usdc": "application/octet-stream",
  ".mtl": "text/plain", ".txt": "text/plain", ".json": "application/json",
};

class Usage extends Error {}

function socketPath(): string {
  const configured = process.env["AGENT_FAL_SOCKET"];
  if (configured !== undefined && configured !== "") return configured;
  return existsSync("/run/agent-fal/fal.sock") ? "/run/agent-fal/fal.sock" : "/run/agent-broker/fal/fal.sock";
}

function worktreeRoot(start: string): string | null {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

interface Roots {
  cwd: string;
  root: string;
}

async function roots(): Promise<Roots> {
  const cwd = await realpath(process.cwd());
  return { cwd, root: worktreeRoot(cwd) ?? cwd };
}

function inside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

async function allowedFile(path: string, { root }: Roots): Promise<string> {
  const real = await realpath(resolve(path)).catch(() => {
    throw new Refused(`${path} doesn't exist`);
  });
  if (!inside(real, root)) throw new Refused(`${path} is outside ${root}; fal only uploads files from your own worktree`);
  const info = await lstat(real);
  if (!info.isFile()) throw new Refused(`${path} isn't a regular file`);
  if (info.size > MAX_UPLOAD) throw new Refused(`${path} is over ${MAX_UPLOAD >> 20} MiB`);
  return real;
}

async function allowedDir(path: string, { root }: Roots): Promise<string> {
  const target = resolve(path);
  if (!inside(target, root)) throw new Refused(`${path} is outside ${root}; fal only writes into your own worktree`);
  await mkdir(target, { recursive: true });
  const real = await realpath(target);
  if (!inside(real, root)) throw new Refused(`${path} resolves outside ${root}`);
  return real;
}

interface Built {
  input: JsonObject;
  uploads: { name: string; contentType: string; data: string }[];
}

async function buildInput(values: { input?: string; file?: string[]; set?: string[] }, where: Roots): Promise<Built> {
  let input: JsonObject = {};
  if (values.input !== undefined) {
    // Node 24.21+ overflows its buffer when readFileSync decodes a slowly written pipe itself (nodejs/node#66341).
    const text = values.input === "-" ? readFileSync(0).toString("utf8") : await readFile(await allowedFile(values.input, where), "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed)) throw new Refused("--input must hold a JSON object");
    input = parsed;
  }
  const uploads: Built["uploads"] = [];
  const upload = async (path: string): Promise<string> => {
    if (uploads.length >= MAX_UPLOADS) throw new Refused(`at most ${MAX_UPLOADS} files per request`);
    const real = await allowedFile(path, where);
    const name = basename(real).replaceAll(/[^A-Za-z0-9._-]+/g, "_").slice(-120) || "file";
    uploads.push({ name, contentType: TYPES[extname(real).toLowerCase()] ?? "application/octet-stream", data: (await readFile(real)).toString("base64") });
    return `@upload:${uploads.length - 1}`;
  };
  const walk = async (value: unknown): Promise<unknown> => {
    if (typeof value === "string") return value.startsWith("@file:") ? upload(value.slice(6)) : value;
    if (Array.isArray(value)) return Promise.all(value.map(walk));
    if (isObject(value)) {
      const out: JsonObject = {};
      for (const [key, item] of Object.entries(value)) out[key] = await walk(item);
      return out;
    }
    return value;
  };
  input = object(await walk(input));
  const assign = (spec: string, value: unknown) => {
    const key = spec.endsWith("[]") ? spec.slice(0, -2) : spec;
    if (key === "") throw new Usage(`bad key in ${spec}`);
    if (spec.endsWith("[]")) {
      const list = Array.isArray(input[key]) ? input[key] : [];
      input[key] = [...list, value];
    } else {
      input[key] = value;
    }
  };
  for (const spec of values.set ?? []) {
    const eq = spec.indexOf("=");
    if (eq < 1) throw new Usage(`--set needs KEY=VALUE, not ${spec}`);
    const raw = spec.slice(eq + 1);
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      // A plain string.
    }
    assign(spec.slice(0, eq), value);
  }
  for (const spec of values.file ?? []) {
    const eq = spec.indexOf("=");
    if (eq < 1) throw new Usage(`--file needs KEY=PATH, not ${spec}`);
    assign(spec.slice(0, eq), await upload(spec.slice(eq + 1)));
  }
  return { input, uploads };
}

class Reader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private waiter: (() => void) | null = null;
  private readonly socket: Socket;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      socket.pause();
      this.wake();
    });
    socket.on("end", () => {
      this.ended = true;
      this.wake();
    });
    socket.on("error", () => {
      this.ended = true;
      this.wake();
    });
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  private async more(): Promise<void> {
    if (this.ended) throw new Refused("the fal broker closed the connection early");
    await new Promise<void>((done) => {
      this.waiter = done;
      this.socket.resume();
    });
  }

  async line(): Promise<string> {
    for (;;) {
      const newline = this.buffer.indexOf(10);
      if (newline >= 0) {
        const line = this.buffer.subarray(0, newline).toString("utf8");
        this.buffer = this.buffer.subarray(newline + 1);
        return line;
      }
      if (this.ended && this.buffer.length === 0) return "";
      await this.more();
    }
  }

  async *bytes(size: number): AsyncGenerator<Buffer> {
    let remaining = size;
    while (remaining > 0) {
      if (this.buffer.length === 0) await this.more();
      const part = this.buffer.subarray(0, remaining);
      this.buffer = this.buffer.subarray(part.length);
      remaining -= part.length;
      if (part.length > 0) yield part;
    }
  }
}

async function call(request: JsonObject, onFiles?: (reply: JsonObject, reader: Reader) => Promise<void>): Promise<JsonObject> {
  const path = socketPath();
  if (!existsSync(path)) {
    throw new Refused(`no fal broker at ${path}: it isn't enabled, its key isn't deployed yet, or this sandbox started before it; tell the user`);
  }
  const socket = createConnection({ path, allowHalfOpen: true });
  try {
    await once(socket, "connect");
    const reader = new Reader(socket);
    socket.end(`${JSON.stringify(request)}\n`);
    const line = await reader.line();
    if (line === "") throw new Refused("the fal broker closed the connection without answering");
    const reply = object(JSON.parse(line));
    if (reply["ok"] !== true) throw new Refused(string(reply["error"]) || "the fal broker refused");
    if (onFiles !== undefined) await onFiles(reply, reader);
    return reply;
  } finally {
    socket.destroy();
  }
}

function callerInfo(where: Roots): JsonObject {
  return { cwd: where.cwd, root: where.root, sandbox: hostname(), session: process.env["ORCA_WORKTREE_ID"] ?? "" };
}

async function writeUnique(dir: string, name: string): Promise<{ path: string; handle: Awaited<ReturnType<typeof open>> }> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const path = join(dir, attempt === 0 ? name : `${attempt}-${name}`);
    try {
      return { path, handle: await open(path, "wx", 0o644) };
    } catch (error) {
      if (!isObject(error) || error["code"] !== "EEXIST") throw error;
    }
  }
  throw new Refused(`couldn't find a free name for ${name} in ${dir}`);
}

async function fetchResult(requestId: string, out: string | undefined, where: Roots, options: { manifest?: boolean; output?: string } = {}): Promise<void> {
  const dir = await allowedDir(out ?? join(where.root, ".tmp", "fal", requestId), where);
  const written: string[] = [];
  const request = options.output === undefined
    ? { op: options.manifest ? "manifest" : "result", requestId }
    : { op: "output", requestId, index: Number(options.output) };
  const reply = await call(request, async (header, reader) => {
    const files = Array.isArray(header["files"]) ? header["files"] as FileFrame[] : [];
    for (const file of files) {
      const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(string(file.name)) ? file.name : "output";
      const { path, handle } = await writeUnique(dir, name);
      try {
        for await (const chunk of reader.bytes(Number(file.size))) await handle.writeFile(chunk);
      } finally {
        await handle.close();
      }
      written.push(path);
    }
  });
  const { path: resultPath, handle } = await writeUnique(dir, "result.json");
  try {
    await handle.writeFile(`${JSON.stringify(reply["result"], null, 2)}\n`);
  } finally {
    await handle.close();
  }
  process.stdout.write(`result: ${resultPath}\n`);
  if (Array.isArray(reply["outputs"])) {
    for (const [index, url] of reply["outputs"].entries()) process.stdout.write(`output ${index + 1}: ${string(url)}\n`);
  }
  for (const path of written) process.stdout.write(`file: ${path}\n`);
  for (const skipped of Array.isArray(reply["skipped"]) ? reply["skipped"] : []) {
    process.stdout.write(`not downloaded (${string(object(skipped)["reason"])}): ${string(object(skipped)["url"])}\n`);
  }
}

async function submit(endpoint: string, built: Built, resubmit: boolean, where: Roots): Promise<string> {
  const reply = await call({ op: "submit", endpoint, input: built.input, uploads: built.uploads, resubmit, caller: callerInfo(where) });
  const requestId = string(reply["requestId"]);
  process.stdout.write(`request: ${requestId} (${endpoint}, up to ${usd(Number(reply["costUsd"]))} counted)\n`);
  if (typeof reply["warning"] === "string") process.stderr.write(`fal: ${reply["warning"]}\n`);
  return requestId;
}

async function wait(requestId: string, timeout: number): Promise<boolean> {
  const deadline = Date.now() + timeout * 1000;
  let last = "";
  let delay = 2000;
  for (;;) {
    const reply = await call({ op: "status", requestId });
    const state = string(reply["status"]);
    if (state !== last) {
      const position = typeof reply["queuePosition"] === "number" ? ` (position ${reply["queuePosition"]})` : "";
      process.stderr.write(`fal: ${requestId} ${state}${position}\n`);
      last = state;
    }
    if (state === "COMPLETED") {
      if (typeof reply["error"] === "string") throw new Refused(`${requestId} failed on fal: ${reply["error"]}`);
      return true;
    }
    if (Date.now() + delay > deadline) return false;
    await sleep(delay);
    delay = Math.min(delay * 1.5, 15_000);
  }
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      input: { type: "string" },
      file: { type: "string", multiple: true },
      set: { type: "string", multiple: true },
      out: { type: "string" },
      manifest: { type: "boolean" },
      output: { type: "string" },
      timeout: { type: "string", default: "1200" },
      resubmit: { type: "boolean", default: false },
      logs: { type: "boolean", default: false },
      limit: { type: "string", default: "20" },
      json: { type: "boolean", default: false },
    },
  });
  const [command, argument, ...extra] = positionals;
  if (values.help === true || command === undefined || command === "help") {
    process.stdout.write(HELP);
    return command === undefined && values.help !== true ? 2 : 0;
  }
  if (extra.length > 0) throw new Usage(`unexpected ${extra.join(" ")}`);
  const needs = (what: string): string => {
    if (argument === undefined || argument === "") throw new Usage(`${command} needs ${what}`);
    return argument;
  };
  if ((values.manifest || values.output !== undefined) && command !== "result") throw new Usage("--manifest and --output require result");
  if (values.manifest && values.output !== undefined) throw new Usage("choose either --manifest or --output N");
  if (values.output !== undefined && (!/^[1-9]\d*$/.test(values.output) || !Number.isSafeInteger(Number(values.output)))) throw new Usage("--output needs a positive integer");
  const where = await roots();

  switch (command) {
    case "models": {
      const reply = await call({ op: "models" });
      if (values.json) {
        printJson(reply);
        return 0;
      }
      const limits = object(reply["limits"]);
      const today = object(reply["today"]);
      process.stdout.write(`caps: ${usd(Number(limits["perRequestUsd"]))} a request, ${usd(Number(limits["perDayUsd"]))} and ${String(limits["perDayRequests"])} requests a UTC day; today ${usd(Number(today["spentUsd"]))} over ${String(today["requests"])} requests\n`);
      for (const entry of Array.isArray(reply["endpoints"]) ? reply["endpoints"] : []) {
        const e = object(entry);
        const unit = typeof e["unitField"] === "string" ? ` per ${e["unitField"]} (max ${String(e["maxUnits"])})` : "";
        const extras = (Array.isArray(e["surcharges"]) ? e["surcharges"] : []).map((entry) => {
          const s = object(entry);
          const fields = (Array.isArray(s["fields"]) ? s["fields"] : []).join("|");
          const values = Array.isArray(s["values"]) ? `=${s["values"].join("|")}` : "";
          return `+${usd(Number(s["add"]))}${s["perItem"] === true ? " each" : ""} ${fields}${values}`;
        });
        const surcharges = extras.length > 0 ? ` (${extras.join(", ")})` : "";
        process.stdout.write(`${string(e["id"])}  ${usd(Number(e["price"]))}${surcharges}${unit}  ${string(e["description"])}\n`);
      }
      if (typeof reply["others"] === "string") process.stdout.write(`${reply["others"]}\n`);
      return 0;
    }
    case "list": {
      const reply = await call({ op: "list", limit: Number(values.limit) });
      printJson(reply["requests"]);
      return 0;
    }
    case "submit": {
      const endpoint = needs("an endpoint id");
      await submit(endpoint, await buildInput(values, where), values.resubmit, where);
      return 0;
    }
    case "run": {
      const endpoint = needs("an endpoint id");
      const timeout = Number(values.timeout);
      if (!Number.isFinite(timeout) || timeout <= 0) throw new Usage("--timeout takes seconds");
      if (values.out !== undefined) await allowedDir(values.out, where);
      const requestId = await submit(endpoint, await buildInput(values, where), values.resubmit, where);
      if (!(await wait(requestId, timeout))) {
        process.stderr.write(`fal: ${requestId} is still running; don't resubmit. Later: fal status ${requestId}, then fal result ${requestId}\n`);
        return 3;
      }
      await fetchResult(requestId, values.out, where);
      return 0;
    }
    case "status": {
      const reply = await call({ op: "status", requestId: needs("a request id"), logs: values.logs });
      printJson(reply);
      return 0;
    }
    case "result":
      await fetchResult(needs("a request id"), values.out, where, values);
      return 0;
    case "cancel":
      printJson(await call({ op: "cancel", requestId: needs("a request id") }));
      return 0;
    default:
      throw new Usage(`unknown command ${command}`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof Usage || (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"))) {
    process.stderr.write(`fal: ${error.message}\n${HELP.split("\n")[0]}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write(`fal: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
