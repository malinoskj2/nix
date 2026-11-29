import { parseArgs } from "node:util";
import { integer } from "./runner-domain.js";

const str = { type: "string" } as const;
const flag = { type: "boolean", default: false } as const;
const list = { type: "string", multiple: true } as const;

export const usage = `usage: agent-sandbox-runner --owner NAME --socket PATH --state-dir PATH --image IMAGE
       --root PATH [--root PATH ...] [--deny PATH ...] --passwd PATH --group PATH --ports-lock PATH
       [--preview-address ADDRESS] [--gpu-lease-dir PATH] [--no-gpu] [--no-steam] [--seccomp-profile PATH]
       [--docker PATH] [--compose PATH] [--buildx PATH] [--docker-socket PATH] [--socat PATH]
       [--egress-config PATH] [--egress-env PATH] [--ttl SECONDS]`;

export class UsageError extends Error {}

export interface RunnerConfig {
  kind: "config";
  owner: string;
  socket: string;
  state: string;
  image: string;
  roots: string[];
  denied: string[];
  passwd: string;
  group: string;
  portsLock: string;
  previewAddress: string;
  gpuLeaseDir: string | undefined;
  noGpu: boolean;
  noSteam: boolean;
  seccompProfile: string | undefined;
  docker: string;
  compose: string;
  buildx: string;
  dockerSocket: string;
  socat: string;
  egressConfig: string | undefined;
  egressEnv: string | undefined;
  ttl: number;
}

function required(value: string | undefined, key: string): string {
  if (value === undefined) throw new UsageError(`missing --${key}`);
  return value;
}

export function readRunnerConfig(args: string[]): RunnerConfig | { kind: "help" } {
  const { values } = parseArgs({
    args,
    options: {
      owner: str,
      socket: str,
      "state-dir": str,
      image: str,
      root: list,
      deny: list,
      passwd: str,
      group: str,
      "ports-lock": str,
      "preview-address": { ...str, default: "127.0.0.1" },
      "gpu-lease-dir": str,
      "no-gpu": flag,
      "no-steam": flag,
      "seccomp-profile": str,
      docker: { ...str, default: "docker" },
      compose: { ...str, default: "docker-compose" },
      buildx: { ...str, default: "/usr/libexec/docker/cli-plugins/docker-buildx" },
      "docker-socket": { ...str, default: "/run/docker.sock" },
      socat: { ...str, default: "socat" },
      "egress-config": str,
      "egress-env": str,
      ttl: { ...str, default: String(12 * 3600) },
      help: { ...flag, short: "h" },
    },
  });
  if (values.help) return { kind: "help" };
  if (values.root === undefined) throw new UsageError("missing --root");
  return {
    kind: "config",
    owner: required(values.owner, "owner"),
    socket: required(values.socket, "socket"),
    state: required(values["state-dir"], "state-dir"),
    image: required(values.image, "image"),
    roots: values.root,
    denied: values.deny ?? [],
    passwd: required(values.passwd, "passwd"),
    group: required(values.group, "group"),
    portsLock: required(values["ports-lock"], "ports-lock"),
    previewAddress: values["preview-address"],
    gpuLeaseDir: values["gpu-lease-dir"],
    noGpu: values["no-gpu"],
    noSteam: values["no-steam"],
    seccompProfile: values["seccomp-profile"],
    docker: values.docker,
    compose: values.compose,
    buildx: values.buildx,
    dockerSocket: values["docker-socket"],
    socat: values.socat,
    egressConfig: values["egress-config"],
    egressEnv: values["egress-env"],
    ttl: integer(values.ttl),
  };
}
