import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DEPTH = 3;
const SKIP_WALK = new Set(["node_modules", ".git", "target", ".tmp"]);
const JUNK_DIRS = new Set([
  "test-results",
  "playwright-report",
  "blob-report",
  "e2e-results",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".vite",
  ".turbo",
  ".parcel-cache",
]);
const JUNK_FILE = /(^|\.)trace\.zip$|\.pyc$/;

const USAGE = `Usage: tmp-sweep [--dry-run] [--root <dir>]... [--archive-root <dir>]
                 [--junk-days <n>] [--archive-days <n>]

Cleans the .tmp/ directory of every Git checkout found up to ${MAX_DEPTH} levels below
each root (default ~/orca/workspaces and ~/projects):

- deletes regenerable junk (test-results, Playwright reports and traces,
  __pycache__, tool caches, directories holding a CACHEDIR.TAG) untouched for
  --junk-days (default 7);
- archives every other top-level .tmp/ entry untouched for --archive-days
  (default 30) to <archive-root>/<repo>/tmp-sweep/<checkout>/ (default
  /mnt/media3/agent) as a .tar.zst with a manifest beside it, then removes the
  originals. Archiving runs only when the archive root is on a mounted NFS share.

Nothing tracked by Git and nothing outside .tmp/ is touched, and symlinks are
never followed. Each run's actions are appended to
$XDG_STATE_HOME/tmp-sweep/log (default ~/.local/state/tmp-sweep/log); a dry run
prints them without changing anything.`;

export interface Options {
  dryRun: boolean;
  roots: string[];
  archiveRoot: string;
  junkDays: number;
  archiveDays: number;
  logFile: string;
  stagingDir: string;
  requireNfs: boolean;
  now: number;
}

interface Entry {
  rel: string;
  size: number;
  mtimeMs: number;
  type: "file" | "dir" | "link";
}

export class Sweeper {
  readonly lines: string[] = [];
  private readonly opts: Options;
  constructor(opts: Options) {
    this.opts = opts;
  }

  log(line: string): void {
    const text = `${this.opts.dryRun ? "[dry-run] " : ""}${line}`;
    this.lines.push(text);
    console.log(text);
  }

  run(): number {
    let failures = 0;
    for (const repo of this.repos()) {
      try {
        failures += this.sweepRepo(repo);
      } catch (error) {
        failures++;
        this.log(`error ${repo}: ${(error as Error).message}`);
      }
    }
    this.log(`done: ${failures} failure(s)`);
    if (!this.opts.dryRun) this.writeLog();
    return failures === 0 ? 0 : 1;
  }

  private writeLog(): void {
    fs.mkdirSync(path.dirname(this.opts.logFile), { recursive: true });
    const stamp = new Date(this.opts.now).toISOString();
    fs.appendFileSync(this.opts.logFile, this.lines.map((l) => `${stamp} ${l}\n`).join(""));
  }

