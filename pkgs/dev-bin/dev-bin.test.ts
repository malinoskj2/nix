import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { devName, install, leftoverNames, list, MANIFEST, Refused, remove, type Entry, type InstallOptions } from "./install.ts";
import { serve, type Reply } from "./server.ts";

const run = promisify(execFile);
const CLI = new URL("./dev-bin.ts", import.meta.url).pathname;
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

let root: string;

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "dev-bin-test-")));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

let counter = 0;
async function scratch(): Promise<{ dir: string; work: string; path: string }> {
  const base = join(root, `case-${counter++}`);
  const dir = join(base, "dev-bin");
  const work = join(base, "work");
  const path = join(base, "system-bin");
  await fs.mkdir(work, { recursive: true });
  await fs.mkdir(path, { recursive: true });
  return { dir, work, path };
}

async function binary(path: string, content: string | Buffer, mode = 0o755): Promise<string> {
  await fs.writeFile(path, content, { mode });
  return path;
}

function options(dir: string, source: string, extra: Partial<InstallOptions> = {}): InstallOptions {
  return { dir, source, shadowDirs: [], installer: { kind: "host", user: "test" }, ...extra };
}

async function manifest(dir: string): Promise<Record<string, Entry>> {
  const parsed = JSON.parse(await fs.readFile(join(dir, MANIFEST), "utf8")) as { entries: Record<string, Entry> };
  return parsed.entries;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run("git", args, { cwd, env: GIT_ENV, encoding: "utf8" })).stdout.trim();
}

describe("names", () => {
  test("every name gets one dev- prefix", () => {
    assert.equal(devName("goose-grep"), "dev-goose-grep");
    assert.equal(devName("dev-foo"), "dev-foo");
    assert.throws(() => devName("dev-bin"), Refused);
    assert.throws(() => devName("../x"), Refused);
    assert.throws(() => devName(".hidden"), Refused);
    assert.throws(() => devName("foo-1.2.0"), /looks versioned/);
  });

  test("leftovers are the name's versioned, backup and temporary copies only", () => {
    const files = [
      "dev-foo", "dev-foo-0.1.0", "dev-foo-v2", "dev-foo.old", "dev-foo~", "dev-foo.bak",
      ".dev-bin-tmp.dev-foo.0123456789abcdef", "dev-foo-bar", "dev-foobar", "dev-foo-2fa", "dev-foo-3",
      ".dev-bin-tmp.dev-foo-bar.0123456789abcdef",
    ];
    assert.deepEqual(leftoverNames("dev-foo", files, new Set(["dev-foo", "dev-foo-3"])), [
      "dev-foo-0.1.0", "dev-foo-v2", "dev-foo.old", "dev-foo~", "dev-foo.bak", ".dev-bin-tmp.dev-foo.0123456789abcdef",
    ]);
  });
});

