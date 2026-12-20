import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  globSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { asciiJson, errorCode, errorMessage, object } from "./json-object.js";
import { physicalPath } from "./physical-path.js";

const port = 8000;
const urlPath = "/mcp";
const url = process.env["UNREAL_MCP_URL"] ?? `http://127.0.0.1:${port}${urlPath}`;
const installDirectory = join(homedir(), ".local/share/unreal-engine");
const plugins = ["ModelContextProtocol", "AllToolsets"];
const mcpSection = "[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]";
const mcpSettings = new Map([
  ["bAutoStartServer", "True"],
  ["ServerPortNumber", String(port)],
  ["ServerUrlPath", urlPath],
]);
const editorPath = "Engine/Binaries/Linux/UnrealEditor";
const bash = process.env["UNREAL_BASH"] ?? "/bin/bash";

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function write(path: string, content: string): void {
  if (read(path) === content) return;
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const mode = (statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;
  const directory = mkdtempSync(join(parent, ".unreal-"));
  try {
    const temporary = join(directory, "new");
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function json(path: string): Record<string, unknown> {
  const input = read(path);
  return input === undefined ? {} : object(JSON.parse(input));
}

function writeJson(path: string, value: Record<string, unknown>): void {
  write(path, `${asciiJson(value, 2)}\n`);
}

const unrealCodexProfile = "[mcp_servers.unreal-mcp]\nenabled = true\n";

async function syncHarnesses(): Promise<void> {
  const { refreshCodexConfig } = await import("./unreal-codex-config.js");
  const codex = join(homedir(), ".codex/config.toml");
  write(codex, refreshCodexConfig(read(codex) ?? "", url));
  write(join(homedir(), ".codex/unreal.config.toml"), unrealCodexProfile);

  const gemini = join(homedir(), ".gemini/config/mcp_config.json");
  const config = json(gemini);
  const servers = config["mcpServers"] === undefined ? {} : object(config["mcpServers"]);
  servers["unreal-mcp"] = { disabled: true, serverUrl: url, timeoutSeconds: 120 };
  writeJson(gemini, { ...config, mcpServers: servers });
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path;
}

function checkedEngine(root: string): string {
  const editor = join(root, editorPath);
  if (!statSync(editor, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `No UnrealEditor at ${editor}. Install Epic's UE 5.8+ Linux ZIP with \`unreal-sandbox install /path/to/Linux.zip\`, or set UE_ROOT to an extracted build inside a shared directory.`,
    );
  }
  const version = json(join(root, "Engine/Build/Build.version"));
  const major = Number(version["MajorVersion"] ?? 0);
  const minor = Number(version["MinorVersion"] ?? 0);
  if (!(major > 5 || (major === 5 && minor >= 8))) {
    throw new Error("Epic's native MCP requires Unreal Engine 5.8 or newer.");
  }
  const directory = join(root, "Engine/Plugins");
  for (const plugin of plugins) {
    if (globSync(`**/${plugin}.uplugin`, { cwd: directory }).length === 0) {
      throw new Error(`This engine build is missing the ${plugin} plugin.`);
    }
  }
  return physicalPath(root);
}

function engineRoot(): string {
  return checkedEngine(physicalPath(expandHome(process.env["UE_ROOT"] ?? join(installDirectory, "current"))));
}

function updateIni(lines: string[]): string[] {
  const settings = [...mcpSettings].map(([key, value]) => `${key}=${value}`);
  const result: string[] = [];
  let inSection = false;
  let found = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      if (inSection) result.push(...settings);
      inSection = trimmed === mcpSection;
      found ||= inSection;
    }
    if (!inSection || !mcpSettings.has(line.split("=", 1)[0]?.trim() ?? "")) result.push(line);
  }
  if (!found) result.push("", mcpSection);
  if (inSection || !found) result.push(...settings);
  return result;
}

function prepare(input: string, mode: "init" | "prepare"): string {
  const project = physicalPath(expandHome(input));
  if (extname(project) !== ".uproject") throw new Error("Provide an explicit .uproject path.");
  const existing = statSync(project, { throwIfNoEntry: false });
  if (!existing && mode === "prepare") {
    throw new Error(`Project does not exist: ${project}; use \`unreal-sandbox init\`.`);
  }
  const data = existing
    ? json(project)
    : { FileVersion: 3, EngineAssociation: "", Category: "", Description: "" };
  const prior = data["Plugins"];
  if (prior !== undefined && !Array.isArray(prior)) throw new Error("Plugins must be a JSON array");
  const entries = (prior ?? []).map(object);
  for (const plugin of plugins) {
    const existingEntry = entries.find((entry) => entry["Name"] === plugin);
    if (existingEntry) existingEntry["Enabled"] = true;
    else entries.push({ Name: plugin, Enabled: true });
  }
  data["Plugins"] = entries;
  writeJson(project, data);
  const ini = join(dirname(project), "Saved/Config/LinuxEditor/EditorPerProjectUserSettings.ini");
  const lines = (read(ini) ?? "").split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  write(ini, `${updateIni(lines).join("\n")}\n`);
  process.stdout.write(`Prepared ${project}\n`);
  return project;
}

function runtimeEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  env["LD_LIBRARY_PATH"] = `${env["UNREAL_RUNTIME_LIBRARY_PATH"] ?? ""}:${env["LD_LIBRARY_PATH"] ?? ""}`;
  const icd = "/run/opengl-driver/share/vulkan/icd.d/nvidia_icd.json";
  if (statSync(icd, { throwIfNoEntry: false })) env["VK_DRIVER_FILES"] ??= icd;
  return env;
}

