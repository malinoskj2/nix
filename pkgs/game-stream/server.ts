import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  AUDIO_STREAM,
  DEFAULT_FPS,
  effectiveFps,
  ENCODER_CODEC,
  encoderLadder,
  fitMode,
  mediaServerConfig,
  mseMime,
  NAME,
  originAllowed,
  outputHz,
  pickOutput,
  raisedMode,
  remuxArgs,
  STREAM,
  webcodecsArgs,
  STREAM_ID_PATH,
  streamId,
  tokenMatches,
  type Codec,
  type DisplayOutput,
  type Encoder,
  type EncodeInputs,
  type OutputMode,
  type Preferences,
} from "./config.ts";
import { FileError, FileShare } from "./files.ts";
import { parseCursorLine, StillSplitter, type CursorMessage } from "./helpers.ts";
import { FragmentSplitter, IvfSplitter, KeyframeGate, type VideoConfig, type VideoSample } from "./webcodecs.ts";
import { parseInputLine, RESOLUTIONS, type InputCommand } from "./input.ts";
import { publishStream } from "./orca.ts";
import { processRef, type ProcessRef } from "./processes.ts";
import { acceptTextSocket, type TextSocket } from "./websocket.ts";

const MAX_VIEWERS = 4;
const MAX_LINES_PER_MESSAGE = 64;
const MAX_SIGNAL_MESSAGE = 64 * 1024;
const ENCODER_LINGER_MS = 3000;
const PUBLISH_TIMEOUT_MS = 12_000;
const ENCODER_HEALTHY_MS = 10_000;
const MEDIA_SERVER_START_MS = 10_000;
const AUDIO_PUBLISH_WAIT_MS = 2000;
// About half a second of frames at the stream's bitrate; past it a WebCodecs page skips to the next keyframe.
const WEBCODECS_BACKLOG = 1024 * 1024;
// Main profile, level 5.1, 8-bit: what NVENC sends up to 4K at 60, and what the page checks it decodes.
const AV1_CODEC = "av01.0.13M.08";
const BRIDGE_READY_MS = 3000;
export const CLIPBOARD_MAX = 1024 * 1024;
const CLIPBOARD_SET_MS = 2000;
const OWN_COPY_MS = 1500;
// Input that arrives while the clipboard is being set waits for it.
const MAX_HELD_MESSAGES = 512;
// A page this far behind gets no more sharp patches until it has caught up.
const STILL_BACKLOG = 4 * 1024 * 1024;
const KEY_HEADER = "x-game-stream-key";

export interface Platform {
  outputs(): Promise<DisplayOutput[]>;
  displayUp(): Promise<void>;
  audioSource(): Promise<string | false>;
  windows(output: string): Promise<number>;
  setMode(output: string, mode: string, scale: number): Promise<void>;
  outputSize(output: string): Promise<OutputMode | null>;
  freePort(): Promise<number>;
}

export interface ServeConfig {
  port: number;
  stateDir: string;
  displayDir: string;
  player: string;
  // Where pages put files and take them from.
  filesDir: string;
  candidateIp: string | null;
  webrtcPort: number;
  // Everything a viewer started stops this long after the last page leaves.
  idleMs: number;
  encoderHealthyMs?: number;
  nvenc: boolean;
  tools: {
    mediamtx: string;
    ffmpeg: string;
    bridge: string;
    still: string;
    // Reads text on stdin and holds it as the clipboard until it is replaced or stopped.
    clipboardSet: string[];
    // Prints one line each time the clipboard changes, and one at the start: "data" or "sensitive" and
    // the text in base64, or nothing when it isn't text. Over CLIPBOARD_MAX bytes it may be cut.
    clipboardWatch: string[];
    // Runs `game-stream encode <json>`.
    encode: string[];
  };
}

export interface ServeStatus {
  pid: number;
  listening: boolean;
  port?: number;
  streamId: string;
  announced: boolean;
  active: boolean;
  output: string | null;
  display: string | null;
  audio: string | false | null;
  // The rate the capture and encoder run at, which the output's refresh caps.
  fps: number | null;
  encoder: Encoder | null;
  encoderNote: string | null;
  viewers: number;
  inputConnected: boolean;
  bridgeReady: boolean;
  // Whether pages draw the pointer, which the video then leaves out.
  localCursor: boolean;
  files: string;
  children: ProcessRef[];
  error?: string;
}

export const paths = (dir: string) => ({
  key: join(dir, "key"),
  status: join(dir, "status.json"),
  control: join(dir, "control.sock"),
  prefs: join(dir, "prefs.json"),
  mediaConfig: join(dir, "mediamtx.yml"),
  log: join(dir, "game-stream.log"),
  lock: join(dir, "start.lock"),
});

class Supervised {
  child: ChildProcess | null = null;
  private restarts: number[] = [];
  stopping = false;
  private readonly name: string;
  private readonly launch: () => ChildProcess;
  private readonly onFail: (message: string) => void;

  constructor(name: string, launch: () => ChildProcess, onFail: (message: string) => void) {
    this.name = name;
    this.launch = launch;
    this.onFail = onFail;
  }

  start() {
    const child = this.launch();
    this.child = child;
    child.on("error", (err) => console.error(`[${this.name}] ${err.message}`));
    child.on("close", (code, sig) => {
      if (this.child === child) this.child = null;
      if (this.stopping) return;
      console.error(`[${this.name}] exited code=${code} signal=${sig}`);
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 60_000);
      if (this.restarts.length >= 5) {
        this.onFail(`${this.name} keeps exiting; see the log`);
        return;
      }
      this.restarts.push(now);
      setTimeout(() => this.stopping || this.start(), 1000);
    });
  }

  async stop(ms: number) {
    this.stopping = true;
    await stopChild(this.child, ms);
  }
}

async function portListening(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (open) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function stopChild(child: ChildProcess | null, ms: number) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("close", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  await exited;
  clearTimeout(timer);
}

const MAX_LINE = 64 * 1024;

function eachLine(stream: NodeJS.ReadableStream | null, max: number, onLine: (line: string) => void) {
  if (!stream) return;
  let partial = "";
  stream.setEncoding("utf8");
  stream.on("data", (d: string) => {
    const lines = (partial + d).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) onLine(line);
    if (partial.length > max) partial = "";
  });
}

