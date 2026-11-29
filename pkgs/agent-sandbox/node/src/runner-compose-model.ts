import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { isObject } from "./json-object.js";
import {
  arrayOrEmpty,
  display,
  hash,
  integer,
  objectOrEmpty,
  refuse,
  requested,
  string,
} from "./runner-domain.js";
import type { Request, Runtime } from "./runner-domain.js";
import type { Pins } from "./runner-worktrees.js";

const serviceKeys = new Set([
  "build",
  "command",
  "configs",
  "cap_drop",
  "cpu_shares",
  "cpus",
  "depends_on",
  "deploy",
  "dns",
  "dns_search",
  "domainname",
  "entrypoint",
  "environment",
  "expose",
  "extra_hosts",
  "healthcheck",
  "hostname",
  "image",
  "init",
  "labels",
  "links",
  "logging",
  "mem_limit",
  "mem_reservation",
  "memswap_limit",
  "network_mode",
  "networks",
  "oom_score_adj",
  "pids_limit",
  "platform",
  "ports",
  "post_start",
  "pre_stop",
  "privileged",
  "profiles",
  "pull_policy",
  "read_only",
  "restart",
  "scale",
  "secrets",
  "security_opt",
  "shm_size",
  "stdin_open",
  "stop_grace_period",
  "stop_signal",
  "tmpfs",
  "tty",
  "ulimits",
  "user",
  "volumes",
  "volumes_from",
  "working_dir",
]);
const buildKeys = new Set([
  "context",
  "dockerfile",
  "dockerfile_inline",
  "args",
  "target",
  "labels",
  "network",
  "extra_hosts",
  "shm_size",
  "platforms",
  "pull",
  "no_cache",
  "secrets",
]);
const ignoredDeployKeys = new Set([
  "placement",
  "restart_policy",
  "update_config",
  "rollback_config",
  "endpoint_mode",
  "labels",
]);
const securityOptions = new Set(["no-new-privileges", "no-new-privileges:true", "no-new-privileges=true"]);
const sandboxImage = /^(?:docker\.io\/)?(?:library\/)?agent-sandbox(?:-candidate)?(?:[:@]|$)/;
const rootVolumeKey = "asr-worktree-root";
const maxReplicas = 8;
const maxPids = 4096;

function mapping(where: string, value: unknown, allowed: ReadonlySet<string> | readonly string[]): Request {
  if (!isObject(value)) refuse(`${where}: expected a mapping`);
  const keys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!keys.has(key) && !key.startsWith("x-")) refuse(`${where}: ${key} is not allowed`);
  }
  return value;
}

function labels(entry: Request, forced: Readonly<Record<string, string>>): void {
  const prior = entry["labels"];
  let existing: Request;
  if (Array.isArray(prior)) {
    existing = Object.fromEntries(
      prior.map((item: unknown) => {
        const text = string(item);
        const equals = text.indexOf("=");
        return equals === -1 ? [text, ""] : [text.slice(0, equals), text.slice(equals + 1)];
      }),
    );
  } else {
    if (prior !== undefined && prior !== null && !isObject(prior)) refuse("labels must be a mapping or list");
    existing = prior ?? {};
  }
  for (const key of Object.keys(existing)) {
    if (key.startsWith("agent-sandbox.")) refuse(`label ${key} is reserved`);
  }
  entry["labels"] = { ...existing, ...forced };
}

function withDefault(entry: Request, key: string, fallback: unknown): unknown {
  return Object.hasOwn(entry, key) ? entry[key] : fallback;
}

function referenceName(reference: unknown): unknown {
  return isObject(reference) ? reference["source"] : reference;
}

function isEmpty(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (Array.isArray(value) && value.length === 0) ||
    (isObject(value) && Object.keys(value).length === 0)
  );
}

function imageSuffix(image: string): string {
  const suffix = image
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^[-.]+|[-.]+$/g, "");
  return `${suffix || "image"}:latest`;
}

