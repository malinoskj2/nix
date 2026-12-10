import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { pack } from "tar-stream";
import { fixtureTree, launch, nodeProgram, readAll, shell, socket, temporary } from "./fixtures.mjs";

const owner = "agent-sandbox-fixture";
const ownerLabel = "agent-sandbox.runner.owner";
const projectLabel = "agent-sandbox.runner.project";
const project = "asr-" + createHash("sha256").update(owner).digest("hex").slice(0, 10) + "-stack";
const image = "agent-sandbox:" + "0".repeat(32);
const implementation = nodeProgram("runner");

function fixtureDocker() {
  const args = process.argv.slice(2);
  const [command, action] = args;
  const path = process.env.FIXTURE_DOCKER;
  appendFileSync(path + "/events", JSON.stringify({ docker: args }) + "\n");
  const behavior = JSON.parse(readFileSync(path + "/behavior"));
  const statusPath = path + "/state";
  const state = JSON.parse(readFileSync(statusPath));
  const save = () => writeFileSync(statusPath, JSON.stringify(state));
  const out = (value = "") => process.stdout.write(value + "\n");
  const denied = (value = "") => {
    process.exitCode = 1;
    process.stderr.write(value + "\n");
  };
  const after = (key) => args[args.indexOf(key) + 1];
  const scope = args.filter((arg) => arg.startsWith("label=agent-sandbox.runner.project=")).at(-1);
  const sandboxNames = args.filter((arg) => arg.startsWith("agent-sandbox-run-"));
  state.created ??= [];
  state.removed ??= [];
  const present = (name) =>
    (behavior.liveContainers ?? []).includes(name) ||
    (state.created.includes(name) && !state.removed.includes(name));

  if (command === "run" && args.includes("agent-sandbox.runner.kind=reclaim")) {
    const source = /src=([^,]+)/.exec(after("--mount"))[1];
    const reclaim = (entry) => {
      const info = lstatSync(entry);
      if (info.isSymbolicLink()) return;
      if (info.isDirectory()) {
        chmodSync(entry, 0o755);
        for (const child of readdirSync(entry)) reclaim(entry + "/" + child);
      }
    };
    reclaim(source);
  } else if (command === "create") {
    state.created.push(after("--name"));
    save();
  } else if (command === "rm" && sandboxNames.length > 0) {
    if (behavior.rmLeavesSandbox) return;
    const missing = sandboxNames.filter((name) => !present(name));
    state.removed.push(...sandboxNames);
    save();
    if (missing.length > 0) denied("Error response from daemon: No such container: " + missing[0]);
  } else if (command === "container" && action === "inspect" && after("--format") === "{{.Id}}") {
    if (present(args.at(-1))) out("fixture-id");
    else denied("Error response from daemon: No such container: " + args.at(-1));
  } else if (
    command === "ps" &&
    action === "-a" &&
    args.includes("-q") &&
    args.some((arg) => arg.startsWith("label=agent-sandbox.runner.owner=")) &&
    !scope
  ) {
    for (const name of state.created) if (present(name)) out(name);
  } else if (command === "info") {
    out(JSON.stringify(behavior.runsc === false ? {} : { runsc: {} }));
  } else if (
    command === "ps" &&
    args.includes("--format") &&
    args.includes("label=agent-sandbox.runner.owner")
  ) {
    if (behavior.staleOwner) out("orphan-fixture");
    if (state.created.some(present)) out("agent-sandbox-fixture");
  } else if (command === "ps" && action === "-aq") {
    if (behavior.occupied) out("created-fixture");
  } else if (command === "ps" && scope) {
    if (state.stack || behavior.alreadyRunning || state.failed) out("service-fixture");
  } else if (command === "container" && action === "inspect") {
    if (args[2] === "orphan-fixture") {
      denied("not running");
      return;
    }
    const format = args.includes("--format") ? after("--format") : "";
    if (format.includes("PortBindings"))
      out('{"5900/tcp":[{"HostPort":"5900"}],"8080/tcp":[{"HostPort":"18080"}]}');
    else if (format.includes("NetworkSettings")) out("172.20.0.3");
    else if (format.includes("State.Running")) out("true");
    else
      out(
        JSON.stringify([
          {
            Name: "/fixture-web-1",
            Config: { Labels: { "com.docker.compose.service": "web" } },
            State: {
              Status: state.failed ? (behavior.failedState ?? "exited") : "running",
              ExitCode: state.failed ? 13 : 0,
              Error: state.failed ? (behavior.serviceError ?? "") : "",
            },
            NetworkSettings: {
              Networks: { fixture: { IPAddress: "172.18.0.4" } },
              Ports: { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "49153" }] },
            },
          },
          ...(behavior.mixedServices
            ? [
                {
                  Name: "/fixture-healthy-1",
                  Config: { Labels: { "com.docker.compose.service": "healthy" } },
                  State: { Status: "running", ExitCode: 0, Error: "", Health: { Status: "healthy" } },
                  NetworkSettings: { Networks: {} },
                },
              ]
            : []),
        ]),
      );
  } else if (command === "start") {
    state.starts++;
    save();
    if (behavior.holdStart) setTimeout(() => undefined, 4500);
    if (state.starts <= (behavior.failStarts ?? 0)) denied("port is already allocated");
  } else if (command === "exec" && action === "--user") {
    out("fixture exec out");
    process.stderr.write("fixture exec err\n");
    process.exitCode = 17;
  } else if (command === "logs") {
    out(behavior.serviceLogs ?? "fixture logs");
  } else if (command === "network" && action === "ls" && scope && behavior.egress) {
    out("stack-one");
  } else if (
    command === "network" &&
    action === "ls" &&
    args.includes("label=agent-sandbox.runner.owner=orphan-fixture")
  ) {
    out("orphan-network");
  } else if (
    command === "network" &&
    action === "ls" &&
    args.includes("label=agent-sandbox.runner.project") &&
    behavior.egress
  ) {
    out("stack-one\nstack-two");
  } else if (command === "network" && action === "inspect" && behavior.egress) {
    for (const net of args.slice(2, args.indexOf("--format"))) {
      out(
        JSON.stringify([
          {
            Subnet: {
              "stack-one": "172.19.0.0/16",
              "stack-two": "172.20.0.0/16",
              "internal-fixture": "172.21.0.0/16",
            }[net],
          },
        ]),
      );
    }
  } else if (command === "volume" && action === "inspect") {
    if (behavior.createRoot) denied("volume missing");
  } else if (command === "image" && action === "inspect" && behavior.missingImage) {
    denied("image missing");
  } else if (command === "run" && !args.includes("--file") && behavior.imageFixture) {
    process.stdout.write(readFileSync(behavior.imageFixture));
  } else if (command === "load" && behavior.imageFixture) {
    const rewritten = readFileSync(after("--input"));
    appendFileSync(
      path + "/events",
      JSON.stringify({
        loaded: /agent-sandbox-candidate:[a-f0-9-]+/.exec(rewritten.toString())?.[0],
        originalTag: rewritten.includes("original-fixture-tag"),
      }) + "\n",
    );
  } else if (command === "run" && args.includes("--file")) {
    const file = after("--file");
    const operation = args[args.indexOf("--project-directory") + 2];
    const rendered = JSON.parse(readFileSync(file));
    const runtime = rendered.services.web.runtime;
    appendFileSync(path + "/events", JSON.stringify({ compose: operation, runtime, model: rendered }) + "\n");
    if (operation === "up") {
      state.failed = behavior.failUp === "all" || (runtime === "runsc" && behavior.failUp === "runsc");
      state.stack = !state.failed;
      save();
      if (state.failed) denied("fixture up failed");
    } else if (operation === "down") {
      state.stack = false;
      state.failed = false;
      save();
      if (behavior.failDown && args.includes("--volumes")) denied("fixture compose down failed");
    } else if (operation === "exec") {
      out("fixture compose exec");
      process.exitCode = 19;
    } else if (operation === "build") {
      out("fixture compose build");
    }
  } else if (command === "rm" && behavior.failEngineCleanup && args.includes("service-fixture")) {
    unlinkSync(process.argv[1]);
  } else if (command === "rm" && behavior.busyRemoval && args.includes("service-fixture")) {
    denied("fixture container is busy");
  }
}

