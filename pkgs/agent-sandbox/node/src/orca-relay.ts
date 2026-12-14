import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { errorCode, errorMessage, isObject, hasText } from "./json-object.js";
import { Identity, Denied, Ownership, Unavailable } from "./relay-ownership.js";
import { Policy } from "./relay-policy.js";
import type { PolicyOptions, ResultFilter, Settle } from "./relay-policy.js";
import { BadFrame, connectUnix, encode, frames, send } from "./socket-frames.js";

const dummyToken = "agent-sandbox-relay";
const maxRequest = 1024 * 1024 + 1;
const maxResponse = 64 * 1024 * 1024;
const maxConnections = 16;
const maxId = 256;
const maxInFlight = 4096;
const refreshInterval = 1000;
const upstreamTimeout = 15000;

type JsonObject = Record<string, unknown>;

interface Pending {
  id: string;
  filter?: ResultFilter;
  settle?: Settle;
}

// Once, on Orca's first answer to the request or when its connection closes.
async function settle(job: { settle?: Settle | undefined } | undefined): Promise<void> {
  const cleanup = job?.settle;
  if (job === undefined || cleanup === undefined) return;
  delete job.settle;
  try {
    await cleanup();
  } catch (error) {
    log(`couldn't clean up after a request: ${errorMessage(error)}`);
  }
}

interface RelayOptions extends Omit<PolicyOptions, "upstream" | "ownership"> {
  hostData: string;
  data: string;
  containerData: string;
}

function boundedString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxId * 2 &&
    Array.from(value).length <= maxId
  );
}

function parse(line: Buffer): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
    return isObject(value) ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return undefined;
    throw error;
  }
}

async function responseFor(upstream: Socket, id: string, method: string): Promise<unknown> {
  for await (const line of frames(upstream, maxResponse)) {
    const response = parse(line);
    if (response === undefined) throw new Error("Invalid upstream JSON");
    if (response["id"] !== id) continue;
    if (response["ok"] === true) return response["result"];
    const error = response["error"];
    const code = isObject(error) ? error["code"] : undefined;
    throw new Unavailable(`${method}: ${typeof code === "string" ? code : "error"}`);
  }
  throw new Error("Orca closed the connection without a response");
}

function log(message: string): void {
  process.stderr.write(`orca-relay: ${message}\n`);
}

function refusal(id: unknown, code: string, message: string, runtimeId: unknown): string {
  return encode({
    id: boundedString(id) ? id : "unknown",
    ok: false,
    error: { code, message },
    _meta: { runtimeId: runtimeId ?? null },
  });
}

function hostSocket(metadata: JsonObject | undefined): string | undefined {
  const transports = metadata?.["transports"];
  if (!Array.isArray(transports)) return undefined;
  for (const transport of transports) {
    if (isObject(transport) && transport["kind"] === "unix" && typeof transport["endpoint"] === "string") {
      return transport["endpoint"];
    }
  }
  return undefined;
}

class Relay {
  private readonly options: RelayOptions;
  private readonly path: string;
  private readonly policy: Policy;
  private lastMetadata?: string;
  private lastShim?: Buffer;

  constructor(options: RelayOptions) {
    this.options = options;
    this.path = join(options.data, "relay.sock");
    this.policy = new Policy({
      ...options,
      ownership: new Ownership(
        join(options.hostData, "orchestration.db"),
        options.identity,
        join(options.hostData, "agent-session-domain.db"),
      ),
      upstream: async (method, params) => this.call(method, params),
    });
  }

  private async metadata(): Promise<JsonObject | undefined> {
    try {
      return parse(await readFile(join(this.options.hostData, "orca-runtime.json")));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") log(`could not read Orca runtime metadata: ${errorMessage(error)}`);
      return undefined;
    }
  }

  private async endpoint(): Promise<{ path: string; token: string }> {
    const metadata = await this.metadata();
    const path = hostSocket(metadata);
    const token = metadata?.["authToken"];
    if (!hasText(path) || !hasText(token)) throw new Unavailable("Orca is not running on the host.");
    return { path, token };
  }

