import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";

const secret = process.argv[2];
assert.ok(secret, "usage: node secret-agents.test.mts <secret>");

const root = mkdtempSync(join(tmpdir(), "secret-agents-"));
const agents = join(root, "agents");
const key = join(root, "key", "key.txt");
const config = join(root, "config.json");

function writeConfig(path: string, withAgents: boolean) {
  writeFileSync(
    path,
    JSON.stringify({
      file: join(root, "data", "secrets.yaml"),
      keyFile: key,
      vaultEnabled: false,
      unlock: { enable: true, sealedKeyFile: join(root, "sealed", "key.sealed") },
      secrets: {},
      units: [],
      ...(withAgents ? { agents: { dir: agents, owner: String(process.getuid!()) } } : {}),
    }),
  );
}

function run(args: string[], input = "", cfg = config) {
  const r = spawnSync(secret!, args, {
    input,
    encoding: "utf8",
    env: { ...process.env, SECRETS_CONFIG: cfg, SECRET_TEST_KEY: key },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function ok(args: string[], input = "") {
  const r = run(args, input);
  assert.equal(r.status, 0, `secret ${args.join(" ")} failed: ${r.stderr}`);
  return r;
}

function fails(args: string[], pattern: RegExp, input = "") {
  const r = run(args, input);
  assert.notEqual(r.status, 0, `secret ${args.join(" ")} succeeded`);
  assert.match(r.stderr, pattern);
}

function mirrored(): string[] {
  return readdirSync(agents).sort();
}

function agentsColumn(name: string): string | undefined {
  const line = ok(["list"]).stdout.split("\n").find((l) => l.split(/\s+/)[0] === name);
  return line?.trim().split(/\s+/)[4];
}

before(() => {
  mkdirSync(agents);
  mkdirSync(join(root, "data"));
  writeConfig(config, true);
  const recovery = spawnSync("age-keygen", ["-pq=false"], { encoding: "utf8" }).stdout;
  const recipient = recovery.match(/public key: (age1\S+)/)![1];
  ok(["init", recipient]);
  copyFileSync(key, `${key}.saved`);
});

test("--allow-agents opts a new secret in, deployed on apply only", () => {
  ok(["add", "foo", "--allow-agents"], "foo-value");
  ok(["add", "bar"], "bar-value");
  assert.equal(agentsColumn("foo"), "yes");
  assert.equal(agentsColumn("bar"), "no");
  assert.deepEqual(mirrored(), []);
  ok(["apply"]);
  assert.deepEqual(mirrored(), ["foo"]);
  assert.equal(readFileSync(join(agents, "foo"), "utf8"), "foo-value");
  const stat = lstatSync(join(agents, "foo"));
  assert.equal(stat.mode & 0o777, 0o400);
  assert.equal(stat.uid, process.getuid!());
});

test("apply prunes stale files and links from the mirror", () => {
  writeFileSync(join(agents, "stale"), "old");
  writeFileSync(join(agents, ".hidden"), "old");
  mkdirSync(join(agents, "dir"));
  symlinkSync("/etc/passwd", join(agents, "link"));
  rmMirrorFile("foo");
  symlinkSync(join(root, "elsewhere"), join(agents, "foo"));
  ok(["apply"]);
  assert.deepEqual(mirrored(), ["foo"]);
  assert.ok(!lstatSync(join(agents, "foo")).isSymbolicLink());
  assert.ok(!existsSync(join(root, "elsewhere")), "followed a planted link");
  assert.equal(readFileSync(join(agents, "foo"), "utf8"), "foo-value");
});

test("allow-agents mirrors an existing secret at once, deny-agents removes it at once", () => {
  ok(["allow-agents", "bar"]);
  assert.deepEqual(mirrored(), ["bar", "foo"]);
  assert.equal(readFileSync(join(agents, "bar"), "utf8"), "bar-value");
  assert.equal(agentsColumn("bar"), "yes");
  ok(["deny-agents", "bar"]);
  assert.deepEqual(mirrored(), ["foo"]);
  assert.equal(agentsColumn("bar"), "no");
  ok(["apply"]);
  assert.deepEqual(mirrored(), ["foo"]);
});

test("names are checked before anything touches the mirror", () => {
  fails(["allow-agents", "missing"], /isn't in/);
  fails(["allow-agents", "../etc"], /invalid name/);
  fails(["deny-agents", "../foo"], /invalid name/);
  fails(["add", "agent-access"], /reserved/, "x");
  fails(["rotate", "foo", "--allow-agents"], /allow-agents/, "x");
  assert.deepEqual(mirrored(), ["foo"]);
  assert.equal(agentsColumn("agent-access"), undefined);
});

test("lock empties the mirror and unlock restores it", () => {
  ok(["lock"]);
  assert.ok(existsSync(agents), "lock removed the mounted directory");
  assert.deepEqual(mirrored(), []);
  assert.equal(agentsColumn("foo"), "?");
  ok(["unlock"]);
  assert.deepEqual(mirrored(), ["foo"]);
});

test("remove deletes the copy and forgets the opt-in", () => {
  ok(["remove", "foo"]);
  assert.deepEqual(mirrored(), []);
  ok(["add", "foo"], "new-value");
  assert.equal(agentsColumn("foo"), "no");
  ok(["apply"]);
  assert.deepEqual(mirrored(), []);
});

test("a host without an agent mirror refuses opt-ins", () => {
  const plain = join(root, "plain.json");
  writeConfig(plain, false);
  const r = run(["allow-agents", "bar"], "", plain);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /doesn't mirror secrets for agents/);
  assert.equal(run(["apply"], "", plain).status, 0);
});

function rmMirrorFile(name: string) {
  spawnSync("rm", ["-f", join(agents, name)]);
}
