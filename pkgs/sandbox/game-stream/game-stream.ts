import { spawn } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseListenArgs, parseStartArgs, parseStatusArgs, STREAM_PORT, UsageError } from "./config.ts";
import { encode, parseEncodeInputs } from "./encode.ts";
import { acquireLock, LockHeld } from "./lock.ts";
import { displayDir, unpublishStream } from "./orca.ts";
import {
  bringDisplayUp,
  containerIp,
  defaultAudioSource,
  displayOutputs,
  nvencPossible,
  setSwayMode,
  swayOutputSize,
  swayWindows,
} from "./platform.ts";
import { alive, descendants, processRef, signal, waitGone, type ProcessRef } from "./processes.ts";
import { freeLoopbackPort, paths, serve, type ServeStatus } from "./server.ts";

const USAGE = `Usage:
  game-stream start [--output NAME] [--display NAME] [--audio SOURCE | --no-audio] [--fps N]
  game-stream status [--json]
  game-stream stop
  game-stream listen [--port 8080-8084] [--webrtc-port N] [--candidate-ip IP] [--no-nvenc]

Every sandbox serves a stream page on preview port ${STREAM_PORT}. Opening it with its key starts
the display, capture, encoder and input bridge, and they stop again soon after the last page
closes. \`start\` marks a game as running, records which output and audio to stream and prints
the URL; \`stop\` ends any stream and changes the key, so the URL it printed stops working.`;

const tools = {
  mediamtx: process.env.GAME_STREAM_MEDIAMTX ?? "mediamtx",
  wfRecorder: process.env.GAME_STREAM_WF_RECORDER ?? "wf-recorder",
  ffmpeg: process.env.GAME_STREAM_FFMPEG ?? "ffmpeg",
  tcpNoDelay: process.env.GAME_STREAM_TCP_NODELAY,
  bridge: process.env.GAME_STREAM_BRIDGE ?? "wl-input-bridge",
  still: process.env.GAME_STREAM_STILL ?? "wl-still",
  clipboardWatch: process.env.GAME_STREAM_CLIPBOARD_WATCH ?? "game-stream-clipboard-watch",
  clipboardSet: process.env.GAME_STREAM_WL_COPY ?? "wl-copy",
  player: process.env.GAME_STREAM_PLAYER ?? new URL("./player.html", import.meta.url).pathname,
};

function stateDir(): string {
  const base = process.env.XDG_RUNTIME_DIR || `/tmp/game-stream-${process.getuid?.() ?? 0}`;
  return join(base, "game-stream");
}

function ensureStateDir(): string {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

type ControlStatus = ServeStatus & { token: string };

function control<T>(dir: string, method: string, path: string, timeoutMs = 5000): Promise<T | null> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath: paths(dir).control, method, path, timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? (JSON.parse(body) as T) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => req.destroy());
    req.end();
  });
}

function urls(port: number, token: string) {
  const preview = process.env[`AGENT_PREVIEW_URL_${port}`];
  return { url: preview ? `${preview}/#${token}` : null, localUrl: `http://127.0.0.1:${port}/#${token}` };
}

async function listen(argv: string[]) {
  const options = parseListenArgs(argv);
  if (process.env.GAME_STREAM_PORT && !argv.includes("--port")) options.port = parseListenArgs(["--port", process.env.GAME_STREAM_PORT]).port;
  const dir = ensureStateDir();
  await serve(
    {
      port: options.port,
      stateDir: dir,
      displayDir: displayDir(),
      player: tools.player,
      // This sandbox's own /tmp: the home folder is shared between sandboxes.
      filesDir: process.env.GAME_STREAM_FILES ?? "/tmp/stream-files",
      candidateIp: options.candidateIp ?? containerIp(),
      webrtcPort: options.webrtcPort,
      idleMs: Number(process.env.GAME_STREAM_IDLE_MS) || 30_000,
      nvenc: options.nvenc && nvencPossible(),
      tools: {
        mediamtx: tools.mediamtx,
        ffmpeg: tools.ffmpeg,
        bridge: tools.bridge,
        still: tools.still,
        clipboardSet: [tools.clipboardSet, "--foreground", "--type", "text/plain"],
        clipboardWatch: [tools.clipboardWatch],
        encode: [process.execPath, process.argv[1], "encode"],
      },
    },
    {
      outputs: displayOutputs,
      displayUp: bringDisplayUp,
      audioSource: defaultAudioSource,
      windows: swayWindows,
      setMode: setSwayMode,
      outputSize: swayOutputSize,
      freePort: freeLoopbackPort,
    },
  );
}

