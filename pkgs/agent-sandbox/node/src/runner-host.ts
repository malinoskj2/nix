import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants as fsConstants } from "node:fs";
import { access, lstat, open, readFile, readdir, realpath, rm } from "node:fs/promises";
import { constants } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { errorCode, errorMessage } from "./json-object.js";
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

export function inside(parent: string, path: string): boolean {
  const rest = relative(parent, path);
  return rest !== "" && rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest);
}

const sandboxDirectory = /^agent-sandbox-run-[0-9a-f]+-[0-9a-f]+$/;

async function wipe(path: string): Promise<void> {
  await attempt(`making ${path} writable`, async () => execFileAsync("chmod", ["-R", "u+rwX", "--", path]));
  await rm(path, { recursive: true, force: true });
}

function unescapeMount(field: string): string {
  return field.replaceAll(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

async function mountedBeneath(path: string): Promise<string | undefined> {
  const paths = new Set([path, await realpath(path)]);
  const table = await readFile("/proc/self/mountinfo", "utf8");
  for (const line of table.split("\n")) {
    const point = line.split(" ")[4];
    if (point === undefined) continue;
    const target = unescapeMount(point);
    if ([...paths].some((candidate) => target === candidate || inside(candidate, target))) return target;
  }
  return undefined;
}

async function nixStoreCommand(name: string): Promise<string> {
  for (const directory of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!directory.startsWith("/nix/store/")) continue;
    const candidate = join(directory, name);
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep looking further along PATH.
    }
  }
  refuse(`no ${name} from /nix/store on PATH`);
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

  async containerGone(name: string): Promise<boolean> {
    const inspect = await this.docker(["container", "inspect", "--format", "{{.Id}}", name], {
      check: false,
    });
    return inspect.code !== 0 && /no such (?:container|object)/i.test(inspect.stderr);
  }

  // Docker creates missing bind targets as root, which the runner's user can't delete. A
  // directory is only removed once nothing can still be using it: every sandbox container it
  // belonged to is gone and nothing is mounted beneath it.
  async removeState(path: string): Promise<void> {
    if (!inside(dirname(this.config.state), path)) refuse(`${path} is outside the runner state`);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    if (!info.isDirectory()) {
      await rm(path, { force: true });
      return;
    }
    if (info.uid !== process.getuid?.()) refuse(`${path} is not owned by the runner's user`);
    await (sandboxDirectory.test(basename(path))
      ? this.requireGone(basename(path))
      : this.removeSandboxStates(path));
    const mount = await mountedBeneath(path);
    if (mount !== undefined) refuse(`${mount} is still mounted; keeping ${path}`);
    try {
      await wipe(path);
      return;
    } catch (error) {
      if (errorCode(error) !== "EACCES" && errorCode(error) !== "EPERM") throw error;
    }
    await this.reclaim(path);
    await wipe(path);
  }

  private async requireGone(name: string): Promise<void> {
    if (!(await this.containerGone(name))) refuse(`${name} still exists; keeping its directory`);
  }

  private async removeSandboxStates(path: string): Promise<void> {
    let kept = 0;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (!entry.isDirectory() || !sandboxDirectory.test(entry.name)) continue;
      const removed = await attempt(`removing ${entry.name}'s directory`, async () => {
        await this.removeState(join(path, entry.name));
      });
      if (!removed) kept++;
    }
    if (kept > 0) refuse(`keeping ${path} for ${kept} sandbox directories that remain`);
  }

  private async reclaim(path: string): Promise<void> {
    if (/[,"\n]/.test(path)) refuse(`can't reclaim ${path}: it contains commas, quotes or newlines`);
    const chown = await nixStoreCommand("chown");
    log(`reclaiming root-owned entries in ${path}`);
    const name = `asr-reclaim-${hash(this.config.owner)}-${randomBytes(3).toString("hex")}`;
    try {
      await this.reclaimWith(name, chown, path);
    } catch (error) {
      if (error instanceof Timeout) await this.docker(["rm", "--force", name], { check: false });
      throw error;
    }
  }

  private async reclaimWith(name: string, chown: string, path: string): Promise<void> {
    await this.docker(
      [
        "run",
        "--rm",
        "--pull",
        "never",
        "--name",
        name,
        "--network",
        "none",
        "--user",
        "0:0",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "CHOWN",
        "--cap-add",
        "DAC_OVERRIDE",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
        "--pids-limit",
        "64",
        "--memory",
        "256m",
        "--cgroup-parent",
        "agent-sandbox.slice",
        "--volume",
        "/nix/store:/nix/store:ro",
        "--mount",
        `type=bind,src=${path},dst=/reclaim`,
        "--label",
        `${ownerLabel}=${this.config.owner}`,
        "--label",
        `${kindLabel}=reclaim`,
        "--entrypoint",
        chown,
        this.config.image,
        "-R",
        "-P",
        "-h",
        `${process.getuid?.()}:${process.getgid?.()}`,
        "/reclaim",
      ],
      { timeout: 300 },
    );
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
