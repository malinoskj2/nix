import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseArgs, Sweeper } from "./tmp-sweep.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const TAG = "Signature: 8a477f597d28d172789f06886806bc55\n";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
}

function age(p: string, ageDays: number): void {
  const t = new Date(NOW - ageDays * DAY);
  fs.lutimesSync(p, t, t);
}

function ageTree(p: string, ageDays: number): void {
  for (const name of fs.readdirSync(p, { recursive: true }) as string[]) age(path.join(p, name), ageDays);
  age(p, ageDays);
}

function put(file: string, content: string, ageDays: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  age(file, ageDays);
  return file;
}

function fixture(orcaJson = '{"result":{"worktrees":[]}}') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tmp-sweep-"));
  const root = path.join(base, "workspaces");
  const archive = path.join(base, "archive");
  fs.mkdirSync(archive);
  const main = path.join(base, "repos", "proj");
  fs.mkdirSync(main, { recursive: true });
  git(main, "init", "-q");
  put(path.join(main, "README"), "x", 0);
  git(main, "add", "README");
  git(main, "commit", "-qm", "init");
  const repo = path.join(root, "proj", "wt");
  git(main, "worktree", "add", "-q", "-b", "wt", repo);
  const orca = path.join(base, "orca");
  fs.writeFileSync(path.join(base, "orca.json"), orcaJson.replaceAll("REPO", repo));
  fs.writeFileSync(path.join(base, "repos.json"), JSON.stringify({ result: { repos: [{ id: "proj-id", path: main }] } }));
  fs.writeFileSync(
    path.join(base, "list.json"),
    JSON.stringify({ result: { truncated: false, worktrees: [{ path: repo, repoId: "proj-id" }] } }),
  );
  fs.writeFileSync(
    orca,
    `#!/bin/sh\ncd '${base}'\ncase "$1 $2" in\n"repo list") cat repos.json ;;\n"worktree list") cat list.json ;;\n*) cat orca.json ;;\nesac\n`,
    { mode: 0o755 },
  );
  const tmp = path.join(repo, ".tmp");
  fs.mkdirSync(tmp);
  return { base, root, archive, main, repo, tmp, orca };
}

type Fixture = ReturnType<typeof fixture>;

function options(f: Fixture, extra: string[] = []) {
  return parseArgs(["--root", f.root, "--archive-root", f.archive, ...extra], {
    HOME: f.base,
    TMP_SWEEP_REQUIRE_NFS: "0",
    TMP_SWEEP_NOW: new Date(NOW).toISOString(),
    ORCA_CLI_COMMAND: f.orca,
  });
}

function populate(f: Fixture): void {
  put(path.join(f.repo, "outside-old.png"), "keep", 90);
  put(path.join(f.tmp, "pkg/__pycache__/m.pyc"), "old pyc", 8);
  put(path.join(f.tmp, "pkg/mod.py"), "source", 40);
  put(path.join(f.tmp, "cargo/CACHEDIR.TAG"), TAG, 9);
  put(path.join(f.tmp, "cargo/debug/bin"), "binary", 9);
  put(path.join(f.tmp, "fake/CACHEDIR.TAG"), "not a cache declaration", 40);
  put(path.join(f.tmp, "fake/valuable.png"), "valuable", 40);
  put(path.join(f.tmp, "e2e/test-results/run/trace.zip"), "evidence", 40);
  put(path.join(f.tmp, "fresh/__pycache__/a.pyc"), "young cache", 2);
  put(path.join(f.tmp, "shots/old.png"), "old shot", 45);
  put(path.join(f.tmp, "recent.png"), "recent", 3);
  put(path.join(f.tmp, "notes/plan.md"), "tracked", 60);
  put(path.join(f.tmp, "notes/scratch.md"), "untracked beside tracked", 60);
  put(path.join(f.tmp, "pinned/ref.png"), "reference", 60);
  put(path.join(f.tmp, "pinned/.tmp-sweep-keep"), "", 60);
  put(path.join(f.tmp, "named.png"), "used by the app", 60);
  put(path.join(f.repo, "app.txt"), "loads .tmp/named.png", 0);
  put(path.join(f.tmp, "nested/test-results/source.txt"), "tracked in nested", 60);
  put(path.join(f.tmp, "nested/__pycache__/x.pyc"), "nested cache", 60);
  git(path.join(f.tmp, "nested"), "init", "-q");
  git(path.join(f.tmp, "nested"), "add", "test-results/source.txt");
  fs.symlinkSync(path.join(f.repo, "outside-old.png"), path.join(f.tmp, "link-out"));
  git(f.repo, "add", "-f", ".tmp/notes/plan.md", "app.txt");
  git(f.repo, "commit", "-qm", "notes");
  for (const [dir, days] of [
    ["pkg", 40],
    ["cargo", 9],
    ["fake", 40],
    ["e2e", 40],
    ["shots", 45],
    ["notes", 60],
    ["pinned", 60],
    ["nested", 60],
  ] as const) {
    ageTree(path.join(f.tmp, dir), days);
  }
  age(path.join(f.tmp, "pkg/__pycache__/m.pyc"), 8);
  age(path.join(f.tmp, "link-out"), 50);
}

