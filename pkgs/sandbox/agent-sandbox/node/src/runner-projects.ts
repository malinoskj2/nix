import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { errorCode, errorMessage, isObject, object } from "./json-object.js";
import { ComposeModel } from "./runner-compose-model.js";
import type { ValidatedModel } from "./runner-compose-model.js";
import {
  argumentsFor,
  arrayOrEmpty,
  display,
  environmentArgs,
  hash,
  kindLabel,
  log,
  objectOrEmpty,
  ownerLabel,
  projectLabel,
  quiet,
  Refused,
  refuse,
  requested,
  string,
  tailFor,
  timeoutFor,
} from "./runner-domain.js";
import type { Emit, Request, Runtime } from "./runner-domain.js";
import type { Egress } from "./runner-egress.js";
import { attempt, Mutex, Timeout } from "./runner-host.js";
import type { Engine } from "./runner-host.js";
import { Pins } from "./runner-worktrees.js";

const maxProjects = 4;

interface Project {
  pins: Pins;
  directory: string;
  model: ValidatedModel;
  runtime: Runtime;
  touched: number;
}

interface Service {
  service: string | null;
  container: string;
  state: string | null;
  health: string | null;
  exit_code: number | null;
  error: string | null;
  addresses: Request;
  ports: Record<string, string[]>;
}

interface ProjectExit {
  exit: number;
  project: string;
}

interface RemovedProject extends ProjectExit {
  removed: true;
}

function projectFilter(project: string): string {
  return `label=${projectLabel}=${project}`;
}

function services(request: Request, entry: Project): string[] {
  return arrayOrEmpty(request["services"]).map((name) => {
    if (typeof name !== "string" || !Object.hasOwn(entry.model.services, name)) {
      refuse(`no service ${display(name)} in this project`);
    }
    return name;
  });
}

