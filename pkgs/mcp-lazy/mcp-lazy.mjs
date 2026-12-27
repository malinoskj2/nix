import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const usage = "usage: mcp-lazy (--capture|--manifest) FILE -- COMMAND [ARG...]";
const [mode, file, separator, command, ...args] = process.argv.slice(2);
if (!["--capture", "--manifest"].includes(mode) || !file || separator !== "--" || !command) {
  process.stderr.write(`${usage}\n`);
  process.exit(2);
}

// Asked with a version no server supports, a server answers with its newest.
const probeVersion = "9999-12-31";
const listings = {
  "prompts/list": ["prompts", "prompts"],
  "resources/list": ["resources", "resources"],
  "resources/templates/list": ["resources", "resourceTemplates"],
};

const send = (stream, message) => stream.write(`${JSON.stringify(message)}\n`);
const killGraceMs = 5000;

// The server runs in its own process group, so a signal also reaches what it started, such as
// REA's Ghidra JVM.
function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {}
}

// A server that ignores its signal or closed stdin is killed, so no JVM outlives the session.
function stopServer(child, signal) {
  if (signal !== undefined) signalGroup(child, signal);
  setTimeout(() => signalGroup(child, "SIGKILL"), killGraceMs).unref();
}

function nativeIdleExit(initialize) {
  const seconds = initialize?._meta?.["zword/launch"]?.idle_shutdown_secs;
  return Number.isInteger(seconds) && seconds > 0;
}

function startServer(onMessage, restartable = false) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], detached: true });
  child.on("error", (error) => {
    process.stderr.write(`mcp-lazy: cannot start ${command}: ${error.message}\n`);
    if (!restartable) process.exit(1);
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    if (line.trim() === "") return;
    onMessage(line);
  });
  child.stdin.on("error", () => {});
  return child;
}

if (mode === "--capture") {
  const pending = new Map();
  const child = startServer((line) => {
    const message = JSON.parse(line);
    const resolve = pending.get(message.id);
    if (resolve === undefined) return;
    pending.delete(message.id);
    if (message.error) {
      process.stderr.write(`mcp-lazy: ${JSON.stringify(message.error)}\n`);
      process.exit(1);
    }
    resolve(message.result);
  });
  child.on("exit", (code) => {
    if (pending.size > 0) {
      process.stderr.write(`mcp-lazy: server exited with ${code} during capture\n`);
      process.exit(1);
    }
  });
  let nextId = 0;
  const request = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      send(child.stdin, { jsonrpc: "2.0", id, method, params });
    });

  const initialize = await request("initialize", {
    protocolVersion: probeVersion,
    capabilities: {},
    clientInfo: { name: "mcp-lazy", version: "1" },
  });
  send(child.stdin, { jsonrpc: "2.0", method: "notifications/initialized" });
  const manifest = { initialize, results: {} };
  const collect = async (method, key) => {
    const items = [];
    let cursor;
    do {
      const page = await request(method, cursor === undefined ? {} : { cursor });
      items.push(...page[key]);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    manifest.results[method] = { [key]: items };
  };
  if (initialize.capabilities?.tools) await collect("tools/list", "tools");
  for (const [method, [capability, key]] of Object.entries(listings)) {
    if (initialize.capabilities?.[capability]) await collect(method, key);
  }
  writeFileSync(file, JSON.stringify(manifest));
  if (nativeIdleExit(initialize)) {
    child.stdin.end();
    const [code] = await once(child, "close");
    process.exit(code ?? 1);
  }
  signalGroup(child, "SIGKILL");
  process.exit(0);
}

const manifest = JSON.parse(readFileSync(file, "utf8"));
const restartable = nativeIdleExit(manifest.initialize);
const newest = manifest.initialize.protocolVersion;
let clientInitialize;
let server;
let ready = false;
let inputClosed = false;
const queued = [];
const inFlight = new Map();

const respond = (id, result) => send(process.stdout, { jsonrpc: "2.0", id, result });
const reject = (id, code, message) => send(process.stdout, { jsonrpc: "2.0", id, error: { code, message } });