describe("install", () => {
  test("prefixes the copy and leaves the build output untouched", async () => {
    const { dir, work } = await scratch();
    const source = await binary(join(work, "goose-grep"), "#!/bin/sh\necho v1\n", 0o700);
    const entry = await install(options(dir, source));
    assert.equal(entry.name, "dev-goose-grep");
    assert.equal(await fs.readFile(join(dir, "dev-goose-grep"), "utf8"), "#!/bin/sh\necho v1\n");
    assert.equal((await fs.stat(join(dir, "dev-goose-grep"))).mode & 0o777, 0o755);
    assert.equal((await fs.stat(source)).mode & 0o777, 0o700);
    assert.equal((await run(join(dir, "dev-goose-grep"), { encoding: "utf8" })).stdout, "v1\n");

    const named = await install(options(dir, source, { name: "goose-grep" }));
    assert.equal(named.name, "dev-goose-grep");
    assert.equal((await install(options(dir, source, { name: "dev-foo" }))).name, "dev-foo");
  });

  test("replaces an older copy and removes the name's other files", async () => {
    const { dir, work } = await scratch();
    const source = await binary(join(work, "tool"), "old\n");
    await install(options(dir, source));
    const firstInode = (await fs.stat(join(dir, "dev-tool"))).ino;
    for (const stale of ["dev-tool-0.1.0", "dev-tool.old", ".dev-bin-tmp.dev-tool.00000000000000ff"]) {
      await fs.writeFile(join(dir, stale), "stale");
    }
    await fs.writeFile(join(dir, "dev-tool-extra"), "other tool", { mode: 0o755 });

    await binary(source, "new\n");
    const entry = await install(options(dir, source));
    assert.equal(await fs.readFile(join(dir, "dev-tool"), "utf8"), "new\n");
    assert.notEqual((await fs.stat(join(dir, "dev-tool"))).ino, firstInode);
    assert.equal(entry.sha256, createHash("sha256").update("new\n").digest("hex"));
    const files = (await fs.readdir(dir)).sort();
    assert.deepEqual(files, [".dev-bin.json", ".dev-bin.lock", "dev-tool", "dev-tool-extra"]);
    assert.deepEqual(Object.keys(await manifest(dir)), ["dev-tool"]);
  });

  test("refuses a name that shadows a command on PATH unless asked", async () => {
    const { dir, work, path } = await scratch();
    await binary(join(path, "dev-shadow"), "#!/bin/sh\n");
    const source = await binary(join(work, "shadow"), "mine\n");
    await assert.rejects(install(options(dir, source, { shadowDirs: [path] })), /would shadow .*system-bin\/dev-shadow/);
    await assert.rejects(fs.stat(join(dir, "dev-shadow")), { code: "ENOENT" });
    const entry = await install(options(dir, source, { shadowDirs: [path], allowShadow: true }));
    assert.equal(entry.name, "dev-shadow");

    await binary(join(path, "dev-other"), "not executable\n", 0o644);
    await install(options(dir, await binary(join(work, "other"), "x\n"), { shadowDirs: [path] }));
    await install(options(dir, source, { name: "shadow", shadowDirs: [dir, path], allowShadow: true }));
    const again = await install(options(dir, await binary(join(work, "fresh"), "x\n"), { shadowDirs: [dir] }));
    assert.equal(again.name, "dev-fresh");
  });

  test("refuses symlinks and non-regular files", async () => {
    const { dir, work } = await scratch();
    const target = await binary(join(work, "real"), "real\n");
    await fs.symlink(target, join(work, "link"));
    await assert.rejects(install(options(dir, join(work, "link"))), /is a symlink/);
    await fs.mkdir(join(work, "folder"));
    await assert.rejects(install(options(dir, join(work, "folder"))), /not a regular file/);
    await run("mkfifo", [join(work, "fifo")]);
    await assert.rejects(install(options(dir, join(work, "fifo"))), /not a regular file/);
    await binary(join(work, "empty"), "");
    await assert.rejects(install(options(dir, join(work, "empty"))), /is empty/);
    await assert.rejects(install(options(dir, join(work, "missing"))), /cannot read/);
    assert.deepEqual((await fs.readdir(dir)).filter((file) => !file.startsWith(".")), []);
  });

  test("readers only ever see a whole old or whole new copy", async () => {
    const { dir, work } = await scratch();
    const size = 8 << 20;
    const a = await binary(join(work, "a"), Buffer.alloc(size, "a"));
    const b = await binary(join(work, "b"), Buffer.alloc(size, "b"));
    await install(options(dir, a, { name: "big" }));
    const target = join(dir, "dev-big");

    let stop = false;
    let reads = 0;
    const reader = (async () => {
      while (!stop) {
        const data = await fs.readFile(target);
        assert.equal(data.length, size);
        assert.ok(data.every((byte) => byte === data[0]), "a read mixed two copies");
        reads++;
        await new Promise((resolveTick) => { setImmediate(resolveTick); });
      }
    })();
    for (let round = 0; round < 6; round++) {
      await install(options(dir, round % 2 === 0 ? b : a, { name: "big" }));
    }
    stop = true;
    await reader;
    assert.ok(reads > 0);
    assert.deepEqual((await fs.readdir(dir)).filter((file) => file.includes("tmp")), []);
  });

  test("concurrent installs serialize on the lock and keep every manifest entry", async () => {
    const { dir, work } = await scratch();
    const sources = await Promise.all(Array.from({ length: 6 }, (_, index) => binary(join(work, `tool${index}`), `${index}\n`)));
    await Promise.all(sources.map((source) => install(options(dir, source))));
    assert.deepEqual(Object.keys(await manifest(dir)).sort(), sources.map((_, index) => `dev-tool${index}`));
  });

  test("a failed copy leaves the old one in place", async () => {
    const { dir, work } = await scratch();
    const source = await binary(join(work, "keep"), "v1\n");
    await install(options(dir, source));
    await fs.chmod(dir, 0o555);
    try {
      await binary(source, "v2\n");
      await assert.rejects(install(options(dir, source)));
    } finally {
      await fs.chmod(dir, 0o755);
    }
    assert.equal(await fs.readFile(join(dir, "dev-keep"), "utf8"), "v1\n");
  });

  test("records provenance from the git worktree that built it", async () => {
    const { dir, work } = await scratch();
    const repo = join(work, "repo");
    await fs.mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    const head = await git(repo, "rev-parse", "HEAD");
    await fs.mkdir(join(repo, "target/release"), { recursive: true });
    const source = await binary(join(repo, "target/release/goose-grep"), "built\n");

    const before = Date.now();
    const entry = await install(options(dir, source));
    assert.equal(entry.source, source);
    assert.deepEqual(entry.git, { worktree: repo, repo, ref: "refs/heads/main", commit: head });
    assert.deepEqual(entry.installedBy, { kind: "host", user: "test" });
    assert.ok(Date.parse(entry.installedAt) >= before - 1000 && Date.parse(entry.installedAt) <= Date.now());
    assert.deepEqual((await manifest(dir))["dev-goose-grep"], entry);

    const linked = join(work, "linked");
    await git(repo, "worktree", "add", "-q", "-b", "feature", linked);
    await git(linked, "commit", "-q", "--allow-empty", "-m", "two");
    const feature = await git(linked, "rev-parse", "HEAD");
    await git(repo, "pack-refs", "--all");
    const fromWorktree = await install(options(dir, source, { cwd: linked }));
    assert.deepEqual(fromWorktree.git, { worktree: linked, repo, ref: "refs/heads/feature", commit: feature });

    const elsewhere = await install(options(dir, source, { cwd: work }));
    assert.equal(elsewhere.git?.worktree, repo);

    const listing = await list(dir);
    assert.equal(listing.entries[0]?.state, "ok");
    const { stdout: output } = await run(process.execPath, [CLI, "list"], { env: { ...process.env, DEV_BIN: dir }, encoding: "utf8" });
    assert.match(output, /^NAME +INSTALLED +BY +COMMIT +SOURCE$/m);
    assert.match(output, new RegExp(`^dev-goose-grep +\\S+ +host test +${head.slice(0, 12)} +${source}$`, "m"));
  });

  test("remove drops the file and its record", async () => {
    const { dir, work } = await scratch();
    await install(options(dir, await binary(join(work, "gone"), "x\n")));
    assert.equal(await remove(dir, "gone"), true);
    await assert.rejects(fs.stat(join(dir, "dev-gone")), { code: "ENOENT" });
    assert.deepEqual(await manifest(dir), {});
  });
});