function inspectService(row: unknown): Service {
  const container = object(row);
  const labels = objectOrEmpty(object(container["Config"])["Labels"]);
  const network = object(container["NetworkSettings"]);
  const state = object(container["State"]);
  const addresses = Object.fromEntries(
    Object.entries(objectOrEmpty(network["Networks"])).map(([name, config]) => [
      name,
      object(config)["IPAddress"] ?? null,
    ]),
  );
  const ports = Object.fromEntries(
    Object.entries(objectOrEmpty(network["Ports"])).map(([port, bindings]) => [
      port,
      arrayOrEmpty(bindings).map((binding) => {
        const info = object(binding);
        return `${String(info["HostIp"])}:${String(info["HostPort"])}`;
      }),
    ]),
  );
  return {
    service: optionalString(labels["com.docker.compose.service"]),
    container: string(container["Name"]).replace(/^\/+/, ""),
    state: optionalString(state["Status"]),
    health: optionalString(objectOrEmpty(state["Health"])["Status"]),
    exit_code: typeof state["ExitCode"] === "number" ? state["ExitCode"] : null,
    error: typeof state["Error"] === "string" && state["Error"].length > 0 ? state["Error"] : null,
    addresses,
    ports,
  };
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function compare(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

export class Projects {
  private readonly engine: Engine;
  private readonly egress: Egress | undefined;
  private readonly entries = new Map<string, Project>();
  private readonly locks = new Map<string, { mutex: Mutex; users: number }>();
  private readonly fallback = new Set<string>();
  private readonly submitting = new Set<string>();
  private runscAvailable?: Promise<boolean>;

  constructor(engine: Engine, egress: Egress | undefined) {
    this.engine = engine;
    this.egress = egress;
  }

  name(request: Request): string {
    const name = request["name"];
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(name)) {
      refuse("compose name must be lowercase letters, digits and dashes, at most 24 characters");
    }
    return `asr-${hash(this.engine.owner)}-${name}`;
  }

  list(): { project: string; worktree: string }[] {
    return [...this.entries].map(([project, value]) => ({ project, worktree: value.pins.worktree }));
  }

  idle(now: number): string[] {
    return [...this.entries]
      .filter(([, entry]) => now - entry.touched > this.engine.config.ttl * 1000)
      .map(([name]) => name);
  }

  async cleanup(): Promise<void> {
    for (const project of this.entries.keys()) {
      await attempt(`compose down ${project}`, async () => this.down(project));
    }
  }

  private async locked<T>(project: string, work: () => Promise<T>): Promise<T> {
    const slot = this.locks.get(project) ?? { mutex: new Mutex(), users: 0 };
    this.locks.set(project, slot);
    slot.users++;
    try {
      return await slot.mutex.run(work);
    } finally {
      slot.users--;
      if (slot.users === 0) this.locks.delete(project);
    }
  }

  private async availableRunsc(): Promise<boolean> {
    this.runscAvailable ??= this.engine
      .docker(["info", "--format", "{{json .Runtimes}}"], {
        check: false,
        timeout: 60,
      })
      .then(
        ({ stdout }) => {
          try {
            const runtimes: unknown = JSON.parse(stdout || "{}");
            return isObject(runtimes) && Object.hasOwn(runtimes, "runsc");
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            log("Docker returned an invalid runtime list");
            return false;
          }
        },
        (error: unknown) => {
          delete this.runscAvailable;
          throw error;
        },
      );
    return this.runscAvailable;
  }

  private async runtime(project: string, request: Request, emit: Emit): Promise<Runtime> {
    const name = request["runtime"];
    const omitted = name === undefined || name === null;
    if (!omitted && name !== "runc" && name !== "runsc") refuse("runtime must be one of runsc, runc");
    if (name === "runc" || (omitted && this.fallback.has(project))) return "runc";
    if (await this.availableRunsc()) return "runsc";
    if (name === "runsc") refuse("the host engine has no gVisor runtime");
    await emit(
      "err",
      "sandbox-runner: warning: the host engine has no gVisor runtime; running the stack on runc\n",
    );
    return "runc";
  }

  private async submit(project: string, request: Request, emit: Emit, forced?: Runtime): Promise<Project> {
    const model = request["model"];
    const worktree = string(request["worktree"]);
    if (/[,"\n]/.test(worktree)) refuse("the worktree path may not contain commas, quotes or newlines");
    if (!isObject(model)) refuse("model must be the JSON output of docker compose config");
    const replacing = this.entries.has(project);
    if (!replacing && this.entries.size + this.submitting.size >= maxProjects) {
      refuse(`at most ${maxProjects} compose projects per sandbox; bring one down first`);
    }
    const pins = new Pins(worktree, this.engine.config.roots, this.engine.config.denied);
    if (!replacing) this.submitting.add(project);
    try {
      const labels = { [ownerLabel]: this.engine.owner, [kindLabel]: "compose", [projectLabel]: project };
      const directory = join(this.engine.config.state, "compose", project);
      await mkdir(directory, { recursive: true });
      const runtime = forced ?? (await this.runtime(project, request, emit));
      const rootVolume = await this.engine.rootVolume(pins.root);
      const checker = new ComposeModel({
        model,
        project,
        pins,
        labels,
        rootVolume,
        files: directory,
        runtime,
        ...(this.egress === undefined ? {} : { egress: this.egress.config }),
      });
      const validated = checker.validate();
      for (const warning of checker.warnings) await emit("err", `sandbox-runner: ${warning}\n`);
      await writeFile(join(directory, "compose.json"), JSON.stringify(validated, null, 2));
      const prior = this.entries.get(project);
      const entry = { pins, directory, model: validated, runtime, touched: performance.now() };
      this.entries.set(project, entry);
      prior?.pins.close();
      return entry;
    } catch (error) {
      pins.close();
      throw error;
    } finally {
      this.submitting.delete(project);
    }
  }

  private registered(project: string): Project {
    const entry = this.entries.get(project);
    if (entry === undefined)
      refuse(`compose project ${project} is not up in this sandbox; run build or up first`);
    entry.touched = performance.now();
    return entry;
  }

  private async runProject(
    entry: Project,
    project: string,
    argv: string[],
    { emit, timeout }: { emit: Emit; timeout: number },
  ): Promise<number> {
    const config = this.engine.config;
    const name = `${project}-client-${randomBytes(3).toString("hex")}`;
    const dockerConfig = join(config.state, "docker-config", project);
    const plugins = join(dockerConfig, "cli-plugins");
    await mkdir(plugins, { recursive: true });
    const plugin = join(plugins, "docker-buildx");
    const prior = await lstat(plugin).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
      return undefined;
    });
    if (!prior?.isSymbolicLink()) await symlink(await realpath(config.buildx), plugin);
    const worktree = entry.pins.worktree;
    const group = (await stat(config.dockerSocket)).gid;
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    const rootVolume = await this.engine.rootVolume(entry.pins.root);
    const args = [
      "run",
      "--rm",
      "--init",
      "--name",
      name,
      "--user",
      `${uid}:${gid}`,
      "--group-add",
      String(group),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      `/tmp:rw,noexec,nosuid,nodev,size=512m,mode=0700,uid=${uid},gid=${gid}`,
      "--pids-limit",
      "1024",
      "--memory",
      "4g",
      "--cgroup-parent",
      "agent-sandbox.slice",
      "--label",
      `${ownerLabel}=${config.owner}`,
      "--label",
      `${kindLabel}=compose-client`,
      "--label",
      `${projectLabel}=${project}`,
      "--env",
      "HOME=/tmp",
      "--env",
      "TMPDIR=/tmp",
      "--env",
      `DOCKER_CONFIG=${dockerConfig}`,
      "--env",
      "DOCKER_HOST=unix:///run/docker.sock",
      "--env",
      "DOCKER_BUILDKIT=1",
      "--env",
      "DOCKER_CLI_HINTS=false",
      "--volume",
      "/nix/store:/nix/store:ro",
      "--volume",
      `${config.dockerSocket}:/run/docker.sock`,
      "--volume",
      `${dockerConfig}:${dockerConfig}`,
      "--volume",
      `${entry.directory}:${entry.directory}:ro`,
      "--mount",
      `type=volume,src=${rootVolume},dst=${worktree},readonly,volume-subpath=${entry.pins.subpath(worktree, "dir")}`,
      "--workdir",
      entry.directory,
      "--entrypoint",
      await realpath(config.compose),
      config.image,
      "--project-name",
      project,
      "--file",
      join(entry.directory, "compose.json"),
      "--project-directory",
      entry.directory,
      ...argv,
    ];
    try {
      return await this.engine.stream(args, emit, timeout);
    } finally {
      await this.engine.docker(["rm", "--force", name], { check: false });
    }
  }

  async up(request: Request, emit: Emit): Promise<ProjectExit & { runtime: Runtime; services: Service[] }> {
    const project = this.name(request);
    return this.locked(project, async () => {
      const fresh = (await this.engine.owned("ps", projectFilter(project))).length === 0;
      let entry = await this.submit(project, request, emit);
      const timeout = timeoutFor(request);
      const argv = ["up", "--detach", "--remove-orphans"];
      if (requested(request["build"])) argv.push("--build");
      if (requested(request["wait"])) argv.push("--wait", "--wait-timeout", String(timeout));
      const names = services(request, entry);
      if (names.length > 0) argv.push("--", ...names);
      let code = await this.runProject(entry, project, argv, { emit, timeout: timeout + 60 });
      if (fresh && code !== 0 && entry.runtime === "runsc" && request["runtime"] == null) {
        await emit(
          "err",
          `sandbox-runner: warning: ${project} failed under gVisor (exit ${code}); retrying on runc, with the host kernel's isolation only. Pass --runtime runsc to keep gVisor and see its failure.\n`,
        );
        try {
          await this.failures(await this.psData(project), "runsc", emit, "omit-hint");
        } catch (error) {
          if (!(error instanceof Refused || error instanceof Timeout || error instanceof SyntaxError))
            throw error;
        }
        await this.runProject(entry, project, ["down", "--remove-orphans", "--timeout", "10"], {
          emit,
          timeout: 600,
        });
        this.fallback.add(project);
        entry = await this.submit(project, request, emit, "runc");
        code = await this.runProject(entry, project, argv, { emit, timeout: timeout + 60 });
      }
      for (const network of await this.engine.owned("network", projectFilter(project))) {
        await this.engine.docker(["network", "connect", network, this.engine.owner], { check: false });
      }
      await this.egress?.syncStackNetworks(emit);
      const data = await this.psData(project);
      if (code !== 0) await this.failures(data, entry.runtime, emit);
      return { exit: code, project, runtime: entry.runtime, services: data };
    });
  }

  async build(request: Request, emit: Emit): Promise<{ exit: number; project: string }> {
    const project = this.name(request);
    return this.locked(project, async () => {
      const entry = await this.submit(project, request, emit);
      const names = services(request, entry);
      const args = names.length > 0 ? ["build", "--", ...names] : ["build"];
      return {
        exit: await this.runProject(entry, project, args, { emit, timeout: timeoutFor(request) }),
        project,
      };
    });
  }

  async ps(request: Request): Promise<{ project: string; services: Service[] }> {
    const project = this.name(request);
    this.registered(project);
    return { project, services: await this.psData(project) };
  }

  async logs(request: Request, emit: Emit): Promise<{ exit: number }> {
    const project = this.name(request);
    return this.locked(project, async () => {
      const entry = this.registered(project);
      const argv = ["logs", "--no-color", "--tail", tailFor(request)];
      const names = services(request, entry);
      if (names.length > 0) argv.push("--", ...names);
      return { exit: await this.runProject(entry, project, argv, { emit, timeout: 120 }) };
    });
  }

  async exec(request: Request, emit: Emit): Promise<{ exit: number }> {
    const project = this.name(request);
    return this.locked(project, async () => {
      const entry = this.registered(project);
      const service = request["service"];
      if (typeof service !== "string" || !Object.hasOwn(entry.model.services, service)) {
        refuse(`no service ${display(service)} in ${project}`);
      }
      const argv = ["exec", "--no-tty"];
      const user = request["user"];
      if (typeof user === "number" && user !== 0) argv.push("--user", String(user));
      else if (requested(user)) argv.push("--user", string(user));
      const cwd = request["cwd"];
      if (requested(cwd)) argv.push("--workdir", string(cwd));
      argv.push(...environmentArgs(request), "--", service, ...argumentsFor(request));
      const timeout = timeoutFor(request);
      const started = performance.now();
      const code = await this.runProject(entry, project, argv, { emit, timeout });
      if (code === 124 && performance.now() - started >= timeout * 1000) {
        const containers = await this.engine.owned(
          "ps",
          projectFilter(project),
          `label=com.docker.compose.service=${service}`,
          "label=com.docker.compose.container-number=1",
        );
        if (containers.length > 0) {
          await this.engine.docker(["restart", "--time", "10", ...containers], {
            check: false,
            timeout: 120,
          });
        }
        await emit("err", `sandbox-runner: restarted ${service} to stop the timed-out command\n`);
      }
      return { exit: code };
    });
  }

  async remove(request: Request, emit: Emit): Promise<RemovedProject> {
    const project = this.name(request);
    this.registered(project);
    return this.down(project, emit);
  }

  async down(project: string, emit: Emit = quiet): Promise<RemovedProject> {
    return this.locked(project, async () => {
      const egress = this.egress;
      if (egress === undefined) return this.downRevoked(project, emit);
      return egress.grants.run(async () => {
        await egress.publishStackNetworks(project);
        return this.downRevoked(project, emit);
      });
    });
  }

  private async downRevoked(project: string, emit: Emit): Promise<RemovedProject> {
    const entry = this.entries.get(project);
    let code = 0;
    if (entry !== undefined) {
      const report: Emit = async (stream, text) => {
        try {
          await emit(stream, text);
        } catch {
          // A caller may close its socket while teardown is removing its Docker resources.
        }
      };
      try {
        for (const network of await this.engine.owned("network", projectFilter(project))) {
          await this.engine.disconnectOwner(network);
        }
        const argv = ["down", "--volumes", "--remove-orphans", "--rmi", "local", "--timeout", "10"];
        code = await this.runProject(entry, project, argv, { emit: report, timeout: 600 });
      } catch (error) {
        log(`compose down ${project} failed, removing its resources directly: ${errorMessage(error)}`);
        code = 1;
      }
    }
    await this.engine.removeOwned([projectFilter(project)]);
    this.entries.delete(project);
    this.fallback.delete(project);
    if (entry !== undefined) {
      entry.pins.close();
      await rm(entry.directory, { recursive: true, force: true });
    }
    return { exit: code, project, removed: true };
  }

  private async failures(
    data: Service[],
    runtime: Runtime,
    emit: Emit,
    hint: "include-hint" | "omit-hint" = "include-hint",
  ) {
    const failed = data.filter(
      (service) =>
        service.health === "unhealthy" ||
        service.state === "created" ||
        service.state === "exited" ||
        service.state === "dead" ||
        service.state === "restarting",
    );
    for (const service of failed) {
      const logs = await this.engine.docker(["logs", "--tail", "40", service.container], { check: false });
      const output = (logs.stdout + logs.stderr).slice(-4000);
      const error = service.error !== null ? `; Docker: ${service.error}` : "";
      await emit(
        "err",
        `sandbox-runner: ${service.container} is ${service.health ?? service.state} (exit ${String(service.exit_code)}) on ${runtime}${error}; its last log lines:\n${output}\n`,
      );
    }
    if (runtime === "runsc" && failed.length > 0 && hint === "include-hint") {
      await emit(
        "err",
        "sandbox-runner: if a service fails only under gVisor, bring the stack down and up again with --runtime runc\n",
      );
    }
  }

  private async psData(project: string): Promise<Service[]> {
    const ids = await this.engine.owned("ps", projectFilter(project));
    if (ids.length === 0) return [];
    const result = await this.engine.docker(["container", "inspect", ...ids]);
    return arrayOrEmpty(JSON.parse(result.stdout))
      .map(inspectService)
      .sort(
        (left, right) =>
          compare(left.service ?? "", right.service ?? "") || compare(left.container, right.container),
      );
  }
}