function archiveDir(f: Fixture): string {
  return path.join(f.archive, "proj", "tmp-sweep", "wt");
}

function members(f: Fixture): string {
  const dest = archiveDir(f);
  const tar = fs.readdirSync(dest).find((n) => n.endsWith(".tar.zst"));
  assert.ok(tar, "archive written");
  return execFileSync("tar", ["--zstd", "-tf", path.join(dest, tar)], { encoding: "utf8" });
}

function exists(f: Fixture, rel: string): boolean {
  return fs.lstatSync(path.join(f.tmp, rel), { throwIfNoEntry: false }) !== undefined;
}

function strip(lines: string[]): string[] {
  return lines.map((l) => l.replace(/^\[dry-run\] /, "")).filter((l) => !/^(?:archived|removed|done)/.test(l));
}

test("dry run changes nothing and plans what the real run does", () => {
  const f = fixture();
  populate(f);
  const before = fs.readdirSync(f.repo, { recursive: true }).sort();
  const dry = new Sweeper(options(f, ["--dry-run"]));
  assert.equal(dry.run(), 0);
  assert.deepEqual(fs.readdirSync(f.repo, { recursive: true }).sort(), before);
  assert.deepEqual(fs.readdirSync(f.archive), []);
  assert.ok(!fs.existsSync(path.join(f.base, ".local/state/tmp-sweep/log")));
  assert.ok(dry.lines.some((l) => l.includes(": eligible")));
  const real = new Sweeper(options(f));
  assert.equal(real.run(), 0);
  assert.deepEqual(strip(dry.lines), strip(real.lines));
});

test("an unreadable private overlay keeps the whole unit and its caches, even in a dry run", () => {
  const f = fixture();
  const seat = path.join(f.tmp, "seat");
  const overlay = path.join(seat, "work/work");
  const hidden = put(path.join(overlay, "private"), "private", 60);
  const cache = put(path.join(seat, "__pycache__/old.pyc"), "cache", 60);
  const sibling = put(path.join(f.tmp, "shots/old.png"), "old", 60);
  const other = path.join(f.root, "proj/zz");
  git(f.main, "worktree", "add", "-q", "-b", "zz", other);
  const junk = put(path.join(other, ".tmp/.pytest_cache/old"), "old", 60);

  fs.chmodSync(overlay, 0);
  try {
    const dry = new Sweeper(options(f, ["--dry-run"]));
    assert.equal(dry.run(), 0);
    assert.ok(dry.lines.some((l) => l.includes(`keep ${seat}:`) && l.includes("EACCES") && l.includes(overlay)));
    assert.ok(!dry.lines.some((l) => l.includes(`archive ${seat}`) || l.includes(`delete cache ${seat}/`)));
    assert.ok(dry.lines.some((l) => l.includes(`archive ${f.tmp}/shots`)));
    assert.ok(dry.lines.some((l) => l.includes(`delete cache ${other}/.tmp/.pytest_cache`)));
    assert.ok(fs.existsSync(sibling) && fs.existsSync(junk));
    assert.deepEqual(fs.readdirSync(f.archive), []);

    const real = new Sweeper(options(f));
    assert.equal(real.run(), 0);
    assert.deepEqual(strip(real.lines), strip(dry.lines));
    assert.ok(!fs.existsSync(sibling) && !fs.existsSync(junk));
    assert.doesNotMatch(members(f), /seat/);
  } finally {
    fs.chmodSync(overlay, 0o700);
  }
  assert.ok(fs.existsSync(cache) && fs.existsSync(hidden));
});

