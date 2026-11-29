import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { readFile, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { createGzip } from "node:zlib";
import { extract, pack } from "tar-stream";
import { ComposeModel } from "../dist/runner-compose-model.js";
import { retag } from "../dist/runner-images.js";
import { Pins } from "../dist/runner-worktrees.js";
import { fixtureTree, temporary } from "./fixtures.mjs";

const project = "fixture-stack";
const labels = {
  "agent-sandbox.runner.owner": "fixture",
  "agent-sandbox.runner.project": project,
};

test("Pins confine worktree access and retain a directory descriptor across replacement", async (t) => {
  const { directory, root, worktree, outside } = await fixtureTree(t);
  const pins = new Pins(worktree, [root], []);
  t.after(() => pins.close());
  assert.equal(pins.root, root);
  assert.equal(pins.subpath(join(worktree, "data"), "dir"), "app/data");
  assert.equal(pins.subpath(worktree, "dir"), "app");
  assert.equal(String(pins.read(join(worktree, "token"))), "synthetic token");
  assert.throws(() => pins.read(join(worktree, "token"), 2), /larger than 2 bytes/);
  for (const path of [
    join(worktree, "link"),
    join(worktree, "link/fixture.txt"),
    `${worktree}/../../outside`,
    outside,
    "relative",
    `${worktree}//data`,
  ]) {
    assert.throws(() => pins.subpath(path), path);
  }
  for (const denied of [directory, worktree, join(worktree, "data")]) {
    assert.throws(() => new Pins(worktree, [root], [denied]), /may only read/);
  }
  for (const path of [outside, root, join(worktree, "data")]) {
    assert.throws(() => new Pins(path, [root], []));
  }
  const renamed = join(root, "moved");
  await rename(worktree, renamed);
  await symlink(renamed, worktree);
  assert.equal(String(pins.read(join(worktree, "token"))), "synthetic token");
  assert.throws(() => new Pins(worktree, [root], []), /symlink or not a directory/);
});

function model(worktree) {
  return {
    name: project,
    services: {
      db: {
        image: "postgres:17-alpine",
        restart: "always",
        volumes: [{ type: "volume", source: "db", target: "/data", volume: {} }],
      },
      web: {
        image: "project/example:test",
        build: { context: worktree, dockerfile: "Dockerfile", secrets: ["token"] },
        volumes: [
          { type: "bind", source: join(worktree, "data"), target: "/src", bind: { create_host_path: true } },
        ],
        ports: [{ target: 3000, published: "3000", host_ip: "0.0.0.0" }],
        deploy: { replicas: 2, labels: { ignored: "value" }, resources: { limits: { pids: 50 } } },
        post_start: [{ command: ["fixture"], privileged: false, user: "1000" }],
        depends_on: { db: { condition: "service_started" } },
        oom_score_adj: 0,
        pids_limit: -1,
      },
      worker: { image: "project/example:test", network_mode: "service:web" },
    },
    volumes: { db: { driver: "local", name: project + "_db" } },
    secrets: { token: { file: join(worktree, "token") } },
    configs: { template: { content: "fixture" } },
    networks: { default: { name: project + "_default", driver: "bridge" } },
  };
}

test("compose validates, isolates, pins and relabels a generated stack with egress", async (t) => {
  const { directory, root, worktree } = await fixtureTree(t);
  const pins = new Pins(worktree, [root], []);
  t.after(() => pins.close());
  const options = {
    project,
    pins,
    labels,
    rootVolume: "root-fixture",
    runtime: "runsc",
    files: join(directory, "state"),
  };
  const original = model(worktree);
  const checker = new ComposeModel({ ...options, model: original, egress: { buildNetwork: "none" } });
  const { services, volumes, networks, secrets } = checker.validate();
  assert.equal(services.web.restart, "no");
  assert.equal(services.web.runtime, "runsc");
  assert.equal(services.web.oom_score_adj, 500);
  assert.equal(services.web.pids_limit, 4096);
  assert.equal(services.web.cgroup_parent, "agent-sandbox.slice");
  assert.deepEqual(services.web.security_opt, ["no-new-privileges:true"]);
  assert.deepEqual(services.web.ports, [{ target: 3000, host_ip: "127.0.0.1" }]);
  assert.deepEqual(services.web.volumes, [
    { type: "volume", source: "asr-worktree-root", target: "/src", volume: { subpath: "app/data" } },
  ]);
  assert.deepEqual(volumes["asr-worktree-root"], { external: true, name: "root-fixture" });
  assert.deepEqual(services.web.labels, labels);
  assert.equal(services.web.image, "fixture-stack-built/project-example-test:latest");
  assert.equal(services.worker.image, services.web.image);
  assert.equal(services.web.build.network, "none");
  assert.deepEqual(services.web.post_start, [{ command: ["fixture"], user: "1000" }]);
  assert.deepEqual(services.web.deploy, { replicas: 2, resources: { limits: { pids: 50 } } });
  const bridge = createHash("sha256")
    .update(project + "_default")
    .digest("hex")
    .slice(0, 8);
  assert.deepEqual(networks.default.driver_opts, { "com.docker.network.bridge.name": "br-asb-" + bridge });
  assert.equal(networks.default.internal, true);
  const secret = join(directory, "state/secrets/token");
  assert.equal(secrets.token.file, secret);
  assert.equal(await readFile(secret, "utf8"), "synthetic token");
  assert.ok(checker.warnings.some((line) => line.includes("ignored on a single engine")));
  assert.ok(checker.warnings.some((line) => line.includes("RUN steps have no network")));
  assert.equal(original.services.web.ports[0].published, "3000");
});

test("compose rejects unsafe capabilities, host paths, shared resources and overrides", async (t) => {
  const { directory, root, worktree, outside } = await fixtureTree(t);
  const pins = new Pins(worktree, [root], []);
  t.after(() => pins.close());
  const options = {
    project,
    pins,
    labels,
    rootVolume: "root-fixture",
    files: join(directory, "state"),
    runtime: "runc",
  };
  const refusals = [
    [{ privileged: true }, /privileged/],
    [{ runtime: "runc" }, /runtime is not allowed/],
    [{ cgroup_parent: "/" }, /cgroup_parent is not allowed/],
    [{ container_name: "fixture" }, /container_name is not allowed/],
    [{ userns_mode: "host" }, /userns_mode is not allowed/],
    [{ provider: { type: "fixture" } }, /provider is not allowed/],
    [{ cap_add: ["SYS_ADMIN"] }, /cap_add is not allowed/],
    [{ network_mode: "host" }, /network_mode/],
    [{ network_mode: "container:other" }, /network_mode/],
    [{ pid: "host" }, /pid is not allowed/],
    [{ devices: ["/fixture:/fixture"] }, /devices is not allowed/],
    [{ security_opt: ["seccomp=unconfined"] }, /security_opt/],
    [{ post_start: [{ privileged: true }] }, /privileged/],
    [{ pre_stop: [{ privileged: true }] }, /privileged/],
    [{ pre_stop: [{ command: "fixture", extra: true }] }, /extra is not allowed/],
    [{ image: "docker.io/library/agent-sandbox:test", build: undefined }, /sandbox images/],
    [{ build: { context: outside } }, /outside the worktree/],
    [{ build: { context: worktree, dockerfile: "../outside" } }, /outside the worktree/],
    [{ build: { context: worktree, additional_contexts: {} } }, /additional_contexts/],
    [{ build: { context: worktree, ssh: ["default"] } }, /ssh is not allowed/],
    [{ build: { context: worktree, tags: ["fixture"] } }, /tags is not allowed/],
    [{ build: { context: worktree, network: "host" } }, /default or none/],
    [{ deploy: { replicas: 9 } }, /replicas/],
    [{ deploy: { mode: "global" } }, /replicated/],
    [{ deploy: { resources: { reservations: { devices: [] } } } }, /devices is not allowed/],
    [{ deploy: { resources: { limits: { devices: [] } } } }, /devices is not allowed/],
    [{ logging: { driver: "syslog" } }, /logging driver/],
    [{ ulimits: { unsupported: 1 } }, /ulimit/],
    [{ networks: { external: {} } }, /not defined/],
    [{ links: ["foreign:db"] }, /links/],
    [{ volumes_from: ["foreign:ro"] }, /volumes_from/],
    [{ labels: ["agent-sandbox.fixture=bad"] }, /reserved/],
    [{ ports: ["3000:3000"] }, /long form/],
    [{ ports: [{ target: 3000, host_ip: "192.0.2.10" }] }, /loopback/],
    [{ volumes: ["/fixture:/fixture"] }, /long form/],
    [{ volumes: [{ type: "bind", source: outside, target: "/fixture" }] }, /outside the worktree/],
    [
      { volumes: [{ type: "bind", source: worktree, target: "/fixture", bind: { propagation: "shared" } }] },
      /propagation/,
    ],
    [
      { volumes: [{ type: "bind", source: join(worktree, "link"), target: "/fixture" }] },
      /not a file or directory/,
    ],
    [{ volumes: [{ type: "volume", source: "foreign", target: "/fixture" }] }, /not defined/],
    [{ volumes: [{ type: "volume", source: "asr-worktree-root", target: "/fixture" }] }, /not defined/],
    [{ secrets: ["foreign"] }, /not defined/],
  ];
  for (const [override, pattern] of refusals) {
    const input = model(worktree);
    Object.assign(input.services.web, override);
    if (Object.hasOwn(override, "build") && override.build === undefined) delete input.services.web.build;
    assert.throws(() => new ComposeModel({ ...options, model: input }).validate(), pattern);
  }
  for (const [key, value, pattern] of [
    ["name", "another", /project name/],
    ["networks", { default: { name: "shared" } }, /external and shared networks/],
    ["networks", { default: { ipam: { config: [] } } }, /IPAM/],
    ["networks", { default: { driver: "macvlan" } }, /bridge/],
    ["networks", { other: { external: true } }, /external/],
    ["volumes", { db: { driver_opts: {} } }, /driver_opts/],
    ["volumes", { db: { name: "other" } }, /external and shared volumes/],
    ["volumes", { db: { external: true } }, /external/],
    ["volumes", { "asr-worktree-root": {} }, /reserved/],
    ["secrets", { token: { file: join(worktree, "link/fixture.txt") } }, /symlink/],
    ["secrets", { token: { file: join(outside, "fixture.txt") } }, /outside the worktree/],
    ["secrets", { token: { environment: "TOKEN" } }, /environment/],
    ["configs", { "..": { file: join(worktree, "token") } }, /names may use/],
  ]) {
    const input = { ...model(worktree), [key]: value };
    assert.throws(() => new ComposeModel({ ...options, model: input }).validate(), pattern);
  }
});

async function archive(path, manifest, extra = [], encoding = "tar") {
  const writer = pack();
  const output =
    encoding === "gzip"
      ? pipeline(writer, createGzip(), createWriteStream(path))
      : pipeline(writer, createWriteStream(path));
  if (manifest) writer.entry({ name: "manifest.json" }, Buffer.from(JSON.stringify(manifest)));
  writer.entry({ name: "repositories" }, "{}");
  for (const [header, data] of extra) writer.entry(header, data);
  writer.finalize();
  await output;
}

test("retag keeps archive data and modes, rewrites one tag, and rejects ambiguous or linked images", async (t) => {
  const directory = await temporary(t);
  const input = join(directory, "archive");
  const output = join(directory, "output");
  for (const encoding of ["tar", "gzip", "bzip2", "xz"]) {
    await archive(
      input,
      [{ Config: "c.json", RepoTags: ["fixture:latest", "other:latest"], Layers: [] }],
      [
        [{ name: "c.json", mode: 0o640 }, "{}"],
        [{ name: "index.json" }, "{}"],
      ],
      encoding,
    );
    let encoded = input;
    if (encoding === "bzip2" || encoding === "xz") {
      encoded = join(directory, encoding);
      const process = spawn(encoding, ["-c", input], { stdio: ["ignore", "pipe", "inherit"] });
      const exit = once(process, "close");
      await pipeline(process.stdout, createWriteStream(encoded));
      assert.equal((await exit)[0], 0);
    }
    await retag(encoded, output, "agent-sandbox-candidate:fixture-1");
    const reader = extract();
    const extracted = new Map();
    reader.on("entry", (header, stream, next) => {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", () => {
        extracted.set(header.name, [header, Buffer.concat(chunks)]);
        next();
      });
    });
    await pipeline(createReadStream(output), reader);
    assert.deepEqual([...extracted.keys()], ["manifest.json", "c.json"]);
    assert.deepEqual(JSON.parse(extracted.get("manifest.json")[1])[0].RepoTags, [
      "agent-sandbox-candidate:fixture-1",
    ]);
    assert.equal(extracted.get("c.json")[0].mode, 0o640);
  }
  await archive(input, [{ RepoTags: [] }, { RepoTags: [] }]);
  await assert.rejects(retag(input, output, "fixture"), /exactly one image/);
  await archive(
    input,
    [{ RepoTags: [] }],
    [[{ name: "link", type: "symlink", linkname: "fixture.txt" }, ""]],
  );
  await assert.rejects(retag(input, output, "fixture"), /unexpected archive member/);
  await archive(input, undefined);
  await assert.rejects(retag(input, output, "fixture"), /has no manifest/);
});
test("egress isolates every Compose network and only forces offline builds with that policy", async (t) => {
  const { directory, root, worktree } = await fixtureTree(t);
  const pins = new Pins(worktree, [root], []);
  t.after(() => pins.close());
  for (const [egress, expected] of [
    [undefined, undefined],
    [{ buildNetwork: "default" }, undefined],
    [{ buildNetwork: "none" }, "none"],
  ]) {
    const input = model(worktree);
    input.networks.backend = { name: `${project}_backend` };
    input.networks.frontend = { name: `${project}_frontend` };
    input.services.db.networks = { backend: {} };
    input.services.web.networks = { backend: {}, frontend: {} };
    input.services.web.pre_stop = [{ command: ["fixture"], privileged: false }];
    const validated = new ComposeModel({
      project,
      pins,
      labels,
      model: input,
      runtime: "runc",
      rootVolume: "root-fixture",
      files: join(directory, "state"),
      egress,
    }).validate();
    for (const [name, network] of Object.entries(validated.networks)) {
      assert.equal(network.internal, egress === undefined ? undefined : true);
      assert.deepEqual(network.labels, labels);
      if (egress) assert.match(network.driver_opts["com.docker.network.bridge.name"], /^br-asb-[a-f0-9]{8}$/);
      assert.equal(network.name, `${project}_${name}`);
    }
    assert.deepEqual(validated.volumes.db.labels, labels);
    assert.deepEqual(validated.services.web.build.labels, labels);
    assert.equal(validated.services.web.build.network, expected);
    assert.deepEqual(validated.services.web.pre_stop, [{ command: ["fixture"] }]);
  }
});
