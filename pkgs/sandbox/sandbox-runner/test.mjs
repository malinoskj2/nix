import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const implementation = process.env.SANDBOX_RUNNER;
const shell = `#!${process.env.TEST_BASH ?? "/bin/bash"}\n`;

async function temporary(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sandbox-runner-test-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function launch(args, options) {
  const child = spawn(implementation, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
    signal: AbortSignal.timeout(60_000),
  });
  const output = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"]) {
    child[stream].setEncoding("utf8").on("data", (chunk) => {
      output[stream] += chunk;
    });
  }
  const [code, signal] = await once(child, "close");
  return { code, signal, ...output };
}

test("runner client preserves Unix NDJSON requests, streaming, and exits", async (t) => {
  const root = await temporary(t);
  const path = join(root, "runner.sock");
  const messages = [];
  const listener = createServer((stream) => {
    stream.setEncoding("utf8");
    let input = "";
    stream.on("data", (chunk) => {
      input += chunk;
      if (!input.endsWith("\n")) return;
      const request = JSON.parse(input);
      messages.push(request);
      const reply = {
        ls: { owned: [] },
        "image.load": { image: "agent-sandbox-candidate:test" },
        "sandbox.launch": { id: "test" },
        "sandbox.exec": { exit: 23 },
        "sandbox.logs": { exit: 0 },
        "sandbox.rm": { removed: true },
        "compose.project": { project: "owned-stack" },
        "compose.up": { project: "owned-stack", runtime: "runsc", services: [], exit: 0 },
        "compose.build": { exit: 0 },
        "compose.exec": { exit: 42 },
        "compose.ps": { services: [] },
        "compose.down": { exit: 0 },
      }[request.op];
      if (reply === undefined) {
        stream.end('{"error":"fixture denied"}\n');
      } else if (request.op.endsWith(".exec")) {
        stream.write('{"out":"hel');
        stream.write('lo\\n"}\n{"err":"diagnostic\\n"}\n');
        stream.end(JSON.stringify({ result: reply }) + "\n");
      } else {
        stream.end(JSON.stringify({ result: reply }) + "\n");
      }
    });
  });
  t.after(() => listener.close());
  listener.listen(path);
  await once(listener, "listening");

  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "docker-compose"),
    shell + 'printf "%s\\n" "{\\"name\\":\\"$2\\",\\"services\\":{\\"web\\":{}}}"\n',
    { mode: 0o755 },
  );
  await writeFile(join(bin, "git"), shell + 'printf "%s\\n" "$FIXTURE_ROOT"\n', { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: bin + ":" + process.env.PATH,
    FIXTURE_ROOT: root,
    AGENT_SANDBOX_RUNNER_SOCKET: path,
  };
  const invoke = (...args) => launch(args, { cwd: root, env });
  const ls = await invoke("ls");
  assert.deepEqual(JSON.parse(ls.stdout), { owned: [] });

  const sandbox = await invoke(
    "sandbox",
    "launch",
    "--build",
    "/fixture",
    "--display",
    "--no-gpu",
  );
  assert.deepEqual(JSON.parse(sandbox.stdout), { id: "test" }, sandbox.stderr);
  const ran = await invoke(
    "sandbox",
    "exec",
    "--env=A=1",
    "--env=B=2",
    "--timeout=3",
    "--cwd",
    "/fixture",
    "test",
    "--",
    "printf",
    "--",
    "argument with spaces",
  );
  assert.equal(ran.code, 23, ran.stderr);
  assert.equal(ran.stdout, "hello\n");
  assert.equal(ran.stderr, "diagnostic\n");
  assert.equal((await invoke("sandbox", "logs", "test", "--tail", "-1")).code, 0);
  assert.equal((await invoke("sandbox", "rm", "test")).code, 0);
  const up = await invoke(
    "compose",
    "-f",
    "compose.yml",
    "--name",
    "stack",
    "--profile",
    "test",
    "up",
    "--build",
    "--wait",
    "--runtime",
    "runsc",
    "web",
  );
  assert.deepEqual(
    JSON.parse(up.stdout),
    { project: "owned-stack", runtime: "runsc", services: [] },
    up.stderr,
  );
  assert.equal((await invoke("compose", "--name", "stack", "build", "--timeout", "15", "web")).code, 0);
  assert.equal(
    (await invoke("compose", "--name", "stack", "exec", "--user", "1000", "web", "--", "ls", "-l")).code,
    42,
  );
  assert.deepEqual(JSON.parse((await invoke("compose", "--name", "stack", "ps")).stdout), { services: [] });
  const refused = await invoke("compose", "--name", "stack", "logs", "--tail", "5", "web");
  assert.equal(refused.code, 1);
  assert.equal(refused.stderr, "sandbox-runner: fixture denied\n");
  assert.equal((await invoke("compose", "--name", "stack", "down")).code, 0);
  assert.deepEqual(messages, [
    { op: "ls" },
    { op: "image.load", path: "/fixture" },
    {
      op: "sandbox.launch",
      image: "agent-sandbox-candidate:test",
      worktree: root,
      display: true,
      gpu: false,
    },
    {
      op: "sandbox.exec",
      id: "test",
      argv: ["printf", "--", "argument with spaces"],
      cwd: "/fixture",
      env: ["A=1", "B=2"],
      timeout: 3,
    },
    { op: "sandbox.logs", id: "test", tail: -1 },
    { op: "sandbox.rm", id: "test" },
    { op: "compose.project", name: "stack" },
    {
      op: "compose.up",
      name: "stack",
      model: { name: "owned-stack", services: { web: {} } },
      worktree: root,
      services: ["web"],
      timeout: null,
      build: true,
      wait: true,
      runtime: "runsc",
    },
    { op: "compose.project", name: "stack" },
    {
      op: "compose.build",
      name: "stack",
      model: { name: "owned-stack", services: { web: {} } },
      worktree: root,
      services: ["web"],
      timeout: 15,
    },
    {
      op: "compose.exec",
      name: "stack",
      service: "web",
      argv: ["ls", "-l"],
      user: "1000",
      cwd: null,
      env: null,
      timeout: null,
    },
    { op: "compose.ps", name: "stack" },
    { op: "compose.logs", name: "stack", services: ["web"], tail: 5 },
    { op: "compose.down", name: "stack" },
  ]);
});

