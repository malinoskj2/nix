import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { open, rm } from "node:fs/promises";
import { constants } from "node:os";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { errorMessage } from "./json-object.js";
import { tryLock } from "./linux-bindings.js";
import type { RunnerConfig } from "./runner-config.js";
import { kindLabel, log, ownerLabel, hash, PortUnavailable, refuse } from "./runner-domain.js";
import type { Emit } from "./runner-domain.js";

// eslint-disable-next-line @typescript-eslint/strict-void-return -- Node's custom promisifier preserves the child process options and stderr on failure.
const execFileAsync = promisify(execFile);

export interface CommandOptions {
  check?: boolean;
  timeout?: number;
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class Mutex {
  private available: Promise<void> = Promise.resolve();

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.available;
    const { promise, resolve: unlock } = Promise.withResolvers<undefined>();
    this.available = promise;
    await previous;
    try {
      return await operation();
    } finally {
      unlock(undefined);
    }
  }
}

export async function lockedPorts<T>(
  path: string,
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  const lock = await open(path, "a");
  try {
    while (!tryLock(lock.fd)) await setTimeout(50, undefined, { signal });
    signal.throwIfAborted();
    return await operation();
  } finally {
    await lock.close();
  }
}

export async function attempt(description: string, operation: () => Promise<unknown>): Promise<boolean> {
  try {
    await operation();
    return true;
  } catch (error) {
    log(`${description} failed: ${errorMessage(error)}`);
    return false;
  }
}

export function words(value: string): string[] {
  return value.split(/\s+/).filter(Boolean);
}

export async function wipe(path: string): Promise<void> {
  await attempt(`making ${path} writable`, async () => execFileAsync("chmod", ["-R", "u+w", path]));
  await rm(path, { recursive: true, force: true });
}

function signalExit(signal: unknown): number | undefined {
  if (typeof signal !== "string") return undefined;
  const entry = Object.entries(constants.signals).find(([name]) => name === signal);
  return entry === undefined ? undefined : -entry[1];
}

function commandResult(error: unknown): CommandResult | undefined {
  if (
    !(error instanceof Error) ||
    !("stdout" in error) ||
    typeof error.stdout !== "string" ||
    !("stderr" in error) ||
    typeof error.stderr !== "string"
  )
    return undefined;
  const code =
    "code" in error && typeof error.code === "number"
      ? error.code
      : "signal" in error
        ? signalExit(error.signal)
        : undefined;
  return code === undefined ? undefined : { code, stdout: error.stdout, stderr: error.stderr };
}

export class Timeout extends Error {}

export class Engine {
  readonly config: RunnerConfig;
  readonly owner: string;
  private readonly volumes = new Mutex();
  private controller = new AbortController();