test("an unreadable cache tag discards descendant caches already scanned", () => {
  const f = fixture();
  const tag = put(path.join(f.tmp, "build/CACHEDIR.TAG"), TAG, 60);
  const child = put(path.join(f.tmp, "build/sub/__pycache__/old.pyc"), "cache", 60);
  fs.chmodSync(tag, 0);
  try {
    const s = new Sweeper(options(f));
    assert.equal(s.run(), 0);
    assert.ok(s.lines.some((l) => l.includes(`keep ${f.tmp}/build:`) && l.includes(tag)));
    assert.ok(fs.existsSync(child));
    assert.deepEqual(fs.readdirSync(f.archive), []);
  } finally {
    fs.chmodSync(tag, 0o600);
  }
});

test("an unreadable .tmp keeps its checkout and lets the next one run", () => {
  const f = fixture();
  const kept = put(path.join(f.tmp, "__pycache__/old.pyc"), "old", 60);
  const other = path.join(f.root, "proj/zz");
  git(f.main, "worktree", "add", "-q", "-b", "zz", other);
  const safe = put(path.join(other, ".tmp/__pycache__/old.pyc"), "old", 60);
  fs.chmodSync(f.tmp, 0);
  try {
    const s = new Sweeper(options(f));
    assert.equal(s.run(), 0);
    assert.ok(s.lines.some((l) => l.startsWith(`keep ${f.tmp}:`) && l.includes("EACCES")));
    assert.ok(!fs.existsSync(safe));
  } finally {
    fs.chmodSync(f.tmp, 0o700);
  }
  assert.ok(fs.existsSync(kept));
});

test("an unexpected scan error fails the run without hiding later plans", () => {
  const f = fixture();
  stale(f);
  const opts = options(f, ["--dry-run"]);
  opts.roots.unshift(path.join(f.root, "x".repeat(256)));
  const s = new Sweeper(opts);
  assert.equal(s.run(), 1);
  assert.ok(s.lines.some((l) => l.includes("error ") && l.includes("ENAMETOOLONG")));
  assert.ok(s.lines.some((l) => l.includes(`archive ${f.tmp}/shots`)));
});

test("deletes only real caches and archives the rest of what is stale", () => {
  const f = fixture();
  populate(f);
  assert.equal(new Sweeper(options(f)).run(), 0);

  assert.ok(!exists(f, "pkg/__pycache__"), "old __pycache__ deleted");
  assert.ok(exists(f, "pkg/mod.py"), "an entry whose cache was used recently stays");
  assert.ok(!exists(f, "cargo"), "valid CACHEDIR.TAG directory deleted");
  assert.ok(exists(f, "fresh/__pycache__/a.pyc"), "young cache kept");
  assert.ok(exists(f, "recent.png"));
  assert.ok(exists(f, "notes/plan.md") && exists(f, "notes/scratch.md"), "entry holding tracked files kept");
  assert.ok(exists(f, "pinned/ref.png"), "pinned entry kept");
  assert.ok(exists(f, "named.png"), "entry named in a tracked file kept");
  assert.ok(exists(f, "nested/test-results/source.txt"), "nested checkout kept");
  assert.ok(exists(f, "nested/__pycache__/x.pyc"), "nothing deleted inside a nested checkout");
  assert.ok(fs.existsSync(path.join(f.repo, "outside-old.png")), "files outside .tmp untouched");
  for (const gone of ["shots", "fake", "e2e", "link-out"]) assert.ok(!exists(f, gone), `${gone} archived`);

  const list = members(f);
  for (const m of [".tmp/shots/old.png", ".tmp/fake/valuable.png", ".tmp/e2e/test-results/run/trace.zip", ".tmp/link-out"]) {
    assert.match(list, new RegExp(`^${m.replaceAll(".", String.raw`\.`)}$`, "m"));
  }
  assert.doesNotMatch(list, /notes|recent|fresh|pinned|named|nested|__pycache__/);
  const manifestName = fs.readdirSync(archiveDir(f)).find((n) => n.endsWith(".manifest.tsv"));
  assert.ok(manifestName);
  const manifest = fs.readFileSync(path.join(archiveDir(f), manifestName), "utf8");
  assert.match(manifest, /sha256=[0-9a-f]{64}/);
  assert.match(manifest, /\.tmp\/shots\/old\.png\tfile\t8\t[0-9a-f]{64}/);
  const log = fs.readFileSync(path.join(f.base, ".local/state/tmp-sweep/log"), "utf8");
  assert.match(log, /archived to/);
  assert.match(log, /delete cache/);
});