function run(
  program: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  output: "inherit" | "ignore" = "inherit",
): void {
  const result = spawnSync(program, args, { env, stdio: ["inherit", output, "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${program} ${args.join(" ")} failed (${result.signal ?? result.status})`);
  }
}

function exec(program: string, args: string[], env: NodeJS.ProcessEnv): never {
  accessSync(program, constants.X_OK);
  if (process.execve === undefined)
    throw new Error("This command requires Linux Node.js with process.execve");
  process.execve(program, args, env);
  throw new Error(`Could not execute ${program}`);
}

function runEditor(input: string, args: string[]): void {
  const root = engineRoot();
  const project = prepare(input, "prepare");
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime === undefined) throw new Error("XDG_RUNTIME_DIR is unset");
  run("sandbox-display", ["up"], undefined, "ignore");
  const env = runtimeEnvironment();
  env["SDL_VIDEODRIVER"] = "x11";
  if (env["DISPLAY"] === undefined) {
    const sockets = globSync("X*", { cwd: "/tmp/.X11-unix" });
    const [socket] = sockets;
    if (socket === undefined || sockets.length !== 1) {
      throw new Error("Cannot identify the sandbox Xwayland display; set DISPLAY explicitly.");
    }
    env["DISPLAY"] = `:${socket.slice(1)}`;
  }
  const cache = join(homedir(), ".cache/unreal-engine");
  const temporary = join(cache, "Temporary");
  mkdirSync(temporary, { recursive: true });
  env["TMPDIR"] = temporary;
  env["UE-LocalDataCachePath"] = join(cache, "DerivedDataCache");
  const lock = join(runtime, "unreal-editor.lock");
  closeSync(openSync(lock, constants.O_CREAT | constants.O_RDWR, 0o600));
  const program = join(root, editorPath);
  const command = [
    program,
    project,
    "-vulkan",
    "-ModelContextProtocolStartServer",
    `-ModelContextProtocolPort=${port}`,
    "-unattended",
    "-nosplash",
    ...args,
  ];
  // The shell and editor share the locked descriptor across exec.
  exec(
    bash,
    [
      "bash",
      "-c",
      'exec 9<>"$1"; shift; flock -n 9 || { echo "unreal-sandbox: An Unreal editor is already running in this sandbox." >&2; exit 1; }; printf "%s\\n" "$1"; shift; exec "$@"',
      "unreal-editor",
      lock,
      `Editor MCP: ${url}`,
      ...command,
    ],
    env,
  );
}

async function mcpCheck(): Promise<void> {
  const { checkMcp } = await import("./unreal-mcp-check.js");
  await checkMcp(url);
}

const commands = "sync-harnesses,doctor,mcp-check,install,install-fab,init,prepare,editor,uat";
const argumentHelp = new Map([
  ["install", " ARCHIVE"],
  ["install-fab", " [--replace] ARCHIVE"],
  ["editor", " PROJECT [ARGS...]"],
  ["uat", " [ARGS...]"],
  ["init", " PROJECT"],
  ["prepare", " PROJECT"],
]);

class UsageError extends Error {}

async function doctor(): Promise<void> {
  const engine = engineRoot();
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`Engine: ${engine}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  const { installedFab } = await import("./fab-install.js");
  process.stdout.write(`Fab: ${await installedFab(engine)}\n`);
  const env = runtimeEnvironment();
  run("nvidia-smi", [], env);
  run("vulkaninfo", ["--summary"], env);
  run("swaymsg", ["-t", "get_version"], env);
  await mcpCheck();
}

async function runUtility(command: "sync-harnesses" | "mcp-check" | "doctor", args: string[]): Promise<void> {
  if (args.length !== 0) throw new UsageError(`unexpected arguments to ${command}`);
  if (command === "sync-harnesses") return syncHarnesses();
  if (command === "doctor") return doctor();
  return mcpCheck();
}

async function installFabCommand(args: string[], literal: boolean): Promise<void> {
  const replace = !literal && args[0] === "--replace";
  const operands = replace ? args.slice(1) : args;
  const [archive] = operands;
  if (archive === undefined || operands.length !== 1) throw new UsageError("expected archive path");
  const { installFab } = await import("./fab-install.js");
  await installFab({ archive, root: engineRoot(), replace, run });
}

async function main([command, ...args]: string[]): Promise<void> {
  const literal = args[0] === "--";
  const [argument, ...remaining] = literal ? args.slice(1) : args;
  if (command === "-h" || command === "--help") {
    process.stdout.write(`usage: unreal-sandbox {${commands}} ...\n`);
    return;
  }
  if (!literal && (argument === "-h" || argument === "--help")) {
    const name = command ?? "";
    process.stdout.write(`usage: unreal-sandbox ${name}${argumentHelp.get(name) ?? ""}\n`);
    return;
  }

  switch (command) {
    case "sync-harnesses":
    case "mcp-check":
    case "doctor":
      return runUtility(command, args);
    case "install": {
      if (argument === undefined || remaining.length !== 0) throw new UsageError("expected archive path");
      const { install } = await import("./unreal-install.js");
      await install({
        archive: argument,
        directory: installDirectory,
        editorPath,
        run,
        check: checkedEngine,
      });
      return;
    }
    case "install-fab":
      return installFabCommand(literal ? args.slice(1) : args, literal);
    case "init":
    case "prepare":
      if (argument === undefined || remaining.length !== 0) throw new UsageError("expected .uproject path");
      prepare(argument, command);
      return;
    case "editor":
      if (argument === undefined) throw new UsageError("expected .uproject path");
      runEditor(argument, remaining);
      return;
    case "uat":
      return exec(
        bash,
        ["bash", join(engineRoot(), "Engine/Build/BatchFiles/RunUAT.sh"), ...args],
        runtimeEnvironment(),
      );
    case undefined:
    default:
      throw new UsageError(`expected {${commands}}`);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`unreal-sandbox: ${errorMessage(error)}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
