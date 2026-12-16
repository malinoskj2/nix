import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { errorCode, errorMessage, isObject, object, hasText } from "./json-object.js";
import { display, log, PortUnavailable, projectLabel, refuse, string } from "./runner-domain.js";
import type { Emit, Request } from "./runner-domain.js";
import { attempt, type Engine, Mutex } from "./runner-host.js";
import { connectUnix, encode, frames, send } from "./socket-frames.js";

// eslint-disable-next-line @typescript-eslint/strict-void-return -- Node's custom promisifier preserves the command timeout and stdout.
const execFileAsync = promisify(execFile);

export interface EgressState {
  ingress: string;
  forwarders: { child: ChildProcess; stopped: Promise<void>; failed: boolean }[];
  registered: boolean;
}

export async function readEgress(path: string | undefined): Promise<Request | undefined> {
  if (path === undefined) return undefined;
  try {
    const config = object(JSON.parse(await readFile(path, "utf8")));
    const sandbox = config["sandbox"];
    return sandbox === undefined || sandbox === null ? undefined : object(sandbox);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
}

function stop(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
}

async function stopForwarders(state: EgressState): Promise<void> {
  for (const { child } of state.forwarders) stop(child);
  for (const { child, stopped } of state.forwarders) {
    const controller = new AbortController();
    const kill = setTimeout(5000, undefined, { signal: controller.signal }).then(
      () => {
        child.kill("SIGKILL");
      },
      () => undefined,
    );
    await stopped;
    controller.abort();
    await kill;
  }
  state.forwarders = [];
}

export class Egress {
  readonly config: Request;
  readonly grants = new Mutex();
  private readonly engine: Engine;

  constructor(engine: Engine, config: Request) {
    this.engine = engine;
    this.config = config;
  }

  async gate(request: Request): Promise<Request> {
    let result: Request = {};
    try {
      const client = await connectUnix(
        string(this.config["gate"]),
        AbortSignal.any([this.engine.signal, AbortSignal.timeout(10000)]),
      );
      try {
        await send(client, encode(request));
        for await (const line of frames(client, 4 * 1024 * 1024)) {
          result = object(JSON.parse(line.toString()));
          break;
        }
      } finally {
        client.destroy();
      }
    } catch (error) {
      refuse(
        `the egress gate isn't answering (${errorMessage(error)}); check systemctl status agent-broker-egress-gate`,
      );
    }
    if (result["ok"] !== true) {
      const detail = result["error"];
      refuse(`the egress gate refused: ${typeof detail === "string" ? detail : display(detail)}`);
    }
    return result;
  }

  async networkSubnets(networks: string[]): Promise<string[]> {
    if (networks.length === 0) return [];
    const result = await this.engine.docker(
      ["network", "inspect", ...networks, "--format", "{{json .IPAM.Config}}"],
      { check: false },
    );
    const subnets: string[] = [];
    for (const line of result.stdout.trim().split("\n")) {
      try {
        const entries: unknown = JSON.parse(line);
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (isObject(entry) && typeof entry["Subnet"] === "string" && entry["Subnet"])
            subnets.push(entry["Subnet"]);
        }
      } catch {
        // Docker emits incomplete rows while a network is disappearing.
      }
    }
    return subnets;
  }

  async publishStackNetworks(excluding?: string): Promise<void> {
    let networks = await this.engine.owned("network", `label=${projectLabel}`);
    if (excluding !== undefined) {
      const leaving = new Set(await this.engine.owned("network", `label=${projectLabel}=${excluding}`));
      networks = networks.filter((id) => !leaving.has(id));
    }
    await this.gate({
      op: "networks",
      name: this.engine.owner,
      networks: await this.networkSubnets(networks),
    });
  }

  async syncStackNetworks(emit: Emit): Promise<void> {
    try {
      await this.grants.run(async () => {
        await this.publishStackNetworks();
      });
    } catch (error) {
      log(`stack networks not registered with the egress gate: ${errorMessage(error)}`);
      await emit(
        "err",
        `sandbox-runner: warning: the proxy won't reach this stack's services: ${errorMessage(error)}\n`,
      );
    }
  }

  async revokeAllStackNetworks(): Promise<void> {
    await this.grants.run(async () => {
      await this.gate({ op: "networks", name: this.engine.owner, networks: [] });
    });
  }

  async gatePeers(): Promise<ReadonlySet<string> | undefined> {
    try {
      const path = `${dirname(string(this.config["gate"]))}/peers.json`;
      const contents: unknown = JSON.parse(await readFile(path, "utf8"));
      if (isObject(contents)) return new Set(Object.keys(contents));
      if (Array.isArray(contents) && contents.every((entry: unknown) => typeof entry === "string"))
        return new Set(contents);
      return undefined;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") log(`could not read egress peer registry: ${errorMessage(error)}`);
      return undefined; // An unreadable registry must not release a subnet still granted there.
    }
  }

  async sandboxArgs(state: EgressState): Promise<string[]> {
    await mkdir(state.ingress, { mode: 0o700 });
    const group = string(this.config["group"]);
    let gid: string | undefined;
    try {
      gid = (await execFileAsync("getent", ["group", group], { timeout: 5000 })).stdout.split(":")[2];
    } catch (error) {
      refuse(`group ${group} is missing: ${errorMessage(error)}`);
    }
    if (gid === undefined || !/^\d+$/.test(gid)) refuse(`group ${group} is missing`);
    const args = [
      "--network",
      string(this.config["network"]),
      "--group-add",
      gid,
      "--volume",
      `${state.ingress}:/run/agent-ingress`,
    ];
    const env = this.engine.config.egressEnv;
    if (hasText(env)) args.push("--env-file", env);
    const push = this.config["push"];
    if (typeof push === "string") {
      const info = await stat(push).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
      if (info?.isDirectory()) args.push("--volume", `${push}:/run/agent-push:ro`);
    }
    const fal = this.config["fal"];
    if (typeof fal === "string") {
      const info = await stat(fal).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
      if (info?.isDirectory()) args.push("--volume", `${fal}:/run/agent-fal:ro`);
    }
    return args;
  }

  async ingress(name: string, state: EgressState, publish: string[]): Promise<string[]> {
    await stopForwarders(state);
    const kept: string[] = [];
    const previews: number[] = [];
    for (let index = 0; index < publish.length; index++) {
      const arg = publish[index];
      if (arg === undefined) continue;
      if (arg !== "--publish") {
        kept.push(arg);
        continue;
      }
      const parts = publish[++index]?.split(":") ?? [];
      const [bind, hostPort, port] = parts.length === 3 ? parts : ["0.0.0.0", ...parts];
      if (hostPort === undefined || port === undefined) throw new Error("Invalid preview port binding");
      if (parts.length === 2) previews.push(Number(hostPort));
      // Relative socket paths stay below Linux's Unix-domain address limit.
      const child = spawn(
        this.engine.config.socat,
        [`TCP-LISTEN:${hostPort},bind=${bind},fork,reuseaddr`, `UNIX-CONNECT:${port}.sock`],
        {
          cwd: state.ingress,
          argv0: `agent-sandbox-ingress ${state.ingress}`,
          stdio: "ignore",
        },
      );
      const forwarder = { child, failed: false, stopped: Promise.resolve() };
      forwarder.stopped = once(child, "close").then(
        () => undefined,
        () => {
          forwarder.failed = true;
        },
      );
      state.forwarders.push(forwarder);
    }
    await setTimeout(200);
    if (
      state.forwarders.some(
        ({ child, failed }) => failed || child.exitCode !== null || child.signalCode !== null,
      )
    ) {
      await stopForwarders(state);
      throw new PortUnavailable("port is already allocated");
    }
    const reply = await this.gate({
      op: "register",
      name,
      pid: process.pid,
      preview: { address: this.engine.config.previewAddress, ports: previews },
      networks: await this.networkSubnets([string(this.config["network"])]),
      owner: this.engine.owner,
    });
    state.registered = true;
    return [...kept, "--volume", `${string(reply["dir"])}:/run/agent-egress:ro`];
  }

  async release(name: string, state: EgressState): Promise<void> {
    await stopForwarders(state);
    if (state.registered) {
      const released = await attempt(`unregistering ${name}`, async () =>
        this.gate({ op: "unregister", name }),
      );
      if (released) state.registered = false;
    }
  }
}
