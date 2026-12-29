import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

interface DaemonReport {
  status: string;
  managedCodexPath: string;
  socketPath: string;
  cliVersion?: string;
  appServerVersion?: string;
}

interface Reply {
  id?: number;
  result?: unknown;
  error?: unknown;
}

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { "release-hashes": { type: "boolean", default: false } },
});
const [executable, version, scratch] = positionals;
assert(executable && version && scratch, "usage: daemon.test.ts [--release-hashes] CODEX VERSION NEW_CODEX_HOME");

// Fails on an existing directory, so this can never run in a CODEX_HOME that is in use.
mkdirSync(scratch, { mode: 0o700 });
const home = realpathSync(scratch);
const stateDir = join(home, "app-server-daemon");
mkdirSync(stateDir);

const codex = (...args: string[]): string =>
  execFileSync(executable, args, {
    cwd: home,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 120_000,
  });

const daemon = (command: string): DaemonReport =>
  JSON.parse(codex("app-server", "daemon", command)) as DaemonReport;

const configureUpdates = (autoUpdateEnabled: boolean): void =>
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({ shutdownGraceSeconds: 5, updater: { autoUpdateEnabled } }),
  );

const ownProcesses = (): { pid: number; command: string }[] =>
  readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .flatMap((pid) => {
      try {
        if (!readlinkSync(`/proc/${pid}/exe`).startsWith(`${home}/`)) return [];
        const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
        return [{ pid: Number(pid), command }];
      } catch {
        return [];
      }
    });

const updaters = () => ownProcesses().filter(({ command }) => command.includes("pid-update-loop"));

const waitFor = async (what: string, done: () => boolean): Promise<void> => {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    assert(Date.now() < deadline, `timed out waiting for ${what}: ${JSON.stringify(ownProcesses())}`);
    await sleep(100);
  }
};

const call = (socket: WebSocket, id: number, method: string, params: object): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(() => reject(new Error(`${method} got no reply`))), 10_000);
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
      settle();
    };
    const receive = (event: MessageEvent<string>): void => {
      const reply = JSON.parse(event.data) as Reply;
      if (reply.id !== id) return;
      finish(() => (reply.error ? reject(new Error(`${method} failed: ${event.data}`)) : resolve(reply.result)));
    };
    socket.addEventListener("message", receive);
    socket.send(JSON.stringify({ id, method, params }));
  });

// Node's WebSocket has no Unix socket support, so a loopback port relays to the control socket.
const openClient = async (socketPath: string): Promise<WebSocket> => {
  const target = realpathSync(socketPath);
  const relay = createServer((client) => {
    pipeline(client, connect(target), client, () => undefined);
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const socket = new WebSocket(`ws://127.0.0.1:${(relay.address() as AddressInfo).port}/`);
  await once(socket, "open", { signal: AbortSignal.timeout(10_000) });
  relay.close();

  const hello = (await call(socket, 1, "initialize", {
    clientInfo: { name: "codex-package-test", title: null, version: "0" },
  })) as { userAgent: string; codexHome: string };
  assert.equal(hello.codexHome, home);
  assert.equal(hello.userAgent.split("/")[1]?.split(" ")[0], version);
  socket.send(JSON.stringify({ method: "initialized" }));
  const threads = (await call(socket, 2, "thread/loaded/list", {})) as { data: unknown };
  assert(Array.isArray(threads.data));
  return socket;
};

try {
  assert.equal(codex("--version").trim().split(/\s+/).at(-1), version);

  configureUpdates(true);
  const started = daemon("start");
  assert.equal(started.status, "started");
  assert.equal(started.appServerVersion, version);
  assert(started.managedCodexPath.startsWith(`${home}/`), started.managedCodexPath);

  const running = daemon("version");
  assert.equal(running.status, "running");
  assert.equal(running.cliVersion, version);
  assert.equal(running.appServerVersion, version);

  if (options["release-hashes"]) {
    const installed = realpathSync(join(home, "packages/app-server-daemon/current"));
    const manifest = JSON.parse(readFileSync(join(installed, "codex-resources/voice/manifest.json"), "utf8")) as {
      sha256: Record<string, string>;
    };
    assert(Object.keys(manifest.sha256).includes("bin/codex"));
    for (const [path, expected] of Object.entries(manifest.sha256)) {
      const actual = createHash("sha256").update(readFileSync(join(installed, path))).digest("hex");
      assert.equal(actual, expected, path);
    }
  }

  await waitFor("the updater to start", () => updaters().length === 1);
  configureUpdates(false);
  assert.equal(daemon("restart").status, "restarted");
  await waitFor("the updater to stop", () => updaters().length === 0);

  const client = await openClient(started.socketPath);
  const restarted = daemon("restart");
  assert.equal(restarted.status, "restarted");
  assert.equal(restarted.appServerVersion, version);
  await waitFor("the client to be disconnected", () => client.readyState === WebSocket.CLOSED);

  const reconnected = await openClient(restarted.socketPath);
  reconnected.close();

  assert.equal(daemon("stop").status, "stopped");
  await waitFor("every daemon process to exit", () => ownProcesses().length === 0);
  assert.throws(() => daemon("version"));
} finally {
  for (const { pid } of ownProcesses()) {
    try {
      process.kill(pid);
    } catch {
      continue;
    }
  }
}
