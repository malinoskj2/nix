import { createHash, timingSafeEqual } from "node:crypto";

export const PREVIEW_PORTS = [8080, 8081, 8082, 8083, 8084] as const;
// The always-on page keeps the last preview port, so agents' own servers start from 8080.
export const STREAM_PORT = 8084;
export const STREAM = "game";
// Audio travels on its own path and peer connection: muxed with the video, every video packet waited
// for audio of a later timestamp, and the browser held video back to lip-sync it with audio's deeper buffer.
export const AUDIO_STREAM = "game-audio";
export const NAME = /^(?!-)[A-Za-z0-9._:@-]{1,128}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export type Codec = "av1" | "h264";
export type Encoder = "av1_nvenc" | "h264_nvenc" | "libx264";
export const ENCODER_CODEC: Record<Encoder, Codec> = { av1_nvenc: "av1", h264_nvenc: "h264", libx264: "h264" };

export function isEncoder(value: unknown): value is Encoder {
  return value === "av1_nvenc" || value === "h264_nvenc" || value === "libx264";
}

// Best first. AV1 needs a viewer that decodes it; NVENC needs an NVIDIA device.
export function encoderLadder(viewers: Codec[][], nvenc: boolean): Encoder[] {
  const all = (codec: Codec) => viewers.every((codecs) => codecs.includes(codec));
  const ladder: Encoder[] = [];
  if (nvenc && all("av1")) ladder.push("av1_nvenc");
  if (nvenc) ladder.push("h264_nvenc");
  ladder.push("libx264");
  return ladder;
}

export class UsageError extends Error {}

export interface Preferences {
  output?: string;
  display?: string;
  audio?: string | false;
  fps: number;
}

// The owner's monitors refresh at 144 Hz and above; 120 halves the frame interval of 60 for each
// stage that waits a frame (the game's present, sway's repaint, the capture) at a modest GPU cost.
export const DEFAULT_FPS = 120;
export const MAX_FPS = 144;

export function parseStartArgs(argv: string[]): Preferences {
  const options: Preferences = { fps: DEFAULT_FPS };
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
      case "--audio":
        options.audio = checkName(flag, value());
        break;
      case "--no-audio":
        options.audio = false;
        break;
      case "--fps": {
        const fps = Number(value());
        if (!Number.isInteger(fps) || fps < 10 || fps > MAX_FPS) throw new UsageError(`--fps must be 10-${MAX_FPS}`);
        options.fps = fps;
        break;
      }
      default:
        throw new UsageError(`unknown option ${flag}`);
    }
  }
  return options;
}

export function parseStatusArgs(argv: string[]): { json: boolean } {
  const unknown = argv.find((arg) => arg !== "--json");
  if (unknown !== undefined) throw new UsageError(`unknown option ${unknown}`);
  return { json: argv.length > 0 };
}

export interface ListenOptions {
  port: number;
  webrtcPort: number;
  candidateIp?: string;
  nvenc: boolean;
}

