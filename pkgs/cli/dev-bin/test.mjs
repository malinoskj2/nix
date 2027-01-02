import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

const tool = process.env.DEV_BIN_TOOL;
const exec = promisify(execFile);
const user = userInfo().username;
const gitEnv = {
  ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};
// Tools installed on this machine must not count as hidden.
const PATH = process.env.PATH.split(":").filter(dir => dir !== process.env.DEV_BIN).join(":");
let root;
let counter = 0;

before(async () => { root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "dev-bin-cli-"))); });
after(() => fs.rm(root, { recursive: true, force: true }));

async function scratch() {
  const base = join(root, `case-${counter++}`);
  const [dir, work, path] = ["dev-bin", "work", "system-bin"].map(name => join(base, name));
  await fs.mkdir(work, { recursive: true });
  await fs.mkdir(path, { recursive: true });
  const env = { ...process.env, PATH, DEV_BIN: dir, AGENT_SANDBOX_INSTANCE: "", DEV_BIN_SHADOW_PATH: "" };
  const run = async (args, options = {}) => (await exec(tool, args, { cwd: work, ...options, env: { ...env, ...options.env } })).stdout;
  const refused = (args, options) => run(args, options).then(() => assert.fail(`accepted ${args}`), error => error);
  const entry = async name => JSON.parse(await fs.readFile(join(dir, ".dev-bin.json"), "utf8")).entries[name];
  const binary = async (name, content, mode = 0o755) => {
    await fs.writeFile(join(work, name), content, { mode });
    return join(work, name);
  };
  return { dir, work, path, run, refused, entry, binary };
}

const git = async (cwd, ...args) => (await exec("git", args, { cwd, env: gitEnv })).stdout.trim();

