import { spawn } from "node:child_process";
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

function startServer(onMessage) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], detached: true });
  child.on("error", (error) => {
    process.stderr.write(`mcp-lazy: cannot start ${command}: ${error.message}\n`);
    process.exit(1);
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
  signalGroup(child, "SIGKILL");
  process.exit(0);
}

const manifest = JSON.parse(readFileSync(file, "utf8"));
const newest = manifest.initialize.protocolVersion;
let clientInitialize;
let server;
let ready = false;
let inputClosed = false;
const queued = [];

const respond = (id, result) => send(process.stdout, { jsonrpc: "2.0", id, result });

function forward(line) {
  if (ready) server.stdin.write(`${line}\n`);
  else queued.push(line);
}

function start() {
  if (server !== undefined) return;
  const initId = "mcp-lazy-initialize";
  server = startServer((line) => {
    if (!ready) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === initId) {
        if (message.error) {
          process.stderr.write(`mcp-lazy: server refused initialize: ${JSON.stringify(message.error)}\n`);
          stopServer(server, "SIGTERM");
          return;
        }
        send(server.stdin, { jsonrpc: "2.0", method: "notifications/initialized" });
        ready = true;
        for (const pendingLine of queued.splice(0)) server.stdin.write(`${pendingLine}\n`);
        if (inputClosed) closeServerInput();
        return;
      }
    }
    process.stdout.write(`${line}\n`);
  });
  server.on("exit", (code, signal) => {
    signalGroup(server, "SIGKILL");
    process.exit(code ?? (signal ? 1 : 0));
  });
  send(server.stdin, { jsonrpc: "2.0", id: initId, method: "initialize", params: clientInitialize });
}

function closeServerInput() {
  server.stdin.end();
  stopServer(server);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (line.trim() === "") return;
  if (server !== undefined) {
    forward(line);
    return;
  }
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    start();
    forward(line);
    return;
  }
  const { id, method, params } = message;
  if (method === "initialize") {
    const requested = params?.protocolVersion;
    const protocolVersion = typeof requested === "string" && requested <= newest ? requested : newest;
    clientInitialize = { ...params, protocolVersion };
    respond(id, { ...manifest.initialize, protocolVersion });
  } else if (method === "ping") {
    respond(id, {});
  } else if (id === undefined) {
    // Notifications before the server runs concern nothing it holds.
  } else if (Object.hasOwn(manifest.results, method) && params?.cursor === undefined) {
    respond(id, manifest.results[method]);
  } else {
    start();
    forward(line);
  }
});
input.on("close", () => {
  if (server === undefined) process.exit(0);
  inputClosed = true;
  if (ready) closeServerInput();
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (server === undefined) process.exit(0);
    stopServer(server, signal);
  });
}
