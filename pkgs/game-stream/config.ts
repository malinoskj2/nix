import { createHash, timingSafeEqual } from "node:crypto";

export const PREVIEW_PORTS = [8080, 8081, 8082, 8083, 8084] as const;
export const STREAM = "game";
export const NAME = /^[A-Za-z0-9._:@-]{1,128}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

// The sandbox lists the ports it publishes; only those of the fixed preview range are ever used.
export function previewPorts(listed: string | undefined): number[] {
  if (listed === undefined || !listed.trim()) return [...PREVIEW_PORTS];
  const wanted = new Set(listed.split(/[\s,]+/).filter(Boolean).map(Number));
  return PREVIEW_PORTS.filter((p) => wanted.has(p));
}

export interface StartOptions {
  output?: string;
  display?: string;
  port?: number;
  audio?: string | false;
  fps: number;
  webrtcPort: number;
  candidateIp?: string;
}

export class UsageError extends Error {}

export function parseStartArgs(argv: string[]): StartOptions {
  const options: StartOptions = { fps: 60, webrtcPort: 8555 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case "--output":
        options.output = checkName(flag, value());
        break;
      case "--display":
        options.display = checkName(flag, value());
        break;
      case "--port": {
        const port = Number(value());
        if (!PREVIEW_PORTS.includes(port as (typeof PREVIEW_PORTS)[number]))
          throw new UsageError(`--port must be one of the preview ports ${PREVIEW_PORTS.join(", ")}`);
        options.port = port;
        break;
      }
      case "--audio":
        options.audio = checkName(flag, value());
        break;
      case "--no-audio":
        options.audio = false;
        break;
      case "--fps": {
        const fps = Number(value());
        if (!Number.isInteger(fps) || fps < 10 || fps > 144) throw new UsageError("--fps must be 10-144");
        options.fps = fps;
        break;
      }
      case "--webrtc-port": {
        const port = Number(value());
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new UsageError("--webrtc-port must be 1024-65535");
        options.webrtcPort = port;
        break;
      }
      case "--candidate-ip": {
        const ip = value();
        if (!isPrivateIpv4(ip)) throw new UsageError("--candidate-ip must be a private IPv4 address");
        options.candidateIp = ip;
        break;
      }
      default:
        throw new UsageError(`unknown option ${flag}`);
    }
  }
  return options;
}

function checkName(flag: string, value: string): string {
  if (!NAME.test(value)) throw new UsageError(`${flag}: invalid name ${JSON.stringify(value)}`);
  return value;
}

export function isPrivateIpv4(ip: string): boolean {
  const m = IPV4.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((o) => Number(o) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export interface Go2rtcInputs {
  socket: string;
  rtspPort: number;
  candidateIp: string;
  webrtcPort: number;
  output: string;
  fps: number;
  audio: string | false;
  wfRecorder: string;
  ffmpeg: string;
}

export function videoCommand(i: Go2rtcInputs): string {
  return [
    i.wfRecorder,
    "-y",
    "-o",
    i.output,
    "-D",
    "-r",
    String(i.fps),
    "-x",
    "yuv420p",
    "-c",
    "libx264",
    "-p",
    "preset=ultrafast",
    "-p",
    "tune=zerolatency",
    "-p",
    `g=${Math.max(1, Math.round(i.fps / 2))}`,
    "-p",
    "crf=21",
    "-p",
    "maxrate=12000k",
    "-p",
    "bufsize=3000k",
    "-m",
    "mpegts",
    "-f",
    "/dev/stdout",
  ].join(" ");
}

export function audioCommand(i: Go2rtcInputs & { audio: string }): string {
  return [
    i.ffmpeg,
    "-hide_banner",
    "-loglevel",
    "warning",
    "-f",
    "pulse",
    "-fragment_size",
    "1920",
    "-i",
    i.audio,
    "-ac",
    "2",
    "-ar",
    "48000",
    "-c:a",
    "libopus",
    "-application",
    "lowdelay",
    "-frame_duration",
    "20",
    "-b:a",
    "128k",
    "-f",
    "rtsp",
    "{output}",
  ].join(" ");
}

// go2rtc reads YAML, of which JSON is a subset. Its HTTP API listens only on a private Unix socket,
// SRTP is off, RTSP stays on loopback, and exec may only start the two recorders.
export function go2rtcConfig(i: Go2rtcInputs): string {
  const sources = [`exec:${videoCommand(i)}`];
  if (i.audio !== false) sources.push(`exec:${audioCommand({ ...i, audio: i.audio })}`);
  const config = {
    app: { modules: ["api", "ws", "webrtc", "mp4", "exec", ...(i.audio === false ? [] : ["rtsp"])] },
    log: { level: "info" },
    api: { listen: "", unix_listen: i.socket, allow_paths: ["/api/ws", "/api/streams"] },
    // Exec's {output} needs the RTSP server; video alone is piped.
    rtsp: { listen: i.audio === false ? "" : `127.0.0.1:${i.rtspPort}` },
    srtp: { listen: "" },
    webrtc: {
      listen: `${i.candidateIp}:${i.webrtcPort}`,
      candidates: [`${i.candidateIp}:${i.webrtcPort}`],
      ice_servers: [],
      filters: { ips: [i.candidateIp], networks: ["udp4", "tcp4"] },
    },
    exec: { allow_paths: i.audio === false ? [i.wfRecorder] : [i.wfRecorder, i.ffmpeg] },
    streams: { [STREAM]: sources },
  };
  return JSON.stringify(config, null, 2) + "\n";
}

// Orca's Open game stream checks this before opening the owner URL, so another server on the port,
// or a stream started since with another key, reads as not running.
export const STREAM_ID_PATH = "/game-stream-id";

export function streamId(token: string): string {
  return createHash("sha256").update(`game-stream:${token}`).digest("hex");
}

export function tokenMatches(expected: string, given: string | null): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

// WebSockets skip the same-origin policy, so a page elsewhere could otherwise open one here.
export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && url.host === host;
  } catch {
    return false;
  }
}

export interface DisplayOutput {
  compositor: "sway" | "hyprland";
  display: string;
  name: string;
  width: number;
  height: number;
  // Millihertz, as sway reports it; absent for Hyprland, whose mode the page never changes.
  refresh?: number;
  focused: boolean;
}

export function pickOutput(
  outputs: DisplayOutput[],
  wanted: { output?: string; display?: string },
): DisplayOutput {
  const candidates = outputs.filter((o) => !wanted.display || o.display === wanted.display);
  if (wanted.output) {
    const match = candidates.find((o) => o.name === wanted.output);
    if (!match) {
      const known = candidates.map((o) => `${o.name} (${o.display})`).join(", ") || "none";
      throw new UsageError(`no output ${wanted.output}; active outputs: ${known}`);
    }
    return match;
  }
  const sway = candidates.filter((o) => o.compositor === "sway");
  const pool = sway.length ? sway : candidates;
  const chosen = pool.find((o) => o.focused) ?? pool[0];
  if (!chosen) throw new UsageError("no active Wayland output; run `sandbox-display up` first");
  return chosen;
}
