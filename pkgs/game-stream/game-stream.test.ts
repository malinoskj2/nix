import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  go2rtcConfig,
  isPrivateIpv4,
  originAllowed,
  parseStartArgs,
  pickOutput,
  previewPorts,
  tokenMatches,
  UsageError,
  type DisplayOutput,
} from "./config.ts";
import { parseInputLine } from "./input.ts";
import { acquireLock, LockHeld } from "./lock.ts";
import { publishStream, unpublishStream } from "./orca.ts";
import { alive, descendants, processRef } from "./processes.ts";
import { decodeFrames, encodeFrame, FrameError } from "./websocket.ts";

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
    assert.deepEqual(parseInputLine("m 1.50 -2"), { kind: "bridge", line: "m 1.5 -2" });
    assert.deepEqual(parseInputLine("a 10 20 1280 800"), { kind: "bridge", line: "a 10 20 1280 800" });
    assert.deepEqual(parseInputLine("b 272 1"), { kind: "bridge", line: "b 272 1" });
    assert.deepEqual(parseInputLine("s 0 -15.0"), { kind: "bridge", line: "s 0 -15" });
    assert.deepEqual(parseInputLine("k 30 0"), { kind: "bridge", line: "k 30 0" });
    assert.deepEqual(parseInputLine("r"), { kind: "bridge", line: "r" });
    assert.deepEqual(parseInputLine("R 1920x1080"), { kind: "resolution", mode: "1920x1080" });
  });

  test("rejects anything else", () => {
    for (const line of [
      "",
      "x",
      "m 1",
      "m 1 2 3",
      "m 1e9 0",
      "m NaN 0",
      "m 99999 0",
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
  const inputs = {
    socket: "/run/x/go2rtc.sock",
    rtspPort: 40000,
    candidateIp: "172.22.0.2",
    webrtcPort: 8555,
    output: "HEADLESS-1",
    fps: 60,
    audio: "sandbox-speaker.monitor" as string | false,
    wfRecorder: "/nix/store/w/bin/wf-recorder",
    ffmpeg: "/nix/store/f/bin/ffmpeg",
  };

  test("go2rtc keeps its API off TCP and exec to the recorders", () => {
    const config = JSON.parse(go2rtcConfig(inputs));
    assert.equal(config.api.listen, "");
    assert.equal(config.api.unix_listen, "/run/x/go2rtc.sock");
    assert.equal(config.api.origin, undefined);
    assert.deepEqual(config.api.allow_paths, ["/api/ws", "/api/streams"]);
    assert.deepEqual(config.app.modules, ["api", "ws", "webrtc", "mp4", "exec", "rtsp"]);
    assert.equal(config.srtp.listen, "");
    assert.equal(config.rtsp.listen, "127.0.0.1:40000");
    assert.equal(config.webrtc.listen, "172.22.0.2:8555");
    assert.deepEqual(config.webrtc.candidates, ["172.22.0.2:8555"]);
    assert.deepEqual(config.webrtc.ice_servers, []);
    assert.deepEqual(config.exec.allow_paths, [inputs.wfRecorder, inputs.ffmpeg]);
    assert.equal(config.streams.game.length, 2);
    assert.match(config.streams.game[0], /^exec:\/nix\/store\/w\/bin\/wf-recorder -y -o HEADLESS-1 -D -r 60 /);
    assert.match(config.streams.game[1], /-i sandbox-speaker\.monitor .* -f rtsp \{output\}$/);
  });

  test("no audio leaves only the video source", () => {
    const config = JSON.parse(go2rtcConfig({ ...inputs, audio: false }));
    assert.equal(config.streams.game.length, 1);
    assert.equal(config.rtsp.listen, "");
    assert.ok(!config.app.modules.includes("rtsp"));
    assert.deepEqual(config.exec.allow_paths, [inputs.wfRecorder]);
  });

  test("start options stay on preview ports and plain names", () => {
    assert.equal(parseStartArgs(["--port", "8083"]).port, 8083);
    assert.throws(() => parseStartArgs(["--port", "9000"]), UsageError);
    assert.throws(() => parseStartArgs(["--output", "HEADLESS-1 -f /tmp/x"]), UsageError);
    assert.throws(() => parseStartArgs(["--audio", "a b"]), UsageError);
    assert.throws(() => parseStartArgs(["--candidate-ip", "8.8.8.8"]), UsageError);
    assert.equal(parseStartArgs(["--no-audio"]).audio, false);
    assert.throws(() => parseStartArgs(["--bogus"]), UsageError);
  });

  test("preview ports come from the sandbox's list, within 8080-8084", () => {
    assert.deepEqual(previewPorts(undefined), [8080, 8081, 8082, 8083, 8084]);
    assert.deepEqual(previewPorts(""), [8080, 8081, 8082, 8083, 8084]);
    assert.deepEqual(previewPorts("8084 8081"), [8081, 8084]);
    assert.deepEqual(previewPorts("8082,8083"), [8082, 8083]);
    assert.deepEqual(previewPorts("22 8080 9000"), [8080]);
    assert.deepEqual(previewPorts("9000"), []);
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

  test("a second `game-stream start` is refused while one holds the lock", async () => {
    const runtime = mkdtempSync(join(tmpdir(), "game-stream-runtime-"));
    const script = new URL("./game-stream.ts", import.meta.url).pathname;
    const env = {
      ...process.env,
      XDG_RUNTIME_DIR: runtime,
      SANDBOX_DISPLAY_DIR: join(runtime, "display"),
      PATH: "/nonexistent",
      WAYLAND_DISPLAY: "wayland-test",
    };
    const runStart = async () => {
      const child = spawn(process.execPath, [script, "start", "--no-audio"], { env, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr!.on("data", (d) => (stderr += d));
      const [code] = (await once(child, "exit")) as [number];
      return { code, stderr };
    };
    const { child, ref } = await sleeper();
    try {
      const streamDir = join(runtime, "game-stream");
      mkdirSync(streamDir, { recursive: true });
      writeFileSync(join(streamDir, "start.lock"), JSON.stringify(ref) + "\n");
      const held = await runStart();
      assert.equal(held.code, 75, held.stderr);
      assert.match(held.stderr, new RegExp(`another game-stream start is running \\(pid ${ref.pid}\\)`));

      writeFileSync(join(streamDir, "start.lock"), JSON.stringify(await deadRef()) + "\n");
      const stale = await runStart();
      assert.equal(stale.code, 2, stale.stderr);
      assert.match(stale.stderr, /no active Wayland output/);
      assert.ok(!existsSync(join(streamDir, "start.lock")));
    } finally {
      child.kill();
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

describe("server", () => {
  const dir = mkdtempSync(join(tmpdir(), "game-stream-test-"));
  const token = randomBytes(24).toString("base64url");
  const bridgeLog = join(dir, "bridge.log");
  const upstreamLog = join(dir, "upstream.log");
  let server: ChildProcess;
  let port: number;
  let busy: net.Server;

  const node = process.execPath;
  const fakeBridge = join(dir, "bridge.mjs");
  writeFileSync(
    fakeBridge,
    `#!${node}
import { appendFileSync } from "node:fs";
process.stderr.write("wl-input-bridge: ready\\n");
process.stdin.on("data", (d) => appendFileSync(${JSON.stringify(bridgeLog)}, d));
process.on("SIGTERM", () => process.exit(0));
`,
  );
  const fakeGo2rtc = join(dir, "go2rtc.mjs");
  writeFileSync(
    fakeGo2rtc,
    `#!${node}
import { appendFileSync, readFileSync } from "node:fs";
import net from "node:net";
const config = JSON.parse(readFileSync(process.argv[3], "utf8"));
net.createServer((s) => {
  s.once("data", (d) => {
    appendFileSync(${JSON.stringify(upstreamLog)}, d.toString().split("\\r\\n")[0] + "\\n");
    s.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n");
    s.write(Buffer.from([0x81, 5, ...Buffer.from("hello")]));
  });
}).listen(config.api.unix_listen);
process.on("SIGTERM", () => process.exit(0));
`,
  );
  chmodSync(fakeBridge, 0o755);
  chmodSync(fakeGo2rtc, 0o755);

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
    const lines = [`GET ${path} HTTP/1.1`, ...Object.entries(all).map(([k, v]) => `${k}: ${v}`)];
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    let buf = Buffer.alloc(0);
    while (!buf.includes("\r\n\r\n")) {
      const [chunk] = (await once(socket, "data")) as [Buffer];
      buf = Buffer.concat([buf, chunk]);
    }
    const end = buf.indexOf("\r\n\r\n") + 4;
    return { socket, status: Number(buf.toString().split(" ")[1]), rest: buf.subarray(end) };
  }

  const origin = () => ({ Origin: `http://127.0.0.1:${port}` });
  const bridgeLines = () => (existsSync(bridgeLog) ? readFileSync(bridgeLog, "utf8").split("\n").filter(Boolean) : []);
  async function waitFor(check: () => boolean) {
    for (let i = 0; i < 50 && !check(); i++) await sleep(50);
    assert.ok(check());
  }

  before(async () => {
    const probe = net.createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    port = (probe.address() as net.AddressInfo).port;
    probe.close();
    busy = net.createServer().listen(0, "0.0.0.0");
    await once(busy, "listening");
    const busyPort = (busy.address() as net.AddressInfo).port;
    const go2rtcConfigPath = join(dir, "go2rtc.yaml");
    writeFileSync(go2rtcConfigPath, JSON.stringify({ api: { unix_listen: join(dir, "go2rtc.sock") } }));
    const config = {
      ports: [busyPort, port],
      token,
      display: "wayland-test",
      output: "HEADLESS-1",
      compositor: "hyprland",
      go2rtc: fakeGo2rtc,
      go2rtcConfig: go2rtcConfigPath,
      go2rtcSocket: join(dir, "go2rtc.sock"),
      bridge: fakeBridge,
      player: new URL("./player.html", import.meta.url).pathname,
      statusFile: join(dir, "status.json"),
    };
    const harness = join(dir, "harness.mjs");
    writeFileSync(harness, `import { serve } from ${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)};\nawait serve(${JSON.stringify(config)});\nprocess.exit(0);\n`);
    server = spawn(node, [harness], { stdio: ["ignore", "inherit", "inherit"] });
    await waitFor(() => {
      try {
        const s = JSON.parse(readFileSync(config.statusFile, "utf8"));
        return s.listening && s.bridgeReady && s.port === port;
      } catch {
        return false;
      }
    });
  });

  after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
    busy.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("refuses upgrades without the token or from another origin", async () => {
    for (const [path, headers] of [
      ["/input", origin()],
      [`/input?token=wrong`, origin()],
      [`/input?token=${token}`, {}],
      [`/input?token=${token}`, { Origin: "http://evil.example" }],
      [`/media?token=wrong`, origin()],
    ] as const) {
      const { socket, status } = await upgrade(path, headers);
      assert.equal(status, 403, path);
      socket.destroy();
    }
    assert.deepEqual(bridgeLines(), []);
  });

  test("forwards only sanitised input and releases on close", async () => {
    const { socket, status } = await upgrade(`/input?token=${token}`, origin());
    assert.equal(status, 101);
    socket.write(masked(0x1, Buffer.from("k 30 1\nk 30 1; reboot\nb 272 1\nm 1.50 2\n")));
    await waitFor(() => bridgeLines().includes("m 1.5 2"));
    socket.destroy();
    await waitFor(() => bridgeLines().at(-1) === "r");
    assert.deepEqual(bridgeLines(), ["k 30 1", "b 272 1", "m 1.5 2", "r"]);
  });

  test("a second page takes over input", async () => {
    const first = await upgrade(`/input?token=${token}`, origin());
    const closed = once(first.socket, "close");
    const before = bridgeLines().length;
    const second = await upgrade(`/input?token=${token}`, origin());
    await closed;
    first.socket.destroy();
    second.socket.write(masked(0x1, Buffer.from("k 2 1\n")));
    await waitFor(() => bridgeLines().includes("k 2 1"));
    assert.ok(bridgeLines().slice(before).includes("r"));
    second.socket.destroy();
  });

  test("media goes only to the configured go2rtc stream", async () => {
    const { socket, status } = await upgrade(`/media?token=${token}&src=exec:rm`, origin());
    assert.equal(status, 101);
    await waitFor(() => existsSync(upstreamLog));
    assert.equal(readFileSync(upstreamLog, "utf8").trim(), "GET /api/ws?src=game HTTP/1.1");
    socket.destroy();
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

  test("malformed request targets get 400 and the server stays up", async () => {
    assert.match(await raw("GET //: HTTP/1.1\r\nHost: x\r\n\r\n"), /^HTTP\/1\.1 400/);
    const upgrade = `GET //: HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    assert.match(await raw(upgrade), /^HTTP\/1\.1 400/);
    for (let i = 0; i < 20; i++) await raw(upgrade, true);
    await sleep(300);
    assert.equal(server.exitCode, null);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  });

  test("media needs websocket version 13 and a well-formed key", async () => {
    const bad = await upgrade(`/media?token=${token}`, { ...origin(), "Sec-WebSocket-Version": "8" });
    assert.equal(bad.status, 400);
    bad.socket.destroy();
  });

  test("serves the player and nothing else", async () => {
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'.*frame-ancestors 'none'/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/streams`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 404);
  });

  test("names the stream by a hash of its key for Orca's probe", async () => {
    const id = await fetch(`http://127.0.0.1:${port}/game-stream-id`);
    assert.equal(id.status, 200);
    const body = await id.text();
    assert.equal(body, createHash("sha256").update(`game-stream:${token}`).digest("hex"));
    assert.ok(!body.includes(token));
  });
});