test("preserves tracked cache files when .tmp itself is a Git checkout", () => {
  const f = fixture("not json");
  git(f.tmp, "init", "-q");
  const file = put(path.join(f.tmp, ".pytest_cache/tracked"), "inner repository data", 90);
  git(f.tmp, "add", "-f", ".pytest_cache/tracked");
  age(file, 90);
  assert.equal(new Sweeper(options(f)).run(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), "inner repository data");
});

test("preserves an aged tagged cache containing an asset named in tracked configuration", () => {
  const f = fixture("not json");
  put(path.join(f.repo, "config"), "asset=.tmp/artifacts/sample.dat", 0);
  git(f.repo, "add", "config");
  put(path.join(f.tmp, "artifacts/CACHEDIR.TAG"), TAG, 90);
  const file = put(path.join(f.tmp, "artifacts/sample.dat"), "referenced asset", 90);
  assert.equal(new Sweeper(options(f)).run(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), "referenced asset");
});

test("a checkout pinned with a marker in .tmp is left alone", () => {
  const f = fixture();
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  put(path.join(f.tmp, "__pycache__/a.pyc"), "old", 45);
  put(path.join(f.tmp, ".tmp-sweep-keep"), "", 45);
  ageTree(f.tmp, 45);
  assert.equal(new Sweeper(options(f)).run(), 0);
  assert.ok(exists(f, "shots/old.png") && exists(f, "__pycache__/a.pyc"));
});

test("archiving waits for a live Orca agent and for a readable Orca", () => {
  for (const json of ['{"result":{"worktrees":[{"path":"REPO","liveTerminalCount":1}]}}', "not json"]) {
    const f = fixture(json);
    put(path.join(f.tmp, "shots/old.png"), "old", 45);
    ageTree(path.join(f.tmp, "shots"), 45);
    assert.equal(new Sweeper(options(f)).run(), 0);
    assert.ok(exists(f, "shots/old.png"));
    assert.deepEqual(fs.readdirSync(f.archive), []);
  }
});

test("keeps originals when the archive root is not NFS or not a plain path", () => {
  const f = fixture();
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  ageTree(path.join(f.tmp, "shots"), 45);
  const nfs = options(f);
  nfs.requireNfs = true;
  const s = new Sweeper(nfs);
  assert.equal(s.run(), 0);
  assert.ok(s.lines.some((l) => l.includes("not eligible")));
  const linked = options(f);
  linked.archiveRoot = path.join(f.base, "archive-link");
  fs.symlinkSync(f.archive, linked.archiveRoot);
  assert.equal(new Sweeper(linked).run(), 0);
  assert.ok(exists(f, "shots/old.png"));
  assert.deepEqual(fs.readdirSync(f.archive), []);
});

