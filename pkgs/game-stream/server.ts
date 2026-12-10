import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { originAllowed, STREAM, tokenMatches } from "./config.ts";
import { parseInputLine, RESOLUTIONS } from "./input.ts";
import { processRef, type ProcessRef } from "./processes.ts";
import { acceptTextSocket, type TextSocket } from "./websocket.ts";

const run = promisify(execFile);
const MAX_VIEWERS = 4;
const MAX_LINES_PER_MESSAGE = 64;

export interface ServeConfig {
  port: number;
  token: string;
  display: string;
  output: string;
  compositor: "sway" | "hyprland";
  go2rtc: string;
  go2rtcConfig: string;
  go2rtcSocket: string;
  bridge: string;
  player: string;
  statusFile: string;
}

export interface ServeStatus {
  pid: number;
  listening: boolean;
  bridgeReady: boolean;
  inputConnected: boolean;
  viewers: number;
  children: ProcessRef[];
  error?: string;
}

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
    child.on("exit", (code, sig) => {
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
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    await exited;
    clearTimeout(timer);
  }
}

function prefixed(stream: NodeJS.ReadableStream | null, name: string, sink: NodeJS.WritableStream) {
  stream?.on("data", (d: Buffer) => {
    for (const line of d.toString().split("\n")) if (line) sink.write(`[${name}] ${line}\n`);
  });
}

