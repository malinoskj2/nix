import { spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { basename, dirname, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";
import { asciiJson, errorCode, errorMessage, object, hasText } from "./json-object.js";
import { physicalPath } from "./physical-path.js";

const socketPath = process.env["AGENT_SANDBOX_RUNNER_SOCKET"] ?? "/run/agent-sandbox-runner/runner.sock";

class UsageError extends Error {}

async function socketDirectoryExists(): Promise<boolean> {
  try {
    return (await stat(dirname(socketPath))).isDirectory();
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
    throw error;
  }
}

function connectFailure(error: unknown): Error {
  const code = errorCode(error);
  const reason =
    code === "ENOENT"
      ? "No such file or directory"
      : code === "ECONNREFUSED"
        ? "Connection refused"
        : errorMessage(error);
  return new Error(
    `cannot reach the host runner at ${socketPath} (${reason}); sandboxes started before it existed have none, so restart the session`,
    { cause: error },
  );
}

async function connect(): Promise<Socket> {
  for (let attempt = 0; ; attempt++) {
    const socket = createConnection(socketPath);
    try {
      await new Promise<void>((connected, failed) => {
        socket.once("connect", connected);
        socket.once("error", failed);
      });
      return socket;
    } catch (error) {
      socket.destroy();
      const code = errorCode(error);
      if (
        attempt >= 49 ||
        (code !== "ENOENT" && code !== "ECONNREFUSED") ||
        !(await socketDirectoryExists())
      ) {
        throw connectFailure(error);
      }
      await setTimeout(200);
    }
  }
}

function consume(line: string): { result: unknown } | undefined {
  const message = object(JSON.parse(line));
  if (typeof message["out"] === "string") process.stdout.write(message["out"]);
  else if (typeof message["err"] === "string") process.stderr.write(message["err"]);
  else if ("error" in message) throw new Error(String(message["error"]));
  else if ("result" in message) return { result: message["result"] };
  return undefined;
}

async function call(request: Record<string, unknown>): Promise<unknown> {
  const socket = await connect();
  try {
    socket.setEncoding("utf8");
    socket.write(`${JSON.stringify(request)}\n`);
    let pending = "";
    for await (const chunk of socket) {
      if (typeof chunk !== "string") throw new TypeError("Expected text from the runner");
      pending += chunk;
      let end = pending.indexOf("\n");
      while (end !== -1) {
        const message = consume(pending.slice(0, end));
        if (message) return message.result;
        pending = pending.slice(end + 1);
        end = pending.indexOf("\n");
      }
    }
    if (pending) {
      const message = consume(pending);
      if (message) return message.result;
    }
    throw new Error("the runner closed the connection without a result");
  } finally {
    socket.destroy();
  }
}

function show(value: unknown): void {
  process.stdout.write(`${asciiJson(value, 2)}\n`);
}

function finish(value: unknown): void {
  const code = object(value)["exit"] ?? 0;
  process.exitCode = typeof code === "number" && Number.isInteger(code) && code >= 0 && code < 256 ? code : 1;
}

function command(program: string, args: string[]) {
  const result = spawnSync(program, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

const str = { type: "string" } as const;
const flag = { type: "boolean", default: false } as const;
const multiple = { type: "string", multiple: true } as const;
const globalCompose = {
  file: { ...multiple, short: "f" },
  "project-directory": str,
  profile: multiple,
  "env-file": multiple,
  name: str,
} as const;

function options<const Options extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  schema: Options,
) {
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      normalized.push(...args.slice(index));
      break;
    }
    const value = args[index + 1];
    const numeric = arg === "--tail" || arg === "--timeout";
    if (Object.hasOwn(schema, "file") && arg.startsWith("-f") && arg.length > 2) {
      normalized.push(`--file=${arg.slice(arg.startsWith("-f=") ? 3 : 2)}`);
    } else if (
      numeric &&
      Object.hasOwn(schema, arg.slice(2)) &&
      value !== undefined &&
      /^-\d+$/.test(value)
    ) {
      normalized.push(`${arg}=${value}`);
      index++;
    } else {
      normalized.push(arg);
    }
  }
  try {
    return parseArgs({
      args: normalized,
      options: { ...schema, help: { ...flag, short: "h" } },
      allowPositionals: true,
    });
  } catch (error) {
    throw new UsageError(errorMessage(error), { cause: error });
  }
}

function integer(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (!/^[+-]?\d+$/.test(value)) throw new UsageError(`invalid int value: ${value}`);
  return Number(value);
}

function one(items: string[], name: string): string {
  const [item, ...extra] = items;
  if (item === undefined || extra.length !== 0) throw new UsageError(`expected ${name}`);
  return item;
}

function help(group?: string, action?: string): void {
  const usages: Record<string, string> = {
    "": "sandbox-runner {ls,image,sandbox,compose}",
    ls: "sandbox-runner ls",
    image: "sandbox-runner image load PATH",
    sandbox: "sandbox-runner sandbox {launch,exec,logs,rm}",
    "sandbox launch":
      "sandbox-runner sandbox launch [--image IMAGE | --build PATH] [--worktree PATH] [--display] [--no-gpu] [--steam]",
    "sandbox exec":
      "sandbox-runner sandbox exec ID [--cwd DIR] [--env NAME=VALUE] [--timeout SEC] -- COMMAND...",
    "sandbox logs": "sandbox-runner sandbox logs ID [--tail LINES]",
    "sandbox rm": "sandbox-runner sandbox rm ID",
    compose:
      "sandbox-runner compose [-f FILE] [--project-directory DIR] [--profile PROFILE] [--env-file FILE] [--name NAME] {build,up,ps,logs,exec,down}",
    "compose build": "sandbox-runner compose build [--timeout SEC] [SERVICE...]",
    "compose up":
      "sandbox-runner compose up [--timeout SEC] [--build] [--wait] [--runtime {runsc,runc}] [SERVICE...]",
    "compose ps": "sandbox-runner compose ps",
    "compose logs": "sandbox-runner compose logs [--tail LINES] [SERVICE...]",
    "compose exec":
      "sandbox-runner compose exec [--user USER] [--workdir DIR] [--env NAME=VALUE] [--timeout SEC] SERVICE -- COMMAND...",
    "compose down": "sandbox-runner compose down",
  };
  process.stdout.write(`usage: ${usages[[group, action].filter(Boolean).join(" ")] ?? usages[""]}\n`);
}

async function launchSandbox(args: string[]): Promise<void> {
  const { values, positionals } = options(args, {
    image: str,
    build: str,
    worktree: str,
    display: flag,
    "no-gpu": flag,
    steam: flag,
  });
  if (values.help) {
    help("sandbox", "launch");
    return;
  }
  if (positionals.length > 0 || (values.image !== undefined && values.build !== undefined)) {
    throw new UsageError("expected --image or --build");
  }
  const image = hasText(values.build)
    ? object(await call({ op: "image.load", path: values.build }))["image"]
    : (values.image ?? null);
  const worktree = physicalPath(
    hasText(values.worktree)
      ? values.worktree
      : command("git", ["rev-parse", "--show-toplevel"]).stdout.trim() || process.cwd(),
  );
  show(
    await call({
      op: "sandbox.launch",
      image,
      worktree,
      display: values.display,
      gpu: !values["no-gpu"],
      steam: values.steam,
    }),
  );
}

async function sandbox(action: string | undefined, args: string[]): Promise<void> {
  switch (action) {
    case "-h":
    case "--help":
      help("sandbox");
      return;
    case "launch":
      await launchSandbox(args);
      return;
    case "exec": {
      const { values, positionals } = options(args, { cwd: str, env: multiple, timeout: str });
      if (values.help) {
        help("sandbox", action);
        return;
      }
      const [id, ...argv] = positionals;
      if (id === undefined || argv.length === 0) throw new UsageError("sandbox exec ID -- COMMAND...");
      finish(
        await call({
          op: "sandbox.exec",
          id,
          argv,
          cwd: values.cwd ?? null,
          env: values.env ?? null,
          timeout: integer(values.timeout),
        }),
      );
      return;
    }
    case "logs": {
      const { values, positionals } = options(args, { tail: str });
      if (values.help) {
        help("sandbox", action);
        return;
      }
      finish(await call({ op: "sandbox.logs", id: one(positionals, "ID"), tail: integer(values.tail) }));
      return;
    }
    case "rm": {
      const { values, positionals } = options(args, {});
      if (values.help) {
        help("sandbox", action);
        return;
      }
      show(await call({ op: "sandbox.rm", id: one(positionals, "ID") }));
      return;
    }
    case undefined:
    default:
      throw new UsageError("expected sandbox {launch,exec,logs,rm}");
  }
}

interface ComposeOptions {
  file?: string[];
  "project-directory"?: string;
  profile?: string[];
  "env-file"?: string[];
  name?: string;
}

function composeTarget(values: ComposeOptions): { directory: string; name: string } {
  const file = values.file?.[0];
  const projectDirectory = values["project-directory"];
  const directory = hasText(projectDirectory)
    ? projectDirectory
    : hasText(file)
      ? dirname(resolve(file))
      : process.cwd();
  if (hasText(values.name)) return { directory, name: values.name };
  const name =
    basename(physicalPath(directory))
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]/gu, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 24) || "stack";
  return { directory, name };
}