describe("cli", () => {
  test("installs on the host with provenance and the prefixed name", async () => {
    const { dir, work } = await scratch();
    const source = await binary(join(work, "hello"), "#!/bin/sh\necho hi\n");
    const { stdout: output } = await run(process.execPath, [CLI, "install", source], {
      env: { ...process.env, DEV_BIN: dir, AGENT_SANDBOX_INSTANCE: "" },
      encoding: "utf8",
    });
    assert.match(output, /installed dev-hello/);
    assert.equal((await manifest(dir))["dev-hello"].installedBy.kind, "host");
  });

  test("a sandbox without the broker is told to ask Tohru", async () => {
    const { dir, work } = await scratch();
    const source = await binary(join(work, "hello"), "x\n");
    const result = await run(process.execPath, [CLI, "install", source, "--name", "hi"], {
      env: { ...process.env, DEV_BIN: dir, AGENT_SANDBOX_INSTANCE: "agent-sandbox-x", DEV_BIN_SOCKET: join(work, "none.sock") },
      encoding: "utf8",
    }).then(() => assert.fail("expected a refusal"), (error: { code: number; stderr: string }) => error);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, `dev-bin: this sandbox has no dev-bin broker; ask Tohru to run: dev-bin install ${source} --name hi\n`);
    await assert.rejects(fs.stat(join(dir, "dev-hi")), { code: "ENOENT" });
  });
});