// The entrypoint starts the listener; this covers a sandbox started before it did, or one whose listener died.
async function ensureListener(dir: string): Promise<ControlStatus> {
  const running = await control<ControlStatus>(dir, "GET", "/status");
  if (running) return running;
  const release = acquireLock(paths(dir).lock);
  try {
    const again = await control<ControlStatus>(dir, "GET", "/status");
    if (again) return again;
    await kill(dir, true);
    const log = openSync(paths(dir).log, "a", 0o600);
    const child = spawn(process.execPath, [process.argv[1], "listen"], { detached: true, stdio: ["ignore", log, log] });
    closeSync(log);
    child.unref();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const started = await control<ControlStatus>(dir, "GET", "/status");
      if (started?.listening) return started;
      if (started?.error || child.exitCode !== null) break;
      await sleep(100);
    }
    const why = readJson<ServeStatus>(paths(dir).status)?.error;
    throw new Error(`the stream listener did not start${why ? `: ${why}` : ""}; see ${paths(dir).log}`);
  } finally {
    release();
  }
}

async function start(argv: string[]) {
  const prefs = parseStartArgs(argv);
  const dir = ensureStateDir();
  const listener = await ensureListener(dir);
  writeFileSync(paths(dir).prefs, JSON.stringify({ ...prefs, announced: true }) + "\n", { mode: 0o600 });
  const announced = await control<{ token: string }>(dir, "POST", "/announce");
  const token = announced?.token ?? listener.token;
  const port = listener.port ?? STREAM_PORT;
  const { url, localUrl } = urls(port, token);
  console.log(`game-stream: the page is ready; the stream starts when it is opened and stops ${listener.active ? "" : "soon "}after it closes`);
  if (listener.active) console.log("game-stream: a page is already watching; output and audio choices apply from the next stream");
  console.log(`Owner URL:  ${url ?? `(no AGENT_PREVIEW_URL_${port}; this sandbox has no preview port mapping)`}`);
  console.log(`Local URL:  ${localUrl}`);
  console.log(`Files:      ${listener.files} (the page puts files here and downloads from here)`);
  console.log("Open the owner URL in an Orca tab, or Open game stream on the sandbox's tab; click the video (or F8) to play.");
}

async function status(argv: string[]) {
  const { json } = parseStatusArgs(argv);
  const dir = stateDir();
  const s = await control<ControlStatus>(dir, "GET", "/status");
  if (!s) {
    if (json) console.log(JSON.stringify({ running: false }));
    else console.log("game-stream: the listener is not running; `game-stream start` starts it");
    process.exitCode = 3;
    return;
  }
  const port = s.port ?? STREAM_PORT;
  const report = {
    running: true,
    announced: s.announced,
    streaming: s.active && s.encoder !== null && s.viewers > 0,
    ...urls(port, s.token),
    output: s.output,
    display: s.display,
    audio: s.audio,
    fps: s.fps ?? null,
    encoder: s.encoder,
    encoderNote: s.encoderNote,
    viewers: s.viewers,
    inputConnected: s.inputConnected,
    inputBridgeReady: s.bridgeReady,
    localCursor: s.localCursor,
    files: s.files,
    error: s.error ?? null,
    log: paths(dir).log,
    pid: s.pid,
  };
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const state = report.streaming ? `streaming with ${report.encoder}` : s.active ? "starting or between viewers" : "idle, nothing running until the page is opened";
  console.log(`game-stream: listening (pid ${report.pid}), ${state}; ${report.announced ? "a game is announced" : "no game announced"}`);
  console.log(`  Owner URL:  ${report.url ?? "(no preview URL)"}`);
  console.log(`  Local URL:  ${report.localUrl}`);
  if (s.active) {
    console.log(`  Output:     ${report.output} on ${report.display} at ${report.fps ?? "?"} fps; audio ${report.audio || "off"}`);
    console.log(`  Viewers:    ${report.viewers} page(s); input ${report.inputConnected ? "held by a page" : "free"}, bridge ${report.inputBridgeReady ? "ready" : "not ready"}`);
  }
  if (report.encoderNote) console.log(`  Encoder:    ${report.encoderNote}`);
  if (report.error) console.log(`  Error:      ${report.error}`);
  console.log(`  Files:      ${report.files}`);
  console.log(`  Log:        ${report.log}`);
}

