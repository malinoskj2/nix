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
  type Preferences,
} from "./config.ts";
import { FragmentSplitter, IvfSplitter, KeyframeGate, type VideoConfig, type VideoSample } from "./webcodecs.ts";
import { parseInputLine, RESOLUTIONS } from "./input.ts";
import { publishStream } from "./orca.ts";
import { processRef, type ProcessRef } from "./processes.ts";
import { acceptTextSocket, type TextSocket } from "./websocket.ts";

const MAX_VIEWERS = 4;
const MAX_LINES_PER_MESSAGE = 64;
const MAX_SIGNAL_MESSAGE = 64 * 1024;
const ENCODER_LINGER_MS = 3000;
const PUBLISH_TIMEOUT_MS = 12_000;
const NVENC_RETRY_MS = 5 * 60_000;
const ENCODER_HEALTHY_MS = 10_000;
const MEDIA_SERVER_START_MS = 10_000;
const AUDIO_PUBLISH_WAIT_MS = 2000;
// About half a second of frames at the stream's bitrate; past it a WebCodecs page skips to the next keyframe.
const WEBCODECS_BACKLOG = 1024 * 1024;
// Main profile, level 5.1, 8-bit: what NVENC sends up to 4K at 60, and what the page checks it decodes.
const AV1_CODEC = "av01.0.13M.08";
const REFUSAL = /^GPU lease refused|gpu-encode: (?:stopped|GPU unavailable)/;

export interface Platform {
  outputs(): Promise<DisplayOutput[]>;
  displayUp(): Promise<void>;
  audioSource(): Promise<string | false>;
  windows(output: string): Promise<number>;
  setMode(output: string, mode: string): Promise<void>;
  outputSize(output: string): Promise<{ width: number; height: number } | null>;
  freePort(): Promise<number>;
}

export interface ServeConfig {
  port: number;
  stateDir: string;
  displayDir: string;
  player: string;
  candidateIp: string | null;
  webrtcPort: number;
  // Everything a viewer started stops this long after the last page leaves.
  idleMs: number;
  // The next encoder to start asks for NVENC again this long after the scheduler refused it.
  nvencRetryMs?: number;
  encoderHealthyMs?: number;
  nvenc: boolean;
  tools: {
    mediamtx: string;
    ffmpeg: string;
    bridge: string;
    gpuEncode: string | null;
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
    children: [],
  };

  let pipeline: Pipeline | null = null;
  let activating: Promise<Pipeline> | null = null;
  let activatingKey: string | null = null;
  let deactivating: Promise<void> | null = null;
  let encoder: EncoderRun | null = null;
  let encoderChange: Promise<void> = Promise.resolve();
  let nvencRefused: string | null = null;
  let nvencRefusedAt = 0;
  const failedEncoders = new Map<Encoder, string>();
  let retryEncoder: Encoder | null = null;
  const viewers = new Set<Viewer>();
  let controller: TextSocket | null = null;
  let resizing = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let lingerTimer: NodeJS.Timeout | null = null;

  const writeStatus = () => {
    status.children = [pipeline?.mediaServer.child?.pid, pipeline?.bridge.child?.pid, encoder?.child.pid, ...[...viewers].map((v) => v.remux?.pid)]
      .map((pid) => (pid === undefined ? null : processRef(pid)))
      .filter((ref): ref is ProcessRef => ref !== null);
    status.viewers = [...viewers].filter((v) => !v.closed).length;
    status.active = pipeline !== null;
    status.encoder = encoder?.encoder ?? null;
    if (!encoder) status.fps = null;
    const tmp = `${p.status}.tmp`;
    writeFileSync(tmp, JSON.stringify(status) + "\n", { mode: 0o600 });
    renameSync(tmp, p.status);
  };

