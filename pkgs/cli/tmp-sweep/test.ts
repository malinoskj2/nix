import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const TMP_SWEEP = path.resolve(process.argv[2]);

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

function fixture(orcaJson = '{"ok":true,"result":{"worktrees":[]}}') {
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
  fs.writeFileSync(path.join(base, "repos.json"), JSON.stringify({ ok: true, result: { repos: [{ id: "proj-id", path: main }] } }));
  fs.writeFileSync(
    path.join(base, "list.json"),
    JSON.stringify({ ok: true, result: { truncated: false, worktrees: [{ path: repo, repoId: "proj-id" }] } }),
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

interface Sweep {
  status: number | null;
  lines: string[];
  output: string;
  seconds: number;
}

function runTool(f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}): Sweep {
  const started = Date.now();
  // The address-space limit and the timeout turn a runaway or a hang into a failed test.
  const r = spawnSync("bash", ["-c", 'ulimit -v 4194304; exec timeout --kill-after=5 120 "$@"', "_", TMP_SWEEP, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: f.base,
      TMP_SWEEP_REQUIRE_NFS: "0",
      TMP_SWEEP_NOW: new Date(NOW).toISOString(),
      ORCA_CLI_COMMAND: f.orca,
      ...env,
    },
  });
  return { status: r.status, lines: r.stdout.split("\n"), output: r.stdout + r.stderr, seconds: (Date.now() - started) / 1000 };
}

function sweep(f: Fixture, env: NodeJS.ProcessEnv = {}): Sweep {
  return runTool(f, ["--yes", "--root", f.root, "--archive-root", f.archive], env);
}

function dryRun(f: Fixture): Sweep {
  return runTool(f, ["--dry-run", "--root", f.root, "--archive-root", f.archive]);
}

