import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createGzip } from "node:zlib";
import { Frames } from "./frames.ts";
import { distinctPaths, isObject, MAX_LOG, MAX_OUTPUT_BYTES, MAX_OUTPUTS, object, Refused, safePath, safeSize, SHA256, string, UnknownJob } from "./protocol.ts";
import type { Blob, JsonObject } from "./protocol.ts";

const HELP = `usage: colab-job <command> [options]

Runs jobs on a rented Colab GPU machine through the host's Colab broker, which holds
the Google sign-in and the only queue, and starts and deletes the machine.

commands:
  submit [job options]                 queue a job and print its id
  run [job options] [--out DIR] [--timeout SECONDS]
                                       submit, wait and fetch the result
  wait ID [--timeout SECONDS]          wait for a job
  result ID [--out DIR]                fetch a finished job, also a failed one
  status [ID]                          one job, or the machine, queue and units today
  list [--limit N]                     recent jobs, newest first
  cancel ID

job options:
  --run COMMAND      bash command for the job, run in the code folder (required)
  --code DIR         small folder, unpacked once per machine
  --setup COMMAND    bash command, once per machine, before its first job
  --file NAME=PATH   large file, sent once per machine to $COLAB_FILES/NAME (repeatable)
  --input DIR        folder for this job, at $COLAB_INPUT
  --settings JSON    a JSON object or @FILE, in the file $COLAB_SETTINGS
  --gpu L4,G4,A100   GPUs in order of preference
  --limit MINUTES    time limit of the run command (default 60, at most 180)
  --name LABEL       shown in list and status

The run command leaves its results in $COLAB_OUT. Exit code 99 means that the GPU is too
small, so the job moves on to its next GPU. Jobs share a machine while --code, --setup,
--run and --file are the same, so put what differs into --input and --settings.

Results go to a new folder, by default <worktree>/.tmp/colab/ID: out/, job.log and
job.json. They stay on the host for 7 days, or less when it runs out of room. --json prints JSON.

exit codes: 0 done, 1 refused or broken, 2 wrong usage, 3 not finished at --timeout,
4 the job failed or was cancelled
`;

class Usage extends Error {}

const FINISHED = new Set(["done", "failed", "cancelled"]);
let json = false;

function say(text: string): void {
  process.stderr.write(`colab-job: ${text}\n`);
}

function print(value: JsonObject, line: string): void {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${line}\n`);
}

function socketPath(): string {
  const configured = process.env["AGENT_COLAB_SOCKET"];
  if (configured !== undefined && configured !== "") return configured;
  return existsSync("/run/agent-colab-broker/colab.sock") ? "/run/agent-colab-broker/colab.sock" : "/run/agent-broker/colab/colab.sock";
}

async function talk<T>(request: JsonObject, work: (reply: JsonObject, frames: Frames) => Promise<T>): Promise<T> {
  const path = socketPath();
  if (!existsSync(path)) throw new Refused(`no Colab broker at ${path}: it isn't enabled, or this sandbox started before it. Tell the user`);
  const socket = createConnection({ path });
  try {
    await once(socket, "connect");
    const frames = new Frames(socket, "the Colab broker");
    await frames.say(request);
    return await work(await expect(frames), frames);
  } finally {
    socket.destroy();
  }
}

async function expect(frames: Frames): Promise<JsonObject> {
  const reply = await frames.line();
  if (reply["ok"] !== true) {
    const text = string(reply["error"]) || "the Colab broker refused";
    throw reply["unknownJob"] === true ? new UnknownJob(text) : new Refused(text);
  }
  return reply;
}

const ask = async (request: JsonObject): Promise<JsonObject> => talk(request, async (reply) => reply);

