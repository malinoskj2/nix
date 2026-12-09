import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { errorCode, isObject, hasText } from "./json-object.js";
import {
  argumentsFor,
  display,
  environmentArgs,
  hash,
  kindLabel,
  ownerLabel,
  PortUnavailable,
  refuse,
  requested,
  string,
  tailFor,
  timeoutFor,
} from "./runner-domain.js";
import type { Emit, Request } from "./runner-domain.js";
import type { Egress, EgressState } from "./runner-egress.js";
import { attempt, inside, lockedPorts, words } from "./runner-host.js";
import type { Engine } from "./runner-host.js";
import type { Images } from "./runner-images.js";
import { Pins } from "./runner-worktrees.js";

const maxSandboxes = 4;
const previewPorts = [8080, 8081, 8082, 8083, 8084];

interface Sandbox {
  pins: Pins;
  image: string;
  touched: number;
  egress?: EgressState;
}

interface SandboxLaunch {
  id: string;
  image: string;
  worktree: string;
  address: string;
  vnc_url: string;
  preview_urls: Record<string, string>;
}

async function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.setTimeout(200, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function freePort(start: number, taken: Set<number>, last = 65535): Promise<number> {
  for (let port = start; port <= last; port++) {
    if (!taken.has(port) && !(await portOpen(port))) {
      taken.add(port);
      return port;
    }
  }
  refuse("no free preview ports");
}

async function exists(path: string, type?: "directory"): Promise<boolean> {
  try {
    const entry = await stat(path);
    return type === undefined || entry.isDirectory();
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
    throw error;
  }
}

interface MountTarget {
  target: string;
  source?: string;
}

function mountTarget(flag: string | undefined, value: string): MountTarget | undefined {
  if (flag === "--tmpfs") return { target: value.split(":")[0] ?? "" };
  if (flag === "--volume") {
    const [source, target] = value.split(":");
    if (target === undefined) return undefined;
    return source?.startsWith("/") === true ? { target, source } : { target };
  }
  if (flag !== "--mount") return undefined;
  const fields = new Map(
    value.split(",").map((field): [string, string] => {
      const split = field.indexOf("=");
      return split < 0 ? [field, ""] : [field.slice(0, split), field.slice(split + 1)];
    }),
  );
  const target = fields.get("dst") ?? fields.get("destination") ?? fields.get("target");
  const source = fields.get("type") === "bind" ? (fields.get("src") ?? fields.get("source")) : undefined;
  if (target === undefined) return undefined;
  return source === undefined ? { target } : { target, source };
}

function mountTargets(args: string[]): MountTarget[] {
  return args.flatMap((flag, index) => {
    const target = index + 1 < args.length ? mountTarget(flag, args[index + 1] ?? "") : undefined;
    return target === undefined ? [] : [target];
  });
}

async function ownedEntry(path: string, kind: "directory" | "file"): Promise<void> {
  const entry = await lstat(path);
  const matches = kind === "directory" ? entry.isDirectory() : entry.isFile();
  if (!matches || entry.uid !== process.getuid?.()) refuse(`${path} is not a ${kind} the runner owns`);
}

async function makeDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o755 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  await ownedEntry(path, "directory");
}