  repos(): string[] {
    const found: string[] = [];
    const walk = (dir: string, depth: number): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      if (entries.some((e) => e.name === ".git")) {
        found.push(dir);
        return;
      }
      if (depth >= MAX_DEPTH) return;
      for (const e of entries) {
        if (e.isDirectory() && !SKIP_WALK.has(e.name)) walk(path.join(dir, e.name), depth + 1);
      }
    };
    for (const root of this.opts.roots) {
      const st = lstatOrNull(root);
      if (st?.isDirectory()) walk(root, 0);
    }
    return found.sort();
  }

  private sweepRepo(repo: string): number {
    const tmp = path.join(repo, ".tmp");
    const st = lstatOrNull(tmp);
    if (!st?.isDirectory()) return 0;
    const tracked = trackedUnderTmp(repo);
    if (tracked === null) {
      this.log(`skip ${repo}: git ls-files failed`);
      return 1;
    }
    const isProtected = (rel: string): boolean =>
      tracked.some((t) => t === rel || t.startsWith(`${rel}/`));

    const junkCutoff = this.opts.now - this.opts.junkDays * DAY_MS;
    const removedJunk = new Set<string>();
    for (const rel of findJunk(tmp)) {
      const abs = path.join(tmp, rel);
      if (newestMtime(abs) > junkCutoff) continue;
      if (isProtected(rel)) {
        this.log(`keep ${abs}: tracked by git`);
        continue;
      }
      this.log(`delete junk ${abs} (${formatBytes(totalSize(abs))})`);
      if (!this.opts.dryRun) removeInside(tmp, abs);
      removedJunk.add(rel);
    }

    const archiveCutoff = this.opts.now - this.opts.archiveDays * DAY_MS;
    const units: string[] = [];
    for (const name of fs.readdirSync(tmp).sort()) {
      if (removedJunk.has(name)) continue;
      const abs = path.join(tmp, name);
      if (newestMtime(abs) > archiveCutoff) continue;
      if (isProtected(name)) this.log(`keep ${abs}: holds files tracked by git`);
      else units.push(name);
    }
    if (units.length === 0) return 0;
    return this.archive(repo, tmp, units);
  }

  private archive(repo: string, tmp: string, units: string[]): number {
    const repoName = mainRepoName(repo);
    const checkout = path.basename(repo);
    const destDir = path.join(this.opts.archiveRoot, repoName, "tmp-sweep", checkout);
    const snapshot = new Map(units.map((u) => [u, listTree(path.join(tmp, u))]));
    const bytes = [...snapshot.values()].flat().reduce((n, e) => n + e.size, 0);
    for (const u of units) this.log(`archive ${path.join(tmp, u)}`);
    if (this.opts.dryRun) {
      this.log(`would archive ${units.length} entr(ies), ${formatBytes(bytes)}, to ${destDir}/`);
      return 0;
    }
    if (!this.archiveRootReady()) {
      this.log(`skip archiving ${tmp}: ${this.opts.archiveRoot} is not a mounted NFS share`);
      return 0;
    }

    const stamp = new Date(this.opts.now).toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
    fs.mkdirSync(this.opts.stagingDir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(this.opts.stagingDir, `${repoName}-${checkout}-`));
    try {
      const base = uniqueBase(destDir, `${stamp}`);
      const archive = path.join(staging, `${base}.tar.zst`);
      const manifest = path.join(staging, `${base}.manifest.tsv`);
      const members = units.map((u) => path.join(".tmp", u));
      run("tar", ["-I", "zstd -3 -T4", "-cf", archive, "-C", repo, "--", ...members]);
      fs.writeFileSync(manifest, this.manifest(repo, tmp, snapshot, archive));
      fs.mkdirSync(destDir, { recursive: true });
      run("rsync", ["-a", "--partial", archive, manifest, `${destDir}/`]);
      this.log(`archived to ${path.join(destDir, `${base}.tar.zst`)}`);
    } catch (error) {
      this.log(`archive failed for ${tmp}, originals kept: ${(error as Error).message}`);
      return 1;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }

    for (const u of units) {
      const abs = path.join(tmp, u);
      if (sameTree(snapshot.get(u) ?? [], listTree(abs))) {
        removeInside(tmp, abs);
        this.log(`removed ${abs}`);
      } else {
        this.log(`kept ${abs}: changed while archiving`);
      }
    }
    return 0;
  }

  private manifest(repo: string, tmp: string, snapshot: Map<string, Entry[]>, archive: string): string {
    const rows = [
      `# archive\t${path.basename(archive)}\tsha256=${sha256(archive)}`,
      `# extraction root\t${repo}`,
      "# original path\tarchive member\ttype\tsize\tmtime\tsha256",
    ];
    for (const [unit, entries] of snapshot) {
      for (const e of entries) {
        const abs = path.join(tmp, unit, e.rel);
        const member = path.join(".tmp", unit, e.rel);
        const hash = e.type === "file" ? sha256(abs) : "-";
        rows.push([abs, member, e.type, e.size, new Date(e.mtimeMs).toISOString(), hash].join("\t"));
      }
    }
    return `${rows.join("\n")}\n`;
  }

  private archiveRootReady(): boolean {
    if (!this.opts.requireNfs) return lstatOrNull(this.opts.archiveRoot)?.isDirectory() ?? false;
    try {
      fs.statSync(this.opts.archiveRoot);
    } catch {
      return false;
    }
    return /^nfs/.test(mountFsType(this.opts.archiveRoot) ?? "");
  }
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function trackedUnderTmp(repo: string): string[] | null {
  const r = spawnSync("git", ["-C", repo, "ls-files", "-z", "--", ".tmp"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  return r.stdout
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replace(/^\.tmp\//, ""));
}

function findJunk(tmp: string): string[] {
  const junk: string[] = [];
  const walk = (rel: string): void => {
    for (const e of fs.readdirSync(path.join(tmp, rel), { withFileTypes: true })) {
      const child = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        if (JUNK_DIRS.has(e.name) || fs.existsSync(path.join(tmp, child, "CACHEDIR.TAG"))) junk.push(child);
        else walk(child);
      } else if (e.isFile() && JUNK_FILE.test(e.name)) {
        junk.push(child);
      }
    }
  };
  walk("");
  return junk;
}

function listTree(abs: string): Entry[] {
  const out: Entry[] = [];
  const visit = (p: string, rel: string): void => {
    const st = fs.lstatSync(p);
    const type = st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "file";
    out.push({ rel, size: type === "file" ? st.size : 0, mtimeMs: st.mtimeMs, type });
    if (type === "dir") {
      for (const name of fs.readdirSync(p).sort()) visit(path.join(p, name), rel ? path.join(rel, name) : name);
    }
  };
  visit(abs, "");
  return out;
}

function newestMtime(abs: string): number {
  return listTree(abs).reduce((m, e) => Math.max(m, e.mtimeMs), 0);
}

function totalSize(abs: string): number {
  return listTree(abs).reduce((n, e) => n + e.size, 0);
}

function sameTree(a: Entry[], b: Entry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((e, i) => {
    const o = b[i];
    return e.rel === o.rel && e.type === o.type && e.size === o.size && e.mtimeMs === o.mtimeMs;
  });
}

function removeInside(tmp: string, abs: string): void {
  const rel = path.relative(tmp, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`refusing to remove ${abs}`);
  fs.rmSync(abs, { recursive: true, force: true });
}

function mainRepoName(repo: string): string {
  const r = spawnSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  });
  const common = r.status === 0 ? r.stdout.trim() : "";
  return common ? path.basename(path.dirname(common)) : path.basename(repo);
}