test("install prefixes the copy, records it and leaves the build output alone", async () => {
  const { dir, work, run, entry, binary } = await scratch();
  const source = await binary("goose-grep", "#!/bin/sh\necho v1\n", 0o700);
  const began = Date.now();
  assert.equal(await run(["install", "./x/../goose-grep"]), `installed dev-goose-grep from ${source}\nrun it as dev-goose-grep\n`);
  assert.equal((await exec(join(dir, "dev-goose-grep"))).stdout, "v1\n");
  assert.equal((await fs.stat(join(dir, "dev-goose-grep"))).mode & 0o777, 0o755);
  assert.equal((await fs.stat(source)).mode & 0o777, 0o700);
  const { installedAt, ...rest } = await entry("dev-goose-grep");
  assert.match(installedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(Date.parse(installedAt) >= began - 1 && Date.parse(installedAt) <= Date.now());
  assert.deepEqual(rest, {
    name: "dev-goose-grep", sha256: createHash("sha256").update("#!/bin/sh\necho v1\n").digest("hex"), size: 18, source,
    installedBy: { kind: "host", user },
  });
  await run(["install", source, "--name", "dev-foo"]);
  assert.equal((await entry("dev-foo")).name, "dev-foo");
  assert.deepEqual((await fs.readdir(work)), ["goose-grep"]);
});

test("a new copy replaces the old one and the name's other files", async () => {
  const { dir, run, entry, binary } = await scratch();
  const source = await binary("tool", "old\n");
  await run(["install", source]);
  const before = (await fs.stat(join(dir, "dev-tool"))).ino;
  const held = await fs.open(join(dir, "dev-tool"));
  for (const stale of ["dev-tool-0.1.0", "dev-tool-v2", "dev-tool.old", "dev-tool~", ".dev-bin-tmp.dev-tool.00000000000000ff"]) {
    await fs.writeFile(join(dir, stale), "stale");
  }
  for (const kept of ["dev-tool-extra", "dev-tool-2fa", ".dev-bin-tmp.dev-tool-extra.00000000000000ff"]) await fs.writeFile(join(dir, kept), "other");
  await binary("tool", "new\n");
  await run(["install", source]);
  assert.equal(await held.readFile("utf8"), "old\n");
  await held.close();
  assert.notEqual((await fs.stat(join(dir, "dev-tool"))).ino, before);
  assert.equal((await entry("dev-tool")).sha256, createHash("sha256").update("new\n").digest("hex"));
  assert.deepEqual((await fs.readdir(dir)).sort(), [
    ".dev-bin-tmp.dev-tool-extra.00000000000000ff", ".dev-bin.json", ".dev-bin.lock", "dev-tool", "dev-tool-2fa", "dev-tool-extra",
  ]);
});

test("a name that hides another command needs --allow-shadow", async () => {
  const { dir, work, path, run, refused, binary } = await scratch();
  await fs.writeFile(join(path, "dev-shadow"), "#!/bin/sh\n", { mode: 0o755 });
  await fs.writeFile(join(path, "dev-plain"), "not executable\n", { mode: 0o644 });
  const source = await binary("shadow", "mine\n");
  for (const env of [{ PATH: `${dir}:${path}:${PATH}` }, { DEV_BIN_SHADOW_PATH: path }]) {
    const { code, stderr } = await refused(["install", source], { env });
    assert.equal(code, 1);
    assert.match(stderr, /would shadow .*system-bin\/dev-shadow/);
  }
  const env = { PATH: `${dir}:${path}:${PATH}` };
  await run(["install", source, "--name", "plain"], { env });
  await run(["install", source, "--allow-shadow"], { env });
  await run(["install", source, "--name", "plain"], { env });
  assert.deepEqual(await fs.readdir(work), ["shadow"]);
});

test("only a regular, non-empty file of its own installs", async () => {
  const { dir, work, refused, binary } = await scratch();
  await fs.symlink(await binary("real", "real\n"), join(work, "link"));
  await fs.mkdir(join(work, "folder"));
  await exec("mkfifo", [join(work, "fifo")]);
  await binary("empty", "");
  for (const [name, said] of [["link", /is a symlink/], ["folder", /not a regular file/], ["fifo", /not a regular file/], ["empty", /is empty/], ["missing", /cannot read/]]) {
    const { code, stderr } = await refused(["install", name]);
    assert.equal(code, 1);
    assert.match(stderr, said);
  }
  assert.deepEqual((await fs.readdir(dir)).filter(file => !file.startsWith(".")), []);
});

test("names stay plain, and remove never follows a path", async () => {
  const { dir, work, run, refused, binary, entry } = await scratch();
  const source = await binary("gone", "x\n");
  for (const [name, said] of [["dev-bin", /reserved/], ["../x", /invalid name/], [".hidden", /invalid name/], ["foo-1.2.0", /looks versioned/], ["foo_v2.0-rc.1", /looks versioned/], ["a".repeat(61), /invalid name/]]) {
    assert.match((await refused(["install", source, "--name", name])).stderr, said, name);
  }
  await run(["install", source, "--name", "a".repeat(60)]);
  await run(["install", source]);
  const sentinel = join(dir, "..", "sentinel");
  await fs.writeFile(sentinel, "keep");
  for (const name of ["../sentinel", "dev-../sentinel", "x/../../sentinel", sentinel, "dev-a/b"]) {
    const { code, stderr } = await refused(["remove", name]);
    assert.equal(code, 1);
    assert.match(stderr, /invalid name/);
  }
  assert.equal(await fs.readFile(sentinel, "utf8"), "keep");
  assert.equal(await run(["remove", "gone"]), "removed dev-gone\n");
  assert.equal(await run(["remove", "dev-gone"]), "dev-gone was not installed\n");
  assert.equal(await entry("dev-gone"), undefined);
  await assert.rejects(fs.stat(join(dir, "dev-gone")), { code: "ENOENT" });
  assert.equal(await fs.readFile(join(work, "gone"), "utf8"), "x\n");
});

test("a failed copy leaves the old one in place", async () => {
  const { dir, run, refused, binary } = await scratch();
  await run(["install", await binary("keep", "v1\n")]);
  await binary("keep", "v2\n");
  await fs.chmod(dir, 0o555);
  try {
    assert.equal((await refused(["install", "keep"])).code, 1);
  } finally {
    await fs.chmod(dir, 0o755);
  }
  assert.equal(await fs.readFile(join(dir, "dev-keep"), "utf8"), "v1\n");
});

test("installs at the same time keep every record, and wait for whoever holds the lock", async () => {
  const { dir, run, binary } = await scratch();
  const names = Array.from({ length: 8 }, (_, index) => `tool${index}`);
  for (const name of names) await binary(name, `${name}\n`);
  await fs.mkdir(dir);
  const locker = spawn("flock", ["-x", join(dir, ".dev-bin.lock"), "cat"], { stdio: ["pipe", "pipe", "ignore"] });
  locker.stdin.write("held\n");
  await once(locker.stdout, "data");
  let released = false;
  const installs = names.map(name => run(["install", name]).then(() => assert.ok(released)));
  await new Promise(resolve => setTimeout(resolve, 300));
  released = true;
  locker.stdin.end();
  await Promise.all(installs);
  const { entries, unmanaged } = JSON.parse(await run(["list", "--json"]));
  assert.deepEqual(entries.map(({ name, state }) => [name, state]), names.map(name => [`dev-${name}`, "ok"]));
  assert.deepEqual(unmanaged, []);
});

test("the record names the git worktree that built it", async () => {
  const { work, run, entry, binary } = await scratch();
  const repo = join(work, "repo");
  await fs.mkdir(join(repo, "target/release"), { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "commit", "-q", "--allow-empty", "-m", "one");
  const head = await git(repo, "rev-parse", "HEAD");
  const source = await binary("repo/target/release/goose-grep", "built\n");
  assert.equal(await run(["install", source]), `installed dev-goose-grep from ${source} (${repo} @ ${head.slice(0, 12)})\nrun it as dev-goose-grep\n`);
  assert.deepEqual((await entry("dev-goose-grep")).git, { worktree: repo, repo, ref: "refs/heads/main", commit: head });
  assert.match(await run(["list"]), new RegExp(`^NAME +INSTALLED +BY +COMMIT +SOURCE\\ndev-goose-grep  \\S+Z  host ${user} +${head.slice(0, 12)}  ${source}\\n$`));

  const linked = join(work, "linked");
  await git(repo, "worktree", "add", "-q", "-b", "feature", linked);
  await git(linked, "commit", "-q", "--allow-empty", "-m", "two");
  const feature = await git(linked, "rev-parse", "HEAD");
  await git(repo, "pack-refs", "--all");
  await run(["install", source], { cwd: linked });
  assert.deepEqual((await entry("dev-goose-grep")).git, { worktree: linked, repo, ref: "refs/heads/feature", commit: feature });
  await git(linked, "checkout", "-q", "--detach");
  await run(["install", source], { cwd: linked });
  assert.deepEqual((await entry("dev-goose-grep")).git, { worktree: linked, repo, commit: feature });
});

test("list tells missing, changed and unmanaged files, and DEV_BIN must be private", async () => {
  const { dir, run, refused, binary } = await scratch();
  assert.equal(await run(["list"]), `nothing installed in ${dir}\n`);
  assert.deepEqual(JSON.parse(await run(["list", "--json"])), { entries: [], unmanaged: [] });
  for (const name of ["ok", "lost", "grown"]) await run(["install", await binary(name, "x\n")]);
  await fs.unlink(join(dir, "dev-lost"));
  await fs.appendFile(join(dir, "dev-grown"), "more");
  await fs.writeFile(join(dir, "stray"), "");
  const text = await run(["list"]);
  assert.match(text, /^dev-grown .*grown \[size differs from the record\]$/m);
  assert.match(text, /^dev-lost .*lost \[missing\]$/m);
  assert.match(text, /^dev-ok .*\/ok$/m);
  assert.match(text, /\nunmanaged: stray\n$/);
  assert.equal(await run(["dir"]), `${dir}\n`);

  await fs.chmod(dir, 0o775);
  assert.match((await refused(["install", "ok"])).stderr, /must not be writable by group or others/);
  await fs.chmod(dir, 0o755);
  await fs.symlink(dir, `${dir}-link`);
  assert.match((await refused(["install", "ok"], { env: { DEV_BIN: `${dir}-link` } })).stderr, /not a symlink/);
  for (const DEV_BIN of [`${dir}:/usr/bin`, `${dir}/../elsewhere`, "relative"]) {
    assert.match((await refused(["install", "ok"], { env: { DEV_BIN } })).stderr, /without ':' or '..'/);
  }
});

test("a damaged record file is replaced with a warning", async () => {
  const { dir, binary } = await scratch();
  await fs.mkdir(dir);
  await fs.writeFile(join(dir, ".dev-bin.json"), "{");
  const { stderr } = await exec(tool, ["install", await binary("tool", "x\n")], { env: { ...process.env, PATH, DEV_BIN: dir, AGENT_SANDBOX_INSTANCE: "" } });
  assert.match(stderr, /^dev-bin: \.dev-bin\.json is unreadable; starting a new one/);
  assert.equal(JSON.parse(await fs.readFile(join(dir, ".dev-bin.json"), "utf8")).version, 1);
});

test("a sandbox asks its broker and leaves the host's work to the host", async () => {
  const { dir, work, run, refused, binary } = await scratch();
  const source = await binary("hello", "x\n");
  const socket = join(work, "dev-bin.sock");
  const env = { AGENT_SANDBOX_INSTANCE: "agent-sandbox-x", DEV_BIN_SOCKET: socket };
  const ask = "ask Tohru to run: dev-bin";
  assert.equal((await refused(["install", source, "--name", "hi"], { env })).stderr, `dev-bin: this sandbox has no dev-bin broker; ${ask} install ${source} --name hi\n`);
  assert.equal((await refused(["install", source, "--allow-shadow"], { env })).stderr, `dev-bin: --allow-shadow is host-only; ${ask} install ${source} --allow-shadow\n`);
  assert.equal((await refused(["remove", "hi"], { env })).stderr, `dev-bin: removal runs on the host; ${ask} remove dev-hi\n`);

  const requests = [];
  let reply;
  const server = createServer(client => {
    client.once("data", data => {
      requests.push(JSON.parse(data));
      client.end(reply);
    });
  }).listen(socket);
  await once(server, "listening");
  const entry = { name: "dev-hi", sha256: "0", size: 2, source, installedAt: "", installedBy: { kind: "sandbox", sandbox: "x", owner: "y" } };
  reply = `${JSON.stringify({ ok: true, entry })}\n`;
  assert.equal(await run(["install", source, "--name", "hi"], { env }), `installed dev-hi from ${source}\nrun it as dev-hi\n`);
  await run(["install", "hello"], { env });
  assert.deepEqual(requests, [{ op: "install", path: source, name: "hi", cwd: work }, { op: "install", path: source, cwd: work }]);
  reply = '{"ok":false,"error":"dev-hi was installed on the host; only the host can replace it"}\n';
  const no = await refused(["install", source], { env });
  assert.equal(no.code, 1);
  assert.equal(no.stderr, "dev-bin: dev-hi was installed on the host; only the host can replace it\n");
  reply = "oops\n";
  assert.match((await refused(["install", source], { env })).stderr, /dev-bin broker sent an answer this command doesn't understand/);
  server.close();
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
});

test("usage mistakes exit 2 and every subcommand explains itself", async () => {
  const { dir, run, refused } = await scratch();
  for (const args of [[], ["install"], ["install", "a", "b"], ["install", "a", "--nope"], ["install", "a", "--name"], ["list", "x"], ["remove"], ["dir", "x"], ["serve"]]) {
    const { code, stderr } = await refused(args);
    assert.equal(code, 2, args.join(" "));
    assert.match(stderr, /--help/);
  }
  for (const command of ["install", "list", "remove", "dir"]) assert.match(await run([command, "--help"]), new RegExp(`Usage: dev-bin ${command}`));
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
});