test("invalid CLI input is refused before dialing and no-runner hint survives", async (t) => {
  const root = await temporary(t);
  const env = { ...process.env, AGENT_SANDBOX_RUNNER_SOCKET: join(root, "missing", "socket") };
  const invalid = await launch(["sandbox", "launch", "--image", "one", "--build", "two"], {
    env,
  });
  assert.equal(invalid.code, 2);
  const unavailable = await launch(["ls"], { env });
  assert.equal(unavailable.code, 1);
  assert.match(unavailable.stderr, /sandboxes started before it existed have none, so restart the session/);
});

test("worktree selection follows link components before dot-dot, and preserves a missing suffix", async (t) => {
  const root = await temporary(t);
  const physical = join(root, "physical");
  await mkdir(join(physical, "child"), { recursive: true });
  await symlink("physical/child", join(root, "link"));
  const requests = [];
  const path = join(root, "runner.sock");
  const listener = createServer((stream) => {
    stream.once("data", (bytes) => {
      requests.push(JSON.parse(bytes));
      stream.end('{"result":{"exit":0}}\n');
    });
  });
  t.after(() => listener.close());
  listener.listen(path);
  await once(listener, "listening");
  const invoke = (...args) =>
    launch(args, {
      cwd: root,
      env: { ...process.env, AGENT_SANDBOX_RUNNER_SOCKET: path },
    });
  for (const worktree of ["link/..", "link/../missing/child"]) {
    assert.equal((await invoke("sandbox", "launch", "--worktree", worktree)).code, 0);
  }
  assert.equal((await invoke("compose", "--project-directory", "link/..", "ps")).code, 0);
  assert.deepEqual(
    requests.map((request) => request.worktree ?? request.name),
    [physical, join(physical, "missing/child"), "physical"],
  );
});

test("all Compose file flag spellings preserve renderer argv and passed values", async (t) => {
  const root = await temporary(t);
  const path = join(root, "runner.sock");
  const bin = join(root, "bin");
  const argv = join(root, "renderer-argv");
  await mkdir(bin);
  await writeFile(
    join(bin, "docker-compose"),
    shell + 'printf "%s\\n" "$@" >"$FIXTURE_ARGV"\nprintf "%s\\n" "{\\"services\\":{}}"\n',
    { mode: 0o755 },
  );
  await writeFile(join(bin, "git"), shell + 'printf "%s\\n" "$FIXTURE_ROOT"\n', { mode: 0o755 });
  const requests = [];
  const listener = createServer((stream) => {
    stream.once("data", (bytes) => {
      const request = JSON.parse(bytes);
      requests.push(request);
      const result =
        request.op === "compose.project"
          ? { project: "owned" }
          : { project: "owned", runtime: "runsc", services: [] };
      stream.end(JSON.stringify({ result }) + "\n");
    });
  });
  t.after(() => listener.close());
  listener.listen(path);
  await once(listener, "listening");
  for (const option of [
    ["-f", "compose.yml"],
    ["-fcompose.yml"],
    ["-f=compose.yml"],
    ["--file=compose.yml"],
  ]) {
    const output = await launch([
        "compose",
        ...option,
        "--file",
        "extra file.yml",
        "--profile",
        "default",
        "--profile=debug",
        "--env-file",
        ".env",
        "--env-file=local.env",
        "--project-directory",
        root,
        "--name",
        "fixture",
        "up",
        "--wait",
        "--build",
        "web",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: bin + ":" + process.env.PATH,
          FIXTURE_ROOT: root,
          AGENT_SANDBOX_RUNNER_SOCKET: path,
          FIXTURE_ARGV: argv,
        },
      },
    );
    assert.equal(output.code, 0, output.stderr);
    assert.deepEqual((await readFile(argv, "utf8")).trimEnd().split("\n"), [
      "--project-name",
      "owned",
      "--file",
      "compose.yml",
      "--file",
      "extra file.yml",
      "--project-directory",
      root,
      "--profile",
      "default",
      "--profile",
      "debug",
      "--env-file",
      ".env",
      "--env-file",
      "local.env",
      "config",
      "--format",
      "json",
    ]);
    assert.deepEqual(requests.at(-1), {
      op: "compose.up",
      name: "fixture",
      model: { services: {} },
      worktree: root,
      services: ["web"],
      timeout: null,
      runtime: null,
      build: true,
      wait: true,
    });
  }
});
