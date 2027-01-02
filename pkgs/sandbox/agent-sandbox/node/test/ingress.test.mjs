import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, readFile, readlink, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { Egress } from "../dist/runner-egress.js";
import { launch, readAll, shellSource, temporary } from "./fixtures.mjs";

async function availablePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function connect(port) {
  const stream = createConnection({ host: "127.0.0.1", port });
  try {
    await once(stream, "connect");
    return stream;
  } catch (error) {
    stream.destroy();
    throw error;
  }
}

async function fixture(t) {
  const root = await temporary(t);
  const path = join(root, "gate.sock");
  const events = [];
  const gate = createServer((conn) => {
    conn.setEncoding("utf8");
    let buffer = "";
    conn.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.endsWith("\n")) return;
      events.push(JSON.parse(buffer));
      conn.end(JSON.stringify({ ok: true, dir: root }) + "\n");
    });
  });
  t.after(() => gate.close());
  gate.listen(path);
  await once(gate, "listening");
  const egress = new Egress(
    {
      config: { socat: process.env.FIXTURE_SOCAT ?? "socat", previewAddress: "127.0.0.1" },
      signal: new AbortController().signal,
      owner: "fixture-owner",
      async docker() {
        return { code: 0, stdout: '[{"Subnet":"172.28.0.0/16"}]', stderr: "" };
      },
    },
    { gate: path, network: "fixture-net" },
  );
  const start = async (name, parent) => {
    const ingress = join(parent, "x".repeat(60), "y".repeat(60));
    await mkdir(ingress, { recursive: true, mode: 0o700 });
    const port = await availablePort();
    const state = { ingress, registered: false, forwarders: [] };
    t.after(() => {
      state.forwarders.forEach(({ child }) => child.kill());
    });
    const result = await egress.ingress(name, state, ["--publish", `127.0.0.1:${port}:8080`]);
    assert.deepEqual(result, ["--volume", `${root}:/run/agent-egress:ro`]);
    return { ingress, port, state, child: state.forwarders[0].child };
  };
  return { root, events, egress, start };
}

test("ordinary runner ingress passes bytes under a long Unix path and closes after removal", async (t) => {
  const { root, events, egress, start } = await fixture(t);
  const forwarder = await start("ordinary", join(root, "runner"));
  const { child, ingress, port, state } = forwarder;
  const path = join(ingress, "8080.sock");
  assert.ok(Buffer.byteLength(path) >= 108);

  const descriptor = await open(ingress);
  const backend = createServer((client) => {
    client.once("data", (data) => {
      assert.deepEqual(data, Buffer.from([4, 2, 0, 255]));
      client.end("fixture response");
    });
  });
  const shortPath = `/proc/self/fd/${descriptor.fd}/8080.sock`;
  backend.listen(shortPath);
  t.after(async () => {
    backend.close();
    await descriptor.close();
  });
  await once(backend, "listening");
  assert.ok((await stat(path)).isSocket());
  assert.equal((await stat(ingress)).mode & 0o777, 0o700);
  const proc = await readFile(`/proc/${child.pid}/cmdline`, "utf8");
  assert.equal(proc.split("\0")[0], `agent-sandbox-ingress ${ingress}`);
  const cwd = await readlink(`/proc/${child.pid}/cwd`);
  assert.equal(cwd, ingress);
  const stream = await connect(port);
  stream.setTimeout(30_000, () => stream.destroy(new Error("Ingress fixture timed out")));
  stream.write(Buffer.from([4, 2, 0, 255]));
  assert.equal(String(await readAll(stream)), "fixture response");
  await egress.release("ordinary", state);
  assert.deepEqual(
    events.map(({ op, name, owner, networks }) => ({ op, name, owner, networks })),
    [
      { op: "register", name: "ordinary", owner: "fixture-owner", networks: ["172.28.0.0/16"] },
      { op: "unregister", name: "ordinary", owner: undefined, networks: undefined },
    ],
  );
  await assert.rejects(connect(port), { code: "ECONNREFUSED" });
});