  private async call(method: string, params: JsonObject | null): Promise<unknown> {
    const { path, token } = await this.endpoint();
    const id = `relay-${randomUUID()}`;
    const request = { id, authToken: token, method, ...(params === null ? {} : { params }) };
    let upstream: Socket;
    try {
      upstream = await connectUnix(path, AbortSignal.timeout(upstreamTimeout));
    } catch (error) {
      throw new Unavailable("Could not reach Orca on the host.", { cause: error });
    }
    try {
      await send(upstream, encode(request));
      return await responseFor(upstream, id, method);
    } catch (error) {
      if (error instanceof Unavailable) throw error;
      throw new Unavailable(`${method} failed`, { cause: error });
    } finally {
      upstream.destroy();
    }
  }

  private async write(name: string, bytes: string | Buffer, mode: number): Promise<void> {
    const target = join(this.options.data, name);
    const temporary = join(this.options.data, name.replace(/([^/]+)$/, ".$1.tmp"));
    const fd = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      mode,
    );
    try {
      await fd.writeFile(bytes);
      await fd.chmod(mode);
    } finally {
      await fd.close();
    }
    await rename(temporary, target);
  }

  private async refresh(): Promise<void> {
    const metadata = await this.metadata();
    const snapshot = metadata === undefined ? "" : JSON.stringify(metadata);
    let shim: Buffer | undefined;
    try {
      shim = await readFile(join(this.options.hostData, "linux-orca-cli-shim/orca"));
    } catch {
      // The CLI shim appears once Orca publishes it.
    }
    if (
      this.lastMetadata === snapshot &&
      (this.lastShim === undefined ? shim === undefined : shim !== undefined && this.lastShim.equals(shim))
    )
      return;
    if (metadata !== undefined && hasText(hostSocket(metadata))) {
      const synthetic = {
        runtimeId: metadata["runtimeId"] ?? null,
        pid: metadata["pid"] ?? null,
        transports: [{ kind: "unix", endpoint: `${this.options.containerData}/relay.sock` }],
        authToken: dummyToken,
        startedAt: metadata["startedAt"] ?? null,
      };
      await this.write("orca-runtime.json", JSON.stringify(synthetic), 0o600);
    } else {
      await rm(join(this.options.data, "orca-runtime.json"), { force: true });
    }
    if (shim !== undefined) {
      await mkdir(join(this.options.data, "linux-orca-cli-shim"), { recursive: true, mode: 0o755 });
      await this.write("linux-orca-cli-shim/orca", shim, 0o755);
    }
    this.lastMetadata = snapshot;
    if (shim !== undefined) this.lastShim = shim;
    else delete this.lastShim;
  }

  private async envelope(request: JsonObject, token: string) {
    const method = request["method"];
    if (typeof method !== "string" || !method) throw new Denied("Missing RPC method.");
    for (const key of ["orchestrationPeerRun", "executionHost"]) {
      if (request[key] !== null && request[key] !== undefined)
        throw new Denied(`A sandbox can't send ${key}.`);
    }
    this.policy.checkEvidence(request["orchestrationCompatibilityEvidence"]);
    const admitted = await this.policy.admit(method, request["params"]);
    const outgoing: JsonObject & { id: string } = { id: `relay-${randomUUID()}`, authToken: token, method };
    if (admitted.params !== null) outgoing["params"] = admitted.params;
    const version = request["orchestrationContractVersion"];
    if (typeof version === "number" && Number.isInteger(version))
      outgoing["orchestrationContractVersion"] = version;
    for (const key of ["orchestrationRequestId", "compatibilityInvocationId"]) {
      if (boundedString(request[key])) outgoing[key] = request[key];
    }
    if (admitted.evidence && Object.keys(admitted.evidence).length > 0) {
      outgoing["orchestrationCompatibilityEvidence"] = admitted.evidence;
    }
    return { outgoing, method, filter: admitted.onResult, settle: admitted.onSettle };
  }

  private async rewrite(
    line: Buffer,
    pending: ReadonlyMap<string, Pending>,
  ): Promise<Buffer | string | undefined> {
    const frame = parse(line);
    if (frame === undefined) return undefined;
    if (!Object.hasOwn(frame, "id")) return frame["_keepalive"] === true ? line : undefined;
    const id = frame["id"];
    const job = typeof id === "string" ? pending.get(id) : undefined;
    if (job === undefined || typeof id !== "string") return undefined;
    if (!Object.hasOwn(frame, "ok")) return this.answer(frame, job);
    try {
      return await this.answer(frame, job);
    } finally {
      await settle(job);
    }
  }

  private async answer(frame: JsonObject, job: Pending): Promise<Buffer | string> {
    frame["id"] = job.id;
    if (job.filter === undefined || frame["ok"] !== true) return encode(frame);
    try {
      frame["result"] = await job.filter(frame["result"]);
      return encode(frame);
    } catch (error) {
      log(`withheld an answer it couldn't check: ${errorMessage(error)}`);
      const meta = frame["_meta"];
      return refusal(
        job.id,
        "forbidden",
        "The relay couldn't check Orca's answer.",
        isObject(meta) ? meta["runtimeId"] : null,
      );
    }
  }

  private async pump(upstream: Socket, client: Socket, pending: Map<string, Pending>): Promise<void> {
    try {
      for await (const line of frames(upstream, maxResponse)) {
        const rewritten = await this.rewrite(line, pending);
        if (rewritten !== undefined) await send(client, rewritten);
      }
    } finally {
      client.end();
    }
  }

  private async prepare(line: Buffer) {
    const runtimeId = (await this.metadata())?.["runtimeId"];
    const request = parse(line);
    const requestId = request?.["id"];
    if (request === undefined || !boundedString(requestId)) {
      return {
        kind: "close",
        frame: refusal(null, "bad_request", "Invalid JSON request", runtimeId),
      } as const;
    }
    let endpoint: Awaited<ReturnType<Relay["endpoint"]>>;
    try {
      endpoint = await this.endpoint();
    } catch (error) {
      return {
        kind: "reply",
        frame: refusal(requestId, "runtime_unavailable", errorMessage(error), runtimeId),
      } as const;
    }
    try {
      const envelope = await this.envelope(request, endpoint.token);
      return { kind: "forward", requestId, runtimeId, path: endpoint.path, ...envelope } as const;
    } catch (error) {
      if (!(error instanceof Denied || error instanceof Unavailable)) throw error;
      log(`denied ${String(request["method"])}: ${errorMessage(error)}`);
      return {
        kind: "reply",
        frame: refusal(requestId, "forbidden", errorMessage(error), runtimeId),
      } as const;
    }
  }

  private async connectUpstream(
    client: Socket,
    pending: Map<string, Pending>,
    { path, requestId, runtimeId }: Extract<Awaited<ReturnType<Relay["prepare"]>>, { kind: "forward" }>,
  ) {
    let upstream: Socket;
    try {
      upstream = await connectUnix(path);
    } catch {
      await send(
        client,
        refusal(requestId, "runtime_unavailable", "Could not reach Orca on the host.", runtimeId),
      );
      return undefined;
    }
    void this.pump(upstream, client, pending).catch(() => {
      client.destroy();
    });
    return upstream;
  }

  private async forward(
    client: Socket,
    upstream: Socket,
    pending: Map<string, Pending>,
    prepared: Extract<Awaited<ReturnType<Relay["prepare"]>>, { kind: "forward" }>,
  ): Promise<boolean> {
    const { requestId, runtimeId, outgoing, filter, method } = prepared;
    const job: Pending = { id: requestId };
    if (filter !== undefined) job.filter = filter;
    if (prepared.settle !== undefined) job.settle = prepared.settle;
    if (pending.size >= maxInFlight) {
      await settle(job);
      await send(client, refusal(requestId, "bad_request", "Too many requests", runtimeId));
      return false;
    }
    pending.set(outgoing.id, job);
    await send(upstream, encode(outgoing));
    log(method);
    return true;
  }

  private async handle(client: Socket): Promise<void> {
    const pending = new Map<string, Pending>();
    let upstream: Socket | undefined;
    client.once("close", () => {
      upstream?.destroy();
    });
    try {
      for await (const line of frames(client, maxRequest)) {
        if (line.toString().trim() === "") continue;
        const prepared = await this.prepare(line);
        if (prepared.kind !== "forward") {
          await send(client, prepared.frame);
          if (prepared.kind === "close") return;
          continue;
        }
        if (client.destroyed) {
          await settle(prepared);
          return;
        }
        upstream ??= await this.connectUpstream(client, pending, prepared);
        if (upstream === undefined) {
          await settle(prepared);
          return;
        }
        if (!(await this.forward(client, upstream, pending, prepared))) return;
      }
    } catch (error) {
      if (!(error instanceof BadFrame)) log(errorMessage(error));
    } finally {
      upstream?.destroy();
      client.end();
      const left = [...pending.values()];
      pending.clear();
      await Promise.all(left.map(settle));
    }
  }

  async serve(): Promise<void> {
    await rm(this.path, { force: true });
    await this.refresh();
    const listener = createServer((client) => {
      void this.handle(client).catch(() => {
        client.destroy();
      });
    });
    listener.maxConnections = maxConnections;
    const previous = process.umask(0o177);
    try {
      listener.listen(this.path);
    } finally {
      process.umask(previous);
    }
    try {
      await new Promise<void>((ready, fail) => {
        listener.once("listening", ready);
        listener.once("error", fail);
      });
      await chmod(this.path, 0o600);
    } catch (error) {
      listener.close();
      throw error;
    }
    let refreshing = false;
    const refresher = setInterval(() => {
      if (refreshing) return;
      refreshing = true;
      void this.refresh()
        .catch((error: unknown) => {
          log(`refresh failed: ${errorMessage(error)}`);
        })
        .finally(() => {
          refreshing = false;
        });
    }, refreshInterval);
    listener.once("close", () => clearInterval(refresher));
    listener.on("error", (error) => {
      log(errorMessage(error));
      process.exitCode = 1;
    });
  }
}