export function parseListenArgs(argv: string[]): ListenOptions {
  const options: ListenOptions = { port: STREAM_PORT, webrtcPort: 8555, nvenc: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case "--port": {
        const port = Number(value());
        if (!PREVIEW_PORTS.includes(port as (typeof PREVIEW_PORTS)[number]))
          throw new UsageError(`--port must be one of the preview ports ${PREVIEW_PORTS.join(", ")}`);
        options.port = port;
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
      case "--no-nvenc":
        options.nvenc = false;
        break;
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

export interface MediaServerInputs {
  rtspPort: number;
  whepPort: number;
  candidateIp: string;
  webrtcPort: number;
  user: string;
  pass: string;
}

// MediaMTX reads YAML, of which JSON is a subset. Its API and every hook are off, so it never
// starts a process; RTSP and WHEP stay on loopback behind a per-run password, and ICE answers
// only on the container address with no STUN or TURN servers.
export function mediaServerConfig(i: MediaServerInputs): string {
  const config = {
    logLevel: "info",
    logDestinations: ["stdout"],
    api: false,
    metrics: false,
    pprof: false,
    playback: false,
    rtmp: false,
    hls: false,
    srt: false,
    rtsp: true,
    rtspTransports: ["tcp"],
    rtspEncryption: "no",
    rtspAddress: `127.0.0.1:${i.rtspPort}`,
    rtspAuthMethods: ["basic"],
    webrtc: true,
    webrtcAddress: `127.0.0.1:${i.whepPort}`,
    webrtcEncryption: false,
    webrtcAllowOrigins: [],
    webrtcLocalUDPAddress: `${i.candidateIp}:${i.webrtcPort}`,
    webrtcLocalTCPAddress: `${i.candidateIp}:${i.webrtcPort}`,
    webrtcIPsFromInterfaces: false,
    webrtcIPsFromInterfacesList: [],
    webrtcAdditionalHosts: [i.candidateIp],
    webrtcICEServers2: [],
    authMethod: "internal",
    authInternalUsers: [
      {
        user: i.user,
        pass: i.pass,
        ips: ["127.0.0.1/32"],
        permissions: [STREAM, AUDIO_STREAM].flatMap((path) => [
          { action: "publish", path },
          { action: "read", path },
        ]),
      },
    ],
    pathDefaults: { source: "publisher", overridePublisher: true },
    paths: { [STREAM]: {}, [AUDIO_STREAM]: {} },
  };
  return JSON.stringify(config, null, 2) + "\n";
}

export interface EncodeInputs {
  encoder: Encoder;
  output: string;
  // The effective rate (effectiveFps), and the output's refresh, which bounds it.
  fps: number;
  outputHz: number;
  audio: string | false;
  // Whether the capture draws the pointer; not when pages draw it themselves.
  cursor: boolean;
  rtspUrl: string;
}

// No B-frames and a keyframe every second, since WebRTC readers ask for keyframes the publisher
// can't hear. NVENC takes the capture as BGRx and converts on the GPU. Each encoder's VBV holds
// about one frame, so a burst of motion is spread over the next frames instead of queueing.
//
// wf-recorder captures every frame the output draws. Its -r adds FFmpeg's fps filter, which holds
// each frame until the next one arrives, so it's only used to lower the rate below the output's refresh.
// Otherwise each frame is passed straight on with its capture time rounded to a 1/fps grid, the time
// base rate control needs. Rounding the capture time rather than counting frames keeps video on the
// wall clock, and so in step with audio, after frames the capture drops; a frame landing in a slot
// already taken goes in the next one. Audio goes through the publisher instead (publishArgs).
export function captureArgs(i: EncodeInputs): string[] {
  const fps = Math.min(i.fps, i.outputHz);
  const gop = String(fps);
  const kbps = (base: number) => bitrate(base, fps);
  const codec: Record<Encoder, string[]> = {
    av1_nvenc: ["-x", "bgr0", "-p", "preset=p1", "-p", "tune=ull", "-p", "rc=cbr", "-p", `b=${kbps(12_000)}k`, "-p", `bufsize=${vbv(kbps(12_000), fps)}k`],
    h264_nvenc: ["-x", "bgr0", "-p", "preset=p1", "-p", "tune=ull", "-p", "rc=cbr", "-p", `b=${kbps(20_000)}k`, "-p", `bufsize=${vbv(kbps(20_000), fps)}k`, "-p", "profile=high"],
    libx264: ["-x", "yuv420p", "-p", "preset=ultrafast", "-p", "tune=zerolatency", "-p", "crf=21", "-p", `maxrate=${kbps(12_000)}k`, "-p", `bufsize=${vbv(kbps(12_000), fps)}k`],
  };
  const lowDelay = i.encoder === "libx264" ? ["-p", "bf=0"] : ["-p", "bf=0", "-p", "zerolatency=1", "-p", "delay=0"];
  const rate = fps < i.outputHz ? ["-r", String(fps)] : ["-B", String(fps), "-F", frameGrid(fps)];
  return [
    "-y",
    "-o",
    i.output,
    "-D",
    ...(i.cursor ? [] : ["--no-cursor"]),
    ...rate,
    "-c",
    i.encoder,
    ...codec[i.encoder],
    "-p",
    `g=${gop}`,
    ...lowDelay,
    "-m",
    "nut",
    "-f",
    // Node's stdio is a socket, which open("/dev/stdout") refuses; FFmpeg's pipe protocol writes fd 1.
    "pipe:1",
  ];
}

function frameGrid(fps: number): string {
  return `settb=1/${fps},setpts='if(isnan(PREV_OUTPTS),0,max(PREV_OUTPTS+1,round((T-STARTT)*${fps})))'`;
}

// Pixels a second each encoder keeps up with alongside a game: half of what NVENC managed alone on
// the RTX 5090 at 1920x1080 from system memory, preset p1 (AV1 473 fps, H.264 487 fps), so the rate
// a size gets stays real-time.
const ENCODER_PIXEL_RATE: Record<Encoder, number> = {
  av1_nvenc: 1920 * 1080 * 236,
  h264_nvenc: 1920 * 1080 * 243,
  // x264 shares the CPU with the game, so it never spends more than it does on 1920x1080 at 60.
  libx264: 1920 * 1080 * 60,
};

// The output's refresh sets the most frames a capture can get: asking for more would number the
// real frames in a finer time base, which plays slow at a fraction of the bitrate. The encoder's
// throughput at the stream's size caps it too.
export function effectiveFps(requested: number, outputHz: number, encoder: Encoder, width: number, height: number): number {
  const encodable = Math.floor(ENCODER_PIXEL_RATE[encoder] / Math.max(1, width * height));
  return Math.max(10, Math.min(requested, outputHz, encodable));
}

// Rate control spends the budget per frame, so a faster stream gets more bits a second, though not
// in proportion: consecutive frames differ less.
function bitrate(kbpsAt60: number, fps: number): number {
  return Math.round((kbpsAt60 * Math.sqrt(Math.max(fps, 60) / 60)) / 100) * 100;
}

function vbv(kbps: number, fps: number): number {
  return Math.ceil((kbps * 1.5) / fps);
}

export function audioRtspUrl(rtspUrl: string): string {
  return rtspUrl.replace(new RegExp(`/${STREAM}$`), `/${AUDIO_STREAM}`);
}

// Packets small enough that MediaMTX forwards each one over WebRTC without splitting it again.
const rtspOut = (url: string) => ["-strict", "experimental", "-f", "rtsp", "-rtsp_transport", "tcp", "-pkt_size", "1200", url];

// wf-recorder can't open a network output, so ffmpeg copies its stream to MediaMTX unchanged.
export function publishArgs(i: EncodeInputs): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-fflags",
    "nobuffer",
    "-flags",
    "low_delay",
    "-probesize",
    "32768",
    "-analyzeduration",
    "0",
    "-f",
    "nut",
    "-i",
    "pipe:0",
    "-c",
    "copy",
    ...rtspOut(i.rtspUrl),
  ];
}

// Audio is captured, encoded and published by a process of its own, to its own path: an FFmpeg
// with both inputs paces one by the other's timestamps, and a muxer with both streams holds each
// video packet until audio with a later timestamp has arrived.
export function audioArgs(i: EncodeInputs): string[] | null {
  if (i.audio === false) return null;
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-f",
    "pulse",
    "-fragment_size",
    "1920",
    "-name",
    "game-stream",
    "-i",
    i.audio,
    "-c:a",
    "libopus",
    "-application",
    "lowdelay",
    "-frame_duration",
    "10",
    "-b:a",
    "128k",
    "-ar",
    "48000",
    "-ac",
    "2",
    ...rtspOut(audioRtspUrl(i.rtspUrl)),
  ];
}

