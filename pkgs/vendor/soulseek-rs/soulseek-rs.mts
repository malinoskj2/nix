import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const unwrapped = process.env.SOULSEEK_RS_UNWRAPPED || "@unwrapped@";
const setpriv = "@setpriv@";
const cat = "@cat@";
const secretsDir = process.env.SOULSEEK_AGENT_SECRETS_DIR || "/run/secrets-agents";
const usernameFile = join(secretsDir, "soulseek-username");
const passwordFile = join(secretsDir, "soulseek-password");

const valueOptions = new Set([
  "-u",
  "--username",
  "-p",
  "--password",
  "--password-cmd",
  "--server",
  "--listener-port",
  "-d",
  "--download-dir",
  "--shared-dir",
  "-c",
  "--max-concurrent-downloads",
  "--search-timeout",
  "--daemon",
  "--daemon-token",
  "--config",
  "--log-file",
  "--bind",
  "--upload-slots",
]);

const networkCommands = new Set([
  "search",
  "download",
  "transfer",
  "get",
  "browse",
  "wish",
  "room",
  "message",
  "serve",
  "daemon",
  "user",
  "watch",
  "whoami",
  "account",
]);

const daemonControls = new Set(["status", "stop", "token", "help"]);

// soulseek-rs 22 speaks daemon protocol 2, whatever docs/daemon-protocol.md still shows.
const protocol = 2;

type Parsed = { positionals: string[]; options: Set<string> };

function parseArgs(args: string[]): Parsed {
  const positionals: string[] = [];
  const options = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      options.add(arg.slice(0, arg.indexOf("=")));
    } else if (arg.startsWith("-") && arg !== "-") {
      options.add(arg);
      if (valueOptions.has(arg)) i++;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, options };
}

function configFile(env: NodeJS.ProcessEnv): string {
  if (env.SOULSEEK_CONFIG_DIR) return join(env.SOULSEEK_CONFIG_DIR, "config.toml");
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "soulseek-rs", "config.toml");
}

export function stateDir(env: NodeJS.ProcessEnv): string {
  if (env.SOULSEEK_STATE_DIR) return env.SOULSEEK_STATE_DIR;
  const base = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  return join(base, "soulseek-rs", "state");
}

const seed = `# Seeded by the Nix wrapper. An explicitly empty list shares nothing; without it,
# soulseek-rs shares the download folder.
shared_dirs = []
`;

// Writes the zero-sharing default once; an existing file, even an empty one, is left alone.
function seedConfig(file: string): string {
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    const fd = openSync(file, "wx", 0o600);
    writeSync(fd, seed);
    closeSync(fd);
    return seed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      process.stderr.write(`soulseek-rs: couldn't seed ${file}: ${(error as Error).message}\n`);
    }
  }
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readTrimmed(file: string): string | undefined {
  try {
    const value = readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

function readable(file: string): boolean {
  try {
    closeSync(openSync(file, "r"));
    return true;
  } catch {
    return false;
  }
}

export function prepare(args: string[], env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; parsed: Parsed } {
  const parsed = parseArgs(args);
  const out = { ...env };
  const has = (...names: string[]) => names.some((name) => parsed.options.has(name));
  let config = "";
  if (!has("--no-config")) {
    if (has("--config") || env.SOULSEEK_CONFIG) {
      const at = args.indexOf("--config");
      const explicit =
        (at >= 0 ? args[at + 1] : args.find((a) => a.startsWith("--config="))?.slice(9)) ?? env.SOULSEEK_CONFIG;
      config = explicit ? (readTrimmed(explicit) ?? "") : "";
    } else {
      config = seedConfig(configFile(env));
    }
  }
  const configured = (key: string) => new RegExp(`^\\s*${key}\\s*=`, "m").test(config);

  let username = has("-u", "--username") || !!env.SOULSEEK_USERNAME || configured("username");
  if (!username) {
    const fromSecret = readTrimmed(usernameFile);
    if (fromSecret !== undefined) {
      out.SOULSEEK_USERNAME = fromSecret;
      username = true;
    }
  }
  let password =
    has("-p", "--password", "--password-stdin", "--password-cmd") ||
    !!env.SOULSEEK_PASSWORD ||
    !!env.SOULSEEK_PASSWORD_CMD ||
    configured("password_cmd");
  if (!password && readable(passwordFile)) {
    out.SOULSEEK_PASSWORD_CMD = `${cat} ${passwordFile}`;
    password = true;
  }

  const command = parsed.positionals[0];
  const control = command === "daemon" && daemonControls.has(parsed.positionals[1] ?? "");
  const routed = existsSync(join(stateDir(env), "daemon.sock")) || has("--daemon") || !!env.SOULSEEK_DAEMON;
  if (command && networkCommands.has(command) && !control && !routed && !has("-h", "--help") && (!username || !password)) {
    process.stderr.write(
      `soulseek-rs: no Soulseek ${!username ? "username" : "password"} found, and ${!username ? usernameFile : passwordFile} doesn't exist.\n` +
        "The owner stores them for agents with:\n" +
        "  secret add soulseek-username --allow-agents\n" +
        "  secret add soulseek-password --allow-agents\n" +
        "  secret apply\n",
    );
  }
  return { env: out, parsed };
}

export function isDaemonStart(parsed: Parsed): boolean {
  if (parsed.positionals[0] !== "daemon") return false;
  if (daemonControls.has(parsed.positionals[1] ?? "")) return false;
  return !["-h", "--help", "-V", "--version"].some((o) => parsed.options.has(o));
}

function seconds(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value * 1000 : fallback * 1000;
}

type Rpc = { id?: number | null; result?: any; error?: { message?: string } };

// One connection per call set: auth, then each method, matched by id; events are ignored.
export function rpc(socket: string, methods: string[], timeoutMs: number): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const conn = connect(socket);
    const results: any[] = new Array(methods.length);
    let pending = methods.length;
    let buffer = "";
    const fail = (error: Error) => {
      clearTimeout(timer);
      conn.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("timed out")), timeoutMs);
    conn.on("error", fail);
    conn.on("close", () => fail(new Error("connection closed")));
    conn.on("connect", () => {
      conn.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "auth", params: { protocol } }) + "\n");
    });
    conn.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message: Rpc;
        try {
          message = JSON.parse(line);
        } catch {
          return fail(new Error("unparseable reply"));
        }
        if (typeof message.id !== "number") continue;
        if (message.error) return fail(new Error(message.error.message ?? "rpc error"));
        if (message.id === 0) {
          if (message.result?.protocol !== protocol) return fail(new Error(`daemon speaks protocol ${message.result?.protocol}`));
          methods.forEach((method, i) =>
            conn.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method, params: {} }) + "\n"),
          );
          if (methods.length === 0) {
            clearTimeout(timer);
            conn.removeAllListeners("close");
            conn.end();
            resolve(results);
          }
          continue;
        }
        results[message.id - 1] = message.result;
        if (--pending === 0) {
          clearTimeout(timer);
          conn.removeAllListeners("close");
          conn.end();
          resolve(results);
        }
      }
    });
  });
}