async function config(t, behavior = {}, { preload = false } = {}) {
  const tree = await fixtureTree(t);
  const { directory, root } = tree;
  const state = join(directory, "runner-state", "fixture");
  const path = join(directory, "r.sock");
  const docker = join(directory, "docker");
  const dockerSocket = join(directory, "docker.sock");
  const home = join(directory, "home");
  const dockerState = join(directory, "docker-state");
  const mocks = join(directory, "bin");
  await mkdir(home);
  await mkdir(dockerState);
  await mkdir(mocks);
  await writeFile(join(mocks, "getent"), shell + 'printf "%s\\n" "fixture:x:1234:"\n', { mode: 0o755 });
  const dockerSource = `#!${process.execPath} --\nimport { appendFileSync, chmodSync, lstatSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";\n(${fixtureDocker})();\n`;
  await writeFile(docker, dockerSource, { mode: 0o755 });
  const behaviorPath = join(dockerState, "behavior");
  const eventsPath = join(dockerState, "events");
  await writeFile(behaviorPath, JSON.stringify(behavior));
  await writeFile(eventsPath, "");
  await writeFile(join(dockerState, "state"), JSON.stringify({ starts: 0, stack: false }));
  await writeFile(dockerSocket, "fixture group only");
  const args = [
    "--owner",
    owner,
    "--socket",
    path,
    "--state-dir",
    state,
    "--image",
    image,
    "--root",
    root,
    "--passwd",
    join(directory, "passwd"),
    "--group",
    join(directory, "group"),
    "--ports-lock",
    join(directory, "ports.lock"),
    "--docker",
    docker,
    "--compose",
    docker,
    "--buildx",
    docker,
    "--docker-socket",
    dockerSocket,
    ...(behavior.fixtureGpu ? ["--gpu-lease-dir", mocks] : ["--no-gpu"]),
    "--seccomp-profile",
    join(directory, "fixture-seccomp.json"),
  ];
  const env = {
    ...process.env,
    FIXTURE_DOCKER: dockerState,
    HOME: behavior.homeHoldsWorktree ? directory : home,
    USER: "fixture",
    PATH: mocks + ":" + process.env.PATH,
  };
  if (preload) {
    const rootGuard = join(directory, "uid.mjs");
    await writeFile(rootGuard, "process.getuid = () => 0;\n");
    env.NODE_OPTIONS = "--import=" + rootGuard;
  }
  const events = async () =>
    (await readFile(eventsPath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const launchRunner = (extra = []) => launch(implementation, [...args, ...extra], { env, timeout: 25000 });
  const repairDocker = async () => writeFile(docker, dockerSource, { mode: 0o755 });
  return { ...tree, state, path, env, launchRunner, behaviorPath, eventsPath, events, repairDocker };
}

async function start(t, behavior, extra = []) {
  const fixture = await config(t, behavior);
  const running = fixture.launchRunner(extra);
  t.after(async () => {
    running.child.kill();
    await running.done;
  });
  const ready = await socket(fixture.path);
  ready.destroy();
  return { ...fixture, running };
}

async function request(path, value) {
  const connection = await socket(path);
  try {
    connection.write(JSON.stringify(value) + "\n");
    return String(await readAll(connection))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
  } finally {
    connection.destroy();
  }
}

async function result(path, value) {
  const replies = await request(path, value);
  const final = replies.at(-1);
  assert.ok(final?.result, JSON.stringify(replies));
  return final.result;
}

function model(worktree) {
  return {
    name: project,
    services: {
      web: {
        image: "fixture-web",
        build: { context: worktree },
        volumes: [{ type: "bind", source: join(worktree, "data"), target: "/source" }],
        ports: [{ target: 3000, published: "3000" }],
      },
    },
  };
}

test("runner root guard performs no filesystem setup or Docker commands", async (t) => {
  const fixture = await config(t, {}, { preload: true });
  const output = await fixture.launchRunner().done;
  assert.equal(output.code, 1);
  assert.match(output.stderr, /refusing to run as root/);
  assert.deepEqual(await fixture.events(), []);
  await assert.rejects(stat(fixture.state), { code: "ENOENT" });
});

test("runner validates operations and owns its 0600 socket and scoped stop", async (t) => {
  const fixture = await start(t, {});
  const { path, state, worktree, running } = fixture;
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await readFile(join(state, "owner"), "utf8"), owner + "\n");
  assert.equal(Number(await readFile(join(state, "pid"), "utf8")), running.child.pid);
  assert.deepEqual(await result(path, { op: "ls" }), { owner, sandboxes: [], projects: [], images: [] });
  assert.deepEqual(await result(path, { op: "compose.project", name: "stack" }), { project });
  const rejected = [
    [{ op: "docker.run", args: ["--privileged"] }, /unknown operation/],
    [{ op: "__proto__" }, /unknown operation/],
    [{ op: "sandbox.exec", id: "another", argv: ["id"] }, /no disposable sandbox/],
    [{ op: "sandbox.rm", id: "another" }, /no disposable sandbox/],
    [{ op: "compose.down", name: "stack" }, /not up in this sandbox/],
    [{ op: "compose.up", name: "../unsafe", model: {} }, /compose name/],
    [{ op: "sandbox.launch", image: "unknown", worktree }, /must be an agent-sandbox/],
    [{ op: "image.load", path: join(worktree, "token") }, /not a Nix store path/],
  ];
  for (const [input, diagnostic] of rejected) {
    const reply = await request(path, input);
    assert.match(reply.at(-1).error, diagnostic);
  }
  assert.ok(!(await fixture.events()).some(({ docker }) => docker?.[0] === "rm"));
  running.child.kill("SIGTERM");
  assert.equal((await running.done).code, 0);
  await assert.rejects(stat(path), { code: "ENOENT" });
  await assert.rejects(stat(state), { code: "ENOENT" });
});

test("runner sandbox launch retries port collisions, passes bounded mounts and uses a non-root UID", async (t) => {
  const fixture = await start(t, { failStarts: 1, occupied: true, createRoot: true });
  const { path, worktree } = fixture;
  const launched = await result(path, { op: "sandbox.launch", worktree, gpu: false });
  assert.equal(launched.worktree, worktree);
  assert.equal(launched.address, "172.20.0.3");
  assert.equal(Object.keys(launched.preview_urls).length, 5);
  const events = await fixture.events();
  const created = events.filter(({ docker }) => docker?.[0] === "create").map(({ docker }) => docker);
  assert.equal(created.length, 2);
  const pubs = (args) => args.flatMap((arg, index) => (arg === "--publish" ? [args[index + 1]] : []));
  assert.ok(pubs(created[0]).every((mapping) => !pubs(created[1]).includes(mapping)));
  assert.ok(pubs(created[0]).every((mapping) => !["127.0.0.1:5900:5900", "18080:8080"].includes(mapping)));
  for (const args of created) {
    assert.equal(args[args.indexOf("--user") + 1], `${process.getuid()}:${process.getgid()}`);
    assert.ok(process.getuid() > 0);
    assert.ok(args.includes("/nix/var/nix/daemon-socket:/nix/var/nix/daemon-socket"));
    assert.ok(args.some((arg) => arg.includes("volume-subpath=app")));
    assert.ok(args.includes("no-new-privileges"));
    assert.ok(args.includes("seccomp=" + join(fixture.directory, "fixture-seccomp.json")));
    assert.ok(!args.includes("nvidia.com/gpu=all"));
  }
  const command = await request(path, {
    op: "sandbox.exec",
    id: launched.id,
    argv: ["hello", "with spaces"],
    env: ["A=B"],
    cwd: "/fixture/cwd",
    timeout: 0,
  });
  assert.equal(command.at(-1).result.exit, 17);
  assert.ok(command.some(({ out }) => out?.includes("fixture exec out")));
  assert.ok(command.some(({ err }) => err?.includes("fixture exec err")));
  const sandboxExec = (await fixture.events()).find(({ docker }) => docker?.includes("with spaces")).docker;
  assert.deepEqual(sandboxExec, [
    "exec",
    "--user",
    `${process.getuid()}:${process.getgid()}`,
    "--workdir",
    "/fixture/cwd",
    "--env",
    "A=B",
    launched.id,
    "timeout",
    "--kill-after=10",
    "1800",
    "hello",
    "with spaces",
  ]);
  const logs = await request(path, { op: "sandbox.logs", id: launched.id, tail: 20_000 });
  assert.ok(logs.some(({ out }) => out?.includes("fixture logs")));
  assert.ok(
    (await fixture.events()).some(({ docker }) => docker?.includes("--tail") && docker.includes("10000")),
  );
  await request(path, { op: "sandbox.logs", id: launched.id, tail: 0 });
  assert.ok(
    (await fixture.events()).some(({ docker }) => docker?.includes("--tail") && docker.includes("200")),
  );
  assert.deepEqual(await result(path, { op: "sandbox.rm", id: launched.id }), { removed: launched.id });
  const steam = await result(path, { op: "sandbox.launch", worktree, steam: true });
  assert.ok(steam.id.startsWith("agent-sandbox-run-"));
  const args = (await fixture.events()).filter(({ docker }) => docker?.[0] === "create").at(-1).docker;
  assert.ok(args.includes("seccomp=unconfined") && args.includes("systempaths=unconfined"));
  assert.ok(args.includes("AGENT_SANDBOX_STEAM=1"));
});

test("sandbox launch stops after three port failures", async (t) => {
  const { path, worktree, events } = await start(t, { failStarts: 4 });
  const output = await request(path, { op: "sandbox.launch", worktree, gpu: false });
  assert.match(output.at(-1).error, /port is already allocated/);
  assert.equal((await events()).filter(({ docker }) => docker?.[0] === "start").length, 3);
  assert.deepEqual((await result(path, { op: "ls" })).sandboxes, []);
});

test("Compose starts fresh stacks with gVisor, retries runc, and cleans up after Compose failure", async (t) => {
  const { path, worktree, events } = await start(t, {
    failUp: "runsc",
    failDown: true,
    serviceError: "fixture startup error",
  });
  const args = { name: "stack", worktree, model: model(worktree), build: true, wait: true };
  const up = await request(path, { op: "compose.up", ...args });
  assert.equal(up.at(-1).result.exit, 0);
  assert.equal(up.at(-1).result.runtime, "runc");
  assert.match(up.map(({ err }) => err ?? "").join(""), /retrying on runc/);
  assert.match(up.map(({ err }) => err ?? "").join(""), /fixture startup error/);
  const commands = (await events()).filter(({ compose }) => compose);
  assert.deepEqual(
    commands.map(({ compose, runtime }) => [compose, runtime]),
    [
      ["up", "runsc"],
      ["down", "runsc"],
      ["up", "runc"],
    ],
  );
  assert.equal(commands[0].model.services.web.volumes[0].volume.subpath, "app/data");
  assert.deepEqual(commands[0].model.services.web.ports, [{ target: 3000, host_ip: "127.0.0.1" }]);
  const composeUpArgv = (await events()).find(({ docker }) => docker?.includes("--wait")).docker;
  assert.deepEqual(composeUpArgv.slice(composeUpArgv.indexOf("up")), [
    "up",
    "--detach",
    "--remove-orphans",
    "--build",
    "--wait",
    "--wait-timeout",
    "1800",
  ]);
  const ps = await result(path, { op: "compose.ps", name: "stack" });
  assert.deepEqual(ps.services[0].addresses, { fixture: "172.18.0.4" });
  assert.deepEqual(ps.services[0].ports, { "3000/tcp": ["127.0.0.1:49153"] });
  assert.equal(
    (
      await result(path, {
        op: "compose.exec",
        name: "stack",
        service: "web",
        user: "1000",
        cwd: "/fixture/cwd",
        env: ["A=B"],
        timeout: 4,
        argv: ["inspect", "--literal"],
      })
    ).exit,
    19,
  );
  const composeExecArgv = (await events()).find(({ docker }) => docker?.includes("--literal")).docker;
  assert.deepEqual(
    composeExecArgv.slice(composeExecArgv.indexOf("exec")).filter((arg) => arg !== "--"),
    [
      "exec",
      "--no-tty",
      "--user",
      "1000",
      "--workdir",
      "/fixture/cwd",
      "--env",
      "A=B",
      "web",
      "inspect",
      "--literal",
    ],
  );
  assert.equal((await result(path, { op: "compose.build", ...args })).exit, 0);
  assert.equal((await events()).filter(({ compose }) => compose === "build").at(-1).runtime, "runc");
  const down = await result(path, { op: "compose.down", name: "stack" });
  assert.deepEqual(down, { exit: 1, project, removed: true });
  assert.ok(
    (await events()).some(
      ({ docker }) => docker?.includes(`label=${projectLabel}=${project}`) && docker.includes("-q"),
    ),
  );
  assert.deepEqual((await result(path, { op: "ls" })).projects, []);
});

test("Compose preserves explicit gVisor or an existing stack on failed update and bounds diagnostics", async (t) => {
  const fixture = await start(t, {
    failUp: "all",
    alreadyRunning: true,
    mixedServices: true,
    failedState: "created",
    serviceError: "fixture Docker error",
    serviceLogs: "A".repeat(9000),
  });
  const data = { name: "stack", worktree: fixture.worktree, model: model(fixture.worktree) };
  for (const runtime of [null, "runsc"]) {
    const reply = await request(fixture.path, { op: "compose.up", ...data, runtime });
    assert.equal(reply.at(-1).result.runtime, "runsc");
    assert.equal(reply.at(-1).result.exit, 1);
    const stderr = reply.map(({ err }) => err ?? "").join("");
    assert.match(stderr, /fixture Docker error/);
    assert.match(stderr, /with --runtime runc/);
    assert.equal(stderr.match(/A+/g).at(-1).length, 3999);
  }
  const commands = (await fixture.events()).filter(({ compose }) => compose);
  assert.deepEqual(
    commands.map(({ compose, runtime }) => [compose, runtime]),
    [
      ["up", "runsc"],
      ["up", "runsc"],
    ],
  );
  await writeFile(fixture.behaviorPath, JSON.stringify({ failUp: "all", failedState: "running" }));
  assert.deepEqual(
    (await fixture.events())
      .filter(({ docker }) => docker?.[0] === "logs" && docker.includes("40"))
      .map(({ docker }) => docker.at(-1)),
    ["fixture-web-1", "fixture-web-1"],
  );
  const healthy = await request(fixture.path, { op: "compose.up", ...data, runtime: "runsc" });
  assert.doesNotMatch(healthy.map(({ err }) => err ?? "").join(""), /--runtime runc/);
});

test("Compose keeps its record when engine cleanup fails, and retries removal", async (t) => {
  const fixture = await start(t, { alreadyRunning: true, failEngineCleanup: true });
  const { path, worktree } = fixture;
  assert.equal(
    (await result(path, { op: "compose.up", name: "stack", worktree, model: model(worktree) })).exit,
    0,
  );
  const output = await request(path, { op: "compose.down", name: "stack" });
  await fixture.repairDocker();
  assert.ok(output.at(-1).error);
  assert.equal((await result(path, { op: "ls" })).projects.length, 1);
  await writeFile(fixture.behaviorPath, "{}");
  assert.equal((await result(path, { op: "compose.down", name: "stack" })).removed, true);
});

for (const shutdown of ["accepted", "refused"]) {
  test(`runner egress verifies forwarded arguments and ${shutdown} shutdown`, async (t) => {
    const fixture = await config(t, { egress: true });
    const retry = shutdown === "accepted";
    const gatePath = join(fixture.directory, "gate.sock");
    const egressConfig = join(fixture.directory, "egress.json");
    const egressEnv = join(fixture.directory, "egress.env");
    const forwarder = join(fixture.directory, "socat");
    const push = join(fixture.directory, "push");
    await mkdir(push);
    await writeFile(egressEnv, "FIXTURE_EGRESS=1\n");
    await writeFile(
      egressConfig,
      JSON.stringify({
        sandbox: {
          gate: gatePath,
          network: "internal-fixture",
          group: "fixture",
          buildNetwork: "none",
          push,
        },
      }),
    );
    const collision = retry
      ? 'if [[ "$*" == *"UNIX-CONNECT:5900.sock" ]] && mkdir "$FIXTURE_DOCKER/retry" 2>/dev/null; then exit 1; fi\n'
      : "";
    await writeFile(
      forwarder,
      shell + 'printf "%s\\n" "$*" >>"$FIXTURE_DOCKER/forwards"\n' + collision + "exec sleep 10000\n",
      {
        mode: 0o755,
      },
    );
    const socketDirectory = join(fixture.directory, "egress");
    await mkdir(socketDirectory);
    let refuseRevocation = false;
    let refusePublication = false;
    const listener = createServer((stream) => {
      let pending = "";
      stream.setEncoding("utf8");
      stream.on("data", (text) => {
        pending += text;
        if (!pending.endsWith("\n")) return;
        const body = JSON.parse(pending);
        void appendFile(fixture.eventsPath, JSON.stringify({ gate: body }) + "\n").then(
          () => {
            const refused =
              body.op === "networks" &&
              (body.networks.includes("172.19.0.0/16") ? refusePublication : refuseRevocation);
            stream.end(
              JSON.stringify(
                refused ? { ok: false, error: "test deny" } : { ok: true, dir: socketDirectory },
              ) + "\n",
            );
          },
          () => stream.destroy(),
        );
      });
    });
    t.after(() => listener.close());
    listener.listen(gatePath);
    await once(listener, "listening");
    const running = fixture.launchRunner([
      "--egress-config",
      egressConfig,
      "--egress-env",
      egressEnv,
      "--socat",
      forwarder,
      "--preview-address",
      "192.0.2.1",
    ]);
    t.after(async () => {
      running.child.kill();
      await running.done;
    });
    const { path, worktree } = fixture;
    const rejected = await request(path, { op: "sandbox.launch", worktree, steam: true });
    assert.match(rejected.at(-1).error, /can't start a Steam sandbox/);
    const sandbox = await result(path, { op: "sandbox.launch", worktree, gpu: false });
    assert.equal((await stat(join(fixture.state, sandbox.id, "ingress"))).mode & 0o777, 0o700);
    const events = await fixture.events();
    assert.equal(events.filter(({ gate }) => gate?.op === "register").length, 1);
    assert.equal(events.filter(({ docker }) => docker?.[0] === "create").length, 1);
    const registration = events.find(({ gate }) => gate?.op === "register").gate;
    assert.equal(registration.owner, owner);
    assert.equal(registration.name, sandbox.id);
    assert.equal(registration.pid, running.child.pid);
    assert.deepEqual(registration.networks, ["172.21.0.0/16"]);
    assert.equal(registration.preview.ports.length, 5);
    assert.equal(registration.preview.address, "192.0.2.1");
    const created = events.find(({ docker }) => docker?.[0] === "create").docker;
    assert.ok(!created.includes("--publish"));
    assert.equal(created[created.indexOf("--group-add") + 1], "1234");
    assert.equal(created[created.indexOf("--env-file") + 1], egressEnv);
    assert.ok(created.includes(`${join(fixture.state, sandbox.id, "ingress")}:/run/agent-ingress`));
    assert.ok(created.includes(socketDirectory + ":/run/agent-egress:ro"));
    assert.ok(created.includes(push + ":/run/agent-push:ro"));
    const forwards = (await readFile(join(fixture.directory, "docker-state/forwards"), "utf8"))
      .trim()
      .split("\n");
    assert.equal(forwards.length, retry ? 14 : 7);
    if (retry) {
      const rejectedPorts = new Set(forwards.slice(0, 7).map((line) => /TCP-LISTEN:(\d+)/.exec(line)?.[1]));
      const acceptedPorts = new Set(forwards.slice(7).map((line) => /TCP-LISTEN:(\d+)/.exec(line)?.[1]));
      assert.equal(rejectedPorts.size, 7);
      assert.equal(acceptedPorts.size, 7);
      assert.ok([...acceptedPorts].every((port) => !rejectedPorts.has(port)));
      assert.ok(registration.preview.ports.every((port) => acceptedPorts.has(String(port))));
    }
    assert.ok(
      forwards.some((line) => line.includes("bind=127.0.0.1") && line.endsWith("UNIX-CONNECT:5900.sock")),
    );
    assert.ok(
      forwards.some((line) => line.includes("bind=0.0.0.0") && line.endsWith("UNIX-CONNECT:8080.sock")),
    );
    assert.ok(!forwards.some((line) => line.endsWith("UNIX-CONNECT:6080.sock")));
    await result(path, { op: "sandbox.rm", id: sandbox.id });
    assert.ok(
      (await fixture.events()).some(({ gate }) => gate?.op === "unregister" && gate.name === sandbox.id),
    );

    const up = { op: "compose.up", name: "stack", worktree, model: model(worktree) };
    assert.equal((await result(path, up)).exit, 0);
    let allEvents = await fixture.events();
    const compose = allEvents.find(({ compose: op }) => op === "up").model;
    assert.equal(compose.networks.default.internal, true);
    assert.equal(compose.services.web.build.network, "none");
    assert.ok(allEvents.some(({ gate }) => gate?.op === "networks" && gate.networks.length === 2));
    refuseRevocation = true;
    const refused = await request(path, { op: "compose.down", name: "stack" });
    assert.match(refused.at(-1).error, /gate refused/);
    assert.ok(
      !(await fixture.events()).some(({ docker }) => docker?.[0] === "network" && docker[1] === "rm"),
    );
    assert.equal((await result(path, { op: "ls" })).projects.length, 1);
    refuseRevocation = false;
    assert.equal((await result(path, { op: "compose.down", name: "stack" })).removed, true);
    allEvents = await fixture.events();
    const revocation = allEvents.findLastIndex(
      ({ gate }) => gate?.op === "networks" && gate.networks.length === 1,
    );
    const removal = allEvents.findIndex(({ docker }) => docker?.[0] === "network" && docker[1] === "rm");
    assert.ok(revocation >= 0 && removal > revocation);

    refusePublication = shutdown === "refused";
    const warned = await request(path, up);
    assert.equal(warned.at(-1).result.exit, 0);
    if (refusePublication)
      assert.match(warned.map(({ err }) => err ?? "").join(""), /proxy won't reach this stack's services/);
    refuseRevocation = shutdown === "refused";
    const beforeStop = (await fixture.events()).length;
    running.child.kill("SIGTERM");
    assert.equal((await running.done).code, 0);
    const afterStop = (await fixture.events()).slice(beforeStop);
    assert.ok(afterStop.some(({ gate }) => gate?.op === "networks" && gate.networks.length === 0));
    const removed = afterStop.findIndex(({ docker }) => docker?.[0] === "network" && docker[1] === "rm");
    if (refuseRevocation) {
      assert.equal(removed, -1);
      assert.ok(!afterStop.some(({ docker }) => docker?.[0] === "network" && docker[1] === "disconnect"));
    } else {
      const revoke = afterStop.findIndex(({ gate }) => gate?.op === "networks" && gate.networks.length === 1);
      assert.ok(revoke >= 0 && removed > revoke);
    }
  });
}
test("unavailable gVisor falls back implicitly and rejects explicit or invalid runtime", async (t) => {
  const { path, worktree, events } = await start(t, { runsc: false });
  const data = { op: "compose.up", name: "stack", worktree, model: model(worktree) };
  const rejected = await request(path, { ...data, runtime: "runsc" });
  assert.match(rejected.at(-1).error, /no gVisor runtime/);
  const invalid = await request(path, { ...data, runtime: "invalid" });
  assert.match(invalid.at(-1).error, /runtime must be one of/);
  const response = await request(path, data);
  assert.equal(response.at(-1).result.runtime, "runc");
  assert.match(response.map(({ err }) => err ?? "").join(""), /no gVisor runtime/);
  const trace = await events();
  assert.deepEqual(
    trace.filter(({ compose }) => compose).map(({ runtime }) => runtime),
    ["runc"],
  );
  assert.ok(!trace.some(({ gate }) => gate));
});

test("a fresh stack explicitly requesting gVisor stays on gVisor if it fails", async (t) => {
  const { path, worktree, events } = await start(t, { failUp: "runsc" });
  const data = { op: "compose.up", name: "stack", worktree, model: model(worktree), runtime: "runsc" };
  const response = await request(path, data);
  assert.equal(response.at(-1).result.runtime, "runsc");
  assert.equal(response.at(-1).result.exit, 1);
  assert.deepEqual(
    (await events()).filter(({ compose }) => compose).map(({ runtime }) => runtime),
    ["runsc"],
  );
});
test("image load streams only through the confined Docker argv and retags the fixture archive", async (t) => {
  if (!process.execPath.startsWith("/nix/store/")) {
    t.skip("the real runner requires a Nix store executable");
    return;
  }
  const fixture = await start(t, {});
  const imageFixture = join(fixture.directory, "candidate.tar");
  const archive = pack();
  const serialized = pipeline(archive, createWriteStream(imageFixture));
  archive.entry(
    { name: "manifest.json" },
    JSON.stringify([{ RepoTags: ["original-fixture-tag"], Config: "config.json", Layers: [] }]),
  );
  archive.entry({ name: "config.json" }, "{}");
  archive.finalize();
  await serialized;
  await writeFile(fixture.behaviorPath, JSON.stringify({ imageFixture }));
  const reply = await result(fixture.path, { op: "image.load", path: process.execPath });
  const trace = await fixture.events();
  const command = trace.find(({ docker }) => docker?.[0] === "run" && docker.includes("--entrypoint")).docker;
  const pairs = [
    ["--entrypoint", process.execPath],
    ["--network", "none"],
    ["--cap-drop", "ALL"],
    ["--security-opt", "no-new-privileges"],
    ["--pids-limit", "256"],
    ["--memory", "4g"],
    ["--user", `${process.getuid()}:${process.getgid()}`],
    ["--volume", "/nix/store:/nix/store:ro"],
  ];
  for (const [key, value] of pairs) assert.equal(command[command.indexOf(key) + 1], value);
  assert.ok(command.includes("--read-only"));
  assert.ok(command.includes(image));
  assert.deepEqual(
    trace.find(({ loaded }) => loaded),
    { loaded: reply.image, originalTag: false },
  );
  assert.deepEqual((await result(fixture.path, { op: "ls" })).images, [reply.image]);
});
test("runner startup sweep preserves possible grants with an unreadable registry", async (t) => {
  for (const [registry, revoke] of [
    [null, true],
    ["bad JSON", true],
    ['{"another":{}}', false],
  ]) {
    await t.test(registry ?? "registry missing", async (subtest) => {
      const fixture = await config(subtest, { staleOwner: true });
      const gate = join(fixture.directory, "gate.sock");
      if (registry !== null) await writeFile(join(fixture.directory, "peers.json"), registry);
      const configPath = join(fixture.directory, "egress.json");
      await writeFile(configPath, JSON.stringify({ sandbox: { gate, network: "unused" } }));
      const requests = [];
      const listener = createServer((client) => {
        client.once("data", (bytes) => {
          requests.push(JSON.parse(bytes));
          client.end('{"ok":false,"error":"fixture refused revocation"}\n');
        });
      });
      subtest.after(() => listener.close());
      listener.listen(gate);
      await once(listener, "listening");
      const running = fixture.launchRunner(["--egress-config", configPath]);
      subtest.after(async () => {
        running.child.kill();
        await running.done;
      });
      assert.deepEqual((await result(fixture.path, { op: "ls" })).sandboxes, []);
      if (revoke) assert.deepEqual(requests, [{ op: "networks", name: "orphan-fixture", networks: [] }]);
      else assert.deepEqual(requests, []);
      const actions = (await fixture.events()).filter(
        ({ docker }) => docker?.[0] === "network" && docker.includes("orphan-network"),
      );
      assert.deepEqual(
        actions.map(({ docker }) => docker[1]),
        revoke ? [] : ["disconnect", "rm"],
      );
    });
  }
});
test("launcher flock and runner share the same lock through startup and runner shutdown", async (t) => {
  const fixture = await start(t, { holdStart: true });
  const { running, path, worktree, events } = fixture;
  const lock = join(fixture.directory, "ports.lock");
  const holder = spawn(process.env.UNREAL_BASH ?? "/bin/bash", [
    "-c",
    'exec 9>>"$1"; flock 9; printf "%s\\n" locked; read -r _',
    "launcher-fixture",
    lock,
  ]);
  const released = once(holder, "close");
  t.after(async () => {
    holder.stdin.end();
    await released;
  });
  assert.equal(String((await once(holder.stdout, "data"))[0]).trim(), "locked");
  const pending = request(path, { op: "sandbox.launch", worktree, gpu: false });
  void pending.catch(() => undefined);
  async function waitForDocker(operation) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await events()).some(({ docker }) => docker?.[0] === operation)) return;
      await setTimeout(20);
    }
    assert.fail(`Docker fixture did not reach ${operation}`);
  }
  await waitForDocker("volume");
  await setTimeout(100);
  assert.ok(!(await events()).some(({ docker }) => docker?.[0] === "create"));
  holder.stdin.end();
  await released;
  await waitForDocker("start");
  const probe = () => launch(["flock"], ["-n", lock, "true"]).done;
  assert.equal((await probe()).code, 1, "launcher cannot acquire the lock during runner startup");
  running.child.kill("SIGTERM");
  assert.equal((await running.done).code, 0);
  await pending;
  assert.equal((await probe()).code, 0, "launcher can acquire the lock after runner shutdown");
});