// Fragmented MP4 for viewers that can't reach the container address, one fragment per frame.
export function remuxArgs(rtspUrl: string, audio: boolean): string[] {
  const input = (url: string) => ["-fflags", "nobuffer", "-flags", "low_delay", "-rtsp_transport", "tcp", "-i", url];
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    ...input(rtspUrl),
    ...(audio ? [...input(audioRtspUrl(rtspUrl)), "-map", "0:v", "-map", "1:a"] : []),
    "-c",
    "copy",
    "-f",
    "mp4",
    "-movflags",
    "empty_moov+default_base_moof+frag_every_frame",
    "pipe:1",
  ];
}

// The WebCodecs page's video: AV1 as IVF, written as each packet arrives; H.264 as the MSE remux's
// fragments, which IVF can't carry.
export function webcodecsArgs(rtspUrl: string, codec: Codec): string[] {
  if (codec === "h264") return remuxArgs(rtspUrl, false);
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-fflags",
    "nobuffer",
    "-flags",
    "low_delay",
    "-rtsp_transport",
    "tcp",
    "-i",
    rtspUrl,
    "-map",
    "0:v",
    "-c",
    "copy",
    "-flush_packets",
    "1",
    "-f",
    "ivf",
    "pipe:1",
  ];
}

export function mseMime(encoder: Encoder, audio: boolean): string {
  const video = ENCODER_CODEC[encoder] === "av1" ? "av01.0.13M.08" : "avc1.640033";
  return `video/mp4; codecs="${audio ? `${video},opus` : video}"`;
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
  // Millihertz; absent when the compositor doesn't say, which reads as 60 Hz.
  refresh?: number;
  // Output pixels per layout pixel; absent means 1.
  scale?: number;
  focused: boolean;
}

export function outputHz(o: DisplayOutput): number {
  return o.refresh ? Math.round(o.refresh / 1000) : 60;
}

const FIT_MAX = { width: 3840, height: 2160 };
const FIT_MIN = { width: 480, height: 320 };

export interface OutputMode {
  width: number;
  height: number;
  scale: number;
}

// The output mode for a page's window, given in the screen's own pixels: the same size, so each pixel
// maps to one, unless it is past what the encoders take. Encoders need even sides, and grim can't
// read a width that isn't a multiple of 4.
export function fitMode(width: number, height: number, scale: number): OutputMode {
  const shrink = Math.min(1, FIT_MAX.width / width, FIT_MAX.height / height);
  const side = (size: number, step: number, least: number) => Math.max(least, Math.floor((size * shrink) / step) * step);
  return {
    width: side(width, 4, FIT_MIN.width),
    height: side(height, 2, FIT_MIN.height),
    scale: Math.max(0.5, Math.round(scale * shrink * 1000) / 1000),
  };
}

// sway's headless outputs take any refresh, so one slower than the stream is raised for it.
export function raisedMode(o: DisplayOutput, fps: number): string | null {
  return o.compositor === "sway" && outputHz(o) < fps ? `${o.width}x${o.height}@${fps}Hz` : null;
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