function prefixed(stream: NodeJS.ReadableStream | null, name: string, onLine?: (line: string) => void) {
  if (!stream) return;
  const emit = (line: string) => {
    if (!line) return;
    process.stderr.write(`[${name}] ${line}\n`);
    onLine?.(line);
  };
  // A line can arrive across chunks; keep the unfinished end until its newline comes.
  let partial = "";
  stream.setEncoding("utf8");
  stream.on("data", (d: string) => {
    const lines = (partial + d).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) emit(line);
    if (partial.length > MAX_LINE) {
      emit(partial);
      partial = "";
    }
  });
  stream.on("end", () => {
    emit(partial);
    partial = "";
  });
}

const WS_KEY = /^[A-Za-z0-9+/]{22}==$/;

function parseTarget(target: string | undefined): URL | null {
  try {
    return new URL(target ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

function newKey(): string {
  return randomBytes(24).toString("base64url");
}

function loadKey(file: string): string {
  try {
    const key = readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{32}$/.test(key)) return key;
  } catch {
    // A new key follows.
  }
  const key = newKey();
  writeFileSync(file, key + "\n", { mode: 0o600 });
  return key;
}

function readPrefs(file: string): (Preferences & { announced: boolean }) | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

interface Viewer {
  socket: TextSocket;
  codecs: Codec[] | null;
  whep: string | null;
  whepAudio: string | null;
  remux: ChildProcess | null;
  // Whether this page's MSE stream carries sound, decided when it was told the stream's type.
  mseAudio: boolean;
  // The remux feeds this page's VideoDecoder one frame per message, and sound comes over WebRTC.
  webcodecs: boolean;
  closed: boolean;
  streamKey: string;
}

interface Pipeline {
  // As the first viewer found it; teardown puts it back.
  output: DisplayOutput;
  audio: string | false;
  // Asked for; each encoder runs at effectiveFps of it.
  fps: number;
  hz: number;
  width: number;
  height: number;
  scale: number;
  // Whether the bridge reports the cursor; null until it is ready.
  cursor: boolean | null;
  cursorImage: CursorMessage | null;
  cursorAt: CursorMessage | null;
  // The last motion passed on. Pages count on from it.
  motion: number;
  bridgeWaiters: Set<() => void>;
  still: Supervised | null;
  clipboard: Supervised | null;
  clipboardOwners: Set<ChildProcess>;
  user: string;
  pass: string;
  rtspPort: number;
  whepPort: number;
  mediaServer: Supervised;
  bridge: Supervised;
  publishing: number;
  audioPublishing: number;
  // MediaMTX sessions publishing sound now; the MSE remux leaves audio out while there are none.
  audioSessions: Set<string>;
  publishWaiters: Set<() => void>;
}

interface StillPage {
  socket: TextSocket;
  behind: boolean;
}

interface EncoderRun {
  encoder: Encoder;
  child: ChildProcess;
  stopping: boolean;
  retry: boolean;
  publishedAt: number | null;
}

export function serve(config: ServeConfig, platform: Platform): Promise<void> {
  process.umask(0o077);
  const p = paths(config.stateDir);
  const player = readFileSync(config.player);
  const files = new FileShare(config.filesDir);
  let token = loadKey(p.key);
  publishStream(config.displayDir, config.port, token);

  const status: ServeStatus = {
    pid: process.pid,
    listening: false,
    streamId: streamId(token),
    announced: readPrefs(p.prefs)?.announced ?? false,
    active: false,
    output: null,
    display: null,
    audio: null,
    fps: null,
    encoder: null,
    encoderNote: null,
    viewers: 0,
    inputConnected: false,
    bridgeReady: false,
    localCursor: false,
    files: files.dir,
    children: [],
  };

  let pipeline: Pipeline | null = null;
  let activating: Promise<Pipeline> | null = null;
  let activatingKey: string | null = null;
  let deactivating: Promise<void> | null = null;
  let encoder: EncoderRun | null = null;
  let encoderChange: Promise<void> = Promise.resolve();
  const failedEncoders = new Map<Encoder, string>();
  let retryEncoder: Encoder | null = null;
  const viewers = new Set<Viewer>();
  let controller: TextSocket | null = null;
  let wantedMode: OutputMode | null = null;
  let resizing: Promise<void> | null = null;
  const stills = new Set<StillPage>();
  // Set by the page or sent to it last, so the watcher's report of it goes no further.
  let clipboardSeen: string | null = null;
  // The last key or button the page pressed.
  let pressedAt = 0;
  let clipboardSet: (() => void) | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let lingerTimer: NodeJS.Timeout | null = null;

  const writeStatus = () => {
    status.children = [pipeline?.mediaServer.child?.pid, pipeline?.bridge.child?.pid, encoder?.child.pid, pipeline?.still?.child?.pid, pipeline?.clipboard?.child?.pid, ...[...(pipeline?.clipboardOwners ?? [])].map((owner) => owner.pid), ...[...viewers].map((v) => v.remux?.pid)]
      .map((pid) => (pid === undefined ? null : processRef(pid)))
      .filter((ref): ref is ProcessRef => ref !== null);
    status.viewers = [...viewers].filter((v) => !v.closed).length;
    status.active = pipeline !== null;
    status.encoder = encoder?.encoder ?? null;
    status.localCursor = pipeline?.cursor === true;
    if (!encoder) status.fps = null;
    const tmp = `${p.status}.tmp`;
    writeFileSync(tmp, JSON.stringify(status) + "\n", { mode: 0o600 });
    renameSync(tmp, p.status);
  };

  const childEnv = (display: string) => ({ ...process.env, WAYLAND_DISPLAY: display });

  const broadcast = (message: object) => {
    const text = JSON.stringify(message);
    for (const v of viewers) v.socket.send(text);
  };

  const connections = () => viewers.size + (controller && !controller.closed ? 1 : 0);

  function touch() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    if (connections() === 0 && (pipeline || activating)) {
      idleTimer = setTimeout(() => {
        if (connections() === 0) deactivate("idle").catch((err: Error) => fail(`stopping the idle pipeline: ${err.message}`));
      }, config.idleMs);
    }
    if (lingerTimer) clearTimeout(lingerTimer);
    lingerTimer = null;
    if (viewers.size === 0 && encoder) {
      lingerTimer = setTimeout(() => {
        if (viewers.size === 0) encoderChange = encoderChange.then(stopEncoder);
      }, ENCODER_LINGER_MS);
    }
  }

  // `key` is the one the page authenticated with: once stop turns it, that page starts nothing.
  async function activate(key: string): Promise<Pipeline> {
    const stopped = () => new Error("the stream was stopped");
    if (key !== token) throw stopped();
    if (pipeline) return pipeline;
    // One started for an older key fails once it has waited out the teardown; this page then starts its own.
    while (activating && activatingKey !== key) await activating.catch(() => {});
    if (pipeline) return pipeline;
    activatingKey = key;
    // A refresh the stream raised goes back down when it never starts, as it does at teardown.
    let raised: DisplayOutput | null = null;
    activating ??= (async () => {
      // A page that arrives while the last pipeline is going down waits for it, so the two never share state.
      while (deactivating) await deactivating;
      if (key !== token) throw stopped();
      const prefs = readPrefs(p.prefs);
      let outputs = await platform.outputs();
      if (!outputs.length) {
        console.error("[game-stream] no display; starting it for a viewer");
        await platform.displayUp();
        outputs = await platform.outputs();
      }
      const output = pickOutput(outputs, { output: prefs?.output, display: prefs?.display });
      if (!NAME.test(output.name) || !NAME.test(output.display)) throw new Error(`output ${JSON.stringify(output.name)} has an unusable name`);
      const audio = prefs?.audio ?? (await platform.audioSource());
      if (!config.candidateIp) throw new Error("no private IPv4 address for WebRTC");
      const fps = prefs?.fps ?? DEFAULT_FPS;
      let hz = outputHz(output);
      const mode = raisedMode(output, fps);
      if (mode) {
        raised = output;
        await platform.setMode(output.name, mode, output.scale ?? 1).catch((err: Error) => console.error(`[game-stream] could not set ${output.name} to ${mode}: ${err.message}`));
        const now = (await platform.outputs()).find((o) => o.name === output.name && o.display === output.display);
        if (now) hz = outputHz(now);
      }
      const next: Pipeline = {
        output,
        audio,
        fps,
        hz,
        width: output.width,
        height: output.height,
        scale: output.scale ?? 1,
        cursor: null,
        cursorImage: null,
        cursorAt: null,
        motion: 0,
        bridgeWaiters: new Set(),
        still: null,
        clipboard: null,
        clipboardOwners: new Set(),
        user: randomBytes(9).toString("hex"),
        pass: randomBytes(18).toString("hex"),
        rtspPort: await platform.freePort(),
        whepPort: await platform.freePort(),
        mediaServer: null as unknown as Supervised,
        bridge: null as unknown as Supervised,
        publishing: 0,
        audioPublishing: 0,
        audioSessions: new Set(),
        publishWaiters: new Set(),
      };
      writeFileSync(
        p.mediaConfig,
        mediaServerConfig({
          rtspPort: next.rtspPort,
          whepPort: next.whepPort,
          candidateIp: config.candidateIp,
          webrtcPort: config.webrtcPort,
          user: next.user,
          pass: next.pass,
        }),
        { mode: 0o600 },
      );
      const env = childEnv(output.display);
      next.mediaServer = new Supervised(
        "mediamtx",
        () => {
          // MediaMTX writes a self-signed auto.crt and auto.key into its working directory.
          next.audioSessions.clear();
          const child = spawn(config.tools.mediamtx, [p.mediaConfig], { env, cwd: config.stateDir, stdio: ["ignore", "pipe", "pipe"] });
          const onLine = (line: string) => {
            const session = /\[session ([0-9a-f]+)\]/.exec(line)?.[1];
            if (line.includes(`is publishing to path '${STREAM}'`)) next.publishing++;
            else if (line.includes(`is publishing to path '${AUDIO_STREAM}'`)) {
              next.audioPublishing++;
              if (session) next.audioSessions.add(session);
            } else if (session && / destroyed: /.test(line)) {
              next.audioSessions.delete(session);
              return;
            } else return;
            for (const wake of next.publishWaiters) wake();
          };
          prefixed(child.stdout, "mediamtx", onLine);
          prefixed(child.stderr, "mediamtx", onLine);
          setImmediate(writeStatus);
          return child;
        },
        fail,
      );
      next.bridge = new Supervised(
        "input",
        () => {
          status.bridgeReady = false;
          // Hyprland reports where its cursor is but never its picture, so there it stays in the video.
          const report = output.compositor === "sway" && next.cursor !== false ? ["--cursor"] : [];
          const child = spawn(config.tools.bridge, ["--output", output.name, ...report], { env, stdio: ["pipe", "pipe", "pipe"] });
          child.stdin?.on("error", () => {});
          eachLine(child.stdout, 2 * 1024 * 1024, (line) => {
            const message = next.cursor ? parseCursorLine(line) : null;
            if (message) sendCursor(next, message);
          });
          prefixed(child.stderr, "input", (line) => {
            if (line.includes("wl-input-bridge: ready")) {
              // The encoder starts by what the first bridge said, so a later one only follows it.
              next.cursor ??= line.includes("with cursor");
              for (const wake of next.bridgeWaiters) wake();
              status.bridgeReady = true;
              writeStatus();
            }
          });
          child.on("close", () => {
            status.bridgeReady = false;
            writeStatus();
          });
          setImmediate(writeStatus);
          return child;
        },
        fail,
      );
      next.mediaServer.start();
      next.bridge.start();
      // An encoder that connects before the media server listens exits at once and drops down the ladder.
      if (!(await portListening(next.rtspPort, MEDIA_SERVER_START_MS))) {
        await Promise.all([next.bridge.stop(2000), next.mediaServer.stop(3000)]);
        throw new Error("the media server did not start");
      }
      pipeline = next;
      Object.assign(status, { output: output.name, display: output.display, audio, fps: null, error: undefined });
      writeStatus();
      touch();
      console.error(`[game-stream] active: ${output.name} on ${output.display} (${output.width}x${output.height}@${hz}Hz), audio ${audio || "off"}`);
      return next;
    })()
      .catch(async (err) => {
        if (raised) await restoreOutput(raised);
        throw err;
      })
      .finally(() => {
        activating = null;
      });
    return activating;
  }

  function deactivate(reason: string): Promise<void> {
    deactivating ??= teardown(reason).finally(() => {
      deactivating = null;
    });
    return deactivating;
  }

  async function teardown(reason: string) {
    if (activating) await activating.catch(() => {});
    const current = pipeline;
    if (!current) return;
    console.error(`[game-stream] stopping the pipeline: ${reason}`);
    pipeline = null;
    for (const v of viewers) closeViewer(v, 1001, reason);
    for (const page of stills) page.socket.close(1001, reason);
    stills.clear();
    if (controller && !controller.closed) {
      toBridge(current, "r");
      controller.close(1001, reason);
    }
    controller = null;
    clipboardSeen = null;
    wantedMode = null;
    await resizing;
    status.inputConnected = false;
    await (encoderChange = encoderChange.then(stopEncoder));
    await Promise.all([current.bridge.stop(2000), current.mediaServer.stop(3000), current.still?.stop(1000), current.clipboard?.stop(1000), ...[...current.clipboardOwners].map((owner) => stopChild(owner, 1000))]);
    // The page may have resized sway's output, and the stream raised its refresh.
    await restoreOutput(current.output);
    rmSync(p.mediaConfig, { force: true });
    failedEncoders.clear();
    retryEncoder = null;
    Object.assign(status, { output: null, display: null, audio: null, fps: null, encoderNote: null, bridgeReady: false });
    writeStatus();
  }

  // Leaves a sway output as the first viewer found it.
  async function restoreOutput(output: DisplayOutput) {
    if (output.compositor !== "sway") return;
    const mode = `${output.width}x${output.height}${output.refresh ? `@${(output.refresh / 1000).toFixed(3)}Hz` : ""}`;
    const now = (await platform.outputs().catch(() => [])).find((o) => o.name === output.name && o.display === output.display);
    const scale = output.scale ?? 1;
    if (now && (now.width !== output.width || now.height !== output.height || outputHz(now) !== outputHz(output) || (now.scale ?? 1) !== scale)) {
      await platform.setMode(output.name, mode, scale).catch((err: Error) => console.error(`[game-stream] could not restore ${output.name} to ${mode}: ${err.message}`));
    }
  }

  function fail(message: string) {
    status.error = message;
    writeStatus();
  }

  const toBridge = (current: Pipeline | null, line: string) => {
    const stdin = current?.bridge.child?.stdin;
    if (stdin?.writable) stdin.write(line + "\n");
  };

  function waitBridge(current: Pipeline): Promise<void> {
    if (current.cursor !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        current.bridgeWaiters.delete(done);
        // One that isn't ready by now may never be; the video draws the cursor.
        current.cursor ??= false;
        resolve();
      };
      const timer = setTimeout(done, BRIDGE_READY_MS);
      current.bridgeWaiters.add(done);
    });
  }

  function sendCursor(current: Pipeline, message: CursorMessage) {
    if (message.type === "cursor/image") current.cursorImage = message;
    else current.cursorAt = message;
    if (pipeline !== current) return;
    const text = JSON.stringify(message);
    controller?.send(text);
    for (const v of viewers) v.socket.send(text);
  }

  function sendCursorNow(current: Pipeline, socket: TextSocket) {
    if (!current.cursor) return;
    for (const message of [current.cursorImage, current.cursorAt]) if (message) socket.send(JSON.stringify(message));
  }

  // ---- Encoder ----

  async function stopEncoder() {
    const run = encoder;
    if (!run) return;
    run.stopping = true;
    await stopChild(run.child, 4000);
    if (encoder === run) encoder = null;
    writeStatus();
  }

  type Published = "publishing" | "audioPublishing";

  function waitPublishing(current: Pipeline, after: number, ms: number, run?: EncoderRun, path: Published = "publishing"): Promise<boolean> {
    if (current[path] > after) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        current.publishWaiters.delete(wake);
        run?.child.off("close", gone);
        resolve(ok);
      };
      const wake = () => current[path] > after && done(true);
      const gone = () => done(false);
      const timer = setTimeout(() => done(false), ms);
      current.publishWaiters.add(wake);
      run?.child.once("close", gone);
    });
  }

  function launchEncoder(current: Pipeline, choice: Encoder): EncoderRun {
    const fps = effectiveFps(current.fps, current.hz, choice, current.width, current.height);
    status.fps = fps;
    const inputs: EncodeInputs = {
      encoder: choice,
      output: current.output.name,
      fps,
      outputHz: current.hz,
      audio: current.audio,
      cursor: !current.cursor,
      rtspUrl: `rtsp://${current.user}:${current.pass}@127.0.0.1:${current.rtspPort}/${STREAM}`,
    };
    const settings = JSON.stringify(inputs);
    const [program, ...args] = config.tools.encode;
    const child = spawn(program, [...args, settings], { env: childEnv(current.output.display), stdio: ["ignore", "ignore", "pipe"] });
    const run: EncoderRun = { encoder: choice, child, stopping: false, retry: retryEncoder === choice, publishedAt: null };
    retryEncoder = null;
    const tail: string[] = [];
    prefixed(child.stderr, choice, (line) => {
      tail.push(line);
      if (tail.length > 8) tail.shift();
    });
    child.on("error", (err) => tail.push(err.message));
    child.on("close", (code) => {
      if (encoder !== run || run.stopping) return;
      encoder = null;
      writeStatus();
      // wf-recorder ends cleanly when its output changes size, so a clean exit or a long healthy run gets
      // one restart of the same encoder; a restart that dies before it settles goes down the ladder.
      const healthy = run.publishedAt !== null && Date.now() - run.publishedAt >= (config.encoderHealthyMs ?? ENCODER_HEALTHY_MS);
      if (healthy || (code === 0 && run.publishedAt !== null && !run.retry)) {
        console.error(`[game-stream] ${choice} exited (${code}) while streaming; restarting it`);
        retryEncoder = choice;
      } else {
        console.error(`[game-stream] ${choice} exited (${code}) while streaming`);
        failedEncoders.set(choice, tail.at(-1) ?? `exited ${code}`);
      }
      // Pages reconnect and ask for the stream again, which starts that encoder or the next one down the ladder.
      broadcast({ type: "reconnect", reason: `${choice} stopped` });
    });
    return run;
  }

  async function startEncoder(current: Pipeline, codecs: Codec[][]) {
    await waitBridge(current);
    const ladder = encoderLadder(codecs, config.nvenc);
    const notes: string[] = [];
    for (const choice of ladder) {
      if (pipeline !== current) return;
      const earlier = failedEncoders.get(choice);
      if (earlier) {
        notes.push(`${choice}: ${earlier}`);
        continue;
      }
      const before = current.publishing;
      const run = launchEncoder(current, choice);
      encoder = run;
      writeStatus();
      if (await waitPublishing(current, before, PUBLISH_TIMEOUT_MS, run)) {
        run.publishedAt = Date.now();
        status.encoderNote = notes.length ? notes.join("; ") : null;
        if (!config.nvenc && choice === "libx264") status.encoderNote = "no NVENC in this sandbox";
        writeStatus();
        console.error(`[game-stream] encoding with ${choice}`);
        return;
      }
      run.stopping = true;
      await stopChild(run.child, 3000);
      if (encoder === run) encoder = null;
      const why = "did not start";
      failedEncoders.set(choice, why);
      notes.push(`${choice}: ${why}`);
      console.error(`[game-stream] ${choice} ${why}; trying the next encoder`);
    }
    status.encoderNote = notes.join("; ") || null;
    fail(`no encoder could start: ${status.encoderNote}`);
  }

  // Keeps an encoder whose codec every viewer decodes; otherwise restarts down the ladder.
  function ensureEncoder(current: Pipeline): Promise<void> {
    encoderChange = encoderChange.then(async () => {
      if (pipeline !== current) return;
      const codecs = [...viewers].filter((v) => v.codecs && !v.closed).map((v) => v.codecs!);
      if (encoder && codecs.every((c) => c.includes(ENCODER_CODEC[encoder!.encoder]))) return;
      if (encoder) {
        await stopEncoder();
        broadcast({ type: "reconnect", reason: "codec change" });
      }
      await startEncoder(current, codecs);
    });
    return encoderChange;
  }

  // wf-recorder ends when its output changes size, so it stops before the mode does.
  async function restartEncoder(current: Pipeline, change: () => Promise<void>) {
    let failure: unknown = null;
    encoderChange = encoderChange.then(async () => {
      if (pipeline !== current) return;
      const keep = encoder?.encoder ?? null;
      await stopEncoder();
      try {
        await change();
      } catch (err) {
        failure = err;
      }
      const size = await platform.outputSize(current.output.name).catch(() => null);
      if (size) Object.assign(current, size);
      if (!keep || pipeline !== current) return;
      const before = current.publishing;
      const run = launchEncoder(current, keep);
      encoder = run;
      writeStatus();
      if (await waitPublishing(current, before, PUBLISH_TIMEOUT_MS, run)) run.publishedAt = Date.now();
    });
    await encoderChange;
    if (failure) throw failure;
  }

  // ---- Pages ----

  async function pageState(current: Pipeline | null) {
    const out = current?.output;
    return {
      announced: status.announced,
      windows: out && out.compositor === "sway" ? await platform.windows(out.name) : null,
    };
  }

  // Sizes asked for while one is being set replace each other, so a window being dragged costs one or two changes.
  function resize(current: Pipeline, mode: OutputMode): Promise<void> {
    if (current.output.compositor !== "sway") return Promise.resolve();
    wantedMode = mode;
    resizing ??= (async () => {
      let changed = false;
      try {
        while (wantedMode && pipeline === current) {
          const next: OutputMode = wantedMode;
          wantedMode = null;
          if (next.width === current.width && next.height === current.height && next.scale === current.scale) continue;
          await restartEncoder(current, () => platform.setMode(current.output.name, `${next.width}x${next.height}@${current.hz}Hz`, next.scale));
          changed = true;
          // A cursor the new size left outside comes back in only with a motion.
          toBridge(current, `m 0 0 ${current.motion}`);
        }
      } finally {
        if (changed) broadcast({ type: "reconnect", reason: "resized" });
      }
    })().finally(() => {
      resizing = null;
    });
    return resizing;
  }

  const commandMode = (command: InputCommand & { kind: "fit" | "resolution" }): OutputMode =>
    command.kind === "fit" ? fitMode(command.width, command.height, command.scale) : { width: command.width, height: command.height, scale: 1 };

  // ---- Clipboard: text only, and only for the page that holds input with its switch on ----

  // The program holds the text for as long as it is the clipboard, so it runs until it is replaced or
  // the switch goes off. The watcher's report of the text is what says it's set.
  async function setClipboard(current: Pipeline, text: string) {
    clipboardSeen = text;
    const [program, ...args] = config.tools.clipboardSet;
    const child = spawn(program, args, { env: childEnv(current.output.display), stdio: ["pipe", "ignore", "ignore"] });
    current.clipboardOwners.add(child);
    child.on("error", () => current.clipboardOwners.delete(child));
    child.on("close", () => current.clipboardOwners.delete(child));
    child.stdin.on("error", () => {});
    child.stdin.end(text);
    const ok = await new Promise<boolean>((resolve) => {
      const done = (value: boolean) => {
        clearTimeout(timer);
        clipboardSet = null;
        resolve(value);
      };
      const timer = setTimeout(() => done(false), CLIPBOARD_SET_MS);
      clipboardSet = () => done(true);
      child.once("error", () => done(false));
    });
    if (!ok) {
      child.kill("SIGTERM");
      throw new Error("the sandbox's clipboard could not be set");
    }
  }

  function watchClipboard(current: Pipeline) {
    if (current.clipboard) return;
    const [program, ...args] = config.tools.clipboardWatch;
    current.clipboard = new Supervised(
      "clipboard",
      () => {
        const child = spawn(program, args, { env: { ...childEnv(current.output.display), CLIPBOARD_MAX: String(CLIPBOARD_MAX) }, stdio: ["ignore", "pipe", "pipe"] });
        // What was copied before the switch was on stays in the sandbox.
        let first = true;
        eachLine(child.stdout, CLIPBOARD_MAX * 2, (line) => {
          const [state, encoded = ""] = line.split(" ");
          // Password managers mark what they copy, but so do private browser windows, which every
          // Playwright page is: a marked text goes to the page only when its own input just copied it.
          const raw = state === "data" || Date.now() - pressedAt < OWN_COPY_MS ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
          const text = raw.toString("utf8");
          if (text && text === clipboardSeen) clipboardSet?.();
          if (first || !text || text === clipboardSeen) {
            first = false;
            return;
          }
          clipboardSeen = text;
          if (pipeline !== current || !current.clipboard) return;
          controller?.send(JSON.stringify(raw.length > CLIPBOARD_MAX ? { type: "clipboard/too-big" } : { type: "clipboard", text }));
        });
        prefixed(child.stderr, "clipboard");
        setImmediate(writeStatus);
        return child;
      },
      (message) => console.error(`[game-stream] ${message}`),
    );
    current.clipboard.start();
  }

  function endClipboard(current: Pipeline | null) {
    if (!current) return;
    // The page's text goes with it.
    for (const owner of current.clipboardOwners) owner.kill("SIGTERM");
    const watcher = current.clipboard;
    if (!watcher) return;
    current.clipboard = null;
    void watcher.stop(1000).then(writeStatus);
  }

  async function attachInput(req: http.IncomingMessage, socket: Duplex, head: Buffer, streamKey: string) {
    const previous = controller;
    let current: Pipeline | null = null;
    // The page's size and clipboard switch can come before the pipeline is up.
    let earlyMode: OutputMode | null = null;
    let clipboard = false;
    let settingClipboard = false;
    const incoming: string[] = [];

    const setMode = (mode: OutputMode) => {
      if (!current) {
        earlyMode = mode;
        return;
      }
      resize(current, mode)
        .then(async () => self!.send(JSON.stringify({ type: "resized", size: await platform.outputSize(current!.output.name) })))
        .catch((err: Error) => self!.send(JSON.stringify({ type: "error", value: `resize failed: ${err.message}` })));
    };
    const run = (text: string) => {
      // "T", a newline, then text for the clipboard. What follows, as the paste itself, waits until it is set.
      if (text.startsWith("T\n")) {
        const value = text.slice(2);
        if (!current || !clipboard || !value) return;
        settingClipboard = true;
        void setClipboard(current, value)
          .catch((err: Error) => self!.send(JSON.stringify({ type: "error", value: err.message })))
          .then(() => {
            settingClipboard = false;
            drain();
          });
        return;
      }
      for (const raw of text.split("\n").filter(Boolean).slice(0, MAX_LINES_PER_MESSAGE)) {
        const command = parseInputLine(raw);
        if (!command) continue;
        if (command.kind === "clipboard") {
          clipboard = command.on;
          if (current && clipboard) watchClipboard(current);
          else endClipboard(current);
        } else if (command.kind === "bridge") {
          if (!current) continue;
          if (command.seq) current.motion = command.seq;
          if (/^[kb] \d+ 1$/.test(command.line)) pressedAt = Date.now();
          toBridge(current, command.line);
        } else setMode(commandMode(command));
      }
    };
    const drain = () => {
      while (incoming.length && !settingClipboard && controller === self) run(incoming.shift()!);
    };
    const self = acceptTextSocket(
      req,
      socket,
      head,
      {
        onText(text) {
          if (controller !== self || incoming.length >= MAX_HELD_MESSAGES) return;
          incoming.push(text);
          drain();
        },
        onClose() {
          if (controller !== self) return;
          controller = null;
          toBridge(pipeline, "r");
          endClipboard(pipeline);
          status.inputConnected = false;
          writeStatus();
          touch();
        },
      },
      CLIPBOARD_MAX + 2,
    );
    if (!self || self.closed) return;
    // One controller at a time; the newest page takes over and the old one stops reconnecting.
    controller = self;
    if (previous && !previous.closed) {
      toBridge(pipeline, "r");
      endClipboard(pipeline);
      previous.close(4000, "replaced");
    }
    status.inputConnected = true;
    touch();
    writeStatus();
    try {
      current = await activate(streamKey);
    } catch (err) {
      self.send(JSON.stringify({ type: "error", value: (err as Error).message }));
      self.close(1011, "could not start");
      return;
    }
    if (self.closed) return;
    try {
      if (earlyMode) await resize(current, earlyMode).catch((err: Error) => self.send(JSON.stringify({ type: "error", value: `resize failed: ${err.message}` })));
      if (self.closed) return;
      if (clipboard) watchClipboard(current);
      self.send(
        JSON.stringify({
          type: "hello",
          output: current.output.name,
          resizable: current.output.compositor === "sway",
          modes: RESOLUTIONS,
          size: await platform.outputSize(current.output.name),
          motion: current.motion,
          clipboardMax: CLIPBOARD_MAX,
          files: { dir: files.dir, max: files.limits.file },
          ...(await pageState(current)),
        }),
      );
      sendCursorNow(current, self);
    } catch (err) {
      self.send(JSON.stringify({ type: "error", value: (err as Error).message }));
    }
  }

  // ---- Sharp patches: lossless pictures of what has held still, over the video ----

  function startStill(current: Pipeline) {
    if (current.still) {
      // Starts the picture over, for the page that has just come.
      current.still.child?.stdin?.write("f\n");
      return;
    }
    current.still = new Supervised(
      "still",
      () => {
        const child = spawn(config.tools.still, ["--output", current.output.name, ...(current.cursor ? [] : ["--cursors"])], {
          env: childEnv(current.output.display),
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdin?.on("error", () => {});
        prefixed(child.stderr, "still");
        const splitter = new StillSplitter((kind, record) => {
          for (const page of stills) {
            if (kind === "P" && (page.behind ||= page.socket.buffered > STILL_BACKLOG)) continue;
            page.socket.sendBinary(record);
          }
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          try {
            splitter.push(chunk);
          } catch (err) {
            console.error(`[still] ${(err as Error).message}`);
            child.kill("SIGTERM");
          }
        });
        setImmediate(writeStatus);
        return child;
      },
      // The video goes on without it.
      (message) => console.error(`[game-stream] ${message}`),
    );
    current.still.start();
  }

  async function attachStill(req: http.IncomingMessage, socket: Duplex, head: Buffer, streamKey: string) {
    if (stills.size >= MAX_VIEWERS) {
      reject(socket, 503);
      return;
    }
    const page: StillPage = { socket: null as unknown as TextSocket, behind: false };
    const catchUp = setInterval(() => {
      if (!page.behind || page.socket.buffered > 0) return;
      page.behind = false;
      pipeline?.still?.child?.stdin?.write("f\n");
    }, 250);
    const sock = acceptTextSocket(req, socket, head, {
      onText() {},
      onClose() {
        clearInterval(catchUp);
        stills.delete(page);
        const current = pipeline;
        if (stills.size || !current?.still) return;
        const helper = current.still;
        current.still = null;
        void helper.stop(1000).then(writeStatus);
      },
    });
    if (!sock || sock.closed) {
      clearInterval(catchUp);
      return;
    }
    page.socket = sock;
    const current = await activate(streamKey);
    await waitBridge(current);
    if (sock.closed || pipeline !== current) return;
    stills.add(page);
    startStill(current);
  }

  function closeViewer(v: Viewer, code: number, reason: string) {
    if (v.closed) return;
    v.closed = true;
    viewers.delete(v);
    v.socket.close(code, reason);
    void endViewerMedia(v).catch(() => {});
  }

  async function endViewerMedia(v: Viewer) {
    const sessions = [v.whep, v.whepAudio];
    v.whep = null;
    v.whepAudio = null;
    if (v.remux) await stopChild(v.remux, 1000);
    v.remux = null;
    const current = pipeline;
    if (current) await Promise.all(sessions.map((whep) => whep && endWhep(current, whep)));
  }

  const endWhep = (current: Pipeline, location: string) =>
    fetch(`http://127.0.0.1:${current.whepPort}${location}`, { method: "DELETE", headers: { authorization: basic(current) } }).catch(() => {});

  const basic = (current: Pipeline) => `Basic ${Buffer.from(`${current.user}:${current.pass}`).toString("base64")}`;

  async function whepAnswer(current: Pipeline, offer: string, path: string): Promise<{ sdp: string; location: string | null }> {
    const deadline = Date.now() + PUBLISH_TIMEOUT_MS;
    const counter: Published = path === AUDIO_STREAM ? "audioPublishing" : "publishing";
    for (;;) {
      const res = await fetch(`http://127.0.0.1:${current.whepPort}/${path}/whep`, {
        method: "POST",
        headers: { "content-type": "application/sdp", authorization: basic(current) },
        body: offer,
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.text();
      if (res.status === 201) return { sdp: body, location: res.headers.get("location") };
      // Between encoders the path has no publisher for a moment.
      if (res.status === 404 && Date.now() < deadline) {
        await waitPublishing(current, current[counter], Math.max(0, deadline - Date.now()), undefined, counter);
        continue;
      }
      throw new Error(`media server answered ${res.status}: ${body.slice(0, 200)}`);
    }
  }

  function startRemux(v: Viewer, current: Pipeline) {
    const url = `rtsp://${current.user}:${current.pass}@127.0.0.1:${current.rtspPort}/${STREAM}`;
    const child = spawn(config.tools.ffmpeg, remuxArgs(url, v.mseAudio), { stdio: ["ignore", "pipe", "pipe"] });
    v.remux = child;
    prefixed(child.stderr, "mse");
    child.stdout?.on("data", (chunk: Buffer) => v.socket.sendBinary(chunk));
    child.on("error", () => {});
    child.on("close", () => {
      if (v.remux === child && !v.closed) closeViewer(v, 1011, "remux ended");
    });
    writeStatus();
  }

  // Each frame goes out as one binary message: a flags byte (1 for a keyframe), then the frame as the
  // fragment carries it. A page that falls behind gets nothing more until the next keyframe.
  function startWebCodecs(v: Viewer, current: Pipeline, run: EncoderRun) {
    const url = `rtsp://${current.user}:${current.pass}@127.0.0.1:${current.rtspPort}/${STREAM}`;
    const codec = ENCODER_CODEC[run.encoder];
    const child = spawn(config.tools.ffmpeg, webcodecsArgs(url, codec), { stdio: ["ignore", "pipe", "pipe"] });
    v.remux = child;
    v.webcodecs = true;
    prefixed(child.stderr, "webcodecs");
    const gate = new KeyframeGate(WEBCODECS_BACKLOG);
    const onConfig = (c: VideoConfig) =>
      v.socket.send(JSON.stringify({ type: "webcodecs/config", codec: c.codec, width: c.width, height: c.height, description: c.description?.toString("base64") ?? null }));
    const onSample = (sample: VideoSample) => {
      if (!gate.pass(sample.key, v.socket.buffered)) return;
      v.socket.sendBinary(Buffer.concat([Buffer.from([sample.key ? 1 : 0]), sample.data]));
    };
    const splitter = codec === "av1" ? new IvfSplitter(AV1_CODEC, onConfig, onSample) : new FragmentSplitter(onConfig, onSample);
    child.stdout?.on("data", (chunk: Buffer) => {
      try {
        splitter.push(chunk);
      } catch (err) {
        console.error(`[webcodecs] ${(err as Error).message}`);
        child.kill("SIGTERM");
      }
    });
    child.on("error", () => {});
    child.on("close", () => {
      if (v.remux === child && !v.closed) closeViewer(v, 1011, "remux ended");
    });
    writeStatus();
  }

  async function onMediaMessage(v: Viewer, text: string) {
    let msg: { type?: unknown; codecs?: unknown; sdp?: unknown; track?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (v.closed) return;
    const current = await activate(v.streamKey);
    if (v.closed) return;
    if (msg.type === "hello") {
      const codecs = Array.isArray(msg.codecs) ? msg.codecs.filter((c): c is Codec => c === "av1" || c === "h264") : [];
      v.codecs = codecs.length ? codecs : ["h264"];
      await ensureEncoder(current);
      if (v.closed) return;
      if (!encoder) {
        v.socket.send(JSON.stringify({ type: "error", value: status.error ?? "no encoder is running" }));
        return;
      }
      // The audio publishes beside the video and may lag it by a moment; a remux reading a path with
      // no publisher ends at once, so MSE carries sound only while it's published.
      if (current.audio !== false && current.audioSessions.size === 0) {
        await waitPublishing(current, current.audioPublishing, AUDIO_PUBLISH_WAIT_MS, undefined, "audioPublishing");
        if (v.closed || !encoder) return;
      }
      v.mseAudio = current.audio !== false && current.audioSessions.size > 0;
      v.socket.send(
        JSON.stringify({
          type: "stream",
          encoder: encoder.encoder,
          codec: ENCODER_CODEC[encoder.encoder],
          note: status.encoderNote,
          mime: mseMime(encoder.encoder, v.mseAudio),
          audio: current.audio !== false,
          localCursor: current.cursor === true,
          ...(await pageState(current)),
        }),
      );
      sendCursorNow(current, v.socket);
    } else if (msg.type === "webrtc/offer" && typeof msg.sdp === "string" && (!v.remux || (v.webcodecs && msg.track === "audio"))) {
      const audio = msg.track === "audio";
      if (audio ? v.whepAudio || current.audio === false : v.whep) return;
      const path = audio ? AUDIO_STREAM : STREAM;
      try {
        const { sdp, location } = await whepAnswer(current, msg.sdp, path);
        const session = location && location.startsWith(`/${path}/whep/`) ? location : null;
        if (v.closed) {
          if (session) await endWhep(current, session);
          return;
        }
        if (audio) v.whepAudio = session;
        else v.whep = session;
        v.socket.send(JSON.stringify({ type: "webrtc/answer", track: audio ? "audio" : "video", sdp }));
      } catch (err) {
        // A page plays the video without sound rather than lose it over the audio path.
        v.socket.send(JSON.stringify(audio ? { type: "audio-error", value: (err as Error).message } : { type: "error", value: (err as Error).message }));
      }
    } else if (msg.type === "mse" && !v.whep && !v.whepAudio && !v.remux) {
      startRemux(v, current);
    } else if (msg.type === "webcodecs" && !v.whep && !v.remux) {
      if (encoder) startWebCodecs(v, current, encoder);
      else v.socket.send(JSON.stringify({ type: "error", value: status.error ?? "no encoder is running" }));
    }
  }

  async function attachMedia(req: http.IncomingMessage, socket: Duplex, head: Buffer, streamKey: string) {
    if (viewers.size >= MAX_VIEWERS) {
      reject(socket, 503);
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !WS_KEY.test(key) || req.headers["sec-websocket-version"] !== "13") {
      reject(socket, 400);
      return;
    }
    const v: Viewer = { socket: null as unknown as TextSocket, codecs: null, whep: null, whepAudio: null, remux: null, mseAudio: false, webcodecs: false, closed: false, streamKey };
    const sock = acceptTextSocket(
      req,
      socket,
      head,
      {
        onText(text) {
          void onMediaMessage(v, text).catch((err: Error) => {
            v.socket.send(JSON.stringify({ type: "error", value: err.message }));
          });
        },
        onClose() {
          if (v.closed) return;
          v.closed = true;
          viewers.delete(v);
          void endViewerMedia(v)
            .catch(() => {})
            .then(() => {
              writeStatus();
              touch();
            });
        },
      },
      MAX_SIGNAL_MESSAGE,
    );
    if (!sock || sock.closed) return;
    v.socket = sock;
    viewers.add(v);
    touch();
    writeStatus();
  }

  function reject(socket: Duplex, code: number) {
    if (socket.destroyed || !socket.writable) return;
    socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    setTimeout(() => socket.destroy(), 500).unref();
  }

  async function serveFiles(req: http.IncomingMessage, res: http.ServerResponse, path: string) {
    const reply = (code: number, body: object) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...(code >= 400 ? { connection: "close" } : {}) });
      res.end(JSON.stringify(body) + "\n");
    };
    try {
      if (req.method === "GET" && path.startsWith("/download/")) {
        await files.send(res, path.slice("/download/".length));
        return;
      }
      const given = req.headers[KEY_HEADER];
      const origin = req.headers.origin;
      if (!tokenMatches(token, typeof given === "string" ? given : null) || (origin !== undefined && !originAllowed(origin, req.headers.host))) throw new FileError(403, "forbidden");
      if (req.method === "GET" && path === "/files") {
        reply(200, { dir: files.dir, max: files.limits.file, files: await files.list() });
        return;
      }
      if (!path.startsWith("/files/")) throw new FileError(404, "not found");
      let name: string;
      try {
        name = decodeURIComponent(path.slice("/files/".length));
      } catch {
        throw new FileError(400, "that file name can't be used here");
      }
      if (req.method === "PUT") {
        const saved = await files.receive(req, name);
        console.error(`[files] received ${saved.size} bytes`);
        reply(201, saved);
      } else if (req.method === "POST") reply(200, { path: `/download/${await files.ticket(name)}` });
      else throw new FileError(405, "method not allowed");
    } catch (err) {
      // A browser reads the answer only once its upload has been taken.
      if (err instanceof FileError && err.status !== 403 && Number(req.headers["content-length"] ?? 0) <= files.limits.file) req.resume();
      if (err instanceof FileError) reply(err.status, { error: err.message });
      else {
        // The code alone: system messages name the file.
        console.error(`[files] ${req.method} failed: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
        reply(500, { error: "the transfer failed" });
      }
    }
  }

  const server = http.createServer({ requestTimeout: 60 * 60_000 }, (req, res) => {
    const url = parseTarget(req.url);
    if (!url) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Bad Request\n");
      return;
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(player);
      return;
    }
    if (req.method === "GET" && url.pathname === STREAM_ID_PATH) {
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(status.streamId);
      return;
    }
    if (url.pathname === "/files" || url.pathname.startsWith("/files/") || url.pathname.startsWith("/download/")) {
      void serveFiles(req, res, url.pathname);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found\n");
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const url = parseTarget(req.url);
    if (!url) {
      reject(socket, 400);
      return;
    }
    // Nothing but the static page and its id is served before this check passes.
    if (!originAllowed(req.headers.origin, req.headers.host) || !tokenMatches(token, url.searchParams.get("token"))) {
      reject(socket, 403);
      return;
    }
    // A page that fails here loses its socket, never the listener.
    const attach = { "/input": attachInput, "/media": attachMedia, "/still": attachStill }[url.pathname];
    if (!attach) {
      reject(socket, 404);
      return;
    }
    attach(req, socket, head, token).catch((err: Error) => {
      console.error(`[game-stream] ${url.pathname}: ${err.message}`);
      socket.destroy();
    });
  });

  // `game-stream start` and `stop` talk to the listener here; the directory is private.
  const control = http.createServer((req, res) => {
    const reply = (code: number, body: object) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body) + "\n");
    };
    if (req.method === "GET" && req.url === "/status") {
      reply(200, { ...status, token });
      return;
    }
    if (req.method === "POST" && req.url === "/announce") {
      status.announced = true;
      writeStatus();
      broadcast({ type: "state", announced: true });
      reply(200, { ok: true, token });
      return;
    }
    if (req.method === "POST" && req.url === "/stop") {
      void (async () => {
        status.announced = false;
        rmSync(p.prefs, { force: true });
        // Old URLs stop working once their game ends; Orca's menu reads the new key. The key turns
        // first, so a page retrying with the old one during teardown can't start the pipeline again.
        token = newKey();
        writeFileSync(p.key, token + "\n", { mode: 0o600 });
        status.streamId = streamId(token);
        publishStream(config.displayDir, config.port, token);
        files.revoke();
        for (const v of viewers) closeViewer(v, 4001, "stopped");
        for (const page of stills) page.socket.close(4001, "stopped");
        if (controller && !controller.closed) {
          toBridge(pipeline, "r");
          controller.close(4001, "stopped");
        }
        await deactivate("stopped");
        writeStatus();
        reply(200, { ok: true });
      })().catch((err: Error) => reply(500, { error: err.message }));
      return;
    }
    reply(404, { error: "not found" });
  });

  let shuttingDown = false;
  return new Promise((resolve, reject_) => {
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      server.close();
      control.close();
      try {
        await deactivate("listener stopping");
      } catch (err) {
        console.error(`[game-stream] ${(err as Error).message}`);
      }
      rmSync(p.control, { force: true });
      resolve();
    };
    const crash = (err: unknown) => {
      console.error(`[game-stream] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exitCode = 1;
      if (shuttingDown) {
        for (const child of [pipeline?.bridge.child, pipeline?.mediaServer.child, encoder?.child]) child?.kill("SIGKILL");
        process.exit(1);
      }
      try {
        fail("the stream server crashed; see the log");
      } catch {
        // The status file is best effort here.
      }
      void shutdown();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGHUP", shutdown);
    process.on("uncaughtException", crash);
    process.on("unhandledRejection", crash);
    server.on("error", (err) => {
      fail(`listen failed: ${err.message}`);
      control.close();
      reject_(err);
    });
    rmSync(p.control, { force: true });
    control.listen(p.control);
    server.once("listening", () => {
      status.listening = true;
      status.port = config.port;
      writeStatus();
      console.error(`[game-stream] listening on 0.0.0.0:${config.port}`);
    });
    writeStatus();
    server.listen(config.port, "0.0.0.0");
  });
}

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
