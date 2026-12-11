import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  go2rtcConfig,
  isPrivateIpv4,
  NAME,
  parseStartArgs,
  pickOutput,
  previewPorts,
  STREAM,
  UsageError,
  type DisplayOutput,
  type StartOptions,
} from "./config.ts";
import { acquireLock, LockHeld } from "./lock.ts";
import { displayDir, publishStream, unpublishStream } from "./orca.ts";
import { alive, descendants, processRef, signal, waitGone, type ProcessRef } from "./processes.ts";
import { serve, type ServeConfig, type ServeStatus } from "./server.ts";

const run = promisify(execFile);

const USAGE = `Usage:
  game-stream start [--output NAME] [--display NAME] [--port 8080-8084] [--audio SOURCE | --no-audio]
                    [--fps N] [--webrtc-port N] [--candidate-ip IP]
  game-stream status [--json]
  game-stream stop

Streams a Wayland output with its audio to a page on a preview port, over WebRTC with a
WebSocket fallback, and lets whoever opens the printed URL play with mouse and keyboard
while the page holds pointer lock.`;

const tools = {
  go2rtc: process.env.GAME_STREAM_GO2RTC ?? "go2rtc",
  wfRecorder: process.env.GAME_STREAM_WF_RECORDER ?? "wf-recorder",
  ffmpeg: process.env.GAME_STREAM_FFMPEG ?? "ffmpeg",
  bridge: process.env.GAME_STREAM_BRIDGE ?? "wl-input-bridge",
  player: process.env.GAME_STREAM_PLAYER ?? new URL("./player.html", import.meta.url).pathname,
};

function stateDir(): string {
  const base = process.env.XDG_RUNTIME_DIR || `/tmp/game-stream-${process.getuid?.() ?? 0}`;
  return join(base, "game-stream");
}

interface State {
  server: ProcessRef;
  port: number;
  token: string;
  url: string | null;
  localUrl: string;
  display: string;
  output: string;
  compositor: "sway" | "hyprland";
  mode: { width: number; height: number; refresh?: number };
  audio: string | false;
  candidate: string;
  startedAt: string;
}

const paths = (dir: string) => ({
  state: join(dir, "state.json"),
  serve: join(dir, "serve.json"),
  status: join(dir, "status.json"),
  go2rtcConfig: join(dir, "go2rtc.yaml"),
  go2rtcSocket: join(dir, "go2rtc.sock"),
  log: join(dir, "game-stream.log"),
  lock: join(dir, "start.lock"),
});

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function swayOutputs(): Promise<DisplayOutput[]> {
  const display = process.env.WAYLAND_DISPLAY || "wayland-1";
  try {
    const { stdout } = await run("swaymsg", ["-r", "-t", "get_outputs"], { timeout: 5000 });
    type Out = { name: string; active: boolean; focused: boolean; current_mode?: { width: number; height: number; refresh: number } };
    return (JSON.parse(stdout) as Out[])
      .filter((o) => o.active && o.current_mode)
      .map((o) => ({
        compositor: "sway" as const,
        display,
        name: o.name,
        width: o.current_mode!.width,
        height: o.current_mode!.height,
        refresh: o.current_mode!.refresh,
        focused: o.focused,
      }));
  } catch {
    return [];
  }
}

async function hyprlandOutputs(): Promise<DisplayOutput[]> {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime || !existsSync(join(runtime, "hyprland-1"))) return [];
  try {
    const { stdout } = await run("hyprctl", ["monitors", "-j"], { timeout: 5000 });
    type Mon = { name: string; width: number; height: number; focused: boolean; disabled?: boolean };
    return (JSON.parse(stdout) as Mon[])
      .filter((m) => !m.disabled)
      .map((m) => ({
        compositor: "hyprland" as const,
        display: "hyprland-1",
        name: m.name,
        width: m.width,
        height: m.height,
        focused: m.focused,
      }));
  } catch {
    return [];
  }
}