test("runner passes permitted GPU and lease mount arguments and refuses Steam when disabled", async (t) => {
  const fixture = await start(t, { fixtureGpu: true }, ["--no-steam"]);
  const { path, worktree, events, directory } = fixture;
  assert.match(
    (await request(path, { op: "sandbox.launch", worktree, steam: true })).at(-1).error,
    /no Steam support/,
  );
  assert.ok(!(await events()).some(({ docker }) => docker?.[0] === "create"));
  const lease = join(directory, "bin");
  const launchGpu = await result(path, { op: "sandbox.launch", worktree, gpu: true });
  let args = (await events()).find(({ docker }) => docker?.[0] === "create").docker;
  assert.equal(args[args.indexOf("--device") + 1], "nvidia.com/gpu=all");
  assert.ok(args.includes(`type=bind,src=${lease},dst=${lease}`));
  await result(path, { op: "sandbox.rm", id: launchGpu.id });
  await result(path, { op: "sandbox.launch", worktree, gpu: false });
  args = (await events()).filter(({ docker }) => docker?.[0] === "create").at(-1).docker;
  assert.ok(!args.includes("--device"));
  assert.ok(!args.includes(`type=bind,src=${lease},dst=${lease}`));
});

test("ordinary nonzero Docker removal keeps the inherited best-effort upshot", async (t) => {
  const { path, worktree, events } = await start(t, { alreadyRunning: true, busyRemoval: true });
  await result(path, { op: "compose.up", name: "stack", worktree, model: model(worktree) });
  assert.deepEqual(await result(path, { op: "compose.down", name: "stack" }), {
    exit: 0,
    project,
    removed: true,
  });
  const trace = await events();
  const failed = trace.findIndex(({ docker }) => docker?.[0] === "rm" && docker.includes("service-fixture"));
  const later = trace.findIndex(({ docker }, index) => index > failed && docker?.[0] === "volume");
  assert.ok(failed >= 0 && later > failed);
  assert.deepEqual((await result(path, { op: "ls" })).projects, []);
});