test("refuses a destination that leaves the archive root through a symlink", () => {
  const f = fixture();
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  ageTree(path.join(f.tmp, "shots"), 45);
  const elsewhere = path.join(f.base, "local");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(f.archive, "proj"));
  const s = new Sweeper(options(f));
  assert.equal(s.run(), 1);
  assert.ok(exists(f, "shots/old.png"));
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("an ancestor swapped for a symlink before removal deletes nothing outside .tmp", () => {
  const f = fixture();
  put(path.join(f.tmp, "parent/__pycache__/x.pyc"), "cache", 10);
  ageTree(path.join(f.tmp, "parent"), 10);
  const outside = path.join(f.base, "outside");
  put(path.join(outside, "__pycache__/valuable"), "keep", 0);
  const s = new Sweeper(options(f));
  const log = s.log.bind(s);
  s.log = (line: string): void => {
    log(line);
    if (line.startsWith("delete cache ")) {
      fs.renameSync(path.join(f.tmp, "parent"), path.join(f.tmp, "saved"));
      fs.symlinkSync(outside, path.join(f.tmp, "parent"));
    }
  };
  assert.equal(s.run(), 1);
  assert.ok(fs.existsSync(path.join(outside, "__pycache__/valuable")));
});

test("keeps entries whose content changes or that become tracked during the transfer", () => {
  const f = fixture();
  const changed = put(path.join(f.tmp, "a/changed.bin"), "old!", 45);
  const staged = put(path.join(f.tmp, "a/staged.bin"), "old!", 45);
  const same = put(path.join(f.tmp, "a/same.bin"), "old!", 45);
  ageTree(path.join(f.tmp, "a"), 45);
  const s = new Sweeper(options(f));
  const log = s.log.bind(s);
  s.log = (line: string): void => {
    log(line);
    if (line.startsWith("archived to ")) {
      fs.writeFileSync(changed, "NEW!");
      age(changed, 45);
      git(f.repo, "add", "-f", ".tmp/a/staged.bin");
    }
  };
  assert.equal(s.run(), 0);
  assert.equal(fs.readFileSync(changed, "utf8"), "NEW!");
  assert.ok(fs.existsSync(staged));
  assert.ok(!fs.existsSync(same));
  assert.ok(s.lines.some((l) => l.includes("content differs from the archive")));
  assert.ok(s.lines.some((l) => l.includes("tracked by git")));
});

test("keeps originals when the transfer fails", () => {
  const f = fixture();
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  ageTree(path.join(f.tmp, "shots"), 45);
  fs.writeFileSync(path.join(f.archive, "proj"), "not a directory");
  const s = new Sweeper(options(f));
  assert.equal(s.run(), 1);
  assert.ok(s.lines.some((l) => l.includes("originals kept")));
  assert.ok(exists(f, "shots/old.png"));
});

test("rejects bad arguments", () => {
  assert.throws(() => parseArgs(["--junk-days", "x"], { HOME: "/h" }));
  assert.deepEqual(parseArgs([], { HOME: "/h" }).roots, ["/h/orca/workspaces", "/h/projects"]);
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "tmp-sweep.ts"), "--bogus"]);
  assert.equal(r.status, 2);
});

const PLANT = process.env["SAFE_GIT_PLANT"] ?? new URL("../safe-git/plant.sh", import.meta.url).pathname;

function plant(fn: string, ...args: string[]): void {
  execFileSync("bash", ["-c", `source "$1"; ${fn} "\${@:2}"`, "_", PLANT, ...args], { stdio: "ignore" });
}

test("runs nothing a worktree or its main checkout configures", () => {
  const f = fixture();
  populate(f);
  const main = path.join(f.base, "repos", "proj");
  const marker = path.join(f.base, "marker");
  plant("plant_hostile", main, f.repo, marker);
  assert.equal(new Sweeper(options(f)).run(), 0);
  assert.ok(!fs.existsSync(marker), "a planted program ran");
  assert.ok(exists(f, "notes/plan.md"), "tracked entry kept");
  assert.ok(exists(f, "named.png"), "referenced entry kept");
  assert.ok(!exists(f, "shots"), "stale entry archived");
  assert.ok(fs.existsSync(path.join(archiveDir(f))), "archived under the main repository's name");
});