async function defaultAudioSource(): Promise<string | false> {
  try {
    const sink = (await run("pactl", ["get-default-sink"], { timeout: 5000 })).stdout.trim();
    const sources = (await run("pactl", ["list", "short", "sources"], { timeout: 5000 })).stdout;
    const monitor = `${sink}.monitor`;
    if (!NAME.test(monitor)) return false;
    return sink && sources.split("\n").some((l) => l.split("\t")[1] === monitor) ? monitor : false;
  } catch {
    return false;
  }
}

function containerIp(): string | null {
  const interfaces = networkInterfaces();
  const ordered = Object.keys(interfaces).sort((a, b) => Number(b === "eth0") - Number(a === "eth0"));
  for (const name of ordered) {
    for (const addr of interfaces[name] ?? []) {
      if (addr.family === "IPv4" && !addr.internal && isPrivateIpv4(addr.address)) return addr.address;
    }
  }
  return null;
}

function tcpFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

function udpFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.once("error", () => resolve(false));
    socket.bind(port, host, () => socket.close(() => resolve(true)));
  });
}

function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function running(dir: string): State | null {
  const state = readJson<State>(paths(dir).state);
  return state && alive(state.server) ? state : null;
}

async function start(argv: string[]) {
  const options = parseStartArgs(argv);
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const release = acquireLock(paths(dir).lock);
  try {
    await startLocked(options, argv, dir);
  } finally {
    release();
  }
}

function urls(port: number, token: string) {
  const preview = process.env[`AGENT_PREVIEW_URL_${port}`];
  return { url: preview ? `${preview}/#${token}` : null, localUrl: `http://127.0.0.1:${port}/#${token}` };
}