const deadSandbox = "agent-sandbox-run-0123456789-dead00";
const liveSandbox = "agent-sandbox-run-0123456789-11fe00";

async function rootOwnedTree(home, outside) {
  const deepest = join(home, "orca", "workspaces", "nix", "item");
  await mkdir(deepest, { recursive: true });
  await writeFile(join(home, "notes"), "sandbox file");
  await symlink(outside, join(home, "orca", "outside-link"));
  for (const path of [
    deepest,
    join(home, "orca", "workspaces", "nix"),
    join(home, "orca", "workspaces"),
    join(home, "orca"),
  ])
    await chmod(path, 0o555);
}

async function unrepairableChmod(fixture) {
  await writeFile(join(fixture.directory, "bin", "chmod"), shell + "exit 0\n", { mode: 0o755 });
}

async function removed(path) {
  await assert.rejects(lstat(path), { code: "ENOENT" });
}

test("mount targets beneath the writable binds are created as the runner's user without following symlinks", async (t) => {
  const { prepareMountTargets } = await import("../dist/runner-sandboxes.js");
  const directory = await temporary(t);
  const home = join(directory, "host-home");
  const tmp = join(directory, "host-tmp");
  const outside = join(directory, "outside");
  await mkdir(home);
  await mkdir(tmp);
  await mkdir(outside);
  const passwd = join(directory, "passwd");
  await writeFile(passwd, "fixture");
  const binds = [
    ["/home/fixture", home],
    ["/tmp", tmp],
  ];
  await prepareMountTargets(
    [
      "--volume",
      `${home}:/home/fixture`,
      "--mount",
      "type=volume,src=asr-root,dst=/home/fixture/orca/workspaces/nix/item,volume-subpath=item",
      "--volume",
      `${passwd}:/home/fixture/.config/passwd:ro`,
      "--mount",
      `type=bind,src=${outside},dst=/tmp/lease`,
      "--tmpfs",
      "/run/user/1000:mode=0700",
      "--volume",
      "/nix/store:/nix/store:ro",
      "--mount",
      "type=volume,src=asr-root,dst=/home/fixture/..work/item",
    ],
    binds,
  );
  for (const path of [
    "orca",
    "orca/workspaces",
    "orca/workspaces/nix",
    "orca/workspaces/nix/item",
    ".config",
    "..work",
    "..work/item",
  ]) {
    const info = await lstat(join(home, path));
    assert.ok(info.isDirectory(), path);
    assert.equal(info.uid, process.getuid());
  }
  assert.ok((await lstat(join(home, ".config", "passwd"))).isFile());
  assert.ok((await lstat(join(tmp, "lease"))).isDirectory());
  assert.deepEqual(await readdir(tmp), ["lease"]);
  await symlink(outside, join(home, "escape"));
  await assert.rejects(
    prepareMountTargets(["--volume", "/x:/home/fixture/escape/inner"], binds),
    /is not a directory the runner owns/,
  );
  assert.deepEqual(await readdir(outside), []);
});