/** A PATH whose safe-git runs `script` before the sweep's given look at the tracked files. */
function beforeTrackedCheck(f: Fixture, call: number, script: string): NodeJS.ProcessEnv {
  const [bash, real] = execFileSync("bash", ["-c", "command -v bash safe-git"], { encoding: "utf8" }).trim().split("\n");
  const bin = path.join(f.base, "bin");
  const calls = path.join(f.base, "calls");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "safe-git"),
    `#!${bash}\nif [[ " $* " == *" ls-files "* ]]; then echo >>'${calls}'; if [[ $(wc -l <'${calls}') == ${call} ]]; then\n${script}\nfi; fi\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  return { PATH: `${bin}:${process.env.PATH}` };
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
  const dry = dryRun(f);
  assert.equal(dry.status, 0);
  assert.deepEqual(fs.readdirSync(f.repo, { recursive: true }).sort(), before);
  assert.deepEqual(fs.readdirSync(f.archive), []);
  assert.ok(!fs.existsSync(path.join(f.base, ".local/state/tmp-sweep/log")));
  assert.ok(dry.lines.some((l) => l.includes(": eligible")));
  const real = sweep(f);
  assert.equal(real.status, 0);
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
    const dry = dryRun(f);
    assert.equal(dry.status, 0);
    assert.ok(dry.lines.some((l) => l.includes(`keep ${seat}:`) && l.includes("Permission denied") && l.includes(overlay)));
    assert.ok(!dry.lines.some((l) => l.includes(`archive ${seat}`) || l.includes(`delete cache ${seat}/`)));
    assert.ok(dry.lines.some((l) => l.includes(`archive ${f.tmp}/shots`)));
    assert.ok(dry.lines.some((l) => l.includes(`delete cache ${other}/.tmp/.pytest_cache`)));
    assert.ok(fs.existsSync(sibling) && fs.existsSync(junk));
    assert.deepEqual(fs.readdirSync(f.archive), []);

    const real = sweep(f);
    assert.equal(real.status, 0);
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
    const s = sweep(f);
    assert.equal(s.status, 0);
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
    const s = sweep(f);
    assert.equal(s.status, 0);
    assert.ok(s.lines.some((l) => l.startsWith(`keep ${f.tmp}:`) && l.includes("Permission denied")));
    assert.ok(!fs.existsSync(safe));
  } finally {
    fs.chmodSync(f.tmp, 0o700);
  }
  assert.ok(fs.existsSync(kept));
});

test("an unexpected scan error fails the run without hiding later plans", () => {
  const f = fixture();
  stale(f);
  const s = runTool(f, ["--dry-run", "--root", path.join(f.root, "x".repeat(256)), "--root", f.root, "--archive-root", f.archive]);
  assert.equal(s.status, 1);
  assert.ok(s.lines.some((l) => l.includes("error ") && l.includes("File name too long")));
  assert.ok(s.lines.some((l) => l.includes(`archive ${f.tmp}/shots`)));
});

test("deletes only real caches and archives the rest of what is stale", () => {
  const f = fixture();
  populate(f);
  assert.equal(sweep(f).status, 0);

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
  assert.equal(sweep(f).status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), "inner repository data");
});

test("preserves an aged tagged cache containing an asset named in tracked configuration", () => {
  const f = fixture("not json");
  put(path.join(f.repo, "config"), "asset=.tmp/artifacts/sample.dat", 0);
  git(f.repo, "add", "config");
  put(path.join(f.tmp, "artifacts/CACHEDIR.TAG"), TAG, 90);
  const file = put(path.join(f.tmp, "artifacts/sample.dat"), "referenced asset", 90);
  assert.equal(sweep(f).status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), "referenced asset");
});

test("a checkout pinned with a marker in .tmp is left alone", () => {
  const f = fixture();
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  put(path.join(f.tmp, "__pycache__/a.pyc"), "old", 45);
  put(path.join(f.tmp, ".tmp-sweep-keep"), "", 45);
  ageTree(f.tmp, 45);
  assert.equal(sweep(f).status, 0);
  assert.ok(exists(f, "shots/old.png") && exists(f, "__pycache__/a.pyc"));
});

test("archiving waits for a live Orca agent and for a readable Orca", () => {
  for (const json of ['{"ok":true,"result":{"worktrees":[{"path":"REPO","liveTerminalCount":1}]}}', "not json"]) {
    const f = fixture(json);
    put(path.join(f.tmp, "shots/old.png"), "old", 45);
    ageTree(path.join(f.tmp, "shots"), 45);
    assert.equal(sweep(f).status, 0);
    assert.ok(exists(f, "shots/old.png"));
    assert.deepEqual(fs.readdirSync(f.archive), []);
  }
});

test("keeps originals when the archive root is not NFS or not a plain path", () => {
  const f = fixture();
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  ageTree(path.join(f.tmp, "shots"), 45);
  const s = sweep(f, { TMP_SWEEP_REQUIRE_NFS: "1" });
  assert.equal(s.status, 0);
  assert.ok(s.lines.some((l) => l.includes("not eligible")));
  const linked = path.join(f.base, "archive-link");
  fs.symlinkSync(f.archive, linked);
  const t = runTool(f, ["--yes", "--root", f.root, "--archive-root", linked]);
  assert.equal(t.status, 0);
  assert.ok(t.lines.some((l) => l.includes("is not a plain directory path")));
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
  const s = sweep(f);
  assert.equal(s.status, 1);
  assert.ok(exists(f, "shots/old.png"));
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("an ancestor swapped for a symlink before removal deletes nothing outside .tmp", () => {
  const f = fixture();
  put(path.join(f.tmp, "parent/__pycache__/x.pyc"), "cache", 10);
  ageTree(path.join(f.tmp, "parent"), 10);
  const outside = path.join(f.base, "outside");
  put(path.join(outside, "__pycache__/valuable"), "keep", 0);
  const parent = path.join(f.tmp, "parent");
  const s = sweep(f, beforeTrackedCheck(f, 2, `mv '${parent}' '${f.tmp}/saved'; ln -s '${outside}' '${parent}'`));
  assert.equal(s.status, 1);
  assert.ok(fs.existsSync(path.join(outside, "__pycache__/valuable")));
});

test("keeps entries whose content changes or that become tracked during the transfer", () => {
  const f = fixture();
  const changed = put(path.join(f.tmp, "a/changed.bin"), "old!", 45);
  const staged = put(path.join(f.tmp, "a/staged.bin"), "old!", 45);
  const same = put(path.join(f.tmp, "a/same.bin"), "old!", 45);
  ageTree(path.join(f.tmp, "a"), 45);
  const s = sweep(
    f,
    beforeTrackedCheck(f, 2, `printf 'NEW!' >'${changed}'; touch -d @${(NOW - 45 * DAY) / 1000} '${changed}'; git -C '${f.repo}' add -f .tmp/a/staged.bin`),
  );
  assert.equal(s.status, 0);
  assert.equal(fs.readFileSync(changed, "utf8"), "NEW!");
  assert.ok(fs.existsSync(staged));
  assert.ok(!fs.existsSync(same));
  assert.ok(s.lines.some((l) => l.includes("content differs from the archive")));
  assert.ok(s.lines.some((l) => l.includes("tracked by git")));
});

test("keeps a folder that got a name that isn't UTF-8 during the transfer, and says why", () => {
  const f = fixture();
  const kept = put(path.join(f.tmp, "a/b/old.bin"), "old!", 45);
  const beside = put(path.join(f.tmp, "a/beside.bin"), "old!", 45);
  ageTree(path.join(f.tmp, "a"), 45);
  const s = sweep(f, beforeTrackedCheck(f, 2, `touch "$(printf '%s/late\\377' '${path.dirname(kept)}')"`));
  assert.equal(s.status, 0);
  assert.ok(fs.existsSync(kept));
  assert.ok(!fs.existsSync(beside));
  assert.ok(s.lines.some((l) => l.startsWith("kept .tmp/a/b: holds 'late")), s.output);
});

test("an emptied folder that can't be removed fails the run", () => {
  const f = fixture();
  const held = path.join(f.tmp, "a/b");
  put(path.join(held, "old.bin"), "old!", 45);
  ageTree(path.join(f.tmp, "a"), 45);
  const s = sweep(f, beforeTrackedCheck(f, 2, `chmod 555 '${path.dirname(held)}'`));
  fs.chmodSync(path.dirname(held), 0o755);
  assert.equal(s.status, 1);
  assert.ok(fs.existsSync(held));
  assert.ok(s.lines.some((l) => l.includes(".tmp/a/b: Permission denied")), s.output);
});

test("keeps originals when the transfer fails", () => {
  const f = fixture();
  put(path.join(f.tmp, "shots/old.png"), "old", 45);
  ageTree(path.join(f.tmp, "shots"), 45);
  fs.writeFileSync(path.join(f.archive, "proj"), "not a directory");
  const s = sweep(f);
  assert.equal(s.status, 1);
  assert.ok(s.lines.some((l) => l.includes("originals kept")));
  assert.ok(exists(f, "shots/old.png"));
});

test("a refused command line changes nothing", () => {
  const f = fixture();
  stale(f);
  const where = ["--root", f.root, "--archive-root", f.archive];
  for (const args of [
    [],
    where,
    ["--dry-run", "--yes", ...where],
    ["--yes", "--junk-days", "x", ...where],
    ["--yes", "--bogus", ...where],
    ["--root", "--dry-run"],
    ["--yes", "--root", f.root, "--archive-root", "--dry-run"],
    ["--yes", "--root", f.root, "--archive-root"],
    ["--yes", "--archive-days", "--dry-run", ...where],
    ["--yes", "--root", "", "--archive-root", f.archive],
    ["--yes", ...where, "extra"],
  ]) {
    assert.equal(runTool(f, args).status, 2, args.join(" "));
    assert.ok(exists(f, "shots/old.png"), args.join(" "));
  }
});

test("a root that isn't there fails the run, unless it's a default one", () => {
  const f = fixture();
  const s = runTool(f, ["--dry-run", "--root", path.join(f.base, "gone")]);
  assert.equal(s.status, 1);
  assert.ok(s.lines.some((l) => l.includes("gone: No such file or directory")));
  assert.equal(runTool(f, ["--dry-run", "--archive-root", f.archive], { HOME: f.archive }).status, 0);
});

test("archives an entry of thousands of files, each as its bytes hash", () => {
  const f = fixture();
  const dir = path.join(f.tmp, "many/with a fairly long directory name to fill the listing/and another level below it");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 9000; i++) fs.writeFileSync(path.join(dir, `file number ${i} of the stale entry.txt`), `${i}\n`);
  put(path.join(dir, "empty"), "", 45);
  put(path.join(dir, "big.bin"), "0123456789abcdef".repeat(200_000), 45);
  put(path.join(dir, `${"n".repeat(200)} é.txt`), "long name", 45);
  fs.symlinkSync("t".repeat(300), path.join(dir, "long-link"));
  const hashes = execFileSync("bash", ["-c", `cd '${f.repo}' && find .tmp/many -type f -exec sha256sum -- {} + | LC_ALL=C sort`], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  // After the hashing, since reading a file can update its access time.
  ageTree(path.join(f.tmp, "many"), 45);
  const s = sweep(f);
  assert.equal(s.status, 0, s.output.slice(-2000));
  assert.ok(!exists(f, "many"), s.output.slice(-2000));
  const manifest = fs.readdirSync(archiveDir(f)).find((n) => n.endsWith(".manifest.tsv"));
  const rows = fs.readFileSync(path.join(archiveDir(f), manifest ?? ""), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  const files = rows.map((l) => l.split("\t")).filter((c) => c[2] === "file");
  const listed = files.map((c) => `${c[4]}  ${c[1]}\n`);
  assert.deepEqual(listed.sort(), hashes.split("\n").filter(Boolean).map((l) => `${l}\n`).sort());
  const tar = fs.readdirSync(archiveDir(f)).find((n) => n.endsWith(".tar.zst")) ?? "";
  const sum = execFileSync("sha256sum", [path.join(archiveDir(f), tar)], { encoding: "utf8" }).slice(0, 64);
  assert.ok(fs.readFileSync(path.join(archiveDir(f), manifest ?? ""), "utf8").startsWith(`# archive\t${tar}\tsha256=${sum}\n# extraction root\t${f.repo}\n`));
});

