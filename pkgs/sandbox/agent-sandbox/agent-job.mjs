import { fork, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginMedia, retrieveMedia } from "./job-media.mjs";

const usage = `agent-job start LOG -- COMMAND [ARG...]
agent-job media LOG SPEC GENERATOR
agent-job retrieve ID SPEC GENERATOR [--fresh]
Media jobs pass the local JSON request as AGENT_MEDIA_REQUEST to a trusted
worktree-relative generator. Its stdout is a new output file, stderr the log.
Retrieve prints the original path on a verified match, exits 1 for a miss.
agent-job wait ID | wait-ready ID | status ID | cancel ID
agent-job resumed ID READER    mark the next agent action after a completed wait
From inside the job: agent-job ready | phase setup|reuse|compute|wait|retrieve
Start creates a new log, detaches and prints the job ID. Wait returns the exit
code or 125 for a signal or unknown outcome. Cancel requests SIGTERM and waits
for confirmed exit. Use a foreground command. Ready is an explicit milestone.`;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const phases = new Set(["setup", "reuse", "compute", "wait", "retrieve"]);
const root = process.env.XDG_RUNTIME_DIR || tmpdir();
const now = () => Date.now();

function directory(id) {
  if (!idPattern.test(id)) throw new Error("invalid job ID");
  const path = join(root, `agent-job-${id}`);
  if (Buffer.byteLength(path) > 98) throw new Error("runtime path is too long for a job socket");
  return path;
}

function read(id) {
  const state = JSON.parse(readFileSync(join(directory(id), "state"), "utf8"));
  if (state.id !== id) throw new Error("mismatched job ID");
  return state;
}

function store(state) {
  const dir = directory(state.id);
  const next = join(dir, "next");
  writeFileSync(next, JSON.stringify(state), { mode: 0o600 });
  renameSync(next, join(dir, "state"));
}

function start([log, separator, command, ...args], media = false) {
  if (!log || separator !== "--" || !command) throw new Error(usage);
  const id = randomUUID();
  const dir = directory(id);
  const requested = now();
  const fd = openSync(log, "wx", 0o600);
  try {
    mkdirSync(dir, { mode: 0o700 });
    const parent = process.env.AGENT_JOB_ID;
    const cwd = process.cwd();
    const repo = cwd.match(/\/(?:orca\/workspaces|projects(?:-archive)?)\/([^/]+)/)?.[1]
      ?? (/^\/home\/[^/]+\/nix(?:\/|$)/.test(cwd) ? "nix" : cwd);
    const project = createHash("sha256").update(repo).digest("hex").slice(0, 24);
    store({ id, project, ...(idPattern.test(parent) && { parent }), ...(media && { media }), requested, state: "starting" });
    const owner = fork(import.meta.filename, ["supervise", id, command, ...args], {
      detached: true, stdio: ["ignore", fd, fd, "ipc"],
    });
    let accepted = false;
    owner.once("error", () => {
      console.error(`agent-job: could not start supervisor for ${id}`);
      process.exitCode = 125;
    });
    owner.once("message", () => {
      accepted = true;
      console.log(id);
      if (owner.connected) owner.disconnect();
      owner.unref();
    });
    owner.once("disconnect", () => {
      if (!accepted) {
        console.error(`agent-job: job ${id} startup outcome unknown, inspect its log`);
        process.exitCode = 125;
      }
    });
  } finally {
    closeSync(fd);
  }
}