async function startLocked(options: StartOptions, argv: string[], dir: string) {
  const existing = running(dir);
  if (existing) {
    console.log(`game-stream: already running on port ${existing.port}`);
    await status([]);
    return;
  }
  await cleanup(dir, true);

  const outputs = [...(await swayOutputs()), ...(await hyprlandOutputs())];
  const output = pickOutput(outputs, options);
  if (!NAME.test(output.name) || !NAME.test(output.display)) {
    throw new UsageError(`output ${JSON.stringify(output.name)} on ${JSON.stringify(output.display)} has an unusable name; pass --output`);
  }

  const published = previewPorts(process.env.AGENT_PREVIEW_PORTS);
  let ports: number[];
  if (options.port !== undefined) {
    if (!published.includes(options.port)) throw new UsageError(`port ${options.port} is not one of this sandbox's preview ports (${published.join(", ")})`);
    if (!(await tcpFree(options.port, "0.0.0.0"))) throw new UsageError(`port ${options.port} is in use`);
    ports = [options.port];
  } else {
    ports = [];
    for (const candidate of published) if (await tcpFree(candidate, "0.0.0.0")) ports.push(candidate);
    if (!ports.length) throw new UsageError(`every preview port (${published.join(", ") || "none published"}) is in use`);
  }

  const candidate = options.candidateIp ?? containerIp();
  if (!candidate) throw new UsageError("no private IPv4 address for WebRTC; pass --candidate-ip");
  let webrtcPort = options.webrtcPort;
  const webrtcFree = async (p: number) => (await tcpFree(p, candidate)) && (await udpFree(p, candidate));
  if (!(await webrtcFree(webrtcPort))) {
    if (argv.includes("--webrtc-port")) throw new UsageError(`WebRTC port ${webrtcPort} is in use`);
    let found = false;
    for (let p = webrtcPort + 1; p < webrtcPort + 20; p++) {
      if (await webrtcFree(p)) {
        webrtcPort = p;
        found = true;
        break;
      }
    }
    if (!found) throw new UsageError(`no free WebRTC port near ${options.webrtcPort}`);
  }

  const audio = options.audio ?? (await defaultAudioSource());
  if (options.audio === undefined && audio === false) console.error("game-stream: no default audio sink monitor found; streaming video only");

  const p = paths(dir);
  const token = randomBytes(24).toString("base64url");
  writeFileSync(
    p.go2rtcConfig,
    go2rtcConfig({
      socket: p.go2rtcSocket,
      rtspPort: await loopbackPort(),
      candidateIp: candidate,
      webrtcPort,
      output: output.name,
      fps: options.fps,
      audio,
      wfRecorder: tools.wfRecorder,
      ffmpeg: tools.ffmpeg,
    }),
    { mode: 0o600 },
  );
  const serveConfig: ServeConfig = {
    ports,
    token,
    display: output.display,
    output: output.name,
    compositor: output.compositor,
    go2rtc: tools.go2rtc,
    go2rtcConfig: p.go2rtcConfig,
    go2rtcSocket: p.go2rtcSocket,
    bridge: tools.bridge,
    player: tools.player,
    statusFile: p.status,
  };
  writeFileSync(p.serve, JSON.stringify(serveConfig), { mode: 0o600 });

  const log = openSync(p.log, "w", 0o600);
  const child = spawn(process.execPath, [process.argv[1], "serve", dir], {
    detached: true,
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  child.unref();
  const server = child.pid !== undefined ? processRef(child.pid) : null;
  if (!server) throw new Error(`the stream server did not start; see ${p.log}`);

  const state: State = {
    server,
    port: ports[0],
    token,
    ...urls(ports[0], token),
    display: output.display,
    output: output.name,
    compositor: output.compositor,
    mode: { width: output.width, height: output.height, refresh: output.refresh },
    audio,
    candidate: `${candidate}:${webrtcPort}`,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(p.state, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });

  const deadline = Date.now() + 10_000;
  let current: ServeStatus | null = null;
  while (Date.now() < deadline) {
    current = readJson<ServeStatus>(p.status);
    if (!alive(server) || current?.error || (current?.listening && current.bridgeReady)) break;
    await sleep(100);
  }
  // The URL is only worth printing once go2rtc can hand out the stream.
  let go2rtcReady = false;
  const readyBy = Date.now() + 10_000;
  while (alive(server) && !current?.error && Date.now() < readyBy) {
    if ((await go2rtcStreams(p.go2rtcSocket)) !== null) {
      go2rtcReady = true;
      break;
    }
    await sleep(200);
    current = readJson<ServeStatus>(p.status);
  }
  if (!alive(server) || !current?.listening || current.error || !go2rtcReady) {
    await stop([]);
    const reason = current?.error ?? (go2rtcReady ? null : "go2rtc did not answer on its socket");
    throw new Error(`game-stream failed to start${reason ? `: ${reason}` : ""}; see ${p.log}`);
  }
  const port = current.port ?? ports[0];
  if (port !== state.port) {
    Object.assign(state, { port }, urls(port, token));
    writeFileSync(p.state, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    console.log(`game-stream: port ${ports[0]} was taken when the server started; using ${port}`);
  }

  publishStream(displayDir(), port, token);

  console.log(`game-stream: streaming ${output.name} on ${output.display} (${output.width}x${output.height}), audio ${audio || "off"}`);
  if (!current.bridgeReady) console.log("game-stream: input bridge is not ready yet; the stream plays, input may not");
  console.log(`Owner URL:  ${state.url ?? `(no AGENT_PREVIEW_URL_${port}; this sandbox has no preview port mapping)`}`);
  console.log(`Local URL:  ${state.localUrl}`);
  console.log("Open the owner URL in an Orca tab; click the video (or F8) to play, Esc or F8 to release.");
}

function go2rtcStreams(socket: string): Promise<unknown> {
  return new Promise((resolve) => {
    const req = http.get({ socketPath: socket, path: `/api/streams?src=${STREAM}`, timeout: 2000 }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => req.destroy());
  });
}

async function status(argv: string[]) {
  const dir = stateDir();
  const state = running(dir);
  const p = paths(dir);
  if (!state) {
    if (argv.includes("--json")) console.log(JSON.stringify({ running: false }));
    else console.log("game-stream: not running");
    process.exitCode = 3;
    return;
  }
  const serveStatus = readJson<ServeStatus>(p.status);
  const streams = (await go2rtcStreams(p.go2rtcSocket)) as {
    producers?: Array<{ url?: string; medias?: unknown[]; receivers?: unknown[] }>;
    consumers?: unknown[];
  } | null;
  const producers = streams?.producers ?? [];
  const activeProducers = producers.filter((pr) => (pr.receivers?.length ?? 0) > 0 || (pr.medias?.length ?? 0) > 0).length;
  const consumers = streams?.consumers?.length ?? 0;
  const report = {
    running: true,
    streaming: activeProducers > 0 && consumers > 0,
    url: state.url,
    localUrl: state.localUrl,
    output: state.output,
    display: state.display,
    audio: state.audio,
    webrtc: state.candidate,
    viewers: serveStatus?.viewers ?? 0,
    webrtcConsumers: consumers,
    activeSources: activeProducers,
    inputConnected: serveStatus?.inputConnected ?? false,
    inputBridgeReady: serveStatus?.bridgeReady ?? false,
    error: serveStatus?.error ?? null,
    log: p.log,
    pid: state.server.pid,
  };
  if (argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`game-stream: running (pid ${report.pid}), ${report.streaming ? "streaming" : "idle, nobody watching"}`);
  console.log(`  Owner URL:  ${report.url ?? "(no preview URL)"}`);
  console.log(`  Local URL:  ${report.localUrl}`);
  console.log(`  Output:     ${report.output} on ${report.display}; audio ${report.audio || "off"}`);
  console.log(`  Viewers:    ${report.viewers} page connection(s), ${consumers} media consumer(s), ${activeProducers}/${producers.length} source(s) active`);
  console.log(`  Input:      ${report.inputConnected ? "a page is connected" : "no page connected"}; bridge ${report.inputBridgeReady ? "ready" : "not ready"}`);
  if (report.error) console.log(`  Error:      ${report.error}`);
  console.log(`  Log:        ${report.log}`);
}

async function cleanup(dir: string, quiet: boolean) {
  const p = paths(dir);
  const state = readJson<State>(p.state);
  const serveStatus = readJson<ServeStatus>(p.status);
  const targets: ProcessRef[] = [];
  if (state && alive(state.server)) targets.push(state.server, ...descendants(state.server.pid));
  for (const child of serveStatus?.children ?? []) {
    if (alive(child) && !targets.some((t) => t.pid === child.pid)) targets.push(child, ...descendants(child.pid));
  }
  if (targets.length) {
    if (state && alive(state.server)) signal(state.server, "SIGTERM");
    else for (const t of targets) signal(t, "SIGTERM");
    let left = await waitGone(targets, 5000);
    for (const t of left) signal(t, "SIGTERM");
    left = await waitGone(left, 1000);
    for (const t of left) signal(t, "SIGKILL");
    left = await waitGone(left, 2000);
    if (left.length) throw new Error(`could not stop pids ${left.map((t) => t.pid).join(", ")}`);
    if (!quiet) console.log(`game-stream: stopped ${targets.length} process(es)`);
  } else if (!quiet) {
    console.log("game-stream: not running");
  }
  unpublishStream(displayDir());
  if (state?.compositor === "sway" && state.mode) await restoreMode(state);
  for (const file of [p.state, p.serve, p.status, p.go2rtcConfig, p.go2rtcSocket]) rmSync(file, { force: true });
}

// The page may have resized sway's output; leave it as start found it.
async function restoreMode(state: State) {
  const { width, height, refresh } = state.mode;
  const mode = refresh ? `${width}x${height}@${(refresh / 1000).toFixed(3)}Hz` : `${width}x${height}`;
  try {
    await run("swaymsg", ["output", state.output, "mode", mode], { timeout: 5000 });
  } catch (err) {
    console.error(`game-stream: could not restore ${state.output} to ${mode}: ${(err as Error).message}`);
  }
}

async function stop(_argv: string[]) {
  await cleanup(stateDir(), false);
}

async function serveCommand(argv: string[]) {
  const dir = argv[0];
  if (!dir) throw new UsageError("serve needs the state directory");
  const config = readJson<ServeConfig>(paths(dir).serve);
  if (!config) throw new Error("missing serve.json");
  await serve(config);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "start":
      return start(rest);
    case "status":
      return status(rest);
    case "stop":
      return stop(rest);
    case "serve":
      return serveCommand(rest);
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
    if (process.argv[2] === "serve") process.exit();
  },
  (err) => {
    console.error(`game-stream: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof UsageError) console.error("Run `game-stream --help` for usage.");
    process.exit(err instanceof UsageError ? 2 : err instanceof LockHeld ? 75 : 1);
  },
);