test("an unfinished agent without a recent update no longer holds its checkout", () => {
  for (const [days, kept] of [[1, true], [45, false]] as const) {
    const agent = { state: "working", updatedAt: NOW - days * DAY };
    const f = fixture(JSON.stringify({ ok: true, result: { worktrees: [{ path: "REPO", liveTerminalCount: 0, agents: [agent] }] } }));
    stale(f);
    assert.equal(sweep(f).status, 0);
    assert.equal(exists(f, "shots/old.png"), kept, `${days} days`);
  }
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
  assert.equal(sweep(f).status, 0);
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
  sweep(f).status;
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
  assert.equal(sweep(f).status, 0);
  assert.ok(!exists(f, "shots"), "stale entry archived");
  assert.deepEqual(archivedUnder(f), ["proj"]);
});

test("names a checkout Orca doesn't record, or records twice, after itself", () => {
  for (const worktrees of [[], [{ path: "REPO", repoId: "proj-id" }, { path: "REPO", repoId: "other-id" }]]) {
    const f = fixture();
    stale(f);
    fs.writeFileSync(
      path.join(f.base, "repos.json"),
      JSON.stringify({ ok: true, result: { repos: [{ id: "proj-id", path: f.main }, { id: "other-id", path: "/x/other" }] } }),
    );
    fs.writeFileSync(
      path.join(f.base, "list.json"),
      JSON.stringify({ ok: true, result: { worktrees } }).replaceAll("REPO", f.repo),
    );
    assert.equal(sweep(f).status, 0);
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
    const r = sweep(f);
    assert.notEqual(r.status, 124, `the sweep hung on ${file}`);
    assert.equal(r.status, 1, `${file}: ${r.output}`);
    assert.ok(exists(f, "shots/old.png"), "nothing archived from a refused checkout");
    assert.deepEqual(archivedUnder(f), []);
  }
});

