import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  audioArgs,
  captureArgs,
  effectiveFps,
  encoderLadder,
  fitMode,
  isPrivateIpv4,
  mediaServerConfig,
  mseMime,
  originAllowed,
  parseListenArgs,
  parseStartArgs,
  parseStatusArgs,
  outputHz,
  pickOutput,
  publishArgs,
  raisedMode,
  remuxArgs,
  streamId,
  webcodecsArgs,
  tokenMatches,
  UsageError,
  type DisplayOutput,
} from "./config.ts";
import { encode, parseEncodeInputs } from "./encode.ts";
import { av1Key, FragmentSplitter, IvfSplitter, KeyframeGate, type VideoConfig, type VideoSample } from "./webcodecs.ts";
import { parseInputLine } from "./input.ts";
import { acquireLock, LockHeld } from "./lock.ts";
import { publishStream, unpublishStream } from "./orca.ts";
import { alive, descendants, processRef } from "./processes.ts";
import { decodeFrames, encodeFrame, FrameError } from "./websocket.ts";

const PASSWORD = randomBytes(8).toString("hex");
const GAME_URL = `rtsp://u1:${PASSWORD}@127.0.0.1:40000/game`;

function masked(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  const header = len < 126 ? Buffer.alloc(2) : Buffer.alloc(4);
  header[0] = (fin ? 0x80 : 0) | opcode;
  if (len < 126) header[1] = 0x80 | len;
  else {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
  return Buffer.concat([header, mask, body]);
}

describe("input lines", () => {
  test("accepts and canonicalises the page's commands", () => {
    assert.deepEqual(parseInputLine("m 1.50 -2 7"), { kind: "bridge", line: "m 1.5 -2 7", seq: 7 });
    assert.deepEqual(parseInputLine("a 10 20 1280 800"), { kind: "bridge", line: "a 10 20 1280 800" });
    assert.deepEqual(parseInputLine("b 272 1"), { kind: "bridge", line: "b 272 1" });
    assert.deepEqual(parseInputLine("s 0 -15.0"), { kind: "bridge", line: "s 0 -15" });
    assert.deepEqual(parseInputLine("w 0 -2"), { kind: "bridge", line: "w 0 -2" });
    assert.deepEqual(parseInputLine("k 30 0"), { kind: "bridge", line: "k 30 0" });
    assert.deepEqual(parseInputLine("r"), { kind: "bridge", line: "r" });
    assert.deepEqual(parseInputLine("R 1920x1080"), { kind: "resolution", width: 1920, height: 1080 });
    assert.deepEqual(parseInputLine("F 2560 1300 1.5"), { kind: "fit", width: 2560, height: 1300, scale: 1.5 });
    assert.deepEqual(parseInputLine("C 1"), { kind: "clipboard", on: true });
  });

  test("rejects anything else", () => {
    for (const line of [
      "",
      "x",
      "m 1",
      "m 1 2",
      "m 1 2 0",
      "m 1 2 3 4",
      "m 1e9 0 1",
      "m NaN 0 1",
      "m 99999 0 1",
      "w 0 0",
      "w 0 1.5",
      "w 0 101",
      "F 0 800 1",
      "F 1280 800 0",
      "F 1280 800 99",
      "F 1280 800",
      "C 2",
      "T hello",
      "a 2000 10 1280 800",
      "a 1 1 0 800",
      "a -1 1 10 10",
      "b 271 1",
      "b 280 1",
      "b 272 2",
      "s 2 1",
      "k 0 1",
      "k 512 1",
      "k 30 1; rm -rf /",
      "r now",
      "R 123x456",
      "R 1920x1080 x",
    ]) {
      assert.equal(parseInputLine(line), null, line);
    }
  });
});

describe("websocket frames", () => {
  test("decodes masked text frames and keeps a partial tail", () => {
    const one = masked(0x1, Buffer.from("k 30 1\n"));
    const two = masked(0x1, Buffer.from("k 30 0\n"));
    const { frames, rest } = decodeFrames(Buffer.concat([one, two.subarray(0, 3)]));
    assert.equal(frames.length, 1);
    assert.equal(frames[0].payload.toString(), "k 30 1\n");
    assert.equal(rest.length, 3);
  });

  test("refuses unmasked, fragmented and oversized frames", () => {
    assert.throws(() => decodeFrames(encodeFrame(0x1, Buffer.from("hi"))), FrameError);
    assert.throws(() => decodeFrames(masked(0x1, Buffer.from("hi"), false)), FrameError);
    assert.throws(() => decodeFrames(masked(0x1, Buffer.alloc(9000))), FrameError);
  });
});

describe("config", () => {
  const media = { rtspPort: 40000, whepPort: 40001, candidateIp: "172.22.0.2", webrtcPort: 8555, user: "u1", pass: PASSWORD };

  test("the media server starts nothing, keeps its API off and its listeners private", () => {
    const config = JSON.parse(mediaServerConfig(media));
    for (const off of ["api", "metrics", "pprof", "playback", "rtmp", "hls", "srt"]) assert.equal(config[off], false, off);
    assert.ok(!JSON.stringify(config).includes("runOn"));
    assert.equal(config.rtspAddress, "127.0.0.1:40000");
    assert.deepEqual(config.rtspTransports, ["tcp"]);
    assert.equal(config.webrtcAddress, "127.0.0.1:40001");
    assert.equal(config.webrtcLocalUDPAddress, "172.22.0.2:8555");
    assert.equal(config.webrtcLocalTCPAddress, "172.22.0.2:8555");
    assert.equal(config.webrtcIPsFromInterfaces, false);
    assert.deepEqual(config.webrtcAdditionalHosts, ["172.22.0.2"]);
    assert.deepEqual(config.webrtcICEServers2, []);
    assert.deepEqual(config.authInternalUsers, [
      {
        user: "u1",
        pass: PASSWORD,
        ips: ["127.0.0.1/32"],
        permissions: [
          { action: "publish", path: "game" },
          { action: "read", path: "game" },
          { action: "publish", path: "game-audio" },
          { action: "read", path: "game-audio" },
        ],
      },
    ]);
    assert.deepEqual(Object.keys(config.paths), ["game", "game-audio"]);
  });

  test("the ladder offers AV1 only when every viewer decodes it, and NVENC only with a GPU", () => {
    assert.deepEqual(encoderLadder([["av1", "h264"]], true), ["av1_nvenc", "h264_nvenc", "libx264"]);
    assert.deepEqual(encoderLadder([["av1", "h264"], ["h264"]], true), ["h264_nvenc", "libx264"]);
    assert.deepEqual(encoderLadder([["av1", "h264"]], false), ["libx264"]);
  });

  const encodeInputs = {
    output: "HEADLESS-1",
    fps: 60,
    outputHz: 60,
    audio: "sandbox-speaker.monitor" as string | false,
    cursor: true,
    rtspUrl: GAME_URL,
  };

  test("every encoder is low-delay with no B-frames, a keyframe each second and a one-frame VBV", () => {
    for (const encoder of ["av1_nvenc", "h264_nvenc", "libx264"] as const) {
      const args = captureArgs({ ...encodeInputs, encoder }).join(" ");
      assert.match(args, new RegExp(`-c ${encoder} `));
      assert.match(args, / -p bf=0/);
      assert.match(args, / -p g=60 /);
      // No fps filter at the output's own rate: it holds every frame until the next arrives.
      assert.match(args, /-o HEADLESS-1 -D -B 60 -F settb=1\/60,setpts='if\(isnan\(PREV_OUTPTS\),0,max\(PREV_OUTPTS\+1,round\(\(T-STARTT\)\*60\)\)\)' /);
      assert.ok(!args.includes("--audio"));
      assert.match(args, /-m nut -f pipe:1$/);
      if (encoder !== "libx264") assert.match(args, /-x bgr0 .*preset=p1 -p tune=ull.*zerolatency=1/);
      else assert.match(args, /-x yuv420p .*tune=zerolatency/);
    }
    assert.match(captureArgs({ ...encodeInputs, encoder: "av1_nvenc" }).join(" "), /b=12000k -p bufsize=300k/);
    assert.ok(!captureArgs({ ...encodeInputs, encoder: "av1_nvenc" }).includes("--no-cursor"));
    assert.ok(captureArgs({ ...encodeInputs, encoder: "av1_nvenc", cursor: false }).includes("--no-cursor"));
    assert.match(captureArgs({ ...encodeInputs, encoder: "libx264", fps: 30 }).join(" "), /-D -r 30 .*bufsize=600k/);
  });

  test("a rate above the output's refresh runs at the refresh, with the budget, VBV and GOP for that rate", () => {
    assert.equal(effectiveFps(120, 60, "av1_nvenc", 1280, 800), 60);
    assert.equal(effectiveFps(30, 120, "av1_nvenc", 1280, 800), 30);
    assert.equal(effectiveFps(144, 144, "av1_nvenc", 1920, 1080), 144);
    const args = captureArgs({ ...encodeInputs, encoder: "av1_nvenc", fps: 120, outputHz: 60 }).join(" ");
    assert.match(args, /-D -B 60 -F settb=1\/60,setpts='if\(isnan\(PREV_OUTPTS\),0,max\(PREV_OUTPTS\+1,round\(\(T-STARTT\)\*60\)\)\)' /);
    assert.match(args, / -p g=60 /);
    assert.match(args, /b=12000k -p bufsize=300k/);
  });

  test("at 120 Hz each frame is numbered in 1/120 s, keyframes stay a second apart, and the budget grows by the square root", () => {
    const at120 = { ...encodeInputs, fps: 120, outputHz: 120 };
    const av1 = captureArgs({ ...at120, encoder: "av1_nvenc" }).join(" ");
    assert.match(av1, /-D -B 120 -F settb=1\/120,setpts='if\(isnan\(PREV_OUTPTS\),0,max\(PREV_OUTPTS\+1,round\(\(T-STARTT\)\*120\)\)\)' /);
    assert.match(av1, / -p g=120 /);
    assert.match(av1, /b=17000k -p bufsize=213k/);
    assert.match(captureArgs({ ...at120, encoder: "h264_nvenc" }).join(" "), /b=28300k -p bufsize=354k/);
    assert.match(captureArgs({ ...at120, encoder: "libx264" }).join(" "), /maxrate=17000k -p bufsize=213k/);
    // Below the output's refresh, the fps filter lowers the rate.
    assert.match(captureArgs({ ...at120, fps: 60, encoder: "av1_nvenc" }).join(" "), /-D -r 60 .* -p g=60 /);
  });

  test("frames keep their capture time on the 1/fps grid after drops, and never share or go back a slot", () => {
    const args = captureArgs({ ...encodeInputs, encoder: "libx264" });
    const grid = args[args.indexOf("-F") + 1];
    // wf-recorder's µs timestamps at 60 Hz with ±2 ms jitter; frames 10-12 dropped, frame 21 4 ms after frame 20.
    const capture = "settb=1/1000000,setpts='round(N*1000000/60)+if(eq(N\\,21)\\,-12667\\,if(mod(N\\,2)\\,-2000\\,2000))',select='not(between(n\\,10\\,12))'";
    const run = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-nostdin", "-f", "lavfi", "-i", "testsrc=size=16x16:rate=60", "-frames:v", "27", "-vf", `${capture},showinfo,${grid},showinfo`, "-f", "null", "-"],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const seen: Record<string, number[]> = {};
    for (const [, filter, pts] of run.stderr.matchAll(/Parsed_showinfo_(\d+).* n: *\d+ pts: *(\d+)/g)) (seen[filter] ??= []).push(Number(pts));
    const [inUs, out] = Object.keys(seen).sort((a, b) => Number(a) - Number(b)).map((k) => seen[k].slice(0, 27));
    let prev = -1;
    for (const [n, us] of inUs.entries()) {
      const slot = Math.round(((us - inUs[0]) * 60) / 1e6);
      assert.equal(out[n], Math.max(prev + 1, slot), `frame ${n} at ${us} µs`);
      prev = out[n];
    }
    assert.equal(out[10], 13);
    assert.equal(out[18], 21);
    assert.equal(out.at(-1), Math.round(((inUs.at(-1)! - inUs[0]) * 60) / 1e6));
  });

  test("the encoder's throughput at the stream's size caps the rate", () => {
    assert.ok(effectiveFps(144, 144, "libx264", 2560, 1440) < 144);
    assert.ok(effectiveFps(144, 144, "libx264", 2560, 1440) >= 10);
    assert.equal(effectiveFps(144, 144, "h264_nvenc", 1920, 1080), 144);
    assert.equal(effectiveFps(144, 144, "av1_nvenc", 1920, 1080), 144);
    assert.equal(effectiveFps(144, 144, "av1_nvenc", 2560, 1440), 132);
    assert.equal(effectiveFps(144, 144, "h264_nvenc", 2560, 1440), 136);
  });

  test("a sway output slower than the stream is raised to its rate; others are left alone", () => {
    const sway: DisplayOutput = { compositor: "sway", display: "wayland-1", name: "HEADLESS-1", width: 1280, height: 800, refresh: 60000, focused: true };
    assert.equal(raisedMode(sway, 120), "1280x800@120Hz");
    assert.equal(raisedMode({ ...sway, refresh: 120000 }, 120), null);
    assert.equal(raisedMode({ ...sway, refresh: 144000 }, 120), null);
    assert.equal(raisedMode({ ...sway, compositor: "hyprland", refresh: undefined }, 120), null);
    assert.equal(outputHz({ ...sway, refresh: 119_998 }), 120);
    assert.equal(outputHz({ ...sway, refresh: undefined }), 60);
  });

  test("an output fitted to a window has even sides within 4K, and a scale", () => {
    assert.deepEqual(fitMode(2563, 1301, 1.5), { width: 2560, height: 1300, scale: 1.5 });
    const huge = fitMode(7680, 4320, 2);
    assert.ok(huge.width <= 3840 && huge.height <= 2160 && huge.width % 2 === 0 && huge.height % 2 === 0);
    const tiny = fitMode(10, 10, 1);
    assert.ok(tiny.width >= 480 && tiny.height >= 320);
  });

  test("the publisher copies the video, and audio goes to its own path from its own process", () => {
    const rtsp = (url: string) => ["-strict", "experimental", "-f", "rtsp", "-rtsp_transport", "tcp", "-pkt_size", "1200", url];
    const publish = publishArgs({ ...encodeInputs, encoder: "av1_nvenc" });
    assert.deepEqual(publish.slice(publish.indexOf("-c")), ["-c", "copy", ...rtsp(GAME_URL)]);
    assert.ok(!publish.includes("pulse"));
    const audio = audioArgs({ ...encodeInputs, encoder: "av1_nvenc" })!;
    assert.deepEqual(audio.slice(audio.indexOf("pulse") - 1, audio.indexOf("pulse") + 7), ["-f", "pulse", "-fragment_size", "1920", "-name", "game-stream", "-i", "sandbox-speaker.monitor"]);
    assert.ok(audio.includes("libopus"));
    assert.deepEqual(audio.slice(-9), rtsp(`${GAME_URL}-audio`));
    assert.equal(audioArgs({ ...encodeInputs, encoder: "av1_nvenc", audio: false }), null);
    assert.ok(remuxArgs(GAME_URL, true).includes(`${GAME_URL}-audio`));
    assert.ok(!remuxArgs(GAME_URL, false).includes(`${GAME_URL}-audio`));
  });

  test("the encoder refuses anything but its own inputs", () => {
    const good = { ...encodeInputs, encoder: "av1_nvenc" };
    assert.equal(parseEncodeInputs(JSON.stringify(good)).encoder, "av1_nvenc");
    for (const bad of [
      { ...good, encoder: "libaom-av1" },
      { ...good, output: "HEADLESS-1 -f /tmp/x" },
      { ...good, audio: "a;b" },
      { ...good, cursor: "no" },
      { ...good, fps: 1000 },
      { ...good, fps: 145 },
      { ...good, outputHz: "120; rm" },
      { ...good, rtspUrl: GAME_URL.replace("127.0.0.1", "10.0.0.1") },
      { ...good, rtspUrl: "file:///etc/passwd" },
      { ...good, wfRecorder: "/tmp/cuda-job" },
      { ...good, ffmpeg: "/tmp/cuda-job" },
    ]) {
      assert.throws(() => parseEncodeInputs(JSON.stringify(bad)), Error, JSON.stringify(bad));
    }
  });

  test("MSE types follow the encoder", () => {
    assert.equal(mseMime("av1_nvenc", true), 'video/mp4; codecs="av01.0.13M.08,opus"');
    assert.equal(mseMime("libx264", false), 'video/mp4; codecs="avc1.640033"');
  });

  test("start and listen options stay on preview ports and plain names", () => {
    assert.equal(parseListenArgs([]).port, 8084);
    assert.equal(parseListenArgs(["--port", "8083"]).port, 8083);
    assert.throws(() => parseListenArgs(["--port", "9000"]), UsageError);
    assert.throws(() => parseListenArgs(["--candidate-ip", "8.8.8.8"]), UsageError);
    assert.equal(parseListenArgs(["--no-nvenc"]).nvenc, false);
    assert.throws(() => parseStartArgs(["--output", "HEADLESS-1 -f /tmp/x"]), UsageError);
    assert.throws(() => parseStartArgs(["--audio", "a b"]), UsageError);
    assert.throws(() => parseStartArgs(["--port", "8080"]), UsageError);
    assert.equal(parseStartArgs(["--no-audio"]).audio, false);
    assert.equal(parseStartArgs(["--fps", "30"]).fps, 30);
    assert.equal(parseStartArgs([]).fps, 120);
    assert.equal(parseStartArgs(["--fps", "144"]).fps, 144);
    assert.throws(() => parseStartArgs(["--fps", "145"]), UsageError);
    assert.throws(() => parseStartArgs(["--bogus"]), UsageError);
    assert.throws(() => parseStartArgs(["--output", "--no-audio"]), UsageError);
    assert.deepEqual(parseStatusArgs(["--json"]), { json: true });
    assert.deepEqual(parseStatusArgs([]), { json: false });
    assert.throws(() => parseStatusArgs(["--bogus"]), UsageError);
  });

  test("private addresses", () => {
    assert.ok(isPrivateIpv4("172.19.0.4"));
    assert.ok(isPrivateIpv4("10.0.0.1"));
    assert.ok(!isPrivateIpv4("172.32.0.1"));
    assert.ok(!isPrivateIpv4("192.168.1.300"));
  });

  test("origin must match host", () => {
    assert.ok(originAllowed("http://192.168.1.131:20300", "192.168.1.131:20300"));
    assert.ok(!originAllowed("http://evil.example", "192.168.1.131:20300"));
    assert.ok(!originAllowed(undefined, "192.168.1.131:20300"));
    assert.ok(!originAllowed("null", "192.168.1.131:20300"));
  });

  test("token comparison", () => {
    assert.ok(tokenMatches("abc", "abc"));
    assert.ok(!tokenMatches("abc", "abd"));
    assert.ok(!tokenMatches("abc", null));
    assert.ok(!tokenMatches("abc", "abcd"));
  });

  test("output selection prefers sway's focused output", () => {
    const outputs: DisplayOutput[] = [
      { compositor: "sway", display: "wayland-1", name: "HEADLESS-1", width: 1280, height: 800, focused: false },
      { compositor: "sway", display: "wayland-1", name: "HEADLESS-2", width: 1280, height: 800, focused: true },
      { compositor: "hyprland", display: "hyprland-1", name: "NESTED-1", width: 1920, height: 1080, focused: true },
    ];
    assert.equal(pickOutput(outputs, {}).name, "HEADLESS-2");
    assert.equal(pickOutput(outputs, { output: "NESTED-1" }).display, "hyprland-1");
    assert.equal(pickOutput(outputs, { display: "hyprland-1" }).name, "NESTED-1");
    assert.throws(() => pickOutput(outputs, { output: "DP-1" }), UsageError);
    assert.throws(() => pickOutput([], {}), UsageError);
  });
});

describe("encode", () => {
  test("the audio dying never stops the video: it restarts with a growing delay until the capture ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "game-stream-encode-"));
    const log = join(dir, "log");
    const preloads = join(dir, "preloads");
    const script = (name: string, body: string) => {
      const file = join(dir, name);
      writeFileSync(file, `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\n${body}`);
      chmodSync(file, 0o755);
      return file;
    };
    const wfRecorder = script(
      "wf-recorder.mjs",
      `appendFileSync(${JSON.stringify(log)}, "capture " + process.pid + "\\n");
const t = setInterval(() => process.stdout.write("frame"), 10);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });`,
    );
    // The audio exits at once, as it does when its pulse source is missing; the publisher runs until stopped.
    const ffmpeg = script(
      "ffmpeg.mjs",
      `appendFileSync(${JSON.stringify(preloads)}, (process.env.LD_PRELOAD ?? "none") + "\\n");
if (process.argv.includes("pulse")) { appendFileSync(${JSON.stringify(log)}, "audio\\n"); process.exit(1); }
appendFileSync(${JSON.stringify(log)}, "publish\\n");
process.stdin.resume();
process.on("SIGTERM", () => process.exit(0));`,
    );
    const entries = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
    try {
      let ended: number | null = null;
      const run = encode(
        { encoder: "libx264", output: "HEADLESS-1", fps: 60, outputHz: 60, audio: "sandbox-speaker.monitor", cursor: true, rtspUrl: GAME_URL },
        { wfRecorder, ffmpeg, tcpNoDelay: "/nix/store/x-tcp-nodelay/lib/tcp-nodelay.so" },
        { firstMs: 20, maxMs: 80, healthyMs: 10_000 },
      ).then((code) => (ended = code));
      for (let i = 0; i < 100 && entries().filter((e) => e === "audio").length < 4; i++) await sleep(20);
      assert.ok(entries().filter((e) => e === "audio").length >= 4);
      assert.equal(ended, null);
      const others = entries().filter((e) => e !== "audio");
      assert.deepEqual(others.map((e) => e.split(" ")[0]).sort(), ["capture", "publish"]);
      process.kill(Number(others.find((e) => e.startsWith("capture "))!.split(" ")[1]), "SIGTERM");
      assert.equal(await run, 0);
      const audios = entries().filter((e) => e === "audio").length;
      await sleep(200);
      assert.equal(entries().filter((e) => e === "audio").length, audios);
      // Both publishers connect to MediaMTX with Nagle off.
      const preloaded = new Set(readFileSync(preloads, "utf8").split("\n").filter(Boolean));
      assert.deepEqual([...preloaded], ["/nix/store/x-tcp-nodelay/lib/tcp-nodelay.so"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A fragmented MP4 as the remux writes it: an init segment, then one fragment per frame.
const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const u32 = (...values: number[]) => {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, 4 * i));
  return b;
};
function fmp4(codec: "avc1" | "av01", frames: Array<{ key: boolean; data: Buffer; via?: "first" | "default" }>): Buffer {
  const fixed = Buffer.alloc(78);
  fixed.writeUInt16BE(1, 6);
  fixed.writeUInt16BE(1920, 24);
  fixed.writeUInt16BE(1080, 26);
  const config = codec === "avc1" ? box("avcC", Buffer.from([1, 0x64, 0x00, 0x1f, 0xff, 0xe0, 0x00])) : box("av1C", Buffer.from([0x81, 0x08, 0x0c, 0x00]));
  const stsd = box("stsd", u32(0, 1), box(codec, fixed, config));
  const moov = box("moov", box("mvhd", Buffer.alloc(100)), box("trak", box("mdia", box("minf", box("stbl", stsd)))), box("mvex", box("trex", u32(0, 1, 1, 0, 0, 0x10000))));
  const fragments = frames.map((f, i) => {
    const flags = f.key ? 0x2000000 : 0x1010000;
    // Sync flags come per sample, as the first sample's, or as the fragment's default.
    const traf =
      f.via === "first"
        ? box("traf", box("tfhd", u32(0x020000, 1)), box("trun", u32(0x205, 1, 0, flags, f.data.length)))
        : f.via === "default"
          ? box("traf", box("tfhd", u32(0x020020, 1, flags)), box("trun", u32(0x201, 1, 0, f.data.length)))
          : box("traf", box("tfhd", u32(0x020000, 1)), box("trun", u32(0x601, 1, 0, f.data.length, flags)));
    return Buffer.concat([box("moof", box("mfhd", u32(0, i + 1)), traf), box("mdat", f.data)]);
  });
  return Buffer.concat([box("ftyp", Buffer.from("isom")), moov, ...fragments]);
}

// AV1 temporal units: a sequence header and a key frame, or an inter frame alone.
const AV1_KEY = Buffer.from([0x0a, 1, 0x00, 0x32, 2, 0x10, 0xaa]);
const AV1_INTER = Buffer.from([0x32, 2, 0x30, 0xbb]);
function ivf(frames: Buffer[]): Buffer {
  const head = Buffer.alloc(32);
  head.write("DKIF", 0, "latin1");
  head.writeUInt16LE(32, 6);
  head.write("AV01", 8, "latin1");
  head.writeUInt16LE(1920, 12);
  head.writeUInt16LE(1080, 14);
  return Buffer.concat([
    head,
    ...frames.map((f, i) => {
      const h = Buffer.alloc(12);
      h.writeUInt32LE(f.length, 0);
      h.writeUInt32LE(i, 4);
      return Buffer.concat([h, f]);
    }),
  ]);
}

describe("IVF to WebCodecs", () => {
  test("a temporal unit is a key frame only with a sequence header and a KEY_FRAME header", () => {
    assert.equal(av1Key(AV1_KEY), true);
    assert.equal(av1Key(AV1_INTER), false);
    assert.equal(av1Key(Buffer.from([0x32, 2, 0x10, 0xaa])), false);
    assert.equal(av1Key(Buffer.alloc(0)), false);
  });

  test("every frame comes out whole and flagged however the bytes arrive", () => {
    for (const step of [1, 5, 4096]) {
      const configs: VideoConfig[] = [];
      const samples: VideoSample[] = [];
      const splitter = new IvfSplitter("av01.0.13M.08", (c) => configs.push(c), (x) => samples.push(x));
      const bytes = ivf([AV1_KEY, AV1_INTER, AV1_INTER, AV1_KEY]);
      for (let i = 0; i < bytes.length; i += step) splitter.push(bytes.subarray(i, i + step));
      assert.deepEqual(configs, [{ codec: "av01.0.13M.08", width: 1920, height: 1080 }]);
      assert.deepEqual(samples.map((x) => x.key), [true, false, false, true]);
      assert.deepEqual(samples[1].data, AV1_INTER);
    }
    assert.throws(() => new IvfSplitter("av01", () => {}, () => {}).push(Buffer.alloc(32)), /not an AV1 IVF stream/);
  });

  test("AV1 is copied to IVF and flushed per packet; H.264 uses the MSE remux without sound", () => {
    const av1 = webcodecsArgs(GAME_URL, "av1");
    assert.deepEqual(av1.slice(-9), ["-map", "0:v", "-c", "copy", "-flush_packets", "1", "-f", "ivf", "pipe:1"]);
    assert.deepEqual(webcodecsArgs(GAME_URL, "h264"), remuxArgs(GAME_URL, false));
  });
});

describe("fragmented MP4 to WebCodecs", () => {
  const frames = [
    { key: true, data: Buffer.from("key-frame") },
    { key: false, data: Buffer.from("delta-1") },
    { key: false, data: Buffer.from("delta-2"), via: "first" as const },
    { key: true, data: Buffer.from("key-again"), via: "first" as const },
    { key: false, data: Buffer.from("delta-3"), via: "default" as const },
  ];
  const split = (bytes: Buffer, step: number) => {
    const configs: VideoConfig[] = [];
    const samples: VideoSample[] = [];
    const splitter = new FragmentSplitter((c) => configs.push(c), (x) => samples.push(x));
    for (let i = 0; i < bytes.length; i += step) splitter.push(bytes.subarray(i, i + step));
    return { configs, samples };
  };

  test("H.264: the codec and avcC come from the init segment, and every frame keeps its sync flag however the bytes arrive", () => {
    for (const step of [1, 7, 4096]) {
      const { configs, samples } = split(fmp4("avc1", frames), step);
      assert.equal(configs.length, 1);
      assert.equal(configs[0].codec, "avc1.64001f");
      assert.deepEqual([configs[0].width, configs[0].height], [1920, 1080]);
      assert.deepEqual([...configs[0].description!], [1, 0x64, 0x00, 0x1f, 0xff, 0xe0, 0x00]);
      assert.deepEqual(samples.map((x) => [x.key, x.data.toString()]), frames.map((f) => [f.key, f.data.toString()]));
    }
  });

  test("AV1: the codec string carries profile, level, tier and depth, with no description", () => {
    const { configs, samples } = split(fmp4("av01", frames.slice(0, 2)), 4096);
    assert.equal(configs[0].codec, "av01.0.08M.08");
    assert.equal(configs[0].description, undefined);
    assert.deepEqual(samples.map((x) => x.key), [true, false]);
  });

  test("a stream that isn't MP4 is refused", () => {
    const splitter = new FragmentSplitter(() => {}, () => {});
    assert.throws(() => splitter.push(Buffer.from([0, 0, 0, 2, 0x6d, 0x6f, 0x6f, 0x66])), /bad MP4 box size/);
    assert.throws(() => new FragmentSplitter(() => {}, () => {}).push(box("moov", box("trak"))), /no AV1 or H.264 track/);
  });
});

describe("WebCodecs backlog", () => {
  test("a page past the backlog gets nothing, keyframes included, and resumes from the next keyframe once it drains", () => {
    const gate = new KeyframeGate(100);
    const sent = (frames: Array<[boolean, number]>) => frames.map(([key, buffered]) => gate.pass(key, buffered));
    assert.deepEqual(sent([[false, 0], [true, 0], [false, 50]]), [false, true, true]);
    assert.deepEqual(sent([[false, 101], [true, 101], [true, 5000], [false, 101]]), [false, false, false, false]);
    assert.deepEqual(sent([[false, 0], [true, 0], [false, 0]]), [false, true, true]);
  });
});

describe("processes", () => {
  test("refs survive only for the same process", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    await once(child, "spawn");
    const ref = processRef(child.pid!)!;
    assert.ok(alive(ref));
    assert.ok(!alive({ ...ref, start: "0" }));
    assert.ok(descendants(process.pid).some((d) => d.pid === child.pid));
    child.kill();
    await once(child, "exit");
    await sleep(50);
    assert.ok(!alive(ref));
  });
});

describe("start lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "game-stream-lock-"));
  const lock = join(dir, "start.lock");
  after(() => rmSync(dir, { recursive: true, force: true }));

  async function sleeper() {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    await once(child, "spawn");
    return { child, ref: processRef(child.pid!)! };
  }

  async function deadRef() {
    const child = spawn(process.execPath, ["-e", ""]);
    await once(child, "spawn");
    const ref = processRef(child.pid!) ?? { pid: child.pid!, start: "1" };
    await once(child, "exit");
    await sleep(50);
    return ref;
  }

  test("a live holder refuses a second start, and release frees it", async () => {
    const { child, ref } = await sleeper();
    try {
      const release = acquireLock(lock, ref);
      assert.throws(() => acquireLock(lock), (err) => err instanceof LockHeld && err.holder.pid === ref.pid);
      assert.ok(existsSync(lock));
      release();
      assert.ok(!existsSync(lock));
      acquireLock(lock)();
    } finally {
      child.kill();
    }
  });

  test("a dead holder's lock or a corrupt one is taken over", async () => {
    const dead = await deadRef();
    writeFileSync(lock, JSON.stringify(dead) + "\n");
    const release = acquireLock(lock);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
    release();
    writeFileSync(lock, "{");
    acquireLock(lock)();
    assert.ok(!existsSync(lock));
    assert.deepEqual(readdirSync(dir), []);
  });

  test("release leaves another holder's lock alone", async () => {
    const release = acquireLock(lock);
    const { child, ref } = await sleeper();
    try {
      writeFileSync(lock, JSON.stringify(ref) + "\n");
      release();
      assert.ok(existsSync(lock));
    } finally {
      child.kill();
      rmSync(lock, { force: true });
    }
  });

  test("a second `game-stream start` is refused while one holds the lock, and a stale lock starts the listener", async () => {
    const runtime = mkdtempSync(join(tmpdir(), "game-stream-runtime-"));
    const script = new URL("./game-stream.ts", import.meta.url).pathname;
    const env = {
      ...process.env,
      XDG_RUNTIME_DIR: runtime,
      SANDBOX_DISPLAY_DIR: join(runtime, "display"),
      PATH: "/nonexistent",
      WAYLAND_DISPLAY: "wayland-test",
      GAME_STREAM_PORT: "8080",
    };
    const runStart = async () => {
      const child = spawn(process.execPath, [script, "start", "--no-audio"], { env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      child.stderr!.on("data", (d) => (out += d));
      const [code] = (await once(child, "exit")) as [number];
      return { code, out };
    };
    const { child, ref } = await sleeper();
    const streamDir = join(runtime, "game-stream");
    try {
      mkdirSync(streamDir, { recursive: true });
      writeFileSync(join(streamDir, "start.lock"), JSON.stringify(ref) + "\n");
      const held = await runStart();
      assert.equal(held.code, 75, held.out);
      assert.match(held.out, new RegExp(`another game-stream start is running \\(pid ${ref.pid}\\)`));

      writeFileSync(join(streamDir, "start.lock"), JSON.stringify(await deadRef()) + "\n");
      // Whether the listener can bind 8080 here or not, the dead holder's lock no longer stops it.
      const stale = await runStart();
      assert.notEqual(stale.code, 75, stale.out);
      assert.ok(stale.code === 0 ? /Local URL: +http:\/\/127\.0\.0\.1:8080\/#/.test(stale.out) : /listener did not start/.test(stale.out), stale.out);
      assert.ok(!existsSync(join(streamDir, "start.lock")));
    } finally {
      child.kill();
      const status = (() => {
        try {
          return JSON.parse(readFileSync(join(streamDir, "status.json"), "utf8"));
        } catch {
          return null;
        }
      })();
      if (status?.pid) {
        try {
          process.kill(status.pid, "SIGTERM");
        } catch {
          // Gone already.
        }
      }
      await sleep(200);
      rmSync(runtime, { recursive: true, force: true });
    }
  });
});

describe("Orca's Open game stream", () => {
  test("publishes the port and key in the display directory and removes them on stop", () => {
    const dir = mkdtempSync(join(tmpdir(), "game-stream-display-"));
    try {
      publishStream(dir, 8081, "k".repeat(32));
      const file = join(dir, "game-stream.json");
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { port: 8081, token: "k".repeat(32) });
      assert.equal(statSync(file).mode & 0o777, 0o600);
      unpublishStream(dir);
      assert.ok(!existsSync(file));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does nothing without the launcher's display directory", () => {
    const dir = join(tmpdir(), `game-stream-missing-${process.pid}`);
    publishStream(dir, 8080, "k".repeat(32));
    assert.ok(!existsSync(dir));
    unpublishStream(dir);
  });
});

describe("listener", () => {
  const dir = mkdtempSync(join(tmpdir(), "game-stream-test-"));
  const displayDir = join(dir, "display");
  mkdirSync(displayDir);
  const log = (name: string) => join(dir, `${name}.log`);
  const lines = (name: string) => (existsSync(log(name)) ? readFileSync(log(name), "utf8").split("\n").filter(Boolean) : []);
  const node = process.execPath;
  let server: ChildProcess;
  let serverLog = "";
  let port: number;
  let token: string;

  const write = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!${node}\n${body}`);
    chmodSync(file, 0o755);
    return file;
  };
  // Takes its time to stop once the test writes the slow-stop file, so a page can arrive during teardown.
  const slowStop = join(dir, "slow-stop");
  const fakeBridge = write(
    "bridge.mjs",
    `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(log("started"))}, "bridge\\n");
const cursor = process.argv.includes("--cursor");
process.stderr.write("wl-input-bridge: ready" + (cursor ? " with cursor" : "") + "\\n");
if (cursor) process.stdout.write("image 2 2 0 0 QUJD\\nat 5 6 0\\n");
process.stdin.on("data", (d) => {
  appendFileSync(${JSON.stringify(log("bridge"))}, d);
  if (cursor) for (const m of String(d).matchAll(/^m \\S+ \\S+ (\\d+)$/gm)) process.stdout.write("at 9 9 " + m[1] + "\\n");
});
process.on("SIGTERM", () => {
  appendFileSync(${JSON.stringify(log("stops"))}, "bridge\\n");
  setTimeout(() => process.exit(0), existsSync(${JSON.stringify(slowStop)}) ? 800 : 0);
});
`,
  );
  const fakeStill = write(
    "still.mjs",
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log("still"))}, process.argv.slice(2).join(" ") + "\\n");
const record = (kind, body) => { const h = Buffer.alloc(5); h.write(kind); h.writeUInt32BE(body.length, 1); return Buffer.concat([h, body]); };
const start = () => process.stdout.write(Buffer.concat([record("S", Buffer.from([5, 0, 3, 32])), record("P", Buffer.from("rectrectPNG"))]));
start();
process.stdin.on("data", start);
process.on("SIGTERM", () => process.exit(0));
`,
  );
  // Setting takes a moment; what was set lands in one file, and the watcher reports each change of the other.
  const setFile = join(dir, "clipboard-set");
  const copied = join(dir, "clipboard-copied");
  // The watcher must never read half of a long text.
  const copy = (text: string) => {
    writeFileSync(`${copied}.new`, text);
    renameSync(`${copied}.new`, copied);
  };
  const fakeClipboardSet = write(
    "clipboard-set.mjs",
    `import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const text = readFileSync(0, "utf8");
setTimeout(() => {
  writeFileSync(${JSON.stringify(setFile)}, text);
  appendFileSync(${JSON.stringify(log("bridge"))}, "clipboard set\\n");
  writeFileSync(${JSON.stringify(`${copied}.set`)}, text);
  renameSync(${JSON.stringify(`${copied}.set`)}, ${JSON.stringify(copied)});
}, 150);
setInterval(() => {}, 1000);
process.on("SIGTERM", () => { appendFileSync(${JSON.stringify(log("watch"))}, "let go\\n"); process.exit(0); });
`,
  );
  const fakeClipboardWatch = write(
    "clipboard-watch.mjs",
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log("watch"))}, "on\\n");
const read = () => { try { return readFileSync(${JSON.stringify(copied)}); } catch { return Buffer.alloc(0); } };
let last = null;
setInterval(() => {
  const now = read();
  if (last && now.equals(last)) return;
  last = now;
  process.stdout.write((now.includes("password") ? "sensitive " : "data ") + now.toString("base64") + "\\n");
}, 20);
process.on("SIGTERM", () => { appendFileSync(${JSON.stringify(log("watch"))}, "off\\n"); process.exit(0); });
`,
  );
  const filesDir = join(dir, "files");
  // Announces a publisher once an encoder sends on its RTSP port, as a bare connection doesn't publish, and answers WHEP.
  const audioGone = join(dir, "audio-gone");
  const fakeMediamtx = write(
    "mediamtx.mjs",
    `import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
appendFileSync(${JSON.stringify(log("started"))}, "mediamtx\\n");
const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const auth = "Basic " + Buffer.from(config.authInternalUsers[0].user + ":" + config.authInternalUsers[0].pass).toString("base64");
let publishers = 0;
net.createServer((s) => {
  s.once("data", () => {
    publishers++;
    console.log("INF [RTSP] [session 0a] is publishing to path 'game'");
    console.log("INF [RTSP] [session 0b] is publishing to path 'game-audio'");
    s.on("close", () => publishers--);
  });
  s.on("error", () => {});
}).listen(Number(config.rtspAddress.split(":")[1]), "127.0.0.1");
setInterval(() => {
  if (!existsSync(${JSON.stringify(audioGone)})) return;
  rmSync(${JSON.stringify(audioGone)}, { force: true });
  console.log("INF [RTSP] [session 0b] destroyed: not in use");
}, 20);
http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    appendFileSync(${JSON.stringify(log("whep"))}, req.method + " " + req.url + " " + (req.headers.authorization === auth) + "\\n");
    if (req.headers.authorization !== auth) { res.writeHead(401); res.end(); return; }
    if (req.method === "POST" && (req.url === "/game/whep" || req.url === "/game-audio/whep")) {
      if (!publishers) { res.writeHead(404); res.end("no stream"); return; }
      res.writeHead(201, { location: req.url === "/game/whep" ? "/game/whep/abc" : "/game-audio/whep/def" });
      res.end("answer-for:" + body);
      return;
    }
    res.writeHead(200); res.end();
  });
}).listen(Number(config.webrtcAddress.split(":")[1]), "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`,
  );
  // Stands in for \`game-stream encode\`: connects to the RTSP port named in its inputs, and exits
  // cleanly, as wf-recorder does when its output changes size, once the test writes the clean-exit file.
  const cleanExit = join(dir, "clean-exit");
  // Stands in for the remux: writes a fragmented MP4 of three frames and waits to be stopped.
  const remuxFile = join(dir, "remux.mp4");
  writeFileSync(remuxFile, fmp4("avc1", [{ key: false, data: Buffer.from("orphan") }, { key: true, data: Buffer.from("key") }, { key: false, data: Buffer.from("delta") }]));
  const ivfFile = join(dir, "remux.ivf");
  writeFileSync(ivfFile, ivf([AV1_INTER, AV1_KEY, AV1_INTER]));
  const fakeFfmpeg = write(
    "ffmpeg.mjs",
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log("ffmpeg"))}, process.argv.slice(2).join(" ") + "\\n");
process.stdout.write(readFileSync(process.argv.includes("ivf") ? ${JSON.stringify(ivfFile)} : ${JSON.stringify(remuxFile)}));
setInterval(() => {}, 1000);
process.on("SIGTERM", () => process.exit(0));
`,
  );
  const failNvenc = join(dir, "fail-nvenc");
  const fakeEncode = write(
    "encode.mjs",
    `import { appendFileSync, existsSync, rmSync } from "node:fs";