test("sandbox launch pre-creates the worktree's mount target inside the sandbox home", async (t) => {
  const fixture = await start(t, { homeHoldsWorktree: true });
  const launched = await result(fixture.path, {
    op: "sandbox.launch",
    worktree: fixture.worktree,
    gpu: false,
  });
  const home = join(fixture.state, launched.id, "home");
  for (const path of ["projects", "projects/app"]) {
    const info = await lstat(join(home, path));
    assert.ok(info.isDirectory(), path);
    assert.equal(info.uid, process.getuid());
  }
  assert.deepEqual(await result(fixture.path, { op: "sandbox.rm", id: launched.id }), {
    removed: launched.id,
  });
  await removed(join(fixture.state, launched.id));
});

test("runner recovers crash-style root-owned leftovers across two consecutive starts", async (t) => {
  const fixture = await config(t, { liveContainers: [liveSandbox] });
  await unrepairableChmod(fixture);
  const dead = join(fixture.state, deadSandbox);
  const live = join(fixture.state, liveSandbox);
  await rootOwnedTree(join(dead, "home"), fixture.outside);
  await mkdir(join(live, "home"), { recursive: true });

  const first = fixture.launchRunner();
  t.after(async () => {
    first.child.kill();
    await first.done;
  });
  (await socket(fixture.path)).destroy();
  assert.deepEqual((await result(fixture.path, { op: "ls" })).sandboxes, []);
  await removed(dead);
  assert.ok(
    (await lstat(join(live, "home"))).isDirectory(),
    "a sandbox whose container still exists is kept",
  );
  assert.equal(await readFile(join(fixture.outside, "fixture.txt"), "utf8"), "outside");
  const reclaims = (await fixture.events()).filter(({ docker }) => docker?.[0] === "run");
  assert.equal(reclaims.length, 1);
  const args = reclaims[0].docker;
  for (const [flag, value] of [
    ["--user", "0:0"],
    ["--network", "none"],
    ["--cap-drop", "ALL"],
    ["--mount", `type=bind,src=${dead},dst=/reclaim`],
  ])
    assert.equal(args[args.indexOf(flag) + 1], value, flag);
  assert.deepEqual(
    args.flatMap((arg, index) => (arg === "--cap-add" ? [args[index + 1]] : [])),
    ["CHOWN", "DAC_OVERRIDE"],
  );
  assert.ok(args[args.indexOf("--entrypoint") + 1].startsWith("/nix/store/"));
  assert.deepEqual(args.slice(-5), ["-R", "-P", "-h", `${process.getuid()}:${process.getgid()}`, "/reclaim"]);

  const launched = await result(fixture.path, {
    op: "sandbox.launch",
    worktree: fixture.worktree,
    gpu: false,
  });
  await rootOwnedTree(join(fixture.state, launched.id, "home"), fixture.outside);
  first.child.kill("SIGKILL");
  await first.done;

  const second = fixture.launchRunner();
  t.after(async () => {
    second.child.kill();
    await second.done;
  });
  (await socket(fixture.path)).destroy();
  assert.deepEqual((await result(fixture.path, { op: "ls" })).sandboxes, []);
  await removed(join(fixture.state, launched.id));
  assert.ok((await lstat(join(live, "home"))).isDirectory());
  assert.equal(await readFile(join(fixture.outside, "fixture.txt"), "utf8"), "outside");
  const relaunched = await result(fixture.path, {
    op: "sandbox.launch",
    worktree: fixture.worktree,
    gpu: false,
  });
  assert.deepEqual(await result(fixture.path, { op: "sandbox.rm", id: relaunched.id }), {
    removed: relaunched.id,
  });
});

