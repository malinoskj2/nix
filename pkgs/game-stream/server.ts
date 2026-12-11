import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { originAllowed, STREAM, STREAM_ID_PATH, streamId, tokenMatches } from "./config.ts";
import { parseInputLine, RESOLUTIONS } from "./input.ts";
import { processRef, type ProcessRef } from "./processes.ts";
import { acceptTextSocket, type TextSocket } from "./websocket.ts";

const run = promisify(execFile);
const MAX_VIEWERS = 4;
const MAX_LINES_PER_MESSAGE = 64;

export interface ServeConfig {
  // Tried in order; the next one is used when listening on one fails because it is taken.
  ports: number[];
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
  port?: number;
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

const WS_KEY = /^[A-Za-z0-9+/]{22}==$/;

function parseTarget(target: string | undefined): URL | null {
  try {
    return new URL(target ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

export function serve(config: ServeConfig): Promise<void> {
  process.umask(0o077);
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
    if (!self || self.closed) return;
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
    if (typeof key !== "string" || !WS_KEY.test(key) || version !== "13") {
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
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      // Client bytes go upstream only once go2rtc has switched protocols.
      let response = Buffer.alloc(0);
      const onResponse = (chunk: Buffer) => {
        response = Buffer.concat([response, chunk]);
        const end = response.indexOf("\r\n\r\n");
        if (end < 0) {
          if (response.length > 8192) upstream.destroy();
          return;
        }
        upstream.off("data", onResponse);
        if (!response.subarray(0, 13).toString("latin1").startsWith("HTTP/1.1 101")) {
          upstream.destroy();
          reject(socket, 502);
          return;
        }
        socket.write(response);
        if (head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      };
      upstream.on("data", onResponse);
    });
    if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") socket.setNoDelay(true);
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => {
      setTimeout(() => socket.destroy(), 500).unref();
      release();
    });
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => {
      upstream.destroy();
      release();
    });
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
      res.end(streamId(config.token));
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
      try {
        toBridge("r");
        controller?.close(1001, "stopping");
      } catch {
        // Stopping the children matters more than a clean goodbye.
      }
      server.close();
      await Promise.all([bridge.stop(2000), go2rtc.stop(3000)]);
      resolve();
    };
    const crash = (err: unknown) => {
      console.error(`[game-stream] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exitCode = 1;
      if (shuttingDown) {
        for (const child of [bridge.child, go2rtc.child]) child?.kill("SIGKILL");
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
    const ports = [...config.ports];
    let port = ports.shift();
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (!status.listening && (err.code === "EADDRINUSE" || err.code === "EACCES") && ports.length) {
        console.error(`[game-stream] port ${port} unavailable (${err.code}); trying ${ports[0]}`);
        port = ports.shift();
        server.close();
        server.listen(port, "0.0.0.0");
        return;
      }
      fail(`listen failed: ${err.message}`);
      void Promise.all([bridge.stop(1000), go2rtc.stop(1000)]).then(() => reject_(err));
    });
    if (port === undefined) {
      fail("no preview port to listen on");
      reject_(new Error("no preview port to listen on"));
      return;
    }
    go2rtc.start();
    bridge.start();
    writeStatus();
    server.once("listening", () => {
      status.listening = true;
      status.port = port;
      writeStatus();
      console.log(`[game-stream] listening on 0.0.0.0:${port}, output ${config.output} on ${config.display}`);
    });
    server.listen(port, "0.0.0.0");
  });
}
