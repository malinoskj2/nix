import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseArgs, Sweeper } from "./tmp-sweep.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
}

function put(file: string, content: string, ageDays: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  age(file, ageDays);
}

function age(p: string, ageDays: number): void {
  const t = new Date(NOW - ageDays * DAY);
  fs.lutimesSync(p, t, t);
}

function ageTree(p: string, ageDays: number): void {
  for (const name of fs.readdirSync(p, { recursive: true }) as string[]) age(path.join(p, name), ageDays);
  age(p, ageDays);
}

function fixture() {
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
  put(path.join(repo, "outside-old.png"), "keep", 90);
  const tmp = path.join(repo, ".tmp");
  put(path.join(tmp, "e2e/test-results/run/trace.zip"), "old junk", 10);
  put(path.join(tmp, "fresh/test-results/a.txt"), "young junk", 2);
  put(path.join(tmp, "pkg/__pycache__/m.pyc"), "old pyc", 8);
  put(path.join(tmp, "cargo/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55", 9);
  put(path.join(tmp, "shots/old.png"), "old shot", 45);
  put(path.join(tmp, "recent.png"), "recent", 3);
  put(path.join(tmp, "notes/plan.md"), "tracked", 60);
  put(path.join(tmp, "notes/scratch.md"), "untracked beside tracked", 60);
  put(path.join(tmp, "old-report.md"), "report", 40);
  fs.symlinkSync(path.join(repo, "outside-old.png"), path.join(tmp, "link-out"));
  git(repo, "add", "-f", ".tmp/notes/plan.md");
  git(repo, "commit", "-qm", "notes");
  ageTree(path.join(tmp, "e2e"), 10);
  ageTree(path.join(tmp, "pkg"), 8);
  ageTree(path.join(tmp, "cargo"), 9);
  ageTree(path.join(tmp, "shots"), 45);
  ageTree(path.join(tmp, "notes"), 60);
  age(path.join(tmp, "link-out"), 50);
  return { base, root, archive, repo, tmp };
}

function options(f: ReturnType<typeof fixture>, extra: string[] = []) {
  const opts = parseArgs(["--root", f.root, "--archive-root", f.archive, ...extra], {
    HOME: f.base,
    TMP_SWEEP_REQUIRE_NFS: "0",
    TMP_SWEEP_NOW: new Date(NOW).toISOString(),
  });
  return opts;
}

function snapshot(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).sort();
}

test("dry run changes nothing and logs nothing", () => {
  const f = fixture();
  const before = snapshot(f.repo);
  const s = new Sweeper(options(f, ["--dry-run"]));
  assert.equal(s.run(), 0);
  assert.deepEqual(snapshot(f.repo), before);
  assert.deepEqual(fs.readdirSync(f.archive), []);
  assert.ok(!fs.existsSync(path.join(f.base, ".local/state/tmp-sweep/log")));
  assert.ok(s.lines.some((l) => l.includes("delete junk") && l.includes("e2e/test-results")));
  assert.ok(s.lines.some((l) => l.includes("would archive")));
});

test("deletes old junk, archives stale entries and keeps the rest", () => {
  const f = fixture();
  const s = new Sweeper(options(f));
  assert.equal(s.run(), 0);

  assert.ok(!fs.existsSync(path.join(f.tmp, "e2e/test-results")));
  assert.ok(!fs.existsSync(path.join(f.tmp, "pkg/__pycache__")));
  assert.ok(!fs.existsSync(path.join(f.tmp, "cargo")));
  assert.ok(fs.existsSync(path.join(f.tmp, "fresh/test-results/a.txt")), "young junk kept");
  assert.ok(fs.existsSync(path.join(f.tmp, "recent.png")), "recent file kept");
  assert.ok(fs.existsSync(path.join(f.tmp, "notes/plan.md")), "tracked file kept");
  assert.ok(fs.existsSync(path.join(f.tmp, "notes/scratch.md")), "entry holding tracked files kept");
  assert.ok(!fs.existsSync(path.join(f.tmp, "shots")), "stale entry archived");
  assert.ok(!fs.existsSync(path.join(f.tmp, "old-report.md")));
  assert.ok(!fs.lstatSync(path.join(f.tmp), { throwIfNoEntry: false })?.isSymbolicLink());
  assert.ok(fs.existsSync(path.join(f.repo, "outside-old.png")), "files outside .tmp untouched");
  assert.ok(!fs.existsSync(path.join(f.tmp, "link-out")), "stale symlink archived, not followed");

  const dest = path.join(f.archive, "proj", "tmp-sweep", "wt");
  const files = fs.readdirSync(dest).sort();
  assert.equal(files.length, 2);
  const archive = files.find((n) => n.endsWith(".tar.zst"))!;
  const manifest = fs.readFileSync(path.join(dest, files.find((n) => n.endsWith(".manifest.tsv"))!), "utf8");
  assert.match(manifest, /sha256=[0-9a-f]{64}/);
  assert.match(manifest, /\.tmp\/shots\/old\.png\tfile\t8\t/);
  const members = execFileSync("tar", ["--zstd", "-tf", path.join(dest, archive)], { encoding: "utf8" });
  assert.match(members, /^\.tmp\/shots\/old\.png$/m);
  assert.match(members, /^\.tmp\/old-report\.md$/m);
  assert.match(members, /^\.tmp\/link-out$/m);
  assert.doesNotMatch(members, /notes|recent|fresh/);

  const log = fs.readFileSync(path.join(f.base, ".local/state/tmp-sweep/log"), "utf8");
  assert.match(log, /archived to/);
  assert.match(log, /delete junk/);
});

test("keeps originals when the archive root is not NFS", () => {
  const f = fixture();
  const opts = options(f);
  opts.requireNfs = true;
  assert.equal(new Sweeper(opts).run(), 0);
  assert.ok(fs.existsSync(path.join(f.tmp, "shots/old.png")));
  assert.ok(!fs.existsSync(path.join(f.tmp, "e2e/test-results")), "junk still cleaned");
  assert.deepEqual(fs.readdirSync(f.archive), []);
});

test("keeps originals when the transfer fails", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.archive, "proj"), "not a directory");
  const s = new Sweeper(options(f));
  assert.equal(s.run(), 1);
  assert.ok(s.lines.some((l) => l.includes("originals kept")));
  assert.ok(fs.existsSync(path.join(f.tmp, "shots/old.png")));
});

test("rejects bad arguments", () => {
  assert.throws(() => parseArgs(["--junk-days", "x"], { HOME: "/h" }));
  assert.deepEqual(parseArgs([], { HOME: "/h" }).roots, ["/h/orca/workspaces", "/h/projects"]);
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "tmp-sweep.ts"), "--bogus"]);
  assert.equal(r.status, 2);
});
