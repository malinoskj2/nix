import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { object, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

const HOURLY: Record<string, number> = { L4: 3, G4: 6, A100: 10 };

interface Kernel {
  runtime: string;
  running: ChildProcess | null;
  sockets: Set<Duplex>;
}

export interface FakeRuntime {
  id: string;
  gpu: string;
  root: string;
}

function answer(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

function missing(response: ServerResponse): void {
  answer(response, { error: { code: 404, status: "NOT_FOUND", message: "missing" } }, 404);
}

// Google's side: the sign-in, the Colab API, the balance and each machine's notebook server. A machine is a
// folder, and the code the broker starts on it really runs, with /content moved into that folder.
export class FakeGoogle {
  readonly live = new Map<string, FakeRuntime>();
  readonly log: string[] = [];
  readonly refreshTokens: string[] = [];
  readonly paths = new Set<string>();
  readonly written: string[] = [];
  readonly secrets = ["access-token-of-the-fake", "proxy-token-of-the-fake"];
  refuse = new Set<string>();
  // The reason and words of every refusal, when they aren't the usual ones.
  refusal: { reason: string; message: string } | null = null;
  balance = 100;
  full = false;
  bootMs = 20;
  failDeletes = 0;
  keepListed = false;
  dropAnswers = 0;
  hourly = true;
  mostAtOnce = 0;
  // Like Colab, takes back a machine that has had no connection for this long. 0 never does.
  reclaimMs = 0;
  url = "";
  tamper: (file: string, data: Buffer) => Buffer = (_, data) => data;
  // A file this returns true for never gets past its first bytes.
  stall: (file: string) => boolean = () => false;
  private readonly folder: string;
  private readonly operations = new Map<string, JsonObject>();
  private readonly requests = new Map<string, JsonObject>();
  private readonly kernels = new Map<string, Kernel>();
  private readonly alone = new Map<string, number>();
  private readonly reclaiming = setInterval(() => {
    for (const { id } of this.ours()) {
      if (this.connections(id).length > 0) this.alone.delete(id);
      else if (!this.alone.has(id)) this.alone.set(id, Date.now());
      else if (this.reclaimMs > 0 && Date.now() - (this.alone.get(id) ?? 0) > this.reclaimMs) {
        this.log.push("reclaim");
        this.end(id);
      }
    }
  }, 20);
  private readonly server = createServer((request, response) => {
    this.serve(request, response).catch((error: unknown) => {
      answer(response, { error: { message: String(error) } }, 500);
    });
  });

  constructor(folder: string) {
    this.folder = folder;
  }

  async start(): Promise<this> {
    this.server.on("upgrade", (request, socket) => {
      this.upgrade(request, socket);
    });
    await new Promise<void>((ready) => this.server.listen(0, "127.0.0.1", ready));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    clearInterval(this.reclaiming);
    for (const id of this.live.keys()) this.end(id);
    this.server.closeAllConnections();
    this.server.close();
  }

  add(id: string, gpu: string): FakeRuntime {
    const runtime = { id, gpu, root: mkdtempSync(join(this.folder, "vm-")) };
    mkdirSync(join(runtime.root, "content"));
    this.live.set(id, runtime);
    this.mostAtOnce = Math.max(this.mostAtOnce, this.live.size);
    return runtime;
  }

  ours(): FakeRuntime[] {
    return [...this.live.values()].filter(({ id }) => id.startsWith("broker-"));
  }

  count(event: string): number {
    return this.log.filter((line) => line.startsWith(event)).length;
  }

  // Ends every process of a machine, as its deletion does.
  end(id: string, only = ""): void {
    this.live.delete(id);
    if (only === "") this.killKernels(id);
    for (const process of processesWith(`FAKE_MACHINE=${id}`)) {
      if (process.command.includes(only)) globalThis.process.kill(process.pid, "SIGKILL");
    }
  }

  connections(id: string): Duplex[] {
    return [...this.kernels.values()].filter(({ runtime }) => runtime === id).flatMap(({ sockets }) => [...sockets]);
  }

  killKernels(id: string): void {
    for (const [name, { runtime, running, sockets }] of this.kernels) {
      if (runtime !== id) continue;
      this.kernels.delete(name);
      running?.kill("SIGKILL");
      for (const socket of sockets) socket.destroy();
    }
  }

  private describe(runtime: FakeRuntime): JsonObject {
    return {
      name: `runtimes/${runtime.id}`, runtimeSpec: { variant: "VARIANT_GPU", accelerator: runtime.gpu },
      connectionInfo: { url: `${this.url}/vm/${runtime.id}`, token: "proxy-token-of-the-fake", expireTime: new Date(Date.now() + 3600_000).toISOString() },
    };
  }

  private create(query: URLSearchParams, body: JsonObject): JsonObject {
    const [id, key] = [query.get("runtimeId") ?? "", query.get("requestId") ?? ""];
    const known = this.requests.get(key);
    if (known !== undefined) return known;
    const gpu = string(object(body["runtimeSpec"])["accelerator"]);
    const operation: JsonObject = { name: `operations/${randomUUID()}`, done: false };
    this.operations.set(string(operation["name"]), operation);
    this.requests.set(key, operation);
    this.log.push(`create ${gpu}`);
    setTimeout(() => {
      if (!this.server.listening) return;
      const { reason, message } = this.refusal ?? { reason: this.full ? "TOO_MANY_ACTIVE_RUNTIMES" : this.refuse.has(gpu) ? "NO_RUNTIMES" : undefined, message: "refused" };
      if (reason === undefined) operation["response"] = this.describe(this.add(id, gpu));
      else operation["error"] = { code: 9, message, details: [{ reason }] };
      operation["done"] = true;
    }, this.bootMs);
    return operation;
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(request.url ?? "/", this.url);
    const path = decodeURIComponent(url.pathname);
    if (path === "/token") {
      const token = new URLSearchParams(body.toString()).get("refresh_token") ?? "";
      this.refreshTokens.push(token);
      if (token.includes("revoked")) answer(response, { error: "invalid_grant" }, 400);
      else answer(response, { access_token: "access-token-of-the-fake", expires_in: 3600 });
      return;
    }
    if (path.startsWith("/local/")) {
      this.log.push("self-release");
      this.end(path.split("/")[2] ?? "");
      answer(response, {});
      return;
    }
    if (path.startsWith("/vm/")) {
      this.machine(request, response, path, body);
      return;
    }
    if (request.headers.authorization !== "Bearer access-token-of-the-fake") {
      answer(response, { error: { code: 401, status: "UNAUTHENTICATED" } }, 401);
      return;
    }
    if (path === "/tun/m/ccu-info") {
      const hourly = [...this.live.values()].reduce((sum, { gpu }) => sum + (HOURLY[gpu] ?? 0), 0);
      answer(response, { currentBalance: this.balance, consumptionRateHourly: this.hourly ? hourly : 0, assignmentsCount: this.live.size });
      return;
    }
    if (request.headers["x-goog-user-project"] !== "fake-project") {
      answer(response, { error: { code: 403, status: "PERMISSION_DENIED" } }, 403);
      return;
    }
    if (path === "/v1beta/runtimespecs") {
      answer(response, { runtimeSpecs: Object.keys(HOURLY).map((accelerator) => ({ eligible: true, key: { variant: "VARIANT_GPU", accelerator, shape: "SHAPE_STANDARD" } })) });
    } else if (path === "/v1beta/runtimes" && request.method === "POST") {
      const operation = this.create(url.searchParams, object(JSON.parse(body.toString())));
      if (this.dropAnswers-- > 0) answer(response, {}, 503);
      else answer(response, operation);
    } else if (path === "/v1beta/runtimes") {
      answer(response, { runtimes: [...this.live.values()].map((runtime) => this.describe(runtime)) });
    } else if (path.startsWith("/v1beta/runtimes/")) {
      const id = path.split("/").at(-1) ?? "";
      const runtime = this.live.get(id);
      if (request.method === "DELETE") {
        this.log.push(`delete ${id}`);
        if (this.failDeletes-- > 0) answer(response, {}, 503);
        else {
          if (!this.keepListed) this.end(id);
          answer(response, {});
        }
      } else if (runtime === undefined) missing(response);
      else answer(response, this.describe(runtime));
    } else if (path.startsWith("/v1beta/operations/")) {
      const operation = this.operations.get(path.replace("/v1beta/", "").replace(":wait", ""));
      if (operation === undefined) missing(response);
      else answer(response, operation);
    } else missing(response);
  }

  private machine(request: IncomingMessage, response: ServerResponse, path: string, body: Buffer): void {
    const [, , id = "", ...rest] = path.split("/");
    const runtime = this.live.get(id);
    if (runtime === undefined || request.headers["x-colab-runtime-proxy-token"] !== "proxy-token-of-the-fake") {
      missing(response);
      return;
    }
    const target = `/${rest.join("/")}`;
    if (target === "/api/kernels") {
      const kernel = randomUUID();
      this.kernels.set(kernel, { runtime: id, running: null, sockets: new Set() });
      answer(response, { id: kernel }, 201);
      return;
    }
    if (target.startsWith("/api/kernels/")) {
      if (this.kernels.has(target.split("/")[3] ?? "")) answer(response, {});
      else missing(response);
      return;
    }
    const file = target.replace("/api/contents", "");
    this.paths.add(file);
    try {
      if (request.method === "PUT") {
        if (this.stall(file)) {
          writeFileSync(join(runtime.root, file), "partly");
          return;
        }
        this.written.push(file);
        writeFileSync(join(runtime.root, file), Buffer.from(string(object(JSON.parse(body.toString()))["content"]), "base64"));
        answer(response, {}, 201);
        return;
      }
      const data = this.tamper(file, readFileSync(join(runtime.root, file)));
      answer(response, { format: "base64", content: data.toString("base64").replaceAll(/.{76}/g, "$&\n") });
    } catch {
      if (request.method === "PUT") answer(response, { message: "No such directory" }, 500);
      else missing(response);
    }
  }

  private upgrade(request: IncomingMessage, socket: Duplex): void {
    const path = (request.url ?? "").split("/");
    const runtime = this.live.get(path[2] ?? "");
    const kernel = this.kernels.get(path[5] ?? "");
    socket.on("error", () => undefined);
    if (runtime === undefined || kernel === undefined || !(request.url ?? "").includes("proxy-token-of-the-fake")) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"] ?? ""}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.log.push("connect");
    kernel.sockets.add(socket);
    socket.on("close", () => {
      kernel.sockets.delete(socket);
    });
    socket.on("end", () => {
      socket.destroy();
    });
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const message = unmask(pending);
      if (message === null) return;
      pending = Buffer.alloc(0);
      const parsed = object(JSON.parse(message));
      const say = (msg_type: string, content: JsonObject): void => {
        const text = Buffer.from(JSON.stringify({ header: { msg_type }, parent_header: parsed["header"], content }));
        // In two fragments with a ping between them, as a proxy may send it.
        const frames = Buffer.concat([Buffer.from([0x01, 10]), text.subarray(0, 10), Buffer.from([0x89, 0]), Buffer.from([0x80, 126, text.length - 10 >> 8, text.length - 10 & 255]), text.subarray(10)]);
        for (const other of kernel.sockets) other.write(frames);
      };
      this.log.push("execute");
      say("status", { execution_state: "busy" });
      say("colab_request", { request: { authType: "dfs_ephemeral" } });
      const code = string(object(parsed["content"])["code"]).replaceAll("/content", `${runtime.root}/content`);
      const running = spawn("python3", ["-c", code], {
        detached: true, stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, FAKE_MACHINE: runtime.id, TBE_RUNTIME_ADDR: `${this.url.replace("http://", "")}/local/${runtime.id}` },
      });
      running.stdout.on("data", (text: Buffer) => {
        say("stream", { name: "stdout", text: text.toString() });
      });
      running.unref();
      kernel.running = running;
    });
  }
}

function unmask(frame: Buffer): string | null {
  const [, second] = frame;
  if (second === undefined) return null;
  const short = second & 127;
  if (short === 127) throw new Error("the fake reads no frame this long");
  const start = short === 126 ? 4 : 2;
  if (frame.length < start + 4) return null;
  const size = short === 126 ? frame.readUInt16BE(2) : short;
  if (frame.length < start + 4 + size || (frame[0] ?? 0) % 16 !== 1) return null;
  const mask = frame.subarray(start, start + 4);
  return Buffer.from(frame.subarray(start + 4, start + 4 + size).map((byte, i) => byte ^ (mask[i % 4] ?? 0))).toString();
}

export function processesWith(variable: string): { pid: number; command: string }[] {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      if (!readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(variable)) return [];
      return [{ pid: Number(name), command: readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ") }];
    } catch {
      return [];
    }
  });
}

export async function until<T>(what: string, look: () => T | Promise<T>, seconds = 30): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(25)) {
    const found = await look();
    if (found !== false && found !== null && found !== undefined) return found;
  }
  throw new Error(`timed out waiting: ${what}`);
}