function render(values: ComposeOptions, project: string, directory: string) {
  const args = ["--project-name", project];
  for (const file of values.file ?? []) args.push("--file", file);
  const projectDirectory = values["project-directory"];
  if (hasText(projectDirectory)) args.push("--project-directory", projectDirectory);
  for (const profile of values.profile ?? []) args.push("--profile", profile);
  for (const file of values["env-file"] ?? []) args.push("--env-file", file);
  const result = command("docker-compose", [...args, "config", "--format", "json"]);
  if (result.status !== 0) throw new Error(`docker compose config failed:\n${result.stderr.trimEnd()}`);
  const model: unknown = JSON.parse(result.stdout);
  const worktree = command("git", ["-C", directory, "rev-parse", "--show-toplevel"]).stdout.trim();
  if (!worktree) throw new Error(`${directory} is not in a Git worktree`);
  return { model, worktree: physicalPath(worktree) };
}

function composeActionIndex(args: string[]): number {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "-h" || arg === "--help" || !arg.startsWith("-")) return index;
    if (arg === "-f" || (arg.startsWith("--") && !arg.includes("="))) index++;
  }
  return args.length;
}

async function composeBuild(
  action: "build" | "up",
  sub: string[],
  { values, directory, name }: { values: ComposeOptions; directory: string; name: string },
): Promise<void> {
  const parsed = options(
    sub,
    action === "up" ? { timeout: str, build: flag, wait: flag, runtime: str } : { timeout: str },
  );
  const { values: local, positionals: services } = parsed;
  if (local.help) {
    help("compose", action);
    return;
  }
  const runtime = local.runtime;
  if (runtime !== undefined && runtime !== "runc" && runtime !== "runsc") {
    throw new UsageError("expected --runtime {runsc,runc}");
  }
  const timeout = integer(local.timeout);
  const reply = object(await call({ op: "compose.project", name }));
  const project = reply["project"];
  if (typeof project !== "string") throw new TypeError("invalid project returned by runner");
  const result = await call({
    op: `compose.${action}`,
    name,
    ...render(values, project, directory),
    services,
    timeout,
    ...(action === "up" ? { build: local.build, wait: local.wait, runtime: runtime ?? null } : {}),
  });
  if (action === "up") {
    const data = object(result);
    show({ project: data["project"], runtime: data["runtime"] ?? null, services: data["services"] });
  }
  finish(result);
}