async function makeFile(path: string): Promise<void> {
  try {
    await (await open(path, "wx", 0o644)).close();
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  await ownedEntry(path, "file");
}

// Docker creates a missing mount target inside a bind mount as root, which leaves the runner's
// user unable to remove the sandbox's directory. Creating each target first, one component at a
// time and refusing symlinks, keeps the whole tree the runner's own.
export async function prepareMountTargets(args: string[], binds: [string, string][]): Promise<void> {
  for (const { target, source } of mountTargets(args)) {
    const bind = binds
      .filter(([container]) => inside(container, target))
      .sort(([left], [right]) => right.length - left.length)[0];
    if (bind === undefined) continue;
    const [container, host] = bind;
    const parts = relative(container, target).split("/");
    const last = parts.pop() ?? "";
    let current = host;
    for (const part of parts) {
      current = join(current, part);
      await makeDirectory(current);
    }
    current = join(current, last);
    const file = source !== undefined && (await stat(source).catch(() => undefined))?.isFile() === true;
    await (file ? makeFile(current) : makeDirectory(current));
  }
}

export class Sandboxes {
  private readonly entries = new Map<string, Sandbox>();
  private readonly engine: Engine;
  private readonly images: Images;
  private readonly egress: Egress | undefined;

  constructor(engine: Engine, images: Images, egress: Egress | undefined) {
    this.engine = engine;
    this.images = images;
    this.egress = egress;
  }

  list(): { id: string; worktree: string }[] {
    return [...this.entries].map(([id, value]) => ({ id, worktree: value.pins.worktree }));
  }

  idle(now: number): string[] {
    return [...this.entries]
      .filter(([, entry]) => now - entry.touched > this.engine.config.ttl * 1000)
      .map(([name]) => name);
  }

  async cleanup(): Promise<void> {
    for (const [name, entry] of this.entries) {
      await attempt(`releasing ${name}'s egress`, async () => {
        await this.release(name, entry);
      });
      entry.pins.close();
    }
  }

  async launch(request: Request, emit: Emit): Promise<SandboxLaunch> {
    const config = this.engine.config;
    if (requested(request["steam"]) && config.noSteam) refuse("this host's sandboxes have no Steam support");
    if (requested(request["steam"]) && this.egress !== undefined) {
      refuse(
        "a sandbox behind the egress proxy can't start a Steam sandbox, which would have no proxy; ask the human to start one with sandbox --steam",
      );
    }
    const image = await this.images.allowed(request["image"]);
    const worktree = string(request["worktree"]);
    if (/[,"\n]/.test(worktree)) refuse("the worktree path may not contain commas, quotes or newlines");
    if (this.entries.size >= maxSandboxes) refuse(`at most ${maxSandboxes} disposable sandboxes per sandbox`);
    const pins = new Pins(worktree, config.roots, config.denied);
    const name = `agent-sandbox-run-${hash(config.owner)}-${randomBytes(3).toString("hex")}`;
    const entry: Sandbox = { pins, image, touched: performance.now() };
    this.entries.set(name, entry);
    try {
      return await this.create(name, entry, request, emit);
    } catch (error) {
      this.entries.delete(name);
      await attempt(`removing ${name}`, async () =>
        this.engine.docker(["rm", "--force", "--volumes", name], { check: false }),
      );
      await attempt(`releasing ${name}'s egress`, async () => {
        await this.release(name, entry);
      });
      pins.close();
      await attempt(`removing ${name}'s directory`, async () => {
        await this.engine.removeState(join(config.state, name));
      });
      throw error;
    }
  }

  private async release(name: string, entry: Sandbox): Promise<void> {
    if (entry.egress !== undefined) await this.egress?.release(name, entry.egress);
  }

  private security(request: Request): string[] {
    if (requested(request["steam"])) {
      return ["--security-opt", "seccomp=unconfined", "--security-opt", "systempaths=unconfined"];
    }
    const profile = this.engine.config.seccompProfile;
    return hasText(profile) ? ["--security-opt", `seccomp=${profile}`] : [];
  }

  private async reservedPorts(): Promise<Set<number>> {
    const ids = words((await this.engine.docker(["ps", "-aq"], { check: false })).stdout);
    const ports = new Set<number>();
    if (ids.length === 0) return ports;
    const result = await this.engine.docker(
      ["container", "inspect", "--format", "{{json .HostConfig.PortBindings}}", ...ids],
      { check: false },
    );
    for (const line of result.stdout.trim().split("\n").filter(Boolean)) {
      const bindings: unknown = JSON.parse(line);
      if (!isObject(bindings)) continue;
      const entries = Object.values(bindings).flatMap((value): unknown[] =>
        Array.isArray(value) ? value : [],
      );
      for (const entry of entries) {
        if (isObject(entry) && /^\d+$/.test(String(entry["HostPort"]))) ports.add(Number(entry["HostPort"]));
      }
    }
    return ports;
  }

  private async publish(name: string, entry: Sandbox, args: string[], excluded: Set<number>) {
    const taken = await this.reservedPorts();
    for (const port of excluded) taken.add(port);
    const vnc = await freePort(5900, taken);
    const hyprlandVnc = await freePort(vnc + 1, taken);
    const novnc = await freePort(6080, taken);
    const vncUrl = `http://127.0.0.1:${novnc}/vnc.html?autoconnect=1&resize=scale`;
    let publish = [
      "--publish",
      `127.0.0.1:${vnc}:5900`,
      "--publish",
      `127.0.0.1:${hyprlandVnc}:5901`,
      "--publish",
      `127.0.0.1:${novnc}:6080`,
      "--env",
      `AGENT_SANDBOX_VNC_URL=${vncUrl}`,
    ];
    const urls: Record<string, string> = {};
    let hostPort = 18080;
    for (const port of previewPorts) {
      hostPort = await freePort(hostPort, taken, 20999);
      const url = `http://${this.engine.config.previewAddress}:${hostPort}`;
      urls[port] = url;
      publish.push("--publish", `${hostPort}:${port}`, "--env", `AGENT_PREVIEW_URL_${port}=${url}`);
    }
    for (const port of taken) excluded.add(port);
    if (entry.egress !== undefined && this.egress !== undefined) {
      publish = await this.egress.ingress(name, entry.egress, publish);
    }
    await this.engine.docker(["create", ...args, ...publish, entry.image, "sleep", "infinity"], {
      timeout: 120,
    });
    await this.engine.docker(["start", name], { timeout: 120 });
    return { vncUrl, urls };
  }

  private async startWithFreePorts(name: string, entry: Sandbox, args: string[]) {
    const excluded = new Set<number>();
    for (let index = 0; ; index++) {
      try {
        return await this.publish(name, entry, args, excluded);
      } catch (error) {
        if (!(error instanceof PortUnavailable) || index === 2) throw error;
        await this.engine.docker(["rm", "--force", name], { check: false });
      }
    }
  }

  private async create(name: string, entry: Sandbox, request: Request, emit: Emit) {
    const config = this.engine.config;
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    const runtime = `/run/user/${uid}`;
    const home = string(process.env["HOME"]);
    const root = join(config.state, name);
    const worktree = entry.pins.worktree;
    await mkdir(join(root, "home"), { recursive: true });
    await mkdir(join(root, "tmp"));
    const args = [
      "--init",
      "--name",
      name,
      "--hostname",
      "agent-sandbox",
      "--user",
      `${uid}:${gid}`,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      ...this.security(request),
      "--pids-limit",
      "8192",
      "--cgroup-parent",
      "agent-sandbox.slice",
      "--oom-score-adj",
      "500",
      "--shm-size",
      "2g",
      "--label",
      `${ownerLabel}=${config.owner}`,
      "--label",
      `${kindLabel}=sandbox`,
      "--mount",
      "type=bind,src=/sys/fs/cgroup/agent.slice/agent-sandbox.slice,dst=/run/agent-sandbox-cgroup,readonly",
      "--mount",
      "type=bind,src=/sys/fs/cgroup/agent.slice,dst=/run/agent-cgroup,readonly",
      "--volume",
      `${root}/tmp:/tmp`,
      "--tmpfs",
      `${runtime}:mode=0700,uid=${uid},gid=${gid}`,
      "--volume",
      "/nix/store:/nix/store:ro",
      "--volume",
      "/nix/var/nix/daemon-socket:/nix/var/nix/daemon-socket",
      "--volume",
      `${config.passwd}:/etc/passwd:ro`,
      "--volume",
      `${config.group}:/etc/group:ro`,
      "--volume",
      "/etc/localtime:/etc/localtime:ro",
      "--volume",
      `${root}/home:${home}`,
      "--mount",
      `type=volume,src=${await this.engine.rootVolume(entry.pins.root)},dst=${worktree},volume-subpath=${entry.pins.subpath(worktree, "dir")}`,
      "--workdir",
      worktree,
      "--env",
      `HOME=${home}`,
      "--env",
      `USER=${process.env["USER"] ?? "user"}`,
      "--env",
      `XDG_RUNTIME_DIR=${runtime}`,
      "--env",
      `DBUS_SESSION_BUS_ADDRESS=unix:path=${runtime}/bus`,
      "--env",
      `SWAYSOCK=${runtime}/sway.sock`,
      "--env",
      `AGENT_SANDBOX_INSTANCE=${name}`,
      "--env",
      `AGENT_SANDBOX_DISPLAY=${requested(request["display"]) ? "1" : ""}`,
      "--env",
      `AGENT_SANDBOX_STEAM=${requested(request["steam"]) ? "1" : ""}`,
      "--env",
      "AGENT_PREVIEW_PORTS=8080 8081 8082 8083 8084",
      "--interactive",
    ];
    if ((!Object.hasOwn(request, "gpu") || requested(request["gpu"])) && !config.noGpu) {
      args.push("--device", "nvidia.com/gpu=all");
      if (hasText(config.gpuLeaseDir) && (await exists(config.gpuLeaseDir, "directory"))) {
        args.push("--mount", `type=bind,src=${config.gpuLeaseDir},dst=${config.gpuLeaseDir}`);
      }
    }
    if (await exists("/run/opengl-driver-32"))
      args.push("--volume", "/run/opengl-driver-32:/run/opengl-driver-32:ro");
    if (this.egress !== undefined) {
      entry.egress = { ingress: join(root, "ingress"), forwarders: [], registered: false };
      args.push(...(await this.egress.sandboxArgs(entry.egress)));
    }
    await prepareMountTargets(args, [
      [home, join(root, "home")],
      ["/tmp", join(root, "tmp")],
    ]);
    const { vncUrl, urls } = await lockedPorts(config.portsLock, this.engine.signal, async () =>
      this.startWithFreePorts(name, entry, args),
    );
    await emit("err", `started ${name}\n`);
    for (let count = 0; count < 300; count++) {
      const test = await this.engine.docker(["exec", name, "test", "-s", `${runtime}/sshd_config`], {
        check: false,
      });
      if (test.code === 0) break;
      const state = await this.engine.docker(
        ["container", "inspect", "--format", "{{.State.Running}}", name],
        { check: false },
      );
      if (state.stdout.trim() !== "true") {
        const logs = await this.engine.docker(["logs", "--tail", "50", name], { check: false });
        refuse(`${name} exited during startup:\n${logs.stdout}${logs.stderr}`);
      }
      await setTimeout(200, undefined, { signal: this.engine.signal });
    }
    const address = await this.engine.docker(
      ["container", "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", name],
      { check: false },
    );
    return {
      id: name,
      image: entry.image,
      worktree,
      address: words(address.stdout)[0] ?? "",
      vnc_url: vncUrl,
      preview_urls: urls,
    };
  }

  private sandbox(request: Request): [string, Sandbox] {
    const name = request["id"];
    const entry = typeof name === "string" ? this.entries.get(name) : undefined;
    if (typeof name !== "string" || entry === undefined)
      refuse(`no disposable sandbox ${display(name)} belongs to this sandbox`);
    entry.touched = performance.now();
    return [name, entry];
  }

  async exec(request: Request, emit: Emit): Promise<{ exit: number }> {
    const [name, entry] = this.sandbox(request);
    const argv = argumentsFor(request);
    const timeout = timeoutFor(request);
    const args = [
      "exec",
      "--user",
      `${process.getuid?.()}:${process.getgid?.()}`,
      "--workdir",
      requested(request["cwd"]) ? string(request["cwd"]) : entry.pins.worktree,
      ...environmentArgs(request),
      name,
      "timeout",
      "--kill-after=10",
      String(timeout),
      ...argv,
    ];
    return { exit: await this.engine.stream(args, emit, timeout + 30) };
  }

  async logs(request: Request, emit: Emit): Promise<{ exit: number }> {
    const [name] = this.sandbox(request);
    return { exit: await this.engine.stream(["logs", "--tail", tailFor(request), name], emit, 60) };
  }

  async remove(request: Request): Promise<{ removed: string; image_removed?: string }> {
    const [name, entry] = this.sandbox(request);
    await this.engine.docker(["rm", "--force", "--volumes", name], { check: false });
    if (!(await this.engine.containerGone(name))) refuse(`could not remove ${name}; it still exists`);
    this.entries.delete(name);
    await attempt(`releasing ${name}'s egress`, async () => {
      await this.release(name, entry);
    });
    entry.pins.close();
    await attempt(`removing ${name}'s directory`, async () => {
      await this.engine.removeState(join(this.engine.config.state, name));
    });
    const image = entry.image;
    const unused =
      this.images.has(image) && [...this.entries.values()].every((other) => other.image !== image);
    if (unused) await this.images.remove(image);
    return { removed: name, ...(unused ? { image_removed: image } : {}) };
  }
}
