import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { devName, ensureDir, install, leftoverNames, list, MANIFEST, Refused, remove, type Entry, type InstallOptions, type SourceLimits } from "./install.ts";
import { fileLog, serve, sourceLimits, type Reply } from "./server.ts";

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

interface Projects {
  readonly dir: string;
  readonly work: string;
  readonly path: string;
  readonly projects: string;
  readonly workspaces: string;
  readonly repo: string;
  readonly worktree: string;
  readonly other: string;
  readonly secret: string;
  readonly visible: string[];
}

async function projects(): Promise<Projects> {
  const { dir, work, path } = await scratch();
  const projectsDir = join(work, "projects");
  const workspaces = join(work, "workspaces");
  const repo = join(projectsDir, "goose");
  const worktree = join(workspaces, "goose/feature");
  const other = join(projectsDir, "other");
  const secret = join(work, "home-secrets");
  for (const directory of [repo, other, secret, join(workspaces, "goose")]) await fs.mkdir(directory, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "commit", "-q", "--allow-empty", "-m", "one");
  await git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
  await git(other, "init", "-q", "-b", "main");
  await git(other, "commit", "-q", "--allow-empty", "-m", "other");
  return { dir, work, path, projects: projectsDir, workspaces, repo, worktree, other, secret, visible: [projectsDir, workspaces] };
}

function sandboxOptions(limits: SourceLimits, dir: string, source: string, extra: Partial<InstallOptions> = {}): InstallOptions {
  return options(dir, source, { installer: { kind: "sandbox", sandbox: "agent-sandbox-test", owner: limits.owner }, limits, ...extra });
}