const activeStates = new Set(["queued", "in_progress"]);

export async function busy(socket: string, timeoutMs: number): Promise<boolean> {
  const [status, list] = await rpc(socket, ["daemon.status", "download.list"], timeoutMs);
  // The watchdog's own connection is one of the attached clients.
  if ((status?.clients ?? 0) > 1) return true;
  return (list?.downloads ?? []).some((d: any) => activeStates.has(d?.status?.state));
}

function log(message: string) {
  process.stderr.write(`soulseek-rs watchdog: ${message}\n`);
}

function exited(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", done);
      resolve(false);
    }, ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", done);
  });
}

async function terminate(child: ChildProcess, graceMs: number, socket: string | null) {
  if (socket) {
    try {
      await rpc(socket, ["daemon.stop"], graceMs);
    } catch (error) {
      log(`daemon.stop failed: ${(error as Error).message}`);
    }
    if (await exited(child, graceMs)) return;
    log("the daemon ignored daemon.stop; sending SIGTERM");
  }
  child.kill("SIGTERM");
  if (await exited(child, graceMs)) return;
  log("the daemon ignored SIGTERM; sending SIGKILL");
  child.kill("SIGKILL");
  await exited(child, graceMs);
}

export async function supervise(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const pollMs = seconds(env, "SOULSEEK_IDLE_POLL_SECS", 10);
  const timeoutMs = seconds(env, "SOULSEEK_IDLE_TIMEOUT_SECS", 120);
  const graceMs = seconds(env, "SOULSEEK_STOP_GRACE_SECS", 5);
  const socket = join(stateDir(env), "daemon.sock");

  // PR_SET_PDEATHSIG: the daemon dies with the watchdog even if the watchdog is killed outright.
  const child = spawn(setpriv, ["--pdeathsig", "TERM", "--", unwrapped, ...args], { env, stdio: "inherit" });
  let stopping = false;
  const childExit = new Promise<number>((resolve) => {
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 + (signalNumber[signal] ?? 1) : 1)));
    child.on("error", (error) => {
      log(`couldn't start ${unwrapped}: ${error.message}`);
      resolve(1);
    });
  });

  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void terminate(child, graceMs, null);
    });
  }

  let idleSince = performance.now();
  let finished = false;
  void childExit.then(() => (finished = true));
  while (!finished && !stopping) {
    await Promise.race([new Promise((r) => setTimeout(r, pollMs)), childExit]);
    if (finished || stopping) break;
    let isBusy = false;
    try {
      isBusy = await busy(socket, 5000);
    } catch {
      isBusy = false;
    }
    if (finished || stopping) break;
    const now = performance.now();
    if (isBusy) {
      idleSince = now;
    } else if (now - idleSince >= timeoutMs) {
      stopping = true;
      log(`idle for ${Math.round((now - idleSince) / 1000)}s; stopping the daemon`);
      await terminate(child, graceMs, socket);
    }
  }

  const code = await childExit;
  return stopping ? 0 : code;
}

const signalNumber: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

function passthrough(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawn(unwrapped, args, { env, stdio: "inherit" });
  // The terminal signals the whole foreground group; the child decides what they mean.
  for (const signal of ["SIGINT", "SIGQUIT", "SIGTSTP"] as const) process.on(signal, () => {});
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  return new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve(code ?? 128 + (signalNumber[signal ?? ""] ?? 1)));
    child.on("error", (error) => {
      process.stderr.write(`soulseek-rs: couldn't start ${unwrapped}: ${error.message}\n`);
      resolve(1);
    });
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const { env, parsed } = prepare(args, process.env);
  const code = isDaemonStart(parsed) ? await supervise(args, env) : await passthrough(args, env);
  process.exit(code);
}