  const childEnv = (display: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, WAYLAND_DISPLAY: display };
    delete env.GPU_LEASE_ID;
    return env;
  };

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
        await platform.setMode(output.name, mode).catch((err: Error) => console.error(`[game-stream] could not set ${output.name} to ${mode}: ${err.message}`));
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
          const child = spawn(config.tools.bridge, ["--output", output.name], { env, stdio: ["pipe", "ignore", "pipe"] });
          child.stdin?.on("error", () => {});
          prefixed(child.stderr, "input", (line) => {
            if (line.includes("wl-input-bridge: ready")) {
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
    if (controller && !controller.closed) {
      toBridge(current, "r");
      controller.close(1001, reason);
    }
    controller = null;
    status.inputConnected = false;
    await (encoderChange = encoderChange.then(stopEncoder));
    await Promise.all([current.bridge.stop(2000), current.mediaServer.stop(3000)]);
    // The page may have resized sway's output, and the stream raised its refresh.
    await restoreOutput(current.output);
    rmSync(p.mediaConfig, { force: true });
    failedEncoders.clear();
    retryEncoder = null;
    nvencRefused = null;
    Object.assign(status, { output: null, display: null, audio: null, fps: null, encoderNote: null, bridgeReady: false });
    writeStatus();
  }

  // Leaves a sway output as the first viewer found it.
  async function restoreOutput(output: DisplayOutput) {
    if (output.compositor !== "sway") return;
    const mode = `${output.width}x${output.height}${output.refresh ? `@${(output.refresh / 1000).toFixed(3)}Hz` : ""}`;
    const now = (await platform.outputs().catch(() => [])).find((o) => o.name === output.name && o.display === output.display);
    if (now && (now.width !== output.width || now.height !== output.height || outputHz(now) !== outputHz(output))) {
      await platform.setMode(output.name, mode).catch((err: Error) => console.error(`[game-stream] could not restore ${output.name} to ${mode}: ${err.message}`));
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
      rtspUrl: `rtsp://${current.user}:${current.pass}@127.0.0.1:${current.rtspPort}/${STREAM}`,
    };
    const settings = JSON.stringify(inputs);
    const [program, ...args] = config.tools.encode;
    // NVENC runs this package's encoder under the scheduler's encode lease, which a game's lease admits; x264 needs none.
    const child =
      choice !== "libx264" && config.tools.gpuEncode
        ? spawn(config.tools.gpuEncode, ["--timeout", "5", "--name", choice, "--", settings], {
            env: childEnv(current.output.display),
            stdio: ["ignore", "ignore", "pipe"],
          })
        : spawn(program, [...args, settings], { env: childEnv(current.output.display), stdio: ["ignore", "ignore", "pipe"] });
    const run: EncoderRun = { encoder: choice, child, stopping: false, retry: retryEncoder === choice, publishedAt: null };
    retryEncoder = null;
    const tail: string[] = [];
    let waiting: string | null = null;
    let refusedHere = false;
    prefixed(child.stderr, choice, (line) => {
      tail.push(line);
      if (tail.length > 8) tail.shift();
      const wait = /gpu-encode: waiting: (.*)$/.exec(line);
      if (wait) waiting = wait[1];
      const refused = /gpu-encode: (?:GPU unavailable for encoding \((.*)\)|stopped: (.*?);)/.exec(line);
      if (refused) {
        nvencRefused = waiting ?? refused[1] ?? refused[2];
        nvencRefusedAt = Date.now();
        refusedHere = true;
      }
    });
    child.on("error", (err) => tail.push(err.message));
    child.on("close", (code) => {
      if (encoder !== run || run.stopping) return;
      encoder = null;
      writeStatus();
      // wf-recorder ends cleanly when its output changes size, so a clean exit or a long healthy run gets
      // one restart of the same encoder; a restart that dies before it settles goes down the ladder.
      const healthy = run.publishedAt !== null && Date.now() - run.publishedAt >= (config.encoderHealthyMs ?? ENCODER_HEALTHY_MS);
      if (!refusedHere && (healthy || (code === 0 && run.publishedAt !== null && !run.retry))) {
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
    // A retry never jumps the queue: the scheduler still refuses while a request it let through waits or runs.
    if (nvencRefused && Date.now() - nvencRefusedAt >= (config.nvencRetryMs ?? NVENC_RETRY_MS)) {
      nvencRefused = null;
      for (const [choice, why] of failedEncoders) if (REFUSAL.test(why)) failedEncoders.delete(choice);
    }
    const ladder = encoderLadder(codecs, config.nvenc && nvencRefused === null);
    const notes: string[] = [];
    for (const choice of ladder) {
      if (pipeline !== current) return;
      if (choice !== "libx264" && nvencRefused) continue;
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
        status.encoderNote = notes.length ? notes.join("; ") : nvencRefused && choice === "libx264" ? `NVENC: ${nvencRefused}` : null;
        if (!config.nvenc && choice === "libx264") status.encoderNote = "no NVENC in this sandbox";
        writeStatus();
        console.error(`[game-stream] encoding with ${choice}`);
        return;
      }
      run.stopping = true;
      await stopChild(run.child, 3000);
      if (encoder === run) encoder = null;
      const why = nvencRefused && choice !== "libx264" ? `GPU lease refused (${nvencRefused})` : "did not start";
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

  async function resize(socket: TextSocket, mode: string) {
    const current = pipeline;
    if (!current || current.output.compositor !== "sway" || resizing) return;
    resizing = true;
    try {
      await restartEncoder(current, () => platform.setMode(current.output.name, `${mode}@${current.hz}Hz`));
      socket.send(JSON.stringify({ type: "resized", size: await platform.outputSize(current.output.name) }));
      broadcast({ type: "reconnect", reason: "resized" });
    } catch (err) {
      socket.send(JSON.stringify({ type: "error", value: `resize failed: ${(err as Error).message}` }));
    } finally {
      resizing = false;
    }
  }

  async function attachInput(req: http.IncomingMessage, socket: Duplex, head: Buffer, streamKey: string) {
    const previous = controller;
    let current: Pipeline | null = null;
    const self = acceptTextSocket(req, socket, head, {
      onText(text) {
        if (controller !== self || !current) return;
        const lines = text.split("\n").filter(Boolean);
        for (const raw of lines.slice(0, MAX_LINES_PER_MESSAGE)) {
          const command = parseInputLine(raw);
          if (!command) continue;
          if (command.kind === "bridge") toBridge(current, command.line);
          else void resize(self!, command.mode);
        }
      },
      onClose() {
        if (controller !== self) return;
        controller = null;
        toBridge(pipeline, "r");
        status.inputConnected = false;
        writeStatus();
        touch();
      },
    });
    if (!self || self.closed) return;
    // One controller at a time; the newest page takes over and the old one stops reconnecting.
    controller = self;
    if (previous && !previous.closed) {
      toBridge(pipeline, "r");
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
      self.send(
        JSON.stringify({
          type: "hello",
          output: current.output.name,
          resizable: current.output.compositor === "sway",
          modes: RESOLUTIONS,
          size: await platform.outputSize(current.output.name),
          ...(await pageState(current)),
        }),
      );
    } catch (err) {
      self.send(JSON.stringify({ type: "error", value: (err as Error).message }));
    }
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
          ...(await pageState(current)),
        }),
      );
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

  const server = http.createServer((req, res) => {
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
    const attach = url.pathname === "/input" ? attachInput : url.pathname === "/media" ? attachMedia : null;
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
        for (const v of viewers) closeViewer(v, 4001, "stopped");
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