async function hashFile(path: string, prefix = ""): Promise<string> {
  const digest = createHash("sha256").update(prefix);
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

interface Source extends Blob {
  path: string;
}

async function source(path: string): Promise<Source> {
  const info = await stat(path).catch(() => {
    throw new Refused(`${path} doesn't exist`);
  });
  if (!info.isFile()) throw new Refused(`${path} isn't a file`);
  return { path, size: info.size, sha256: await hashFile(path) };
}

// The same contents always give the same bytes, whatever the times, owners and umask, so jobs with equal code can share a machine.
async function pack(folder: string, target: string): Promise<Source> {
  if (!(await stat(folder).catch(() => undefined))?.isDirectory()) throw new Refused(`${folder} isn't a folder`);
  const tar = spawn("tar", [
    "--create", "--file=-", "--format=gnu", "--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=u+rwX,go+rX,go-w",
    "--exclude=.git", "--exclude=__pycache__", `--directory=${folder}`, ".",
  ], { stdio: ["ignore", "pipe", "inherit"] });
  const [[code]] = await Promise.all([once(tar, "close") as Promise<[number | null]>, pipeline(tar.stdout, createGzip(), createWriteStream(target))]);
  if (code !== 0) throw new Refused(`${folder} couldn't be packed`);
  return source(target);
}

function worktreeRoot(start: string): string {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

interface JobOptions {
  run?: string | undefined;
  code?: string | undefined;
  setup?: string | undefined;
  file?: string[] | undefined;
  input?: string | undefined;
  settings?: string | undefined;
  gpu: string;
  limit?: string | undefined;
  name?: string | undefined;
}

async function settingsOf(value: string | undefined): Promise<JsonObject> {
  if (value === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.startsWith("@") ? await readFile(value.slice(1), "utf8") : value);
  } catch (error) {
    throw new Usage(`--settings needs JSON: ${error instanceof Error ? error.message : ""}`);
  }
  if (!isObject(parsed)) throw new Usage("--settings needs a JSON object");
  return parsed;
}

async function submit(options: JobOptions): Promise<JsonObject> {
  if (options.run === undefined) throw new Usage("a job needs --run");
  const limit = Number(options.limit ?? 60);
  if (!Number.isFinite(limit)) throw new Usage("--limit takes minutes");
  const settings = await settingsOf(options.settings);
  const work = await mkdtemp(join(tmpdir(), "colab-job-"));
  try {
    const code = options.code === undefined ? null : await pack(options.code, join(work, "code.tar.gz"));
    const input = options.input === undefined ? null : await pack(options.input, join(work, "input.tar.gz"));
    const files = await Promise.all((options.file ?? []).map(async (spec) => {
      const eq = spec.indexOf("=");
      if (eq < 1) throw new Usage(`--file needs NAME=PATH, not ${spec}`);
      return { name: spec.slice(0, eq), ...await source(resolve(spec.slice(eq + 1))) };
    }));
    const plain = (blob: Source | null): Blob | null => (blob === null ? null : { sha256: blob.sha256, size: blob.size });
    const cwd = await realpath(process.cwd());
    const job = {
      name: options.name ?? "", code: plain(code), input: plain(input), files: files.map(({ name, sha256, size }) => ({ name, sha256, size })),
      setup: options.setup ?? null, run: options.run, settings, gpus: options.gpu.split(","), limit,
    };
    const sources = new Map([code, input, ...files].filter((blob) => blob !== null).map((blob) => [blob.sha256, blob]));
    const find = (sha256: unknown): Source => {
      const found = sources.get(string(sha256));
      if (found === undefined) throw new Refused("the Colab broker asked for a file that isn't in the job");
      return found;
    };
    const caller = { cwd, root: worktreeRoot(cwd), sandbox: hostname(), session: process.env["ORCA_WORKTREE_ID"] ?? "" };
    return await talk({ op: "submit", job, caller }, async (offer, frames) => {
      const proofs: JsonObject = {};
      for (const sha256 of Array.isArray(offer["prove"]) ? offer["prove"] : []) {
        const { path, sha256: known } = find(sha256);
        proofs[known] = await hashFile(path, string(offer["nonce"]));
      }
      await frames.say({ proofs });
      const need = Array.isArray(offer["need"]) ? offer["need"].map(find) : [];
      const send = async (): Promise<void> => {
        for (const { path, size } of need) {
          if (size > 64 * 1024 * 1024) say(`sending ${path} to the broker`);
          for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024, end: size - 1 })) await frames.write(chunk as Buffer);
        }
      };
      // A refusal can arrive while files are still on their way.
      const sent = send();
      sent.catch(() => undefined);
      return object((await expect(frames))["job"]);
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function describe(job: JsonObject): string {
  const [state, phase, note, error] = ["state", "phase", "note", "error"].map((key) => string(job[key]));
  const detail = state === "running" ? ` (${phase} on ${string(job["gpu"])})` : note !== "" ? `: ${note}` : error !== "" ? `: ${string(job["reason"])}, ${error}` : "";
  return `${string(job["id"])} ${state}${detail}`;
}

async function wait(id: string, timeout: number): Promise<JsonObject> {
  const end = Date.now() + timeout * 1000;
  const every = Number(process.env["AGENT_COLAB_POLL_MS"] ?? 3000);
  for (let shown = "", failures = 0; ;) {
    try {
      const job = object((await ask({ op: "status", id }))["job"]);
      failures = 0;
      const line = describe(job);
      if (line !== shown) say(shown = line);
      if (FINISHED.has(string(job["state"])) || Date.now() + every > end) return job;
    } catch (error) {
      // The broker restarts within seconds and still knows the job.
      if (error instanceof UnknownJob || ++failures > 20 || Date.now() + every > end) throw error;
    }
    await sleep(every);
  }
}

async function target(id: string, out: string | undefined): Promise<string> {
  const folder = resolve(out ?? join(worktreeRoot(await realpath(process.cwd())), ".tmp", "colab", id));
  if (existsSync(folder)) throw new Refused(`${folder} already exists`);
  return folder;
}

async function fetchResult(id: string, out: string | undefined): Promise<{ folder: string; job: JsonObject }> {
  const folder = await target(id, out);
  const draft = `${folder}.partial-${randomUUID()}`;
  const job = await talk({ op: "result", id }, async (reply, frames) => {
    const view = object(reply["job"]);
    const logSize = reply["logSize"];
    const outputs = (Array.isArray(view["outputs"]) ? view["outputs"] : []).map(object).map(({ name, size, sha256 }) => {
      if (!safePath(name) || !safeSize(size, MAX_OUTPUT_BYTES) || typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Refused("a result has an unsafe name or size");
      return { name, size, sha256 };
    });
    if (!safeSize(logSize, MAX_LOG) || outputs.length > MAX_OUTPUTS || !distinctPaths(outputs.map(({ name }) => name))) throw new Refused("the results have unsafe names or sizes");
    await mkdir(join(draft, "out"), { recursive: true });
    const save = async (path: string, size: number): Promise<string> => {
      await mkdir(dirname(path), { recursive: true });
      const file = await open(path, "wx", 0o644);
      const digest = createHash("sha256");
      try {
        for await (const chunk of frames.bytes(size)) {
          digest.update(chunk);
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      return digest.digest("hex");
    };
    await save(join(draft, "job.log"), logSize);
    for (const { name, size, sha256 } of outputs) {
      if (await save(join(draft, "out", name), size) !== sha256) throw new Refused(`${name} arrived damaged`);
    }
    await writeFile(join(draft, "job.json"), `${JSON.stringify(view, null, 2)}\n`);
    return view;
  }).catch(async (error: unknown) => {
    await rm(draft, { recursive: true, force: true });
    throw error;
  });
  await rename(draft, folder);
  return { folder, job };
}

function code(job: JsonObject): number {
  const state = string(job["state"]);
  return state === "done" ? 0 : FINISHED.has(state) ? 4 : 3;
}

function overview(reply: JsonObject): string {
  const [machine, today, problem, balance] = [reply["machine"], object(reply["today"]), object(reply["problem"]), object(reply["balance"])];
  const cap = typeof today["cap"] === "number" ? ` of ${today["cap"]}` : "";
  const lines = [`${String(today["units"])}${cap} compute units used today${typeof balance["units"] === "number" ? `, ${balance["units"]} left on the account` : ""}`];
  if (isObject(machine)) lines.push(`machine ${string(machine["id"])}: ${string(machine["gpu"])}, ${string(machine["state"])} since ${string(machine["opened"])}, ${String(machine["hourly"])} units an hour, ${String(machine["jobs"])} jobs`);
  else lines.push("no machine is running");
  if (reply["signedIn"] !== true) lines.push("NO SIGN-IN: ask Jesse to run colab whoami on the desktop");
  if (typeof problem["text"] === "string") lines.push(`PROBLEM since ${string(problem["since"])}: ${problem["text"]}`);
  for (const job of Array.isArray(reply["queue"]) ? reply["queue"].map(object) : []) lines.push(`${describe(job)}  ${string(job["name"])}`);
  return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" }, json: { type: "boolean", default: false },
      run: { type: "string" }, code: { type: "string" }, setup: { type: "string" }, file: { type: "string", multiple: true }, input: { type: "string" },
      settings: { type: "string" }, gpu: { type: "string", default: "L4,G4,A100" }, limit: { type: "string" }, name: { type: "string" },
      out: { type: "string" }, timeout: { type: "string", default: "86400" },
    },
  });
  ({ json } = values);
  const [command, argument, ...extra] = positionals;
  if (values.help === true || command === undefined || command === "help") {
    process.stdout.write(HELP);
    return command === undefined && values.help !== true ? 2 : 0;
  }
  if (extra.length > 0) throw new Usage(`unexpected ${extra.join(" ")}`);
  if (argument !== undefined && ["submit", "run", "list"].includes(command)) throw new Usage(`unexpected ${argument}`);
  const id = (): string => {
    if (argument === undefined) throw new Usage(`${command} needs a job id`);
    return argument;
  };
  const timeout = Number(values.timeout);
  if (Number.isNaN(timeout) || timeout < 0) throw new Usage("--timeout takes seconds");

  switch (command) {
    case "submit": {
      const job = await submit(values);
      print(job, string(job["id"]));
      return 0;
    }
    case "run": {
      if (values.out !== undefined) await target("", values.out);
      const submitted = await submit(values);
      const name = string(submitted["id"]);
      say(`job ${name} is in the queue. If this command stops, use: colab-job result ${name}`);
      const waited = await wait(name, timeout);
      if (code(waited) === 3) {
        print(waited, `${name} isn't finished. Later: colab-job wait ${name}, then colab-job result ${name}`);
        return 3;
      }
      const { folder, job } = await fetchResult(name, values.out);
      print({ ...job, folder }, `${describe(job)}\nresult: ${folder}`);
      return code(job);
    }
    case "wait": {
      const job = await wait(id(), timeout);
      print(job, describe(job));
      return code(job);
    }
    case "result": {
      const { folder, job } = await fetchResult(id(), values.out);
      print({ ...job, folder }, `${describe(job)}\nresult: ${folder}`);
      return code(job);
    }
    case "status": {
      const reply = await ask(argument === undefined ? { op: "status" } : { op: "status", id: argument });
      const { ok: _, ...rest } = reply;
      if (argument === undefined) print(rest, overview(reply));
      else print({ ...object(reply["job"]), tail: reply["tail"] }, [describe(object(reply["job"])), string(reply["tail"]).trimEnd()].filter((line) => line !== "").join("\n"));
      return 0;
    }
    case "list": {
      const jobs = (await ask({ op: "list", limit: Number(values.limit ?? 20) }))["jobs"];
      const all = Array.isArray(jobs) ? jobs.map(object) : [];
      print({ jobs: all }, all.map((job) => `${describe(job)}  ${string(job["name"])}`).join("\n"));
      return 0;
    }
    case "cancel": {
      const job = object((await ask({ op: "cancel", id: id() }))["job"]);
      print(job, job["state"] === "cancelled" ? describe(job) : `${string(job["id"])} is being stopped`);
      return 0;
    }
    default:
      throw new Usage(`unknown command ${command}`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const usage = error instanceof Usage || (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
  say(error instanceof Error ? error.message : String(error));
  process.exitCode = usage ? 2 : 1;
}