async function stop(argv: string[]) {
  if (argv.length) throw new UsageError(`stop takes no arguments, got ${argv[0]}`);
  const dir = stateDir();
  const done = await control<{ ok: boolean }>(dir, "POST", "/stop", 20_000);
  if (done?.ok) {
    console.log("game-stream: stopped; the page stays up with a new key, and the old URL no longer works");
    return;
  }
  await kill(dir, false);
}

// For a listener that doesn't answer: end it and everything it started.
async function kill(dir: string, quiet: boolean) {
  const p = paths(dir);
  const s = readJson<ServeStatus>(p.status);
  const targets: ProcessRef[] = [];
  const listener = s ? listenerRef(s.pid) : null;
  if (listener) targets.push(listener, ...descendants(listener.pid));
  for (const child of s?.children ?? []) {
    if (alive(child) && !targets.some((t) => t.pid === child.pid)) targets.push(child, ...descendants(child.pid));
  }
  if (targets.length) {
    for (const t of targets) signal(t, "SIGTERM");
    let left = await waitGone(targets, 5000);
    for (const t of left) signal(t, "SIGKILL");
    left = await waitGone(left, 2000);
    if (left.length) throw new Error(`could not stop pids ${left.map((t) => t.pid).join(", ")}`);
    if (!quiet) console.log(`game-stream: stopped ${targets.length} process(es)`);
  } else if (!quiet) {
    console.log("game-stream: not running");
  }
  unpublishStream(displayDir());
  for (const file of [p.status, p.control, p.mediaConfig, p.prefs, p.key]) rmSync(file, { force: true });
}

// The status file names the listener's pid; it counts only while that pid still runs game-stream.
function listenerRef(pid: number): ProcessRef | null {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    if (argv[2] !== "listen") return null;
  } catch {
    return null;
  }
  return processRef(pid);
}

async function encodeCommand(argv: string[]) {
  if (argv.length !== 1) throw new UsageError("encode takes one JSON argument");
  process.exitCode = await encode(parseEncodeInputs(argv[0]), tools);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "encode" && rest.some((arg) => arg === "-h" || arg === "--help")) {
    console.log(USAGE);
    return;
  }
  switch (command) {
    case "start":
      return start(rest);
    case "status":
      return status(rest);
    case "stop":
      return stop(rest);
    case "listen":
      return listen(rest);
    case "encode":
      return encodeCommand(rest);
    case "-h":
    case "--help":
    case "help":
      console.log(USAGE);
      return;
    default:
      console.error(USAGE);
      process.exitCode = 2;
  }
}

main().then(
  () => {
    if (process.argv[2] === "listen" || process.argv[2] === "encode") process.exit();
  },
  (err) => {
    console.error(`game-stream: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof UsageError) console.error("Run `game-stream --help` for usage.");
    process.exit(err instanceof UsageError ? 2 : err instanceof LockHeld ? 75 : 1);
  },
);
