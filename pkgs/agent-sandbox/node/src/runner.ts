import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { errorCode, errorMessage, isObject } from "./json-object.js";
import { readRunnerConfig, usage } from "./runner-config.js";
import type { RunnerConfig } from "./runner-config.js";
import { display, hash, log, ownerLabel, Refused, refuse } from "./runner-domain.js";
import type { Emit, Request } from "./runner-domain.js";
import { Egress, readEgress } from "./runner-egress.js";
import { attempt, Engine, Timeout, words } from "./runner-host.js";
import { Images } from "./runner-images.js";
import { Projects } from "./runner-projects.js";
import { Sandboxes } from "./runner-sandboxes.js";
import { BadFrame, encode, frames, send } from "./socket-frames.js";

const maxRequest = 4 << 20;
const maxConnections = 16;

type Operation = (request: Request, emit: Emit) => unknown;

function live(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

async function ownerOf(directory: string): Promise<string | undefined> {
  try {
    return (await readFile(join(directory, "owner"), "utf8")).trim() || undefined;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new Error(`could not read runner owner record in ${directory}`, { cause: error });
  }
}

class Runner {
  private readonly engine: Engine;
  private readonly images: Images;
  private readonly egress: Egress | undefined;
  private readonly sandboxes: Sandboxes;
  private readonly projects: Projects;
  private readonly operations: ReadonlyMap<string, Operation>;

  constructor(config: RunnerConfig, egress: Request | undefined) {
    const engine = new Engine(config);
    this.engine = engine;
    this.egress = egress === undefined ? undefined : new Egress(engine, egress);
    this.images = new Images(engine);
    this.sandboxes = new Sandboxes(engine, this.images, this.egress);
    this.projects = new Projects(engine, this.egress);
    this.operations = new Map<string, Operation>([
      ["ls", () => this.list()],
      ["image.load", this.images.load.bind(this.images)],
      ["sandbox.launch", this.sandboxes.launch.bind(this.sandboxes)],
      ["sandbox.exec", this.sandboxes.exec.bind(this.sandboxes)],
      ["sandbox.logs", this.sandboxes.logs.bind(this.sandboxes)],
      ["sandbox.rm", this.sandboxes.remove.bind(this.sandboxes)],
      ["compose.project", (request) => ({ project: this.projects.name(request) })],
      ["compose.build", this.projects.build.bind(this.projects)],
      ["compose.up", this.projects.up.bind(this.projects)],
      ["compose.ps", this.projects.ps.bind(this.projects)],
      ["compose.logs", this.projects.logs.bind(this.projects)],
      ["compose.exec", this.projects.exec.bind(this.projects)],
      ["compose.down", this.projects.remove.bind(this.projects)],
    ]);
  }

  private list() {
    return {
      owner: this.engine.owner,
      sandboxes: this.sandboxes.list(),
      projects: this.projects.list(),
      images: this.images.list(),
    };
  }

  private async containerExists(name: string): Promise<boolean> {
    return (await this.engine.docker(["container", "inspect", name], { check: false })).code === 0;
  }

  private async resourceOwners(): Promise<Set<string>> {
    const owners = new Set<string>();
    for (const kind of ["ps", "network", "volume"]) {
      const listing = kind === "ps" ? ["ps", "-a"] : [kind, "ls"];
      const { stdout } = await this.engine.docker(
        [...listing, "--filter", `label=${ownerLabel}`, "--format", `{{.Label "${ownerLabel}"}}`],
        { check: false },
      );
      for (const owner of words(stdout)) owners.add(owner);
    }
    return owners;
  }

  private async runnerRecords() {
    const { state } = this.engine.config;
    const parent = dirname(state);
    const dirs = await readdir(parent, { withFileTypes: true }).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    });
    const records = new Map<string, string | undefined>();
    const liveRunners = new Set<string>();
    for (const entry of dirs.filter((entry) => entry.isDirectory())) {
      const path = join(parent, entry.name);
      const owner = await ownerOf(path);
      records.set(path, owner);
      if (owner === undefined || path === state) continue;
      try {
        if (live(Number(await readFile(join(path, "pid"), "utf8")))) liveRunners.add(owner);
      } catch {
        // A runner that exited can remove its PID file during the sweep.
      }
    }
    return { records, liveRunners };
  }

  private async withdrawOrphanNetworks(owner: string, sweeper: Engine): Promise<boolean> {
    if (this.egress === undefined) return true;
    const peers = await this.egress.gatePeers();
    if (peers !== undefined && !peers.has(owner)) return true;
    const egress = new Egress(sweeper, this.egress.config);
    return attempt(`withdrawing ${owner}'s stack networks`, async () => {
      await egress.revokeAllStackNetworks();
    });
  }

  private async sweepOrphans(): Promise<void> {
    const config = this.engine.config;
    const owners = await this.resourceOwners();
    const { records, liveRunners } = await this.runnerRecords();

    for (const owner of owners) {
      if (owner !== config.owner && (liveRunners.has(owner) || (await this.containerExists(owner)))) continue;
      const sweeper = new Engine(config, owner);
      const released = await this.withdrawOrphanNetworks(owner, sweeper);
      await sweeper.removeOwned([], released ? "remove" : "keep");
    }

    for (const [directory, owner] of records) {
      if (
        directory === config.state ||
        owner === undefined ||
        (!liveRunners.has(owner) && !(await this.containerExists(owner)))
      ) {
        if (owner !== undefined) await this.engine.removeCandidateImages(hash(owner));
        await attempt(`removing ${directory}`, async () => {
          await this.engine.removeState(directory);
        });
      }
    }
  }

  private async reap(): Promise<void> {
    const now = performance.now();
    for (const id of this.sandboxes.idle(now)) {
      await attempt(`removing idle ${id}`, async () => this.sandboxes.remove({ id }));
    }
    for (const project of this.projects.idle(now)) {
      await attempt(`compose down idle ${project}`, async () => this.projects.down(project));
    }
  }

  private async cleanup(): Promise<void> {
    await this.projects.cleanup();
    const egress = this.egress;
    const released =
      egress === undefined ||
      (await attempt("withdrawing stack networks", async () => {
        await egress.revokeAllStackNetworks();
      }));
    await attempt("removing owned resources", async () => {
      await this.engine.removeOwned([], released ? "remove" : "keep");
    });
    await this.sandboxes.cleanup();
    await attempt("removing candidate images", async () => {
      await this.engine.removeCandidateImages(hash(this.engine.owner));
    });
    await attempt("removing runner state", async () => {
      await this.engine.removeState(this.engine.config.state);
    });
  }

  private async request(client: Socket): Promise<Request> {
    for await (const data of frames(client, maxRequest, "allow-eof")) {
      if (data.length > maxRequest) refuse("request too large");
      const request: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
      if (!isObject(request)) refuse("request must be a JSON object");
      return request;
    }
    throw new SyntaxError("expected a JSON request");
  }

  private async handle(client: Socket): Promise<void> {
    const emit: Emit = async (stream, text) => {
      await send(client, encode({ [stream]: text }));
    };
    let result: unknown;
    try {
      const request = await this.request(client);
      const op = request["op"];
      const operation = typeof op === "string" ? this.operations.get(op) : undefined;
      if (operation === undefined) {
        refuse(`unknown operation ${display(op)}; allowed: ${[...this.operations.keys()].sort().join(", ")}`);
      }
      result = { result: await operation(request, emit) };
    } catch (error) {
      if (client.destroyed) return;
      if (error instanceof Refused) result = { error: errorMessage(error) };
      else if (error instanceof BadFrame) result = { error: "request too large" };
      else if (error instanceof Timeout) result = { error: `timed out: ${errorMessage(error)}` };
      else if (error instanceof SyntaxError || error instanceof TypeError)
        result = { error: `bad request: ${errorMessage(error)}` };
      else {
        log(errorMessage(error));
        result = { error: "runner operation failed" };
      }
    }
    if (!client.destroyed) await send(client, encode(result));
  }

  async serve(): Promise<void> {
    const { state, owner, socket } = this.engine.config;
    await attempt("sweeping orphaned runner state", async () => {
      await this.sweepOrphans();
    });
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "owner"), `${owner}\n`);
    await writeFile(join(state, "pid"), `${process.pid}\n`);
    await rm(socket, { force: true });
    const clients = new Map<Socket, Promise<void>>();
    let reaping: Promise<void> | undefined;

    const listener = createServer({ allowHalfOpen: true }, (client) => {
      const settled = this.handle(client)
        .catch((error: unknown) => {
          if (!client.destroyed) log(`could not send runner reply: ${errorMessage(error)}`);
        })
        .finally(() => {
          client.end(() => {
            client.destroy();
          });
          clients.delete(client);
        });
      client.on("error", () => {
        client.destroy();
      });
      clients.set(client, settled);
    });
    listener.maxConnections = maxConnections;

    const previous = process.umask(0o177);
    try {
      listener.listen(socket);
    } finally {
      process.umask(previous);
    }
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("listening", resolve);
        listener.once("error", reject);
      });
      await chmod(socket, 0o600);
    } catch (error) {
      listener.close();
      await this.cleanup();
      throw error;
    }
    const timer = setInterval(() => {
      reaping ??= this.reap().finally(() => {
        reaping = undefined;
      });
      void reaping.catch((error: unknown) => log(`reaper failed: ${errorMessage(error)}`));
    }, 60_000);
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
    const { promise: shutdown, resolve: finish } = Promise.withResolvers<undefined>();
    const stop = () => {
      finish(undefined);
    };
    for (const signal of signals) process.on(signal, stop);
    const failed = (error: Error) => {
      log(errorMessage(error));
      stop();
    };
    listener.on("error", failed);
    try {
      await shutdown;
    } finally {
      clearInterval(timer);
      listener.close();
      this.engine.stopWork();
      for (const client of clients.keys()) client.destroy();
      for (const operation of clients.values()) await operation;
      await reaping;
      this.engine.startCleanup();
      await this.cleanup();
      await rm(socket, { force: true });
      for (const signal of signals) process.off(signal, stop);
    }
  }
}

async function main(): Promise<void> {
  let config: ReturnType<typeof readRunnerConfig>;
  try {
    config = readRunnerConfig(process.argv.slice(2));
  } catch (error) {
    log(errorMessage(error));
    process.stderr.write(`${usage}\n`);
    process.exitCode = 2;
    return;
  }
  if (config.kind === "help") {
    process.stdout.write(`${usage}\n`);
    return;
  }
  // The Nix daemon treats root as a trusted client and its socket is mounted in siblings.
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) refuse("refusing to run as root");
  await new Runner(config, await readEgress(config.egressConfig)).serve();
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    log(errorMessage(error));
    process.exitCode = 1;
  }
}