async function compose(args: string[]): Promise<void> {
  const index = composeActionIndex(args);
  if (args[index] === "-h" || args[index] === "--help") {
    help("compose");
    return;
  }
  const { values } = options(args.slice(0, index), globalCompose);
  const action = args[index];
  const sub = args.slice(index + 1);
  const { directory, name } = composeTarget(values);

  switch (action) {
    case "build":
    case "up":
      await composeBuild(action, sub, { values, directory, name });
      return;
    case "logs": {
      const { values: local, positionals: services } = options(sub, { tail: str });
      if (local.help) {
        help("compose", action);
        return;
      }
      finish(await call({ op: "compose.logs", name, services, tail: integer(local.tail) }));
      return;
    }
    case "exec": {
      const { values: local, positionals } = options(sub, {
        user: str,
        workdir: str,
        env: multiple,
        timeout: str,
      });
      if (local.help) {
        help("compose", action);
        return;
      }
      const [service, ...argv] = positionals;
      if (service === undefined || argv.length === 0)
        throw new UsageError("compose exec SERVICE -- COMMAND...");
      finish(
        await call({
          op: "compose.exec",
          name,
          service,
          argv,
          user: local.user ?? null,
          cwd: local.workdir ?? null,
          env: local.env ?? null,
          timeout: integer(local.timeout),
        }),
      );
      return;
    }
    case "ps":
    case "down": {
      const { values: local, positionals } = options(sub, {});
      if (local.help) {
        help("compose", action);
        return;
      }
      if (positionals.length > 0) throw new UsageError(`unexpected arguments to compose ${action}`);
      const result = await call({ op: `compose.${action}`, name });
      if (action === "ps") show(result);
      else finish(result);
      return;
    }
    case undefined:
    default:
      throw new UsageError("expected compose {build,up,ps,logs,exec,down}");
  }
}

async function main([group, action, ...rest]: string[]): Promise<void> {
  switch (group) {
    case "-h":
    case "--help":
      help();
      return;
    case "ls":
      if (action === "--help" || action === "-h") {
        help("ls");
        return;
      }
      if (action !== undefined) throw new UsageError("unexpected arguments to ls");
      show(await call({ op: "ls" }));
      return;
    case "image": {
      if (action === "-h" || action === "--help") {
        help("image");
        return;
      }
      if (action !== "load") throw new UsageError("expected image load PATH");
      const { values, positionals } = options(rest, {});
      if (values.help) {
        help("image");
        return;
      }
      show(await call({ op: "image.load", path: one(positionals, "PATH") }));
      return;
    }
    case "sandbox":
      await sandbox(action, rest);
      return;
    case "compose":
      await compose(action === undefined ? [] : [action, ...rest]);
      return;
    case undefined:
    default:
      throw new UsageError("expected {ls,image,sandbox,compose}");
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`sandbox-runner: ${errorMessage(error)}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