test("keeps everything in a worktree pointing at a git directory of its own", () => {
  const f = fixture();
  populate(f);
  const marker = path.join(f.base, "marker");
  plant("plant_gitdir", f.repo, path.join(f.base, "rogue"), marker);
  new Sweeper(options(f)).run();
  assert.ok(!fs.existsSync(marker), "a planted program ran");
  for (const kept of ["shots", "fake", "notes/plan.md"]) assert.ok(exists(f, kept), `${kept} kept`);
});

function stale(f: Fixture): void {
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  ageTree(path.join(f.tmp, "shots"), 45);
}

function archivedUnder(f: Fixture): string[] {
  return fs.readdirSync(f.archive);
}

test("names the archive after Orca's repository, not the checkout's .git pointer", () => {
  const f = fixture();
  stale(f);
  // A sandbox writes both checkouts, so it can make the worktree a valid-looking worktree of another.
  const other = path.join(f.base, "repos", "other");
  fs.mkdirSync(other, { recursive: true });
  git(other, "init", "-q");
  const admin = fs.readFileSync(path.join(f.repo, ".git"), "utf8").trim().replace(/^gitdir: /, "");
  const forged = path.join(other, ".git", "worktrees", "wt");
  fs.cpSync(admin, forged, { recursive: true });
  fs.writeFileSync(path.join(f.repo, ".git"), `gitdir: ${forged}\n`);
  const claimed = spawnSync("safe-git", ["--main-of", f.repo], { encoding: "utf8" });
  assert.equal(claimed.stdout.trim(), other, "the forged pointer passes safe-git's checks");
  assert.equal(new Sweeper(options(f)).run(), 0);
  assert.ok(!exists(f, "shots"), "stale entry archived");
  assert.deepEqual(archivedUnder(f), ["proj"]);
});

test("names a checkout Orca doesn't record, or records twice, after itself", () => {
  for (const worktrees of [[], [{ path: "REPO", repoId: "proj-id" }, { path: "REPO", repoId: "other-id" }]]) {
    const f = fixture();
    stale(f);
    fs.writeFileSync(
      path.join(f.base, "repos.json"),
      JSON.stringify({ result: { repos: [{ id: "proj-id", path: f.main }, { id: "other-id", path: "/x/other" }] } }),
    );
    fs.writeFileSync(
      path.join(f.base, "list.json"),
      JSON.stringify({ result: { worktrees } }).replaceAll("REPO", f.repo),
    );
    assert.equal(new Sweeper(options(f)).run(), 0);
    assert.deepEqual(archivedUnder(f), ["wt"]);
  }
});

test("a FIFO at a checkout's git files neither hangs the sweep nor loses anything", () => {
  const admin = (f: Fixture) => fs.readFileSync(path.join(f.repo, ".git"), "utf8").trim().replace(/^gitdir: /, "");
  for (const target of [
    (f: Fixture) => path.join(admin(f), "index"),
    (f: Fixture) => path.join(f.main, ".git", "packed-refs"),
    (f: Fixture) => path.join(f.main, ".git", "info", "exclude"),
    (f: Fixture) => path.join(admin(f), "gitdir"),
    (f: Fixture) => path.join(f.repo, ".git"),
  ]) {
    const f = fixture();
    stale(f);
    const file = target(f);
    fs.rmSync(file, { force: true });
    execFileSync("mkfifo", [file]);
    // The sweep runs in a child so a hang fails the test instead of blocking it.
    const r = spawnSync(
      "bash",
      ["-c", 'ulimit -v 4194304; exec timeout --kill-after=5 60 "$@"', "_", process.execPath, path.join(import.meta.dirname, "tmp-sweep.ts"),
        "--root", f.root, "--archive-root", f.archive],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: f.base, TMP_SWEEP_REQUIRE_NFS: "0", TMP_SWEEP_NOW: new Date(NOW).toISOString(), ORCA_CLI_COMMAND: f.orca },
      },
    );
    assert.notEqual(r.status, 124, `the sweep hung on ${file}`);
    assert.equal(r.status, 1, `${file}: ${r.stdout}${r.stderr}`);
    assert.ok(exists(f, "shots/old.png"), "nothing archived from a refused checkout");
    assert.deepEqual(archivedUnder(f), []);
  }
});