  constructor(config: RunnerConfig, owner: string = config.owner) {
    this.config = config;
    this.owner = owner;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  stopWork(): void {
    this.controller.abort();
  }

  startCleanup(): void {
    this.controller = new AbortController();
  }

  async docker(argv: string[], options: CommandOptions = {}): Promise<CommandResult> {
    const timeout = options.timeout ?? 300;
    try {
      const { stdout, stderr } = await execFileAsync(this.config.docker, argv, {
        encoding: "utf8",
        timeout: timeout * 1000,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024 * 1024,
        signal: this.signal,
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      if (error instanceof Error && "killed" in error && error.killed === true && !this.signal.aborted) {
        throw new Timeout(`docker ${argv[0]} exceeded ${timeout} s`, { cause: error });
      }
      const result = commandResult(error);
      if (result !== undefined) {
        if (options.check === false) return result;
        const operation = argv[0];
        const diagnostic = `docker ${operation} failed: ${result.stderr.trim().slice(-2000)}`;
        // Docker reports bind collisions in stderr without a distinct exit status.
        if (
          (operation === "create" || operation === "start") &&
          /port is already allocated/i.test(result.stderr)
        ) {
          throw new PortUnavailable(diagnostic);
        }
        refuse(diagnostic);
      }
      throw error;
    }
  }

  async owned(kind: "ps" | "network" | "volume" | "image", ...filters: string[]): Promise<string[]> {
    const args = [kind, kind === "ps" ? "-a" : "ls", "-q", "--filter", `label=${ownerLabel}=${this.owner}`];
    for (const filter of filters) args.push("--filter", filter);
    return words((await this.docker(args, { check: false })).stdout);
  }

  async disconnectOwner(network: string): Promise<void> {
    await this.docker(["network", "disconnect", "--force", network, this.owner], { check: false });
  }

  async removeOwned(filters: string[], networks: "keep" | "remove" = "remove"): Promise<void> {
    // The runner has always attempted each removal even when Docker reports a nonzero status.
    const containers = await this.owned("ps", ...filters);
    if (containers.length > 0)
      await this.docker(["rm", "--force", "--volumes", ...containers], { check: false });
    if (networks === "remove") {
      for (const network of await this.owned("network", ...filters)) {
        await this.disconnectOwner(network);
        await this.docker(["network", "rm", network], { check: false });
      }
    }
    const volumes = await this.owned("volume", ...filters);
    if (volumes.length > 0) await this.docker(["volume", "rm", ...volumes], { check: false });
    const images = new Set(await this.owned("image", ...filters));
    if (images.size > 0)
      await this.docker(["image", "rm", "--force", ...[...images].sort()], { check: false });
  }

  async removeCandidateImages(oid: string): Promise<void> {
    const command = ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "agent-sandbox-candidate"];
    const tags = words((await this.docker(command, { check: false })).stdout).filter((tag) =>
      tag.startsWith(`agent-sandbox-candidate:${oid}-`),
    );
    if (tags.length > 0) await this.docker(["image", "rm", "--force", ...tags], { check: false });
  }

  async rootVolume(root: string): Promise<string> {
    const name = `asr-root-${hash(this.owner)}-${hash(root, 8)}`;
    return this.volumes.run(async () => {
      const inspect = await this.docker(["volume", "inspect", name], { check: false });
      if (inspect.code !== 0) {
        await this.docker([
          "volume",
          "create",
          "--driver",
          "local",
          "--opt",
          "type=none",
          "--opt",
          "o=bind",
          "--opt",
          `device=${root}`,
          "--label",
          `${ownerLabel}=${this.owner}`,
          "--label",
          `${kindLabel}=root`,
          name,
        ]);
      }
      return name;
    });
  }

  async stream(args: string[], emit: Emit, timeout: number): Promise<number> {
    this.signal.throwIfAborted();
    const child = spawn(this.config.docker, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal: this.signal,
      killSignal: "SIGKILL",
    });
    const deadline = new AbortController();
    const cancel = new AbortController();
    const timer = setTimeout(timeout * 1000, undefined, { signal: cancel.signal })
      .then(() => {
        deadline.abort();
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      })
      .catch(() => undefined);
    const exit = once(child, "close");
    void exit.catch(() => undefined);
    async function read(stream: NodeJS.ReadableStream, channel: "out" | "err"): Promise<void> {
      stream.setEncoding("utf8");
      for await (const text of stream) {
        if (typeof text !== "string") throw new TypeError("Expected text from Docker");
        await emit(channel, text);
      }
    }
    try {
      await Promise.all([read(child.stdout, "out"), read(child.stderr, "err")]);
      const outcome: unknown[] = await exit;
      const [code, signal] = outcome;
      if (deadline.signal.aborted) {
        await emit("err", `sandbox-runner: timed out after ${timeout} s\n`);
        return 124;
      }
      return typeof code === "number" ? code : (signalExit(signal) ?? -1);
    } catch (error) {
      if (!deadline.signal.aborted) throw error;
      await emit("err", `sandbox-runner: timed out after ${timeout} s\n`);
      return 124;
    } finally {
      cancel.abort();
      await timer;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
        await exit.catch(() => undefined);
      }
    }
  }
}