test("a FIFO .gitattributes stops checking its checkout after the first git timeout", () => {
  const f = fixture();
  for (const name of ["a", "b", "c", "d", "e", "f"]) {
    put(path.join(f.tmp, `${name}/old.png`), "old", 45);
    ageTree(path.join(f.tmp, name), 45);
  }
  execFileSync("mkfifo", [path.join(f.repo, ".gitattributes")]);
  const r = sweep(f, { TMP_SWEEP_GIT_TIMEOUT: "2" });
  assert.equal(r.status, 0, r.output);
  assert.equal(r.output.match(/timed out/g)?.length, 1, r.output);
  assert.match(r.output, new RegExp(`keep ${f.repo}: safe-git: git grep timed out`));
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
    JSON.stringify({ ok: true, result: { truncated: false, worktrees: [...filler, { path: f.repo, repoId: "proj-id" }] } }),
  );
  assert.ok(fs.statSync(path.join(f.base, "list.json")).size > 2 * 1024 * 1024);
  const s = sweep(f);
  assert.equal(s.status, 0);
  assert.deepEqual(archivedUnder(f), ["proj"]);
  assert.ok(!s.lines.some((l) => l.includes("repository names")));

  const g = fixture();
  stale(g);
  fs.writeFileSync(path.join(g.base, "repos.json"), "not json");
  const t = sweep(g);
  assert.equal(t.status, 0);
  assert.deepEqual(archivedUnder(g), ["wt"]);
  assert.equal(t.lines.filter((l) => l.includes("cannot read Orca's repository names")).length, 1);
});

test("a git timeout after the archive is written counts as a failure and keeps the originals", () => {
  const f = fixture();
  stale(f);
  const s = sweep(f, beforeTrackedCheck(f, 2, "echo 'safe-git: git ls-files timed out after 2s' >&2; exit 128"));
  assert.equal(s.status, 1);
  assert.ok(s.lines.some((l) => /^error archiving .*originals kept beside .*\.tar\.zst: .*timed out/.test(l)), s.output);
  assert.ok(s.lines.some((l) => l.startsWith(`keep ${f.repo}: `)));
  assert.ok(exists(f, "shots/old.png"));
});