describe("sandbox source roots", () => {
  test("a linked worktree adds its main checkout only when both links agree", async () => {
    const p = await projects();
    assert.deepEqual(await sourceLimits(p.worktree, p.visible, []), {
      roots: [p.worktree, p.repo], owner: p.repo, visible: p.visible, deny: [],
    });
    const plain = await sourceLimits(p.other, p.visible, []);
    assert.deepEqual(plain.roots, [p.other]);
    assert.equal(plain.owner, p.other);
  });

  test("a forged gitdir doesn't add the project it names", async () => {
    const p = await projects();
    const forged = join(p.workspaces, "forged");
    await fs.mkdir(forged);
    await fs.mkdir(join(p.other, ".git/worktrees/x"), { recursive: true });
    await fs.writeFile(join(forged, ".git"), `gitdir: ${join(p.other, ".git/worktrees/x")}\n`);
    assert.deepEqual((await sourceLimits(forged, p.visible, [])).roots, [forged]);
    // A back-link to another worktree doesn't count either.
    await fs.writeFile(join(p.other, ".git/worktrees/x/gitdir"), `${join(p.worktree, ".git")}\n`);
    assert.deepEqual((await sourceLimits(forged, p.visible, [])).roots, [forged]);
    // Nor does a gitdir outside any .git/worktrees directory.
    await fs.writeFile(join(forged, ".git"), `gitdir: ${p.other}\n`);
    assert.deepEqual((await sourceLimits(forged, p.visible, [])).roots, [forged]);
  });

  test("a forged commondir is never consulted", async () => {
    const p = await projects();
    await fs.writeFile(join(p.repo, ".git/worktrees/feature/commondir"), `${join(p.other, ".git")}\n`);
    const limits = await sourceLimits(p.worktree, p.visible, []);
    assert.deepEqual(limits.roots, [p.worktree, p.repo]);
    await binary(join(p.other, "tool"), "other\n");
    await assert.rejects(install(sandboxOptions(limits, p.dir, join(p.other, "tool"))), /outside this sandbox's worktree/);
  });

  test("a main checkout that is a shared top-level directory, hidden or denied stays out", async () => {
    const p = await projects();
    const top = join(p.work, "top");
    await fs.mkdir(top);
    await git(top, "init", "-q", "-b", "main");
    await git(top, "commit", "-q", "--allow-empty", "-m", "one");
    const linked = join(p.workspaces, "top-linked");
    await git(top, "worktree", "add", "-q", "-b", "linked", linked);
    assert.deepEqual((await sourceLimits(linked, [top, p.workspaces], [])).roots, [linked]);
    assert.deepEqual((await sourceLimits(p.worktree, [p.workspaces], [])).roots, [p.worktree]);
    assert.deepEqual((await sourceLimits(p.worktree, p.visible, [p.repo])).roots, [p.worktree]);
  });
});

describe("sandbox ownership and limits", () => {
  test("a sandbox never replaces a host entry, an unmanaged file or another worktree's entry", async () => {
    const p = await projects();
    const limits = await sourceLimits(p.worktree, p.visible, []);
    const source = await binary(join(p.worktree, "tool"), "sandbox\n");

    await install(options(p.dir, await binary(join(p.work, "tool"), "host\n")));
    await assert.rejects(install(sandboxOptions(limits, p.dir, source)), /installed on the host; only the host can replace it/);
    assert.equal(await fs.readFile(join(p.dir, "dev-tool"), "utf8"), "host\n");

    await fs.writeFile(join(p.dir, "dev-loose"), "by hand\n", { mode: 0o755 });
    await assert.rejects(install(sandboxOptions(limits, p.dir, source, { name: "loose" })), /didn't install it; only the host/);
    assert.equal(await fs.readFile(join(p.dir, "dev-loose"), "utf8"), "by hand\n");

    const otherLimits = await sourceLimits(p.other, p.visible, []);
    await install(sandboxOptions(otherLimits, p.dir, await binary(join(p.other, "shared"), "other\n")));
    await assert.rejects(install(sandboxOptions(limits, p.dir, source, { name: "shared" })), new RegExp(`belongs to ${p.other}`));
    assert.equal(await fs.readFile(join(p.dir, "dev-shared"), "utf8"), "other\n");

    const mine = await install(sandboxOptions(limits, p.dir, source, { name: "mine" }));
    await binary(join(p.repo, "mine"), "from the main checkout\n");
    const again = await install(sandboxOptions(limits, p.dir, join(p.repo, "mine")));
    assert.equal(again.installedBy.owner, mine.installedBy.owner);
    assert.equal(await fs.readFile(join(p.dir, "dev-mine"), "utf8"), "from the main checkout\n");

    const host = await install(options(p.dir, await binary(join(p.work, "shared"), "host wins\n")));
    assert.equal(host.installedBy.kind, "host");
    assert.deepEqual(Object.keys(await manifest(p.dir)).sort(), ["dev-mine", "dev-shared", "dev-tool"]);
  });

  test("a sandbox install leaves the host's versioned copies alone", async () => {
    const p = await projects();
    const limits = await sourceLimits(p.worktree, p.visible, []);
    await install(sandboxOptions(limits, p.dir, await binary(join(p.worktree, "keep"), "1\n")));
    await fs.writeFile(join(p.dir, "dev-keep-0.1.0"), "host-made");
    await fs.writeFile(join(p.dir, ".dev-bin-tmp.dev-keep.00000000000000ff"), "stale");
    await install(sandboxOptions(limits, p.dir, join(p.worktree, "keep")));
    const files = await fs.readdir(p.dir);
    assert.ok(files.includes("dev-keep-0.1.0"));
    assert.ok(!files.includes(".dev-bin-tmp.dev-keep.00000000000000ff"));
  });

  test("sandbox installs are capped in count and bytes", async () => {
    const p = await projects();
    const limits = await sourceLimits(p.worktree, p.visible, []);
    const quota = { entries: 1, bytes: 4096 };
    await install(sandboxOptions(limits, p.dir, await binary(join(p.worktree, "one"), "1\n"), { quota }));
    await install(sandboxOptions(limits, p.dir, join(p.worktree, "one"), { quota }));
    await assert.rejects(
      install(sandboxOptions(limits, p.dir, await binary(join(p.worktree, "two"), "2\n"), { quota })),
      /holds 1 sandbox-installed tools, the most allowed/,
    );
    await assert.rejects(
      install(sandboxOptions(limits, p.dir, await binary(join(p.worktree, "big"), Buffer.alloc(5000, 1)), { name: "one", quota })),
      /past 4096 bytes/,
    );
    assert.equal(await fs.readFile(join(p.dir, "dev-one"), "utf8"), "1\n");
    assert.deepEqual((await fs.readdir(p.dir)).filter((file) => file.includes("tmp")), []);
    await install(options(p.dir, join(p.worktree, "two")));

    const sparse = join(p.dir, "dev-sparse");
    await fs.writeFile(sparse, "");
    await fs.truncate(sparse, 4 * 2 ** 30);
    await assert.rejects(
      install(sandboxOptions(limits, p.dir, join(p.worktree, "big"), { name: "one", quota: { entries: 64, bytes: 4 * 2 ** 30 } })),
      /past 4096 MiB/,
    );
    await fs.rm(sparse);
  });

  test("provenance reads nothing outside the visible directories or inside denied ones", async () => {
    const p = await projects();
    const head = await git(p.repo, "rev-parse", "HEAD");
    const fakeGitdir = join(p.secret, "gitdir");
    await fs.mkdir(fakeGitdir);
    await fs.writeFile(join(fakeGitdir, "HEAD"), `${head}\n`);
    const sub = join(p.worktree, "sub");
    await fs.mkdir(sub);
    await fs.writeFile(join(sub, ".git"), `gitdir: ${fakeGitdir}\n`);
    const limits = await sourceLimits(p.worktree, p.visible, []);
    const outsideEntry = await install(sandboxOptions(limits, p.dir, await binary(join(sub, "probe"), "x\n")));
    assert.equal(outsideEntry.git, undefined);

    const linkedHead = join(p.repo, ".git/worktrees/feature/HEAD");
    await fs.rm(linkedHead);
    await fs.writeFile(join(p.secret, "HEAD"), `${head}\n`);
    await fs.symlink(join(p.secret, "HEAD"), linkedHead);
    const viaLink = await install(sandboxOptions(limits, p.dir, await binary(join(p.worktree, "probe2"), "x\n")));
    assert.equal(viaLink.git?.commit, undefined);

    const denied = await sourceLimits(p.worktree, p.visible, [join(p.repo, ".git")]);
    const deniedEntry = await install(sandboxOptions(denied, p.dir, await binary(join(p.worktree, "probe3"), "x\n"), { cwd: p.worktree }));
    assert.equal(deniedEntry.git, undefined);
  });
});

describe("directory and log hygiene", () => {
  test("DEV_BIN must be private to this user", async () => {
    const { dir } = await scratch();
    await fs.mkdir(dir, { mode: 0o775 });
    await fs.chmod(dir, 0o775);
    await assert.rejects(ensureDir(dir), /must not be writable by group or others/);
    await assert.rejects(ensureDir("/tmp/a:b"), /without ':' or '..'/);
    await assert.rejects(ensureDir("/tmp/a/../b"), /without ':' or '..'/);
  });

  test("list names its size-only check", async () => {
    const { dir, work } = await scratch();
    await install(options(dir, await binary(join(work, "drift"), "12\n")));
    await fs.chmod(join(dir, "dev-drift"), 0o755);
    await fs.appendFile(join(dir, "dev-drift"), "more");
    assert.equal((await list(dir)).entries[0]?.state, "size-differs");
  });

  test("the server log rotates under its limit", async () => {
    const { work } = await scratch();
    const path = join(work, "dev-bin.log");
    const log = fileLog(path, 200);
    for (let index = 0; index < 20; index++) log({ event: "refused", index });
    assert.ok((await fs.stat(path)).size <= 200);
    assert.ok((await fs.stat(`${path}.1`)).size <= 200);
  });
});

describe("cli refusals", () => {
  test("remove takes only a dev-* name, never a path", async () => {
    const { dir, work } = await scratch();
    await fs.mkdir(dir, { recursive: true });
    const sentinel = join(dir, "..", "sentinel");
    await fs.writeFile(sentinel, "keep");
    await fs.writeFile(join(work, "dev-sentinel"), "keep");
    for (const name of ["../sentinel", "dev-../sentinel", "x/../../sentinel", sentinel, join(work, "dev-sentinel"), "dev-a/b"]) {
      const result = await run(process.execPath, [CLI, "remove", name], { env: { ...process.env, DEV_BIN: dir, AGENT_SANDBOX_INSTANCE: "" } })
        .then(() => assert.fail(`removed ${name}`), (error: { code: number; stderr: string }) => error);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /invalid name/);
    }
    assert.equal(await fs.readFile(sentinel, "utf8"), "keep");
    assert.equal(await fs.readFile(join(work, "dev-sentinel"), "utf8"), "keep");
  });

  test("a sandbox can't ask for --allow-shadow, and DEV_BIN can't hold ':' or '..'", async () => {
    const { dir, work } = await scratch();
    const source = await binary(join(work, "x"), "x\n");
    const shadow = await run(process.execPath, [CLI, "install", source, "--allow-shadow"], {
      env: { ...process.env, DEV_BIN: dir, AGENT_SANDBOX_INSTANCE: "agent-sandbox-x" },
    }).then(() => assert.fail("allowed"), (error: { code: number; stderr: string }) => error);
    assert.equal(shadow.stderr, `dev-bin: --allow-shadow is host-only; ask Tohru to run: dev-bin install ${source} --allow-shadow\n`);
    for (const bad of [`${dir}:/usr/bin`, `${dir}/../elsewhere`]) {
      const result = await run(process.execPath, [CLI, "install", source], { env: { ...process.env, DEV_BIN: bad, AGENT_SANDBOX_INSTANCE: "" } })
        .then(() => assert.fail("accepted"), (error: { code: number; stderr: string }) => error);
      assert.match(result.stderr, /without ':' or '..'/);
    }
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

  test("copies only from the sandbox's own worktree, records the sandbox and never allows shadowing", async () => {
    const p = await projects();
    const head = await git(p.worktree, "rev-parse", "HEAD");
    await fs.mkdir(join(p.repo, "target/release"), { recursive: true });
    await binary(join(p.repo, "target/release/goose-grep"), "shared target\n");
    await binary(join(p.worktree, "local-tool"), "local\n");
    await binary(join(p.worktree, "shadow"), "shadow\n");
    await binary(join(p.path, "dev-shadow"), "#!/bin/sh\n");
    await binary(join(p.other, "foreign"), "other sandbox's\n");
    await binary(join(p.secret, "id_ed25519"), "PRIVATE KEY\n", 0o600);
    await fs.symlink(join(p.secret, "id_ed25519"), join(p.worktree, "key-link"));
    await fs.symlink(join(p.worktree, "local-tool"), join(p.worktree, "inside-link"));
    await fs.symlink(p.secret, join(p.worktree, "secrets-dir"));

    const socket = join(p.work, "dev-bin.sock");
    const logs: Record<string, unknown>[] = [];
    const server = await serve({
      socket,
      dir: p.dir,
      sandbox: "agent-sandbox-feature-1",
      worktree: p.worktree,
      visible: p.visible,
      deny: [],
      shadowDirs: [p.path],
      log: (record) => logs.push(record),
    });
    try {
      assert.equal((await fs.stat(socket)).mode & 0o777, 0o600);

      const local = await request(socket, { op: "install", path: join(p.worktree, "local-tool"), cwd: p.worktree });
      assert.ok(local.ok, JSON.stringify(local));
      assert.equal(local.entry.name, "dev-local-tool");
      assert.deepEqual(local.entry.installedBy, { kind: "sandbox", sandbox: "agent-sandbox-feature-1", owner: p.repo });
      assert.equal(local.entry.git?.commit, head);

      const shared = await request(socket, { op: "install", path: join(p.repo, "target/release/goose-grep"), cwd: p.worktree });
      assert.ok(shared.ok, JSON.stringify(shared));
      assert.equal(shared.entry.git?.worktree, p.worktree);

      const shadowed = await request(socket, { op: "install", path: join(p.worktree, "shadow"), allowShadow: true });
      assert.equal(shadowed.ok, false);
      assert.match((shadowed as { error: string }).error, /would shadow/);

      const leaks = [join(p.other, "foreign"), join(p.secret, "id_ed25519"), join(p.worktree, "secrets-dir/id_ed25519"), join(p.worktree, "key-link")];
      for (const path of leaks) {
        assert.deepEqual(await request(socket, { op: "install", path, name: "leak" }), { ok: false, error: `${path} is outside this sandbox's worktree` });
      }
      const link = await request(socket, { op: "install", path: join(p.worktree, "inside-link") });
      assert.match((link as { error: string }).error, /is a symlink/);
      assert.equal((await request(socket, { op: "install", path: "relative" })).ok, false);
      assert.equal((await request(socket, { op: "remove", path: join(p.worktree, "local-tool") })).ok, false);

      const burst = await Promise.all(Array.from({ length: 6 }, () => request(socket, { op: "install", path: join(p.worktree, "local-tool") })));
      assert.ok(burst.every((reply) => reply.ok));

      assert.deepEqual(Object.keys(await manifest(p.dir)).sort(), ["dev-goose-grep", "dev-local-tool"]);
      assert.ok(!(await fs.readdir(p.dir)).includes("dev-leak"));
      assert.ok(logs.some((record) => record["event"] === "refused"));
    } finally {
      server.close();
    }
  });

  test("requests from clients that hang up while an install waits are capped and dropped", async () => {
    const p = await projects();
    await binary(join(p.worktree, "tool"), "tool\n");
    const socket = join(p.work, "flood.sock");
    const logs: Record<string, unknown>[] = [];
    const server = await serve({ socket, dir: p.dir, sandbox: "flood", worktree: p.worktree, visible: p.visible, deny: [], shadowDirs: [], log: (record) => logs.push(record) });
    await fs.mkdir(p.dir, { recursive: true });
    const locker = spawn("flock", ["-x", join(p.dir, ".dev-bin.lock"), "cat"], { stdio: ["pipe", "pipe", "ignore"] });
    try {
      locker.stdin.write("held\n");
      await once(locker.stdout, "data");
      const hangUp = async (body: Record<string, unknown>) => {
        const client = connect(socket);
        client.on("error", () => undefined);
        client.resume();
        await once(client, "connect");
        client.end(`${JSON.stringify(body)}\n`);
        await once(client, "close");
      };
      await hangUp({ op: "install", path: join(p.worktree, "tool") });
      for (let index = 0; index < 40; index++) await hangUp({ op: "unknown", padding: "x".repeat(60_000) });
      await sleep(100);
      const busy = logs.filter((record) => String(record["error"]).includes("too many installs are waiting"));
      assert.ok(busy.length >= 40 - 8, `${busy.length} refused`);

      locker.stdin.end();
      await once(locker, "close");
      for (let wait = 0; wait < 100 && !logs.some((record) => record["event"] === "installed"); wait++) {
        await sleep(50);
      }
      const later = await request(socket, { op: "install", path: join(p.worktree, "tool") });
      assert.ok(later.ok, JSON.stringify(later));
      assert.ok(!logs.some((record) => record["error"] === "unknown op"), "a hung-up request still ran");
      assert.equal(logs.filter((record) => record["event"] === "installed").length, 2);
    } finally {
      locker.kill();
      server.close();
    }
  });
});