function forward(line, id) {
  if (!ready || !server.stdin.writable || server.exitCode !== null || server.signalCode !== null) {
    // Late notifications and client replies belong to the retiring server.
    if (!restartable || !ready || id !== undefined) queued.push({ line, id });
    return;
  }
  if (restartable && id !== undefined) inFlight.set(id, { cancelled: false });
  server.stdin.write(`${line}\n`);
}

// "close" follows the last stdout data. A missing answer is ambiguous even
// on a clean exit, so only requests that never left our queue may be sent.
function serverClosed() {
  for (const [id, request] of inFlight) {
    if (!request.cancelled) reject(id, -32000, "Server exited before replying. Outcome unknown.");
  }
  inFlight.clear();
  if (!ready) {
    for (const { id } of queued.splice(0)) {
      if (id !== undefined) reject(id, -32000, "Server did not initialize.");
    }
  }
  ready = false;
  server = undefined;
  if (queued.length > 0) start();
}

function start() {
  if (server !== undefined) return;
  const initId = "mcp-lazy-initialize";
  server = startServer((line) => {
    if (!ready || restartable) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      if (!ready && message.id === initId && !message.method) {
        if (message.error) {
          process.stderr.write(`mcp-lazy: server refused initialize: ${JSON.stringify(message.error)}\n`);
          if (restartable) server.stdin.end();
          else stopServer(server, "SIGTERM");
          return;
        }
        send(server.stdin, { jsonrpc: "2.0", method: "notifications/initialized" });
        ready = true;
        for (const pending of queued.splice(0)) forward(pending.line, pending.id);
        if (inputClosed && !restartable) closeServerInput();
        return;
      }
      if (!message.method && ("result" in message || "error" in message)) inFlight.delete(message.id);
    }
    process.stdout.write(`${line}\n`);
  }, restartable);
  if (restartable) {
    server.on("close", serverClosed);
  } else {
    server.on("exit", (code, signal) => {
      signalGroup(server, "SIGKILL");
      process.exit(code ?? (signal ? 1 : 0));
    });
  }
  send(server.stdin, { jsonrpc: "2.0", id: initId, method: "initialize", params: clientInitialize });
}

function closeServerInput() {
  server.stdin.end();
  stopServer(server);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (line.trim() === "") return;
  if (server !== undefined && !restartable) {
    forward(line);
    return;
  }
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    if (restartable) return reject(null, -32700, "Parse error");
    start();
    forward(line);
    return;
  }
  const { id, method, params } = message ?? {};
  if (restartable && !method && id !== undefined && ("result" in message || "error" in message)) {
    if (ready) forward(line);
    return;
  }
  if (method === "initialize") {
    const requested = params?.protocolVersion;
    const protocolVersion = typeof requested === "string" && requested <= newest ? requested : newest;
    clientInitialize = { ...params, protocolVersion };
    respond(id, { ...manifest.initialize, protocolVersion });
  } else if (method === "ping") {
    respond(id, {});
  } else if (id === undefined) {
    if (restartable && method === "notifications/cancelled") {
      const target = params?.requestId;
      const active = inFlight.get(target);
      if (!active) {
        const index = queued.findIndex((pending) => pending.id !== undefined && pending.id === target);
        if (index !== -1) queued.splice(index, 1);
        return;
      }
      active.cancelled = true;
    }
    if (server && method !== "notifications/initialized") forward(line);
  } else if (Object.hasOwn(manifest.results, method) && (restartable || params?.cursor === undefined)) {
    respond(id, manifest.results[method]);
  } else if (restartable && method !== "tools/call" && method !== "resources/read") {
    reject(id, -32601, "Method not found");
  } else if (restartable && !clientInitialize) {
    reject(id, -32600, "Initialize before calling the server.");
  } else if (restartable && (inFlight.has(id) || queued.some((pending) => pending.id === id))) {
    reject(null, -32600, "Duplicate request ID.");
  } else {
    start();
    forward(line, id);
  }
});
input.on("close", () => {
  // Zword cancels background jobs on EOF. Leave its pipe open until its
  // own idle check clears calls, worker jobs and attached local clients.
  if (restartable) return;
  if (server === undefined) process.exit(0);
  inputClosed = true;
  if (ready) closeServerInput();
});
if (restartable) process.stdout.on("error", () => process.stdin.destroy());
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (restartable) return process.stdin.destroy();
    if (server === undefined) process.exit(0);
    stopServer(server, signal);
  });
}