describe("sandbox broker", () => {
  async function request(socket: string, body: Record<string, unknown>): Promise<Reply> {
    return new Promise((resolveReply, reject) => {
      const client = connect(socket);
      let data = "";
      client.setEncoding("utf8");
      client.on("connect", () => client.write(`${JSON.stringify(body)}\n`));
      client.on("data", (chunk: string) => { data += chunk; });
      client.on("end", () => resolveReply(JSON.parse(data) as Reply));
      client.on("error", reject);
    });
  }

  test("copies only from the sandbox's own worktree and records the sandbox", async () => {
    const { dir, work } = await scratch();
    const projects = join(work, "projects");
    const repo = join(projects, "goose");
    const worktree = join(work, "workspaces/goose/feature");
    const other = join(projects, "other");
    const secret = join(work, "home-secrets");
    for (const path of [repo, other, secret, join(work, "workspaces/goose")]) await fs.mkdir(path, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    await git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    const head = await git(worktree, "rev-parse", "HEAD");
    await fs.mkdir(join(repo, "target/release"), { recursive: true });
    await binary(join(repo, "target/release/goose-grep"), "shared target\n");
    await binary(join(worktree, "local-tool"), "local\n");
    await binary(join(other, "foreign"), "other sandbox's\n");
    await binary(join(secret, "id_ed25519"), "PRIVATE KEY\n", 0o600);
    await fs.symlink(join(secret, "id_ed25519"), join(worktree, "key-link"));
    await fs.symlink(secret, join(worktree, "secrets-dir"));

    const socket = join(work, "dev-bin.sock");
    const logs: Record<string, unknown>[] = [];
    const server = await serve({
      socket,
      dir,
      sandbox: "agent-sandbox-feature-1",
      worktree,
      visible: [projects, join(work, "workspaces")],
      deny: [],
      shadowDirs: [],
      log: (record) => logs.push(record),
    });
    try {
      assert.equal((await fs.stat(socket)).mode & 0o777, 0o600);

      const local = await request(socket, { op: "install", path: join(worktree, "local-tool"), cwd: worktree });
      assert.ok(local.ok, JSON.stringify(local));
      assert.equal(local.entry.name, "dev-local-tool");
      assert.deepEqual(local.entry.installedBy, { kind: "sandbox", sandbox: "agent-sandbox-feature-1" });
      assert.equal(local.entry.git?.commit, head);

      const shared = await request(socket, { op: "install", path: join(repo, "target/release/goose-grep"), cwd: worktree });
      assert.ok(shared.ok, JSON.stringify(shared));
      assert.equal(shared.entry.git?.worktree, worktree);

      for (const path of [join(other, "foreign"), join(secret, "id_ed25519"), join(worktree, "secrets-dir/id_ed25519")]) {
        const reply = await request(socket, { op: "install", path, name: "leak" });
        assert.deepEqual(reply, { ok: false, error: `${path} is outside this sandbox's worktree` });
      }
      const link = await request(socket, { op: "install", path: join(worktree, "key-link") });
      assert.equal(link.ok, false);
      assert.match((link as { error: string }).error, /is a symlink/);
      assert.equal((await request(socket, { op: "install", path: "relative" })).ok, false);
      assert.equal((await request(socket, { op: "remove", path: join(worktree, "local-tool") })).ok, false);

      assert.deepEqual(Object.keys(await manifest(dir)).sort(), ["dev-goose-grep", "dev-local-tool"]);
      assert.ok(!(await fs.readdir(dir)).includes("dev-leak"));
      assert.ok(logs.some((record) => record["event"] === "refused"));
    } finally {
      server.close();
    }
  });
});
