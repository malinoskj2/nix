import { setTimeout as sleep } from "node:timers/promises";
import type { Google, Runtime } from "./google.ts";
import { ColabError } from "./google.ts";
import { openWebSocket, send } from "./http.ts";
import type { WebSocketHandlers, WebSocketLine } from "./http.ts";
import { isObject, object, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export const PART = 16 * 1024 * 1024;
// Base64 with a line break after every 76 characters, inside a small JSON object.
const MAX_PART_ANSWER = Math.ceil(PART * 1.4) + 64 * 1024;
const MAX_STATUS = 512 * 1024;
const SHORT = 60_000;
const KERNEL = /^[a-z\d-]{1,64}$/i;

interface RequestOptions {
  method?: string;
  body?: Buffer | undefined;
  tries?: number;
  timeout?: number;
  most?: number;
  // Told how long the machine took to answer, and about every try that failed.
  answered?: (ms: number) => void;
  failed?: (error: unknown) => void;
}

function same(a: Runtime, b: Runtime): boolean {
  return a.token === b.token && a.url === b.url;
}

// The machine's Jupyter server. Everything it answers is untrusted.
export class Vm {
  readonly id: string;
  private readonly google: Google;
  private readonly pace: number;
  private runtime: Runtime;
  signal: AbortSignal | undefined;
  answered: number | null = null;

  constructor(google: Google, id: string, runtime: Runtime, pace: number) {
    this.google = google;
    this.id = id;
    this.runtime = runtime;
    this.pace = pace;
  }

  async refresh(): Promise<void> {
    try {
      const next = await this.google.get(this.id, this.signal);
      if (!same(next, this.runtime)) this.runtime = next;
      else this.runtime.expires = next.expires;
    } catch (error) {
      if (error instanceof ColabError && error.status === 404) throw new ColabError("Colab ended the machine early", { reason: "MACHINE_LOST" });
      throw error;
    }
  }

  private async request(path: string, { method = "GET", body, tries = 10, timeout = 300_000, most = MAX_STATUS, answered, failed }: RequestOptions = {}): Promise<Buffer> {
    for (let attempt = 1; ; attempt++) {
      this.signal?.throwIfAborted();
      try {
        if (this.runtime.expires - Date.now() < 300_000 || attempt > 2) await this.refresh();
        const reply = await send(new URL(`${this.runtime.url}${path}`), {
          method, body, timeout, most, signal: this.signal,
          headers: {
            Accept: "application/json", "X-Colab-Runtime-Proxy-Token": this.runtime.token,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
        });
        if (reply.status >= 200 && reply.status < 300) {
          this.answered = Date.now();
          answered?.(reply.waited);
          return reply.body;
        }
        const plain = path.split("?")[0] ?? "";
        if (reply.status === 404) throw new ColabError(`${plain} isn't on the machine`, { status: 404, reason: "MISSING" });
        throw new Error(`${method} ${plain}: HTTP ${reply.status}`);
      } catch (error) {
        this.signal?.throwIfAborted();
        failed?.(error);
        if (attempt >= tries || (error instanceof ColabError && (error.reason === "MISSING" || error.reason === "MACHINE_LOST"))) throw error;
      }
      await sleep(Math.min(20_000, 1000 * 2 ** attempt) * this.pace, undefined, { signal: this.signal });
    }
  }

  async write(path: string, data: Buffer | string, options: RequestOptions = {}): Promise<void> {
    const entry = { name: path.split("/").at(-1), path: path.slice(1), type: "file", format: "base64", content: "" };
    const [before = "", after = ""] = JSON.stringify(entry).split('"content":""');
    const content = Buffer.from(Buffer.from(data).toString("base64"), "latin1");
    const body = Buffer.concat([Buffer.from(`${before}"content":"`), content, Buffer.from(`"${after}`)]);
    await this.request(`/api/contents${path}?type=file`, { ...options, method: "PUT", body });
  }

  async read(path: string, options: RequestOptions = {}): Promise<Buffer> {
    const body = await this.request(`/api/contents${path}?type=file&format=base64&content=1`, options);
    const { content, format } = object(JSON.parse(body.toString("utf8")));
    if (typeof content !== "string") throw new TypeError("the machine's file server gave no content");
    return Buffer.from(content, format === "base64" ? "base64" : "utf8");
  }

  async readPart(path: string): Promise<Buffer> {
    return this.read(path, { most: MAX_PART_ANSWER });
  }

  // The program replaces its file in one step, but the file server can still catch one half read.
  async status(path: string): Promise<JsonObject | undefined> {
    try {
      const value: unknown = JSON.parse((await this.read(path, { tries: 3, timeout: SHORT })).toString("utf8"));
      return isObject(value) ? value : undefined;
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof ColabError && error.reason === "MISSING")) return undefined;
      throw error;
    }
  }

  async startKernel(): Promise<string> {
    const answer = await this.request("/api/kernels", { method: "POST", body: Buffer.from('{"name":"python3"}'), tries: 4 });
    const kernel = string(object(JSON.parse(answer.toString("utf8")))["id"]);
    if (!KERNEL.test(kernel)) throw new Error("the machine started no kernel");
    return kernel;
  }

  async findKernel(kernel: string): Promise<void> {
    await this.request(`/api/kernels/${kernel}`, { tries: 2, timeout: SHORT });
  }

  async openKernel(kernel: string, session: string, handlers: WebSocketHandlers): Promise<WebSocketLine> {
    this.signal?.throwIfAborted();
    const query = new URLSearchParams({ session_id: session, "colab-runtime-proxy-token": this.runtime.token });
    const url = new URL(`${this.runtime.url}/api/kernels/${kernel}/channels?${query.toString()}`);
    // Ends with the opening, so it can't close a connection that stands.
    const opening = new AbortController();
    const stop = (): void => {
      opening.abort(new Error("the machine didn't open the connection"));
    };
    const timer = setTimeout(stop, SHORT);
    this.signal?.addEventListener("abort", stop);
    try {
      return await openWebSocket(url, handlers, opening.signal);
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener("abort", stop);
    }
  }
}