interface ComposeOptions {
  model: Request;
  project: string;
  pins: Pins;
  labels: Readonly<Record<string, string>>;
  rootVolume: string;
  files?: string;
  runtime: Runtime;
  egress?: Request;
}

export interface ValidatedModel extends Request {
  services: Request;
}

export class ComposeModel {
  private readonly model: Request;
  private readonly options: ComposeOptions;
  private readonly images = new Map<string, string>();
  private usesRoot = false;
  readonly warnings: string[] = [];

  constructor(options: ComposeOptions) {
    this.options = options;
    this.model = structuredClone(options.model);
  }

  validate(): ValidatedModel {
    const { project, rootVolume } = this.options;
    const model = mapping("compose", this.model, [
      "name",
      "services",
      "networks",
      "volumes",
      "secrets",
      "configs",
    ]);
    if (withDefault(model, "name", project) !== project)
      refuse(`the rendered project name must be ${project}`);
    model["name"] = project;
    const services = model["services"];
    if (!isObject(services) || Object.keys(services).length === 0) refuse("compose: no services");
    const networks = objectOrEmpty(model["networks"]);
    model["networks"] = networks;
    for (const [key, network] of Object.entries(networks)) networks[key] = this.network(key, network ?? {});
    const volumes = objectOrEmpty(model["volumes"]);
    for (const [key, volume] of Object.entries(volumes)) volumes[key] = this.volume(key, volume ?? {});
    for (const kind of ["secrets", "configs"] as const) {
      for (const [key, entry] of Object.entries(objectOrEmpty(model[kind]))) this.secret(kind, key, entry);
    }
    for (const [name, service] of Object.entries(services)) {
      if (!isObject(service) || !isObject(service["build"])) continue;
      const raw = service["image"];
      const image = requested(raw) ? string(raw) : `${project}-${name}`;
      this.images.set(image, `${project}-built/${imageSuffix(image)}`);
    }
    for (const [name, service] of Object.entries(services))
      this.service(name, service, { services, networks, volumes });
    if (this.usesRoot) {
      volumes[rootVolumeKey] = { external: true, name: rootVolume };
      model["volumes"] = volumes;
    }
    if (this.options.egress !== undefined) this.isolateNetworks(networks);
    return { ...model, services };
  }

  private isolateNetworks(networks: Request): void {
    for (const [key, value] of Object.entries(networks)) {
      const network = objectOrEmpty(value);
      network["internal"] = true;
      network["driver_opts"] = {
        "com.docker.network.bridge.name": `br-asb-${hash(`${this.options.project}_${key}`, 8)}`,
      };
    }
  }

  private network(key: string, value: unknown): Request {
    const { project } = this.options;
    const network = mapping(`networks.${key}`, value, [
      "name",
      "driver",
      "internal",
      "labels",
      "ipam",
      "enable_ipv6",
    ]);
    const name = `${project}_${key}`;
    if (withDefault(network, "name", name) !== name) {
      refuse(`networks.${key}: name must be ${name}; external and shared networks are refused`);
    }
    if (withDefault(network, "driver", "bridge") !== "bridge") {
      refuse(`networks.${key}: only the bridge driver is allowed`);
    }
    const ipam = network["ipam"];
    if (ipam !== null && ipam !== undefined && (!isObject(ipam) || Object.keys(ipam).length > 0)) {
      refuse(`networks.${key}: custom IPAM is refused`);
    }
    delete network["ipam"];
    labels(network, this.options.labels);
    return network;
  }

  private volume(key: string, value: unknown): Request {
    if (key.startsWith("asr-")) refuse(`volumes.${key}: names starting with asr- are reserved`);
    const volume = mapping(`volumes.${key}`, value, ["name", "driver", "labels"]);
    const name = `${this.options.project}_${key}`;
    if (withDefault(volume, "name", name) !== name) {
      refuse(`volumes.${key}: name must be ${name}; external and shared volumes are refused`);
    }
    if (withDefault(volume, "driver", "local") !== "local") {
      refuse(`volumes.${key}: only the local driver without options is allowed`);
    }
    labels(volume, this.options.labels);
    return volume;
  }