function uniqueBase(destDir: string, base: string): string {
  let candidate = base;
  for (let i = 1; fs.existsSync(path.join(destDir, `${candidate}.tar.zst`)); i++) candidate = `${base}-${i}`;
  return candidate;
}

function sha256(file: string): string {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(1 << 20);
  const fd = fs.openSync(file, "r");
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function run(cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} exited ${r.status}: ${(r.stderr || "").trim().slice(-500)}`);
}

function mountFsType(target: string): string | null {
  const real = fs.realpathSync(target);
  let best: { point: string; type: string } | null = null;
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const fields = line.split(" ");
    const sep = fields.indexOf("-");
    if (sep < 0) continue;
    const point = fields[4].replace(/\\040/g, " ");
    const inside = real === point || real.startsWith(point === "/" ? "/" : `${point}/`);
    if (inside && (!best || point.length >= best.point.length)) best = { point, type: fields[sep + 1] };
  }
  return best?.type ?? null;
}

function formatBytes(n: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Options {
  const home = env.HOME ?? os.homedir();
  const state = env.XDG_STATE_HOME || path.join(home, ".local/state");
  const cache = env.XDG_CACHE_HOME || path.join(home, ".cache");
  const opts: Options = {
    dryRun: false,
    roots: [],
    archiveRoot: "/mnt/media3/agent",
    junkDays: 7,
    archiveDays: 30,
    logFile: path.join(state, "tmp-sweep/log"),
    stagingDir: path.join(cache, "tmp-sweep"),
    requireNfs: env.TMP_SWEEP_REQUIRE_NFS !== "0",
    now: env.TMP_SWEEP_NOW ? Date.parse(env.TMP_SWEEP_NOW) : Date.now(),
  };
  const days = (v: string | undefined): number => {
    if (!v || !/^\d+$/.test(v)) throw new Error(USAGE);
    return Number(v);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--root" && argv[i + 1]) opts.roots.push(path.resolve(argv[++i]));
    else if (a === "--archive-root" && argv[i + 1]) opts.archiveRoot = path.resolve(argv[++i]);
    else if (a === "--junk-days") opts.junkDays = days(argv[++i]);
    else if (a === "--archive-days") opts.archiveDays = days(argv[++i]);
    else throw new Error(USAGE);
  }
  if (opts.roots.length === 0) opts.roots = [path.join(home, "orca/workspaces"), path.join(home, "projects")];
  return opts;
}

if (import.meta.main) {
  if (process.argv.includes("-h") || process.argv.includes("--help")) {
    console.log(USAGE);
    process.exit(0);
  }
  let opts: Options;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
  process.exit(new Sweeper(opts).run());
}