import net from "node:net";
const i = JSON.parse(process.argv[2]);
appendFileSync(${JSON.stringify(log("encoders"))}, i.encoder + "\\n");
appendFileSync(${JSON.stringify(log("cursors"))}, i.cursor + "\\n");
if (i.encoder.endsWith("_nvenc") && existsSync(${JSON.stringify(failNvenc)})) process.exit(1);
const url = new URL(i.rtspUrl);
const s = net.connect(Number(url.port), "127.0.0.1", () => s.write("RECORD\\n"));
s.on("error", () => process.exit(1));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {
  if (!existsSync(${JSON.stringify(cleanExit)})) return;
  rmSync(${JSON.stringify(cleanExit)}, { force: true });
  process.exit(0);
}, 20);
`,
  );
  async function upgrade(path: string, headers: Record<string, string>): Promise<{ socket: net.Socket; status: number; rest: Buffer }> {
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    const all: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
      "Sec-WebSocket-Version": "13",
      ...headers,
    };
    const head = [`GET ${path} HTTP/1.1`, ...Object.entries(all).map(([k, v]) => `${k}: ${v}`)];
    socket.write(head.join("\r\n") + "\r\n\r\n");
    let buf = Buffer.alloc(0);
    while (!buf.includes("\r\n\r\n")) {
      const [chunk] = (await once(socket, "data")) as [Buffer];
      buf = Buffer.concat([buf, chunk]);
    }
    const end = buf.indexOf("\r\n\r\n") + 4;
    return { socket, status: Number(buf.toString().split(" ")[1]), rest: buf.subarray(end) };
  }

  // Text frames from the server, parsed as JSON, as they arrive.
  function messages(socket: net.Socket, rest: Buffer) {
    const seen: Array<{ type: string; [k: string]: unknown }> = [];
    let buf = rest;
    const take = () => {
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        if (buf.length < off + len) return;
        if ((buf[0] & 0x0f) === 1) seen.push(JSON.parse(buf.subarray(off, off + len).toString()));
        else if ((buf[0] & 0x0f) === 2) seen.push({ type: "binary", data: Buffer.from(buf.subarray(off, off + len)) });
        buf = buf.subarray(off + len);
      }
    };
    take();
    socket.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      take();
    });
    return seen;
  }

  const failSize = join(dir, "fail-size");
  // With the sway file the display is a 60 Hz sway output, which the stream raises; with fail-port activation fails after that.
  const swayOutput = join(dir, "sway");
  const failPort = join(dir, "fail-port");
  const send = (socket: net.Socket, value: object | string) =>
    socket.write(masked(0x1, Buffer.from(typeof value === "string" ? value : JSON.stringify(value))));
  const origin = () => ({ Origin: `http://127.0.0.1:${port}` });
  const status = () => JSON.parse(readFileSync(join(dir, "state", "status.json"), "utf8"));
  const control = (method: string, path: string) =>
    new Promise<string>((resolve, reject) => {
      const req = http.request({ socketPath: join(dir, "state", "control.sock"), method, path }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve(body));
      });
      req.on("error", reject);
      req.end();
    });
  const mediaStarts = () => lines("started").filter((l) => l === "mediamtx").length;
  async function waitFor(check: () => boolean, ms = 5000) {
    for (let i = 0; i < ms / 50 && !check(); i++) await sleep(50);
    assert.ok(check());
  }

  before(async () => {
    const probe = net.createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    port = (probe.address() as net.AddressInfo).port;
    probe.close();
    mkdirSync(join(dir, "state"), { mode: 0o700 });
    const config = {
      port,
      stateDir: join(dir, "state"),
      displayDir,
      player: new URL("./player.html", import.meta.url).pathname,
      filesDir,
      candidateIp: "172.22.0.2",
      webrtcPort: 8555,
      idleMs: 400,
      encoderHealthyMs: 300,
      nvenc: true,
      tools: { mediamtx: fakeMediamtx, ffmpeg: fakeFfmpeg, bridge: fakeBridge, still: fakeStill, clipboardSet: [fakeClipboardSet], clipboardWatch: [fakeClipboardWatch], encode: [node, fakeEncode] },
    };
    const harness = join(dir, "harness.mjs");
    writeFileSync(
      harness,
      `import { appendFileSync, existsSync } from "node:fs";
import { serve, freeLoopbackPort } from ${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)};
const note = (what) => appendFileSync(${JSON.stringify(log("platform"))}, what + "\\n");
let up = false;
let sway = { width: 1280, height: 800, hz: 60, scale: 1 };
await serve(${JSON.stringify(config)}, {
  outputs: async () => {
    if (existsSync(${JSON.stringify(swayOutput)})) return [{ compositor: "sway", display: "wayland-1", name: "HEADLESS-1", width: sway.width, height: sway.height, scale: sway.scale, refresh: sway.hz * 1000, focused: true }];
    return up ? [{ compositor: "hyprland", display: "hyprland-1", name: "NESTED-1", width: 1920, height: 1080, focused: true }] : [];
  },
  displayUp: async () => { note("display up"); up = true; },
  audioSource: async () => "sandbox-speaker.monitor",
  windows: async () => 0,
  setMode: async (o, m, scale) => {
    note("mode " + o + " " + m + " scale " + scale);
    const [, width, height, hz] = /^(\\d+)x(\\d+)@([0-9.]+)Hz$/.exec(m);
    sway = { width: Number(width), height: Number(height), hz: Math.round(Number(hz)), scale };
  },
  outputSize: async () => {
    if (existsSync(${JSON.stringify(failSize)})) throw new Error("the compositor did not answer");
    return existsSync(${JSON.stringify(swayOutput)}) ? { width: sway.width, height: sway.height, scale: sway.scale } : null;
  },
  freePort: async () => {
    if (existsSync(${JSON.stringify(failPort)})) throw new Error("no free port");
    return freeLoopbackPort();
  },
});
process.exit(0);
`,
    );
    server = spawn(node, [harness], { stdio: ["ignore", "inherit", "pipe"] });
    server.stderr!.on("data", (d: Buffer) => (serverLog += d));
    await waitFor(() => {
      try {
        return status().listening && status().port === port;
      } catch {
        return false;
      }
    });
    token = readFileSync(join(dir, "state", "key"), "utf8").trim();
  });

  after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("idle, it serves the page and its id and starts nothing", async () => {
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.match(await page.text(), /<title>Game Stream<\/title>/);
    const id = await fetch(`http://127.0.0.1:${port}/game-stream-id`);
    const body = await id.text();
    assert.equal(body, streamId(token));
    assert.ok(!body.includes(token));
    for (const path of ["/api/streams", "/game/whep", "/health"]) assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, path);
    assert.deepEqual(JSON.parse(readFileSync(join(displayDir, "game-stream.json"), "utf8")), { port, token });
    assert.equal(status().active, false);
    assert.deepEqual(status().children, []);
    assert.deepEqual(lines("started"), []);
  });

  test("refused upgrades never start anything", async () => {
    for (const [path, headers] of [
      ["/input", origin()],
      [`/input?token=wrong`, origin()],
      [`/input?token=${token}`, {}],
      [`/input?token=${token}`, { Origin: "http://evil.example" }],
      [`/media?token=wrong`, origin()],
      [`/media?token=${token}`, { Origin: "null" }],
    ] as const) {
      const { socket, status: code } = await upgrade(path, headers);
      assert.equal(code, 403, path);
      socket.destroy();
    }
    await sleep(200);
    assert.deepEqual(lines("started"), []);
    assert.deepEqual(lines("platform"), []);
    assert.equal(status().active, false);
  });

  test("a viewer brings up the display, media server, bridge and an AV1 NVENC encoder", async () => {
    const input = await upgrade(`/input?token=${token}`, origin());
    assert.equal(input.status, 101);
    const inputSeen = messages(input.socket, input.rest);
    const media = await upgrade(`/media?token=${token}`, origin());
    assert.equal(media.status, 101);
    const seen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["av1", "h264"] });
    await waitFor(() => seen.some((m) => m.type === "stream"));
    const stream = seen.find((m) => m.type === "stream")!;
    assert.equal(stream.encoder, "av1_nvenc");
    assert.equal(stream.codec, "av1");
    assert.equal(stream.announced, false);
    assert.deepEqual(lines("platform"), ["display up"]);
    assert.deepEqual(lines("started").sort(), ["bridge", "mediamtx"]);
    assert.deepEqual(lines("encoders"), ["av1_nvenc"]);
    await waitFor(() => inputSeen.some((m) => m.type === "hello"));
    assert.equal(inputSeen.find((m) => m.type === "hello")!.output, "NESTED-1");

    assert.equal(stream.audio, true);
    assert.equal(stream.mime, 'video/mp4; codecs="av01.0.13M.08,opus"');
    assert.equal(status().fps, 60);
    send(media.socket, { type: "webrtc/offer", track: "video", sdp: "v=0 offer" });
    await waitFor(() => seen.some((m) => m.type === "webrtc/answer"));
    assert.equal(seen.find((m) => m.type === "webrtc/answer")!.sdp, "answer-for:v=0 offer");
    assert.deepEqual(lines("whep"), ["POST /game/whep true"]);
    // Audio gets its own WHEP session on its own path.
    send(media.socket, { type: "webrtc/offer", track: "audio", sdp: "v=0 audio" });
    await waitFor(() => seen.some((m) => m.type === "webrtc/answer" && m.track === "audio"));
    assert.equal(seen.find((m) => m.track === "audio")!.sdp, "answer-for:v=0 audio");
    assert.deepEqual(lines("whep"), ["POST /game/whep true", "POST /game-audio/whep true"]);

    // Input reaches the bridge only rebuilt from parsed numbers.
    send(input.socket, "k 30 1\nk 30 1; reboot\nb 272 1\nm 1.50 2 1\n");
    await waitFor(() => lines("bridge").includes("m 1.5 2 1"));
    assert.deepEqual(lines("bridge"), ["k 30 1", "b 272 1", "m 1.5 2 1"]);

    // A viewer without AV1 moves everyone to H.264 NVENC.
    const second = await upgrade(`/media?token=${token}`, origin());
    const secondSeen = messages(second.socket, second.rest);
    send(second.socket, { type: "hello", codecs: ["h264"] });
    await waitFor(() => secondSeen.some((m) => m.type === "stream"));
    assert.equal(secondSeen.find((m) => m.type === "stream")!.encoder, "h264_nvenc");
    await waitFor(() => seen.some((m) => m.type === "reconnect"));
    assert.deepEqual(lines("encoders"), ["av1_nvenc", "h264_nvenc"]);

    media.socket.destroy();
    second.socket.destroy();
    input.socket.destroy();
    await waitFor(() => lines("bridge").at(-1) === "r");
    await waitFor(() => lines("whep").includes("DELETE /game/whep/abc true") && lines("whep").includes("DELETE /game-audio/whep/def true"));
    // Everything stops once the last page has been gone for the idle time.
    await waitFor(() => status().active === false && status().children.length === 0);
    assert.equal(status().encoder, null);
  });

  test("once the audio publisher is gone, a page's MSE stream leaves the sound out", async () => {
    const first = await upgrade(`/media?token=${token}`, origin());
    const seen = messages(first.socket, first.rest);
    send(first.socket, { type: "hello", codecs: ["av1", "h264"] });
    await waitFor(() => seen.some((m) => m.type === "stream"));
    assert.equal(seen.find((m) => m.type === "stream")!.mime, 'video/mp4; codecs="av01.0.13M.08,opus"');
    writeFileSync(audioGone, "");
    await waitFor(() => !existsSync(audioGone));
    const second = await upgrade(`/media?token=${token}`, origin());
    const later = messages(second.socket, second.rest);
    send(second.socket, { type: "hello", codecs: ["av1", "h264"] });
    await waitFor(() => later.some((m) => m.type === "stream"));
    assert.equal(later.find((m) => m.type === "stream")!.mime, 'video/mp4; codecs="av01.0.13M.08"');
    first.socket.destroy();
    second.socket.destroy();
    await waitFor(() => status().active === false);
  });

  test("a WebCodecs page gets the codec, then one binary message per frame from the first keyframe, and its sound over WebRTC", async () => {
    const media = await upgrade(`/media?token=${token}`, origin());
    const seen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["h264"] });
    await waitFor(() => seen.some((m) => m.type === "stream"));
    send(media.socket, { type: "webcodecs" });
    await waitFor(() => seen.filter((m) => m.type === "binary").length === 2);
    const config = seen.find((m) => m.type === "webcodecs/config")!;
    assert.equal(config.codec, "avc1.64001f");
    assert.equal(Buffer.from(String(config.description), "base64").length, 7);
    const binary = seen.filter((m) => m.type === "binary").map((m) => m.data as Buffer);
    assert.deepEqual(binary.map((b) => [b[0], b.subarray(1).toString()]), [[1, "key"], [0, "delta"]]);
    assert.ok(!lines("ffmpeg").at(-1)!.includes("/game-audio"));
    // Video stays on the WebSocket; audio still gets its WHEP session.
    const wheps = lines("whep").length;
    send(media.socket, { type: "webrtc/offer", track: "video", sdp: "v=0 video" });
    send(media.socket, { type: "webrtc/offer", track: "audio", sdp: "v=0 audio" });
    await waitFor(() => seen.some((m) => m.type === "webrtc/answer"));
    assert.deepEqual(lines("whep").slice(wheps), ["POST /game-audio/whep true"]);
    assert.equal(seen.filter((m) => m.type === "webrtc/answer").length, 1);
    media.socket.destroy();
    await waitFor(() => status().active === false && status().children.length === 0);
  });

  test("an AV1 WebCodecs page gets IVF frames from the first keyframe", async () => {
    const media = await upgrade(`/media?token=${token}`, origin());
    const seen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["av1", "h264"] });
    await waitFor(() => seen.some((m) => m.type === "stream"));
    send(media.socket, { type: "webcodecs" });
    await waitFor(() => seen.filter((m) => m.type === "binary").length === 2);
    assert.deepEqual(seen.find((m) => m.type === "webcodecs/config"), { type: "webcodecs/config", codec: "av01.0.13M.08", width: 1920, height: 1080, description: null });
    const binary = seen.filter((m) => m.type === "binary").map((m) => m.data as Buffer);
    assert.deepEqual(binary.map((b) => b[0]), [1, 0]);
    assert.deepEqual(binary[0].subarray(1), AV1_KEY);
    assert.match(lines("ffmpeg").at(-1)!, / -f ivf pipe:1$/);
    media.socket.destroy();
    await waitFor(() => status().active === false && status().children.length === 0);
  });

  test("a WebCodecs request with no encoder running gets an error", async () => {
    const media = await upgrade(`/media?token=${token}`, origin());
    const seen = messages(media.socket, media.rest);
    send(media.socket, { type: "webcodecs" });
    await waitFor(() => seen.some((m) => m.type === "error"));
    assert.match(String(seen.find((m) => m.type === "error")!.value), /no encoder is running/);
    assert.ok(!seen.some((m) => m.type === "webcodecs/config" || m.type === "binary"));
    media.socket.destroy();
    await waitFor(() => status().active === false && status().children.length === 0);
  });

  test("an activation that fails after raising a sway output's refresh puts it back", async () => {
    writeFileSync(swayOutput, "");
    writeFileSync(failPort, "");
    const before = lines("platform").length;
    const media = await upgrade(`/media?token=${token}`, origin());
    const seen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["h264"] });
    await waitFor(() => seen.some((m) => m.type === "error"));
    assert.match(String(seen.find((m) => m.type === "error")!.value), /no free port/);
    assert.deepEqual(lines("platform").slice(before), ["mode HEADLESS-1 1280x800@120Hz scale 1", "mode HEADLESS-1 1280x800@60.000Hz scale 1"]);
    media.socket.destroy();
    rmSync(failPort);
    rmSync(swayOutput);
    await waitFor(() => status().active === false && status().children.length === 0);
  });

  test("when both NVENC codecs fail it falls back to x264", async () => {
    writeFileSync(failNvenc, "");
    const media = await upgrade(`/media?token=${token}`, origin());
    const seen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["av1", "h264"] });
    await waitFor(() => seen.some((m) => m.type === "stream"), 8000);
    const stream = seen.find((m) => m.type === "stream")!;
    assert.equal(stream.encoder, "libx264");
    assert.match(String(stream.note), /av1_nvenc: did not start; h264_nvenc: did not start/);
    assert.equal(lines("encoders").at(-1), "libx264");
    media.socket.destroy();
    rmSync(failNvenc);
    await waitFor(() => status().active === false);
  });

  test("an encoder that exits cleanly or after a healthy run restarts instead of going down the ladder", async () => {
    const input = await upgrade(`/input?token=${token}`, origin());
    const encoders = lines("encoders").length;
    let media = await upgrade(`/media?token=${token}`, origin());
    let seen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["av1", "h264"] });
    await waitFor(() => seen.some((m) => m.type === "stream"));
    assert.equal(seen.find((m) => m.type === "stream")!.encoder, "av1_nvenc");
    // A clean exit right after starting, then two more after it has run a while, as repeated mode changes do.
    for (const pause of [0, 500, 500]) {
      await sleep(pause);
      writeFileSync(cleanExit, "");
      await waitFor(() => seen.some((m) => m.type === "reconnect"));
      media.socket.destroy();
      media = await upgrade(`/media?token=${token}`, origin());
      seen = messages(media.socket, media.rest);
      send(media.socket, { type: "hello", codecs: ["av1", "h264"] });
      await waitFor(() => seen.some((m) => m.type === "stream"));
      assert.equal(seen.find((m) => m.type === "stream")!.encoder, "av1_nvenc");
      assert.equal(seen.find((m) => m.type === "stream")!.note, null);
    }
    assert.deepEqual(lines("encoders").slice(encoders), Array(4).fill("av1_nvenc"));
    media.socket.destroy();
    input.socket.destroy();
    await waitFor(() => status().active === false);
  });

  test("a restarted encoder that exits again before it settles goes down the ladder", async () => {
    const input = await upgrade(`/input?token=${token}`, origin());
    const encoders = lines("encoders").length;
    let media = await upgrade(`/media?token=${token}`, origin());
    let seen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["av1", "h264"] });
    await waitFor(() => seen.some((m) => m.type === "stream"));
    const expected = ["av1_nvenc", "av1_nvenc", "h264_nvenc"];
    for (const next of expected.slice(1)) {
      writeFileSync(cleanExit, "");
      await waitFor(() => seen.some((m) => m.type === "reconnect"));
      media.socket.destroy();
      media = await upgrade(`/media?token=${token}`, origin());
      seen = messages(media.socket, media.rest);
      send(media.socket, { type: "hello", codecs: ["av1", "h264"] });
      await waitFor(() => seen.some((m) => m.type === "stream"));
      assert.equal(seen.find((m) => m.type === "stream")!.encoder, next);
    }
    assert.deepEqual(lines("encoders").slice(encoders), expected);
    media.socket.destroy();
    input.socket.destroy();
    await waitFor(() => status().active === false);
  });

  test("a page whose setup fails gets an error and the listener stays up", async () => {
    writeFileSync(failSize, "");
    const input = await upgrade(`/input?token=${token}`, origin());
    const seen = messages(input.socket, input.rest);
    await waitFor(() => seen.some((m) => m.type === "error"));
    assert.match(String(seen.find((m) => m.type === "error")!.value), /compositor did not answer/);
    rmSync(failSize);
    input.socket.destroy();
    await sleep(200);
    assert.equal(server.exitCode, null);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
    await waitFor(() => status().active === false);
  });

  test("stop ends the stream, rotates the key and republishes it; the old key is refused", async () => {
    assert.match(await control("POST", "/announce"), /"ok":true/);
    assert.equal(status().announced, true);
    const input = await upgrade(`/input?token=${token}`, origin());
    const closed = once(input.socket, "close");
    await waitFor(() => status().active === true);
    assert.match(await control("POST", "/stop"), /"ok":true/);
    await closed;
    const fresh = readFileSync(join(dir, "state", "key"), "utf8").trim();
    assert.notEqual(fresh, token);
    assert.deepEqual(JSON.parse(readFileSync(join(displayDir, "game-stream.json"), "utf8")), { port, token: fresh });
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/game-stream-id`)).text(), streamId(fresh));
    assert.equal(status().announced, false);
    assert.equal(status().active, false);
    const old = await upgrade(`/input?token=${token}`, origin());
    assert.equal(old.status, 403);
    old.socket.destroy();
    token = fresh;
  });

  test("a page that arrives while the pipeline goes down waits for it and gets a whole new one", async () => {
    writeFileSync(slowStop, "");
    const stops = lines("stops").length;
    const starts = mediaStarts();
    const first = await upgrade(`/input?token=${token}`, origin());
    await waitFor(() => status().active === true);
    first.socket.destroy();
    await waitFor(() => lines("stops").length > stops);
    const second = await upgrade(`/input?token=${token}`, origin());
    assert.equal(second.status, 101);
    const seen = messages(second.socket, second.rest);
    await waitFor(() => seen.some((m) => m.type === "hello"));
    await waitFor(() => mediaStarts() === starts + 2);
    // Past the slow stop, so an old teardown still running would have cleared the new pipeline's state by now.
    await sleep(1200);
    assert.equal(status().active, true);
    assert.equal(status().output, "NESTED-1");
    assert.ok(existsSync(join(dir, "state", "mediamtx.yml")));
    second.socket.destroy();
    rmSync(slowStop);
    await waitFor(() => status().active === false);
  });

  test("a page retrying with the old key while stop tears down is refused, and nothing starts again", async () => {
    writeFileSync(slowStop, "");
    const input = await upgrade(`/input?token=${token}`, origin());
    const closed = once(input.socket, "close");
    await waitFor(() => status().active === true);
    const stops = lines("stops").length;
    const starts = mediaStarts();
    const stopped = control("POST", "/stop");
    await waitFor(() => lines("stops").length > stops);
    for (const path of ["/input", "/media"]) {
      const retry = await upgrade(`${path}?token=${token}`, origin());
      assert.equal(retry.status, 403, path);
      retry.socket.destroy();
    }
    assert.match(await stopped, /"ok":true/);
    await closed;
    await sleep(300);
    assert.equal(status().active, false);
    assert.equal(mediaStarts(), starts);
    assert.equal(existsSync(join(dir, "state", "mediamtx.yml")), false);
    token = readFileSync(join(dir, "state", "key"), "utf8").trim();
    rmSync(slowStop);
  });

  test("a page that authenticated before stop and waits out an idle teardown starts nothing after it", async () => {
    writeFileSync(slowStop, "");
    const starts = mediaStarts();
    const first = await upgrade(`/input?token=${token}`, origin());
    await waitFor(() => status().active === true);
    const stops = lines("stops").length;
    first.socket.destroy();
    await waitFor(() => lines("stops").length > stops);
    const waiting = await upgrade(`/input?token=${token}`, origin());
    assert.equal(waiting.status, 101);
    const closed = once(waiting.socket, "close");
    assert.match(await control("POST", "/stop"), /"ok":true/);
    await closed;
    // Past the slow stop, so a pipeline brought up for the waiting page would have started by now.
    await sleep(1200);
    assert.equal(mediaStarts(), starts + 1);
    assert.equal(status().active, false);
    assert.equal(existsSync(join(dir, "state", "mediamtx.yml")), false);
    token = readFileSync(join(dir, "state", "key"), "utf8").trim();
    rmSync(slowStop);
  });

  async function raw(request: string, reset = false): Promise<string> {
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(request);
    if (reset) {
      socket.resetAndDestroy();
      return "";
    }
    let text = "";
    socket.on("data", (d) => (text += d.toString()));
    await Promise.race([once(socket, "close"), sleep(2000)]);
    socket.destroy();
    return text;
  }

  test("a page on sway gets its size, the cursor and sharp patches, and the output goes back as it was", async () => {
    writeFileSync(swayOutput, "");
    const before = lines("platform").length;
    const input = await upgrade(`/input?token=${token}`, origin());
    const seen = messages(input.socket, input.rest);
    // Sizes from a window being dragged: only the last before the pipeline is up counts.
    send(input.socket, "F 1000 700 1\n");
    send(input.socket, "F 2561 1301 1.5\n");
    await waitFor(() => seen.some((m) => m.type === "hello"));
    const hello = seen.find((m) => m.type === "hello")!;
    assert.deepEqual(hello.size, { width: 2560, height: 1300, scale: 1.5 });
    assert.deepEqual(lines("platform").slice(before), ["mode HEADLESS-1 1280x800@120Hz scale 1", "mode HEADLESS-1 2560x1300@120Hz scale 1.5"]);
    assert.deepEqual(hello.files, { dir: filesDir, max: 512 * 1024 * 1024 });
    await waitFor(() => seen.some((m) => m.type === "cursor/image") && seen.some((m) => m.type === "cursor/at"));
    assert.deepEqual(seen.find((m) => m.type === "cursor/image"), { type: "cursor/image", width: 2, height: 2, hotX: 0, hotY: 0, png: "QUJD" });
    send(input.socket, `m 3 4 ${(hello.motion as number) + 1}`);
    await waitFor(() => seen.some((m) => m.type === "cursor/at" && m.seq === (hello.motion as number) + 1));

    const media = await upgrade(`/media?token=${token}`, origin());
    const mediaSeen = messages(media.socket, media.rest);
    send(media.socket, { type: "hello", codecs: ["av1"] });
    await waitFor(() => mediaSeen.some((m) => m.type === "stream"));
    assert.equal(mediaSeen.find((m) => m.type === "stream")!.localCursor, true);
    assert.equal(lines("cursors").at(-1), "false");

    const still = await upgrade(`/still?token=${token}`, origin());
    const patches = messages(still.socket, still.rest);
    await waitFor(() => patches.length >= 2);
    assert.deepEqual(patches.slice(0, 2).map((m) => (m.data as Buffer).toString("latin1")), ["S\x05\x00\x03\x20", "PrectrectPNG"]);
    assert.equal(lines("still").at(-1), "--output HEADLESS-1");
    assert.equal(status().localCursor, true);

    // The size it already has changes nothing, and the next one still counts.
    send(input.socket, "F 2561 1301 1.5\n");
    await waitFor(() => seen.some((m) => m.type === "resized"));
    const starts = lines("encoders").length;
    send(input.socket, [1100, 1200, 1300, 1400].map((width) => `F ${width} 700 1\n`).join(""));
    await waitFor(() => seen.some((m) => m.type === "resized" && (m.size as { width: number }).width === 1400));
    assert.ok(lines("encoders").length - starts <= 2, "sizes in a burst replace each other");
    await waitFor(() => mediaSeen.some((m) => m.type === "reconnect"));

    for (const page of [still, media, input]) page.socket.destroy();
    await waitFor(() => status().active === false && status().children.length === 0);
    await waitFor(() => lines("platform").at(-1) === "mode HEADLESS-1 1280x800@60.000Hz scale 1");
    rmSync(swayOutput);
  });

  test("clipboard text moves only with the switch on, and a paste is set before the keys that use it", async () => {
    copy("copied before");
    const input = await upgrade(`/input?token=${token}`, origin());
    const seen = messages(input.socket, input.rest);
    await waitFor(() => seen.some((m) => m.type === "hello"));
    const texts = () => seen.filter((m) => m.type === "clipboard").map((m) => m.text);

    send(input.socket, "T\nwhile off");
    send(input.socket, "k 47 1\n");
    await waitFor(() => lines("bridge").at(-1) === "k 47 1");
    assert.ok(!existsSync(setFile));
    assert.deepEqual(lines("watch"), []);

    send(input.socket, "C 1\n");
    await waitFor(() => lines("watch").length === 1);
    await sleep(200);
    assert.deepEqual(texts(), [], "what was copied before the switch stays");
    copy("from the sandbox\nsecond line ✓");
    await waitFor(() => texts().length === 1);
    assert.deepEqual(texts(), ["from the sandbox\nsecond line ✓"]);

    const from = lines("bridge").length;
    send(input.socket, "T\nsecret-from-device\nline two");
    send(input.socket, "k 47 1\nk 47 0\n");
    await waitFor(() => lines("bridge").at(-1) === "k 47 0");
    assert.deepEqual(lines("bridge").slice(from), ["clipboard set", "k 47 1", "k 47 0"]);
    assert.equal(readFileSync(setFile, "utf8"), "secret-from-device\nline two");
    await sleep(200);
    assert.equal(texts().length, 1, "the page's own text isn't sent back");

    await sleep(1500);
    copy("password of an agent");
    await sleep(200);
    assert.equal(texts().length, 1, "marked text stays unless the page's own input copied it");
    send(input.socket, "k 46 1\nk 46 0\n");
    copy("password the page copied");
    await waitFor(() => texts().length === 2);

    copy("x".repeat(1024 * 1024 + 1));
    await waitFor(() => seen.some((m) => m.type === "clipboard/too-big"));
    assert.equal(texts().length, 2);

    send(input.socket, "C 0\n");
    await waitFor(() => lines("watch").includes("off") && lines("watch").includes("let go"));
    copy("copied after");
    await sleep(100);
    assert.equal(texts().length, 2);
    input.socket.destroy();
    await waitFor(() => status().active === false && status().children.length === 0);
    for (const text of ["secret-from-device", "from the sandbox", "while off", "password"]) assert.ok(!serverLog.includes(text), text);
  });

  test("files need the key, keep to their folder and never start the stream", async () => {
    const base = `http://127.0.0.1:${port}`;
    const keyed = (extra: Record<string, string> = {}) => ({ "x-game-stream-key": token, ...extra });
    const starts = lines("started").length;
    for (const headers of [{}, { "x-game-stream-key": "wrong" }, keyed({ origin: "http://evil.example" })] as Record<string, string>[]) {
      assert.equal((await fetch(`${base}/files`, { headers })).status, 403);
      assert.equal((await fetch(`${base}/files/a.txt`, { method: "PUT", headers, body: "x" })).status, 403);
      assert.equal((await fetch(`${base}/files/a.txt`, { method: "POST", headers })).status, 403);
    }
    // The key counts only in the header, so it stays out of addresses.
    assert.equal((await fetch(`${base}/files?token=${token}`)).status, 403);

    const put = (name: string, body: string) => fetch(`${base}/files/${name}`, { method: "PUT", headers: keyed(), body });
    const saved = await put("private-name.txt", "private-contents");
    assert.equal(saved.status, 201);
    assert.equal(((await saved.json()) as { name: string }).name, "private-name.txt");
    assert.equal(readFileSync(join(filesDir, "private-name.txt"), "utf8"), "private-contents");
    for (const name of ["..%2F..%2Fescape", "%2Fetc%2Fpasswd", "..", "%2e%2e%2fescape", ".bashrc", "a%00b", "%E0%A4%A", "a%5Cb"]) {
      const res = await put(name, "bad");
      assert.ok(res.status === 400 || res.status === 404, `${name}: ${res.status}`);
    }
    assert.match(await raw(`PUT /files/../../escape HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nx-game-stream-key: ${token}\r\nContent-Length: 3\r\n\r\nbad`), /^HTTP\/1\.1 404/);
    assert.deepEqual(readdirSync(filesDir), ["private-name.txt"]);
    assert.ok(!existsSync(join(dir, "escape")));
    const over = `PUT /files/big HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nx-game-stream-key: ${token}\r\nContent-Length: ${512 * 1024 * 1024 + 1}\r\n\r\n`;
    assert.match(await raw(over), /^HTTP\/1\.1 413/);

    const listed = (await (await fetch(`${base}/files`, { headers: keyed() })).json()) as { files: Array<{ name: string; size: number }> };
    assert.deepEqual(listed.files.map((f) => [f.name, f.size]), [["private-name.txt", 16]]);
    const { path } = (await (await fetch(`${base}/files/private-name.txt`, { method: "POST", headers: keyed() })).json()) as { path: string };
    assert.ok(!path.includes(token));
    const got = await fetch(base + path);
    assert.equal(await got.text(), "private-contents");
    assert.match(got.headers.get("content-disposition")!, /^attachment;/);
    assert.equal(got.headers.get("content-type"), "application/octet-stream");
    assert.equal((await fetch(base + path)).status, 404, "a download link works once");

    const { path: stale } = (await (await fetch(`${base}/files/private-name.txt`, { method: "POST", headers: keyed() })).json()) as { path: string };
    await control("POST", "/stop");
    assert.equal((await fetch(`${base}/files`, { headers: keyed() })).status, 403);
    assert.equal((await fetch(base + stale)).status, 404);
    token = readFileSync(join(dir, "state", "key"), "utf8").trim();
    assert.equal(lines("started").length, starts);
    for (const text of ["private-name", "private-contents", token]) assert.ok(!serverLog.includes(text), text);
  });

  test("malformed requests get 400 and the listener stays up", async () => {
    assert.match(await raw("GET //: HTTP/1.1\r\nHost: x\r\n\r\n"), /^HTTP\/1\.1 400/);
    const bad = `GET //: HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    assert.match(await raw(bad), /^HTTP\/1\.1 400/);
    for (let i = 0; i < 20; i++) await raw(bad, true);
    await sleep(300);
    assert.equal(server.exitCode, null);
    const version = await upgrade(`/media?token=${token}`, { ...origin(), "Sec-WebSocket-Version": "8" });
    assert.equal(version.status, 400);
    version.socket.destroy();
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  });
});