function supervise([id, command, ...args]) {
  const job = read(id);
  if (!process.send || job.state !== "starting") throw new Error("invalid supervisor launch");
  const watchers = new Set();
  const totals = {};
  let phase;
  let since;
  function transition(next) {
    const at = performance.now();
    if (phase) totals[phase] = (totals[phase] ?? 0) + Math.round(at - since);
    phase = next;
    since = at;
  }

  function publish() {
    store(job);
    for (const socket of watchers) {
      if (job.finished || (socket.readyOnly && job.ready)) {
        watchers.delete(socket);
        socket.end();
      }
    }
  }

  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.once("close", () => watchers.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk;
      if (input.length > 32) return socket.destroy();
      if (!input.endsWith("\n")) return;
      socket.removeAllListeners("data");
      socket.setTimeout(0);
      const action = input.trim();
      if (job.finished) return socket.end();
      if (action === "ready") {
        job.ready ??= now();
        publish();
        return socket.end();
      }
      if (action.startsWith("phase ") && phases.has(action.slice(6))) {
        transition(action.slice(6));
        return socket.end();
      }
      if (action === "cancel" && !job.cancelRequested) {
        if (!child.kill("SIGTERM")) return socket.destroy();
        job.cancelRequested = now();
        publish();
      }
      if (action === "wait-ready" && job.ready) return socket.end();
      if (!["wait-ready", "wait", "cancel"].includes(action)) return socket.destroy();
      socket.readyOnly = action === "wait-ready";
      watchers.add(socket);
    });
  });
  server.maxConnections = 128;
  let child;
  server.listen(join(directory(id), "events"), () => {
    job.started = now();
    job.state = "running";
    publish();
    transition("unclassified");
    let media;
    const finish = (outcome) => {
      if (job.finished) return;
      transition();
      Object.assign(job, outcome, { finished: now(), phasesMs: totals });
      if (media) {
        try {
          job.reusable = media.complete(directory(id), outcome.state === "succeeded");
        } catch {
          job.reusable = false;
          console.error("agent-job: unable to verify media, preserving output without reuse");
        }
      }
      publish();
      server.close();
    };
    try {
      if (job.media) media = beginMedia(args[0], command);
      child = spawn(media?.command ?? command, media ? [] : args, {
        stdio: media ? ["ignore", media.fd, "inherit"] : "inherit",
        env: { ...process.env, AGENT_JOB_ID: id, ...(media && { AGENT_MEDIA_REQUEST: media.request }) },
      });
    } catch (error) {
      console.error("agent-job: unable to prepare job", error.code ?? error.name);
      finish({ state: "failed", error: error.code ?? "invalid request" });
      if (process.connected) process.send(id, () => {});
      return;
    }
    child.once("error", (error) => {
      if (child.pid === undefined) finish({ state: "failed", error: error.code });
    });
    child.once("exit", (code, signal) => {
      const state = signal === "SIGTERM" && job.cancelRequested ? "cancelled" : code === 0 ? "succeeded" : "failed";
      finish({ state, code, signal });
    });
    if (process.connected) process.send(id, () => {});
  });
}

async function notify(id, action) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(join(directory(id), "events"));
    socket.once("connect", () => socket.write(action + "\n"));
    socket.once("error", reject);
    socket.once("end", resolve);
  });
}

function available(job, action) {
  return job.finished || (action === "wait-ready" && job.ready);
}

// Give an exiting owner time to publish if the socket closed first. Never resend a signal.
async function recover(id, action) {
  return new Promise((resolve, reject) => {
    const watcher = watch(directory(id), check);
    const timeout = setTimeout(done, 2000);
    watcher.once("error", done);
    function done(error) {
      clearTimeout(timeout);
      watcher.close();
      if (error) reject(error);
      else resolve();
    }
    function check() {
      try {
        if (available(read(id), action)) done();
      } catch (error) {
        done(error);
      }
    }
    check();
  });
}

async function main([action, ...args]) {
  if (action === "--help") return console.log(usage);
  if (action === "start") return start(args);
  if (action === "media") {
    const [log, spec, program] = args;
    if (args.length !== 3 || !spec) throw new Error(usage);
    return start([log, "--", program, spec], true);
  }
  if (action === "retrieve") {
    const [id, spec, program, flag] = args;
    if (args.length !== 3 && !(args.length === 4 && flag === "--fresh")) throw new Error(usage);
    const job = read(id);
    if (!flag && job.media && job.state === "succeeded" && job.reusable) {
      try {
        const path = retrieveMedia(directory(id), spec, program);
        if (path) return console.log(path);
      } catch {
        // A missing or changed dependency invalidates the receipt, never the original.
      }
    }
    console.error("agent-job: no verified media match");
    process.exitCode = 1;
    return;
  }
  if (action === "supervise") return supervise(args);
  if (action === "resumed") {
    const [id, reader] = args;
    if (args.length !== 2 || !idPattern.test(reader) || !read(id).finished) throw new Error(usage);
    console.log(JSON.stringify({ event: "job_resumed", id, reader, at: Math.round(performance.timeOrigin) }));
    return;
  }
  if (action === "ready" || action === "phase") {
    if (action === "ready" ? args.length : args.length !== 1 || !phases.has(args[0])) throw new Error(usage);
    return notify(process.env.AGENT_JOB_ID, action === "ready" ? action : "phase " + args[0]);
  }
  if (!["wait", "wait-ready", "cancel", "status"].includes(action) || args.length !== 1) throw new Error(usage);
  const [id] = args;
  const requested = now();
  let job = read(id);
  if (action !== "status" && !available(job, action)) {
    let failure;
    try {
      await notify(id, action);
    } catch (error) {
      failure = error;
    }
    // Exit can publish and unlink the socket between the first read and connect.
    job = read(id);
    if (!available(job, action)) {
      await recover(id, action);
      job = read(id);
    }
    if (!available(job, action)) {
      throw new Error(`job ${id} result unknown, check status before retrying`, { cause: failure });
    }
  }
  const observed = now();
  console.log(JSON.stringify({ ...job, observed, action, reader: randomUUID(), waitRequested: requested }));
  if (job.finished && action !== "status") process.exitCode = job.code ?? 125;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`agent-job: ${error.message}`);
  process.exitCode = 125;
}