try {
  const { values } = parseArgs({
    options: {
      "host-data": { type: "string" },
      data: { type: "string" },
      "container-data": { type: "string" },
      agent: { type: "string", default: "" },
      bot: { type: "boolean", default: false },
      "preview-file": { type: "string" },
      "file-root": { type: "string", multiple: true, default: [] },
      "stage-dir": { type: "string" },
      "download-root": { type: "string" },
      help: { short: "h", type: "boolean" },
    },
  });
  const usage =
    "usage: orca-relay --host-data PATH --data PATH --container-data PATH [--agent name] [--bot] [--preview-file PATH] [--file-root DIR]... [--stage-dir DIR] [--download-root DIR]";
  const {
    "host-data": hostData,
    data,
    "container-data": containerData,
    agent,
    bot,
    "preview-file": previewFile,
    "file-root": fileRoots,
    "stage-dir": stageDir,
    "download-root": downloadRoot,
  } = values;
  const botToken = bot ? process.env["ORCA_BOT_TOOLS_TOKEN"]?.trim() : undefined;
  if (values.help) process.stdout.write(`${usage}\n`);
  else if (hostData === undefined || data === undefined || containerData === undefined) {
    process.stderr.write(`${usage}\n`);
    process.exitCode = 2;
  } else {
    const relay = new Relay({
      hostData,
      data,
      containerData,
      agent,
      bot,
      identity: new Identity(process.env),
      ...(previewFile === undefined ? {} : { previewFile }),
      fileRoots,
      ...(stageDir === undefined ? {} : { stageDir }),
      ...(downloadRoot === undefined ? {} : { downloadRoot }),
      ...(botToken ? { botToken } : {}),
    });
    await relay.serve();
  }
} catch (error) {
  log(errorMessage(error));
  process.exitCode = 1;
}