function sweepChild(f: Fixture, env: NodeJS.ProcessEnv = {}) {
  const started = Date.now();
  const r = spawnSync(
    "bash",
    ["-c", 'ulimit -v 4194304; exec timeout --kill-after=5 120 "$@"', "_", process.execPath, path.join(import.meta.dirname, "tmp-sweep.ts"),
      "--root", f.root, "--archive-root", f.archive],
    {
      encoding: "utf8",
      env: { ...process.env, HOME: f.base, TMP_SWEEP_REQUIRE_NFS: "0", TMP_SWEEP_NOW: new Date(NOW).toISOString(), ORCA_CLI_COMMAND: f.orca, ...env },
    },
  );
  return { ...r, seconds: (Date.now() - started) / 1000 };
}

test("a FIFO .gitattributes stops checking its checkout after the first git timeout", () => {
  const f = fixture();
  for (const name of ["a", "b", "c", "d", "e", "f"]) {
    put(path.join(f.tmp, `${name}/old.png`), "old", 45);
    ageTree(path.join(f.tmp, name), 45);
  }
  execFileSync("mkfifo", [path.join(f.repo, ".gitattributes")]);
  const r = sweepChild(f, { TMP_SWEEP_GIT_TIMEOUT: "2" });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(r.stdout.match(/timed out/g)?.length, 1, r.stdout);
  assert.match(r.stdout, new RegExp(`keep ${f.repo}: safe-git: git grep timed out`));
  assert.ok(r.seconds < 6 * 2, `the sweep waited out a timeout per entry (${r.seconds}s)`);
  for (const name of ["a", "b", "c", "d", "e", "f"]) assert.ok(exists(f, `${name}/old.png`), `${name} kept`);
  assert.deepEqual(archivedUnder(f), []);
});

test("reads Orca's names past the default output buffer, and says once when it can't", () => {
  const f = fixture();
  stale(f);
  const filler = Array.from({ length: 40_000 }, (_, i) => ({ path: `/nowhere/${"x".repeat(40)}/${i}`, repoId: "none" }));
  fs.writeFileSync(
    path.join(f.base, "list.json"),
    JSON.stringify({ result: { truncated: false, worktrees: [...filler, { path: f.repo, repoId: "proj-id" }] } }),
  );
  assert.ok(fs.statSync(path.join(f.base, "list.json")).size > 2 * 1024 * 1024);
  const s = new Sweeper(options(f));
  assert.equal(s.run(), 0);
  assert.deepEqual(archivedUnder(f), ["proj"]);
  assert.ok(!s.lines.some((l) => l.includes("repository names")));

  const g = fixture();
  stale(g);
  fs.writeFileSync(path.join(g.base, "repos.json"), "not json");
  const t = new Sweeper(options(g));
  assert.equal(t.run(), 0);
  assert.deepEqual(archivedUnder(g), ["wt"]);
  assert.equal(t.lines.filter((l) => l.includes("cannot read Orca's repository names")).length, 1);
});

test("a git timeout after the archive is written counts as a failure and keeps the originals", () => {
  const f = fixture();
  stale(f);
  const real = execFileSync("bash", ["-c", "command -v safe-git"], { encoding: "utf8" }).trim();
  const bin = path.join(f.base, "bin");
  const flag = path.join(f.base, "stall");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "safe-git"),
    `#!/bin/sh\nif [ -e '${flag}' ]; then echo 'safe-git: git ls-files timed out after 2s' >&2; exit 128; fi\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const s = new Sweeper(options(f));
    const log = s.log.bind(s);
    s.log = (line: string): void => {
      log(line);
      if (line.startsWith("archived to ")) fs.writeFileSync(flag, "");
    };
    assert.equal(s.run(), 1);
    assert.ok(s.lines.some((l) => /^error archiving .*originals kept beside .*\.tar\.zst: .*timed out/.test(l)), s.lines.join("\n"));
    assert.ok(s.lines.some((l) => l.startsWith(`keep ${f.repo}: `)));
  } finally {
    process.env.PATH = savedPath;
  }
  assert.ok(exists(f, "shots/old.png"));
});