test("sandbox rm succeeds for an already-removed container and drops its root-owned directory", async (t) => {
  const fixture = await start(t, {});
  await unrepairableChmod(fixture);
  const launched = await result(fixture.path, {
    op: "sandbox.launch",
    worktree: fixture.worktree,
    gpu: false,
  });
  await rootOwnedTree(join(fixture.state, launched.id, "home"), fixture.outside);
  const statePath = join(fixture.directory, "docker-state", "state");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.removed.push(launched.id);
  await writeFile(statePath, JSON.stringify(state));
  assert.deepEqual(await result(fixture.path, { op: "sandbox.rm", id: launched.id }), {
    removed: launched.id,
  });
  assert.deepEqual((await result(fixture.path, { op: "ls" })).sandboxes, []);
  await removed(join(fixture.state, launched.id));
  assert.equal(await readFile(join(fixture.outside, "fixture.txt"), "utf8"), "outside");
});

test("sandbox rm keeps the record and directory of a container Docker could not remove", async (t) => {
  const fixture = await start(t, { rmLeavesSandbox: true });
  const launched = await result(fixture.path, {
    op: "sandbox.launch",
    worktree: fixture.worktree,
    gpu: false,
  });
  const replies = await request(fixture.path, { op: "sandbox.rm", id: launched.id });
  assert.match(replies.at(-1).error, /still exists/);
  assert.deepEqual((await result(fixture.path, { op: "ls" })).sandboxes, [
    { id: launched.id, worktree: fixture.worktree },
  ]);
  assert.ok((await lstat(join(fixture.state, launched.id, "home"))).isDirectory());
});