test("the orphan marker selects runner and launcher fixtures and leaves a control forwarder alive", async (t) => {
  const { root, start } = await fixture(t);
  const data = join(root, "data");
  const runtime = join(root, "runtime");
  const runner = await start("runner", join(data, "runner"));
  const launcher = await start("launcher", join(runtime, "agent-sandbox-ingress"));
  const other = await start("other", join(root, "unrelated"));
  const source = await readFile(join(shellSource, "tools/agent-sandbox-kill/src/host.blood"), "utf8");
  const places = { runner: `${data}/runner/`, ingress: `${runtime}/agent-sandbox-ingress/` };
  const patterns = [...source.matchAll(/"(\^agent-sandbox-ingress [^"]*|UNIX-CONNECT:[^"]*)"/g)].map(([, pattern]) =>
    pattern.replaceAll(/\$(\w+)/g, (_, name) => places[name]),
  );
  assert.equal(patterns.length, 4);
  const bin = join(root, "fixture-bin");
  await mkdir(bin);
  // The adapter only inspects and signals the three fixture processes.
  await writeFile(
    join(bin, "pkill"),
    `#!${process.execPath}
import { readFileSync } from "node:fs";
const match = new RegExp(process.argv.at(-1));
for (const value of process.env.FIXTURE_PIDS.split(",")) {
  try {
    const cmdline = readFileSync(\`/proc/\${value}/cmdline\`, "utf8").replaceAll("\\0", " ");
    if (match.test(cmdline)) process.kill(Number(value), "SIGTERM");
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  }
}
`,
    { mode: 0o755 },
  );
  for (const pattern of patterns) {
    const result = await launch([join(bin, "pkill")], ["-f", "--", pattern], {
      env: {
        ...process.env,
        FIXTURE_PIDS: [runner, launcher, other].map(({ child }) => child.pid).join(","),
      },
    }).done;
    assert.equal(result.code, 0, result.stderr);
  }
  for (const { child, port } of [runner, launcher]) {
    for (let attempt = 0; attempt < 1500 && child.signalCode === null && child.exitCode === null; attempt++)
      await setTimeout(20);
    assert.ok(child.signalCode !== null || child.exitCode !== null);
    await assert.rejects(connect(port), { code: "ECONNREFUSED" });
  }
  assert.equal(other.child.signalCode, null);
  assert.equal(other.child.exitCode, null);
});
test("shell launcher forwards to the relative socket under a long ingress directory", async (t) => {
  const root = await temporary(t);
  const ingress = join(root, "x".repeat(60), "y".repeat(60));
  await mkdir(ingress, { recursive: true, mode: 0o700 });
  const descriptor = await open(ingress);
  const backend = createServer((client) => {
    client.once("data", (data) => {
      assert.equal(String(data), "launcher-fixture");
      client.end("reply");
    });
  });
  backend.listen(`/proc/self/fd/${descriptor.fd}/8080.sock`);
  t.after(async () => {
    backend.close();
    await descriptor.close();
  });
  await once(backend, "listening");
  assert.ok(Buffer.byteLength(join(ingress, "8080.sock")) > 108);
  const port = await availablePort();
  const holder = spawn(process.env.UNREAL_BASH ?? "/bin/bash", [
    "-c",
    String.raw`
    source "$1"
    ingress_forward 127.0.0.1 "$2" "$3" 8080
    fixture_pid=$!
    trap 'kill "$fixture_pid" 2>/dev/null || :; wait "$fixture_pid" 2>/dev/null || :' EXIT
    printf '%s\n' "$fixture_pid"
    read -r _
  `,
    "fixture",
    join(shellSource, "egress.sh"),
    String(port),
    ingress,
  ]);
  const done = once(holder, "close");
  t.after(async () => {
    holder.stdin.end();
    await done;
  });
  const [pid] = await once(holder.stdout, "data");
  let stream;
  for (let attempt = 0; attempt < 1500; attempt++) {
    try {
      stream = await connect(port);
      break;
    } catch (error) {
      if (error.code !== "ECONNREFUSED") throw error;
      await setTimeout(20);
    }
  }
  assert.ok(stream);
  const proc = await readFile(`/proc/${Number(pid)}/cmdline`, "utf8");
  assert.equal(proc.split("\0")[0], `agent-sandbox-ingress ${ingress}`);
  stream.setTimeout(30_000, () => stream.destroy(new Error("Launcher ingress fixture timed out")));
  stream.write("launcher-fixture");
  assert.equal(String(await readAll(stream)), "reply");
  holder.stdin.end();
  await done;
  await assert.rejects(connect(port), { code: "ECONNREFUSED" });
});
