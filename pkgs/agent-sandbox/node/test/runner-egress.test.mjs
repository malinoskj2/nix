import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Egress } from "../dist/runner-egress.js";
import { Engine } from "../dist/runner-host.js";
import { Projects } from "../dist/runner-projects.js";
import { fixtureTree, temporary } from "./fixtures.mjs";

test("peer registry distinguishes complete ownership data from missing or unreadable data", async (t) => {
  const root = await temporary(t);
  const egress = new Egress(new Engine({ owner: "fixture" }), { gate: join(root, "gate.sock") });
  assert.equal(await egress.gatePeers(), undefined);
  const registry = join(root, "peers.json");
  for (const malformed of ["bad JSON", '["fixture",42]', "null"]) {
    await writeFile(registry, malformed);
    assert.equal(await egress.gatePeers(), undefined);
  }
  for (const valid of ['{"owner":{}}', '["owner"]']) {
    await writeFile(registry, valid);
    assert.deepEqual(await egress.gatePeers(), new Set(["owner"]));
  }
});

test("direct cleanup retains every network and disconnects none while revoked access is uncertain", async () => {
  const engine = new Engine({ owner: "fixture" });
  const events = [];
  engine.docker = async (argv) => {
    events.push(argv);
    const values = { ps: "container", network: "first second", volume: "volume", image: "image" };
    return { code: 0, stdout: (argv.includes("-q") ? values[argv[0]] : "") ?? "", stderr: "" };
  };
  await engine.removeOwned([], "keep");
  assert.ok(events.some((args) => args[0] === "rm" && args.includes("container")));
  assert.ok(events.some((args) => args[0] === "volume" && args[1] === "rm"));
  assert.ok(!events.some((args) => args[0] === "network"));
  events.length = 0;
  await engine.removeOwned([]);
  assert.deepEqual(
    events.filter(([kind, action]) => kind === "network" && action !== "ls"),
    [
      ["network", "disconnect", "--force", "first", "fixture"],
      ["network", "rm", "first"],
      ["network", "disconnect", "--force", "second", "fixture"],
      ["network", "rm", "second"],
    ],
  );
});

test("publishing stack grants waits for teardown, including empty and full grant sets", async () => {
  const events = [];
  let networks = ["stack-one", "stack-two"];
  const engine = {
    owner: "fixture",
    async owned(_kind, filter) {
      return filter.endsWith("=first") ? ["stack-one"] : networks;
    },
  };
  const egress = new Egress(engine, {});
  egress.networkSubnets = async (ids) =>
    ids.map((id) => (id === "stack-one" ? "172.19.0.0/16" : "172.20.0.0/16"));
  egress.gate = async (request) => {
    events.push(request.networks);
    return { ok: true };
  };
  const revoked = Promise.withResolvers();
  const remove = Promise.withResolvers();
  await egress.syncStackNetworks(async () => {
    assert.fail("unexpected warning");
  });
  const teardown = egress.grants.run(async () => {
    await egress.publishStackNetworks("first");
    revoked.resolve();
    await remove.promise;
    events.push("removed");
    networks = ["stack-two"];
  });
  await revoked.promise;
  const publish = egress.syncStackNetworks(async () => {
    assert.fail("unexpected warning");
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [["172.19.0.0/16", "172.20.0.0/16"], ["172.20.0.0/16"]]);
  remove.resolve();
  await teardown;
  await publish;
  await egress.revokeAllStackNetworks();
  assert.deepEqual(events.slice(2), ["removed", ["172.20.0.0/16"], []]);
});
test("teardown survives a closed output stream and still cleans a second project after a removal failure", async (t) => {
  const { directory, root, worktree } = await fixtureTree(t);
  const state = join(directory, "state");
  const socketGroup = join(directory, "socket-group");
  await writeFile(socketGroup, "fixture");
  const config = {
    owner: "fixture",
    state,
    roots: [root],
    denied: [],
    dockerSocket: socketGroup,
    compose: process.execPath,
    buildx: process.execPath,
    image: "trusted-fixture",
  };
  const removed = [];
  const engine = new Engine(config);
  engine.rootVolume = async () => "trusted-root";
  engine.docker = async () => ({ code: 0, stdout: "", stderr: "" });
  engine.owned = async () => [];
  engine.stream = async (argv, emit) => {
    if (argv.includes("--remove-orphans") && argv.includes("down")) await emit("err", "fixture output");
    return 0;
  };
  const projects = new Projects(engine);
  const first = projects.name({ name: "first" });
  const second = projects.name({ name: "second" });
  let firstFailed = false;
  engine.removeOwned = async (filters) => {
    const [filter] = filters;
    if (filter.endsWith(first) && !firstFailed) {
      firstFailed = true;
      throw new Error("fixture engine failure");
    }
    removed.push(filter);
  };
  for (const name of ["first", "second"]) {
    const model = { name: projects.name({ name }), services: { app: { image: "fixture" } } };
    await projects.build({ name, worktree, model, runtime: "runc" }, async () => undefined);
  }
  await projects.cleanup();
  assert.deepEqual(
    projects.list().map(({ project }) => project),
    [first],
  );
  assert.ok(removed[0].endsWith(second));
  const reply = await projects.remove({ name: "first" }, async () => {
    throw new Error("client closed");
  });
  assert.deepEqual(reply, { exit: 0, project: first, removed: true });
  assert.deepEqual(projects.list(), []);
});