  private secret(kind: "secrets" | "configs", key: string, value: unknown): void {
    const where = `${kind}.${key}`;
    const entry = mapping(where, value, ["name", "file", "content"]);
    if (!/^[\w.-]{1,64}$/.test(key) || key === "." || key === "..") {
      refuse(`${where}: names may use letters, digits, dot, dash and underscore`);
    }
    if (Object.hasOwn(entry, "name") && entry["name"] !== `${this.options.project}_${key}`) {
      refuse(`${where}: a custom name is refused`);
    }
    if (Object.hasOwn(entry, "file")) {
      const bytes = this.options.pins.read(entry["file"]);
      if (this.options.files === undefined) refuse(`${where}: file sources need a project directory`);
      const copy = join(this.options.files, kind, key);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, bytes);
      entry["file"] = copy;
    } else if (kind === "secrets") {
      refuse(`${where}: only file sources are allowed`);
    } else if (!Object.hasOwn(entry, "content")) {
      refuse(`${where}: only file and content sources are allowed`);
    }
  }

  private hooks(where: string, service: Request): void {
    for (const hook of ["post_start", "pre_stop"]) {
      const entries = withDefault(service, hook, []);
      if (!Array.isArray(entries)) refuse(`${where}.${hook} must be a list`);
      for (const [index, entry] of entries.entries()) {
        const name = `${where}.${hook}[${index}]`;
        if (!isObject(entry)) refuse(`${name} must be a mapping`);
        if (requested(entry["privileged"])) refuse(`${name}: privileged is refused`);
        delete entry["privileged"];
        mapping(name, entry, ["command", "user", "working_dir", "environment"]);
      }
    }
  }

  private networkMode(where: string, service: Request, services: Request, networks: Request): void {
    const mode = service["network_mode"];
    this.requireNetworkMode(where, mode, services);
    for (const feature of ["links", "volumes_from"]) {
      for (const source of arrayOrEmpty(service[feature])) {
        const target = typeof source === "string" ? source.split(":", 1)[0] : undefined;
        if (target === undefined || !Object.hasOwn(services, target)) {
          refuse(`${where}: ${feature} must name a service in this project`);
        }
      }
    }
    const provided = service["networks"];
    const keys = Array.isArray(provided) ? provided.map(string) : Object.keys(objectOrEmpty(provided));
    for (const key of keys) {
      if (!Object.hasOwn(networks, key)) refuse(`${where}: network ${key} is not defined in this project`);
    }
    if ((mode === null || mode === undefined) && keys.length === 0 && !Object.hasOwn(networks, "default")) {
      networks["default"] = { name: `${this.options.project}_default`, labels: { ...this.options.labels } };
    }
  }

  private requireNetworkMode(where: string, mode: unknown, services: Request): void {
    if (mode === undefined || mode === null || mode === "none") return;
    if (typeof mode === "string" && mode.startsWith("service:") && Object.hasOwn(services, mode.slice(8)))
      return;
    refuse(`${where}: network_mode must be none or service:<service in this project>`);
  }

  private resources(where: string, service: Request): void {
    const logging = service["logging"];
    if (logging !== null && logging !== undefined) {
      const config = mapping(`${where}.logging`, logging, ["driver", "options"]);
      const driver = withDefault(config, "driver", "json-file");
      if (driver !== "json-file" && driver !== "local")
        refuse(`${where}: logging driver must be json-file or local`);
    }
    for (const limit of Object.keys(objectOrEmpty(service["ulimits"]))) {
      if (!["nofile", "nproc", "memlock", "stack", "core"].includes(limit))
        refuse(`${where}: ulimit ${limit} is refused`);
    }
    const deploy = service["deploy"];
    if (deploy !== null && deploy !== undefined) service["deploy"] = this.deploy(where, deploy);
    if (integer(withDefault(service, "scale", 1)) > maxReplicas)
      refuse(`${where}: at most ${maxReplicas} replicas`);
  }

  private deploy(where: string, value: unknown): Request {
    const present = objectOrEmpty(value);
    for (const key of ignoredDeployKeys) {
      if (!isEmpty(present[key])) this.warnings.push(`${where}.deploy.${key} is ignored on a single engine`);
    }
    const deploy = Object.fromEntries(Object.entries(present).filter(([key]) => !ignoredDeployKeys.has(key)));
    mapping(`${where}.deploy`, deploy, ["replicas", "resources", "mode"]);
    if (withDefault(deploy, "mode", "replicated") !== "replicated") {
      refuse(`${where}.deploy: only replicated mode is allowed`);
    }
    const resources = mapping(`${where}.deploy.resources`, deploy["resources"] ?? {}, [
      "limits",
      "reservations",
    ]);
    for (const [kind, entry] of Object.entries(resources)) {
      mapping(`${where}.deploy.resources.${kind}`, entry, ["cpus", "memory", "pids"]);
    }
    if (integer(withDefault(deploy, "replicas", 1)) > maxReplicas) {
      refuse(`${where}: at most ${maxReplicas} replicas`);
    }
    return deploy;
  }

  private serviceImage(where: string, name: string, service: Request): void {
    let image = service["image"];
    if (Object.hasOwn(service, "build")) {
      this.build(where, service["build"]);
      if (!requested(image)) image = `${this.options.project}-${name}`;
    }
    if (image === undefined || image === null) return;
    if (typeof image !== "string" || !image) refuse(`${where}: image must be a string`);
    const replacement = this.images.get(image);
    if (replacement !== undefined) service["image"] = replacement;
    else if (sandboxImage.test(image))
      refuse(`${where}: sandbox images run through \`sandbox-runner sandbox launch\``);
  }

  private service(
    name: string,
    value: unknown,
    collections: {
      services: Request;
      networks: Request;
      volumes: Request;
    },
  ): void {
    const where = `services.${name}`;
    const service = mapping(where, value, serviceKeys);
    if (requested(service["privileged"])) refuse(`${where}: privileged is refused`);
    delete service["privileged"];
    delete service["profiles"];
    this.hooks(where, service);
    this.serviceImage(where, name, service);
    this.networkMode(where, service, collections.services, collections.networks);
    for (const option of arrayOrEmpty(service["security_opt"])) {
      if (typeof option !== "string" || !securityOptions.has(option)) {
        refuse(`${where}: security_opt ${String(option)} is refused`);
      }
    }
    this.resources(where, service);
    for (const kind of ["secrets", "configs"]) {
      for (const reference of arrayOrEmpty(service[kind])) {
        const source = referenceName(reference);
        if (typeof source !== "string" || !Object.hasOwn(objectOrEmpty(this.model[kind]), source)) {
          refuse(`${where}: ${kind} ${display(source)} is not defined in this project`);
        }
      }
    }
    const ports = arrayOrEmpty(service["ports"]).map((port) => this.port(where, port));
    if (ports.length > 0) service["ports"] = ports;
    else delete service["ports"];
    const mounts = arrayOrEmpty(service["volumes"]).map((mount) =>
      this.mount(where, mount, collections.volumes),
    );
    if (mounts.length > 0) service["volumes"] = mounts;
    else delete service["volumes"];
    const pids = service["pids_limit"];
    Object.assign(service, {
      pids_limit:
        pids === undefined || pids === null || pids === -1 || pids === 0
          ? maxPids
          : Math.min(integer(pids), maxPids),
      oom_score_adj: Math.max(500, integer(withDefault(service, "oom_score_adj", 500))),
      restart: "no",
      security_opt: ["no-new-privileges:true"],
      cgroup_parent: "agent-sandbox.slice",
      runtime: this.options.runtime,
    });
    labels(service, this.options.labels);
  }

  private build(where: string, value: unknown): void {
    const build = mapping(`${where}.build`, value, buildKeys);
    const context = build["context"];
    if (typeof context !== "string")
      refuse(`${where}.build: context must be a local directory in the worktree`);
    this.options.pins.inside(context);
    const dockerfile = build["dockerfile"];
    if (dockerfile !== undefined && dockerfile !== null) {
      const file = string(dockerfile);
      const path = file.startsWith("/") ? file : `${context}/${file}`;
      const cleaned = normalize(path).replace(/\/$/, "") || "/";
      this.options.pins.inside(cleaned);
      if (cleaned !== path && !file.startsWith("/")) {
        refuse(`${where}.build: dockerfile must be a normalized path inside the worktree`);
      }
    }
    const network = build["network"];
    if (network !== undefined && network !== null && network !== "default" && network !== "none") {
      refuse(`${where}.build: network must be default or none`);
    }
    if (this.options.egress?.["buildNetwork"] === "none" && network !== "none") {
      build["network"] = "none";
      this.warnings.push(
        `${where}.build: RUN steps have no network on this host (agentBroker.egress.buildNetwork)`,
      );
    }
    for (const reference of arrayOrEmpty(build["secrets"])) {
      const source = referenceName(reference);
      if (typeof source !== "string" || !Object.hasOwn(objectOrEmpty(this.model["secrets"]), source)) {
        refuse(`${where}.build: secret ${display(source)} is not defined in this project`);
      }
    }
    labels(build, this.options.labels);
  }

  private port(where: string, value: unknown): Request {
    if (typeof value === "string" || typeof value === "number") {
      refuse(`${where}: ports must be rendered in long form; render with docker compose config`);
    }
    const port = mapping(`${where}.ports`, value, [
      "target",
      "published",
      "host_ip",
      "protocol",
      "mode",
      "name",
      "app_protocol",
    ]);
    const hostIp = port["host_ip"];
    if (
      hostIp !== undefined &&
      hostIp !== null &&
      hostIp !== "" &&
      hostIp !== "127.0.0.1" &&
      hostIp !== "0.0.0.0" &&
      hostIp !== "::"
    )
      refuse(`${where}: ports may only bind loopback`);
    delete port["published"];
    port["host_ip"] = "127.0.0.1";
    return port;
  }

  private mount(where: string, value: unknown, volumes: Request): Request {
    if (!isObject(value))
      refuse(`${where}: volumes must be rendered in long form; render with docker compose config`);
    const mount = mapping(`${where}.volumes`, value, [
      "type",
      "source",
      "target",
      "read_only",
      "bind",
      "volume",
      "tmpfs",
      "consistency",
    ]);
    switch (mount["type"]) {
      case "bind": {
        mapping(`${where}.volumes.bind`, mount["bind"] ?? {}, ["create_host_path", "selinux"]);
        const subpath = this.options.pins.subpath(mount["source"]);
        this.usesRoot = true;
        delete mount["bind"];
        return { ...mount, type: "volume", source: rootVolumeKey, volume: { subpath } };
      }
      case "volume": {
        const source = mount["source"];
        if (
          requested(source) &&
          (typeof source !== "string" || source === rootVolumeKey || !Object.hasOwn(volumes, source))
        ) {
          refuse(`${where}: volume ${display(source)} is not defined in this project`);
        }
        mapping(`${where}.volumes.volume`, mount["volume"] ?? {}, ["nocopy", "subpath"]);
        return mount;
      }
      case "tmpfs":
        return mount;
      default:
        refuse(`${where}: mount type ${String(mount["type"])} is refused`);
    }
  }
}