export function serve(config: ServeConfig): Promise<void> {
  const player = readFileSync(config.player);
  const status: ServeStatus = {
    pid: process.pid,
    listening: false,
    bridgeReady: false,
    inputConnected: false,
    viewers: 0,
    children: [],
  };
  const writeStatus = () => {
    status.children = [go2rtc.child?.pid, bridge.child?.pid]
      .map((pid) => (pid === undefined ? null : processRef(pid)))
      .filter((ref): ref is ProcessRef => ref !== null);
    const tmp = `${config.statusFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(status) + "\n", { mode: 0o600 });
    renameSync(tmp, config.statusFile);
  };
  const fail = (message: string) => {
    status.error = message;
    writeStatus();
  };
  const childEnv = { ...process.env, WAYLAND_DISPLAY: config.display };

  const go2rtc = new Supervised(
    "go2rtc",
    () => {
      const child = spawn(config.go2rtc, ["-c", config.go2rtcConfig], {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      prefixed(child.stdout, "go2rtc", process.stdout);
      prefixed(child.stderr, "go2rtc", process.stderr);
      setImmediate(writeStatus);
      return child;
    },
    fail,
  );

  const bridge = new Supervised(
    "input",
    () => {
      status.bridgeReady = false;
      const child = spawn(config.bridge, ["--output", config.output], {
        env: childEnv,
        stdio: ["pipe", "ignore", "pipe"],
      });
      child.stdin?.on("error", () => {});
      child.stderr?.on("data", (d: Buffer) => {
        if (d.toString().includes("wl-input-bridge: ready")) {
          status.bridgeReady = true;
          writeStatus();
        }
      });
      prefixed(child.stderr, "input", process.stderr);
      child.on("exit", () => {
        status.bridgeReady = false;
        writeStatus();
      });
      setImmediate(writeStatus);
      return child;
    },
    fail,
  );

  const toBridge = (line: string) => {
    const stdin = bridge.child?.stdin;
    if (stdin?.writable) stdin.write(line + "\n");
  };

  let controller: TextSocket | null = null;
  let resizing = false;

  async function outputSize(): Promise<{ width: number; height: number } | null> {
    if (config.compositor !== "sway") return null;
    try {
      const { stdout } = await run("swaymsg", ["-r", "-t", "get_outputs"], { env: childEnv });
      const mode = (JSON.parse(stdout) as Array<{ name: string; current_mode?: { width: number; height: number } }>).find(
        (o) => o.name === config.output,
      )?.current_mode;
      return mode ? { width: mode.width, height: mode.height } : null;
    } catch {
      return null;
    }
  }

  async function resize(socket: TextSocket, mode: string) {
    if (config.compositor !== "sway" || resizing) return;
    resizing = true;
    try {
      await run("swaymsg", ["output", config.output, "mode", `${mode}@60Hz`], { env: childEnv });
      socket.send(JSON.stringify({ type: "resized", size: await outputSize() }));
    } catch (err) {
      socket.send(JSON.stringify({ type: "error", value: `resize failed: ${(err as Error).message}` }));
    } finally {
      resizing = false;
    }
  }

  function attachInput(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const previous = controller;
    const self = acceptTextSocket(req, socket, head, {
      onText(text) {
        if (controller !== self) return;
        const lines = text.split("\n").filter(Boolean);
        for (const raw of lines.slice(0, MAX_LINES_PER_MESSAGE)) {
          const command = parseInputLine(raw);
          if (!command) continue;
          if (command.kind === "bridge") toBridge(command.line);
          else void resize(self!, command.mode);
        }
      },
      onClose() {
        if (controller !== self) return;
        controller = null;
        toBridge("r");
        status.inputConnected = false;
        writeStatus();
      },
    });
    if (!self) return;
    // One controller at a time; the newest page takes over and the old one stops reconnecting.
    controller = self;
    if (previous && !previous.closed) {
      toBridge("r");
      previous.close(4000, "replaced");
    }
    status.inputConnected = true;
    writeStatus();
    void outputSize().then((size) =>
      self.send(
        JSON.stringify({
          type: "hello",
          output: config.output,
          resizable: config.compositor === "sway",
          modes: RESOLUTIONS,
          size,
        }),
      ),
    );
  }

  function proxyMedia(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    if (status.viewers >= MAX_VIEWERS) {
      reject(socket, 503);
      return;
    }
    const key = req.headers["sec-websocket-key"];
    const version = req.headers["sec-websocket-version"];
    if (typeof key !== "string" || typeof version !== "string" || !/^[A-Za-z0-9+/=]+$/.test(key) || !/^\d+$/.test(version)) {
      reject(socket, 400);
      return;
    }
    status.viewers++;
    writeStatus();
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      status.viewers--;
      writeStatus();
    };
    const upstream = net.connect({ path: config.go2rtcSocket }, () => {
      upstream.write(
        `GET /api/ws?src=${STREAM} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: ${version}\r\n\r\n`,
      );
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") socket.setNoDelay(true);
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => {
      socket.destroy();
      release();
    });
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => {
      upstream.destroy();
      release();
    });
  }

  function reject(socket: Duplex, code: number) {
    socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    setTimeout(() => socket.destroy(), 500).unref();
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; form-action 'none'",
      });
      res.end(player);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found\n");
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!originAllowed(req.headers.origin, req.headers.host) || !tokenMatches(config.token, url.searchParams.get("token"))) {
      reject(socket, 403);
      return;
    }
    if (url.pathname === "/input") attachInput(req, socket, head);
    else if (url.pathname === "/media") proxyMedia(req, socket, head);
    else reject(socket, 404);
  });

  let shuttingDown = false;
  return new Promise((resolve, reject_) => {
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      toBridge("r");
      controller?.close(1001, "stopping");
      server.close();
      await Promise.all([bridge.stop(2000), go2rtc.stop(3000)]);
      resolve();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGHUP", shutdown);
    server.on("error", (err) => {
      fail(`listen failed: ${err.message}`);
      void Promise.all([bridge.stop(1000), go2rtc.stop(1000)]).then(() => reject_(err));
    });
    go2rtc.start();
    bridge.start();
    writeStatus();
    server.listen(config.port, "0.0.0.0", () => {
      status.listening = true;
      writeStatus();
      console.log(`[game-stream] listening on 0.0.0.0:${config.port}, output ${config.output} on ${config.display}`);
    });
  });
}
