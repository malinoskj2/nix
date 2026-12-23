import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DEPTH = 3;
const SKIP_WALK = new Set(["node_modules", ".git", "target", ".tmp"]);
const CACHE_NAMES = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
const KEEP_MARKER = ".tmp-sweep-keep";
const HELPER = path.join(import.meta.dirname, "tmp-sweep-fs.py");
const MAX_OUTPUT = 64 * 1024 * 1024;
const ORCA_TIMEOUT_MS = 120_000;

const USAGE = `Usage: tmp-sweep [--dry-run] [--root <dir>]... [--archive-root <dir>]
                 [--junk-days <n>] [--archive-days <n>]

Cleans the .tmp/ directory of every Git checkout found up to ${MAX_DEPTH} levels below
each root (default ~/orca/workspaces and ~/projects):

- deletes caches (__pycache__, .pytest_cache, .mypy_cache, .ruff_cache and
  directories holding a valid CACHEDIR.TAG) untouched for --junk-days (default 7);
- archives every other top-level .tmp/ entry untouched (modified or read) for
  --archive-days (default 30) to <archive-root>/<repo>/tmp-sweep/<checkout>/
  (default /mnt/media3/agent) as a .tar.zst with a manifest beside it, then
  removes only the files whose content matches the archive. <repo> is the
  name of the repository Orca records the checkout under, or the checkout's
  own name when Orca records it under none or several.

Never touched: anything tracked by Git or named in a tracked file, nested Git
checkouts, entries holding a ${KEEP_MARKER} file (one in .tmp/ itself pins the
whole checkout), and anything outside .tmp/. If inspection fails anywhere in a
top-level entry, the whole entry and its caches are kept. Nothing is archived
from a checkout with a live Orca terminal or unfinished agent, when Orca can't be read, or when
the archive root isn't a mounted NFS share. The rest of a checkout is kept once
git times out there, as it does on a FIFO a sandbox planted. Each run's actions
are appended to $XDG_STATE_HOME/tmp-sweep/log (default ~/.local/state/tmp-sweep/log);
a dry run prints the same plan without changing anything.`;

export interface Options {
  dryRun: boolean;
  roots: string[];
  archiveRoot: string;
  junkDays: number;
  archiveDays: number;
  logFile: string;
  stagingDir: string;
  requireNfs: boolean;
  orca: string;
  gitTimeout: number;
  now: number;
}

interface Planned {
  rel: string;
  id: string;
  bytes: number;
  newest: number;
}

interface RepoPlan {
  repo: string;
  tmp: string;
  tmpId: string;
  caches: Planned[];
  units: Planned[];
}

interface Scan {
  id: string;
  newest: number;
  bytes: number;
  pinned: string | null;
  caches: Planned[];
}

// Git stalled in a checkout; every later git call there would wait out the same timeout.
class GitTimeout extends Error {}

type Target = { ok: true; dev: number } | { ok: false; reason: string };

interface OrcaWorktree {
  path: string;
  liveTerminalCount?: number;
  agents?: { state: string }[];
}

export class Sweeper {
  readonly lines: string[] = [];
  private readonly opts: Options;
  private failures = 0;

  constructor(opts: Options) {
    this.opts = opts;
  }

  log(line: string): void {
    const text = `${this.opts.dryRun ? "[dry-run] " : ""}${line}`;
    this.lines.push(text);
    process.stdout.write(`${text}\n`);
  }

  fail(line: string): void {
    this.failures++;
    this.log(`error ${line}`);
  }

  run(): number {
    const live = this.liveCheckouts();
    const names = live === null ? new Map<string, string>() : this.repoNames();
    for (const repo of this.repos()) {
      try {
        const plan = this.plan(repo, live);
        if (plan) this.execute(plan, names.get(repo) ?? path.basename(repo));
      } catch (error) {
        if (!(error instanceof GitTimeout)) throw error;
        this.log(`keep ${repo}: ${error.message}`);
      }
    }
    this.log(`done: ${this.failures} failure(s)`);
    if (!this.opts.dryRun) this.writeLog();
    return this.failures === 0 ? 0 : 1;
  }

  private writeLog(): void {
    fs.mkdirSync(path.dirname(this.opts.logFile), { recursive: true });
    const stamp = new Date(this.opts.now).toISOString();
    fs.appendFileSync(this.opts.logFile, this.lines.map((l) => `${stamp} ${l}\n`).join(""));
  }

  repos(): string[] {
    const found: string[] = [];
    const walk = (dir: string, depth: number): void => {
      const entries = this.inspect(dir, () => fs.readdirSync(dir, { withFileTypes: true }));
      if (!entries) return;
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
      if (this.inspect(root, () => lstatOrNull(root))?.isDirectory()) walk(root, 0);
    }
    return found.sort();
  }

  private inspect<T>(entry: string, read: () => T): T | null {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof Error) || !("syscall" in error) || !("code" in error)) throw error;
      const reason = `keep ${entry}: ${error.message}`;
      if (error.code === "EACCES" || error.code === "EPERM") this.log(reason);
      else this.fail(reason);
      return null;
    }
  }

  // Checkouts where Orca shows a live terminal or unfinished agent, or null when Orca can't be read.
  private liveCheckouts(): Set<string> | null {
    const r = this.orca(["worktree", "ps", "--json", "--limit", "1000"]);
    let parsed: unknown = null;
    if (r.status === 0) {
      try {
        parsed = JSON.parse(r.stdout);
      } catch (error) {
        this.log(`orca output unreadable: ${(error as Error).message}`);
      }
    }
    const worktrees = orcaWorktrees(parsed);
    if (!worktrees) {
      this.log("archiving disabled: cannot read Orca's worktree list");
      return null;
    }
    const busy = worktrees.filter(
      (w) => (w.liveTerminalCount ?? 0) > 0 || (w.agents ?? []).some((a) => a.state !== "done"),
    );
    return new Set(busy.map((w) => w.path));
  }

  // The main repository's name for each checkout Orca records under exactly one repository. A
  // checkout's own .git pointer can't name it: a sandbox writes both it and the repository it
  // would claim.
  private repoNames(): Map<string, string> {
    const names = new Map<string, string>();
    const repos = this.orcaJson(["repo", "list", "--json"]);
    const list = this.orcaJson(["worktree", "list", "--json", "--limit", "100000"]);
    if (
      !isRecord(repos?.result) ||
      !Array.isArray(repos.result.repos) ||
      !isRecord(list?.result) ||
      list.result.truncated === true ||
      !Array.isArray(list.result.worktrees)
    ) {
      this.log("cannot read Orca's repository names: archives are named after their checkouts");
      return names;
    }
    const repoPaths = new Map<string, string>();
    for (const r of repos.result.repos) {
      if (isRecord(r) && typeof r.id === "string" && typeof r.path === "string") repoPaths.set(r.id, r.path);
    }
    const claims = new Map<string, Set<string>>();
    for (const w of list.result.worktrees) {
      if (!isRecord(w) || typeof w.path !== "string" || typeof w.repoId !== "string") continue;
      const repoPath = repoPaths.get(w.repoId);
      if (repoPath === undefined) continue;
      claims.set(w.path, (claims.get(w.path) ?? new Set()).add(path.basename(repoPath)));
    }
    for (const [checkout, claimed] of claims) if (claimed.size === 1) names.set(checkout, [...claimed][0]);
    return names;
  }

  private orca(args: string[]): SpawnSyncReturns<string> {
    return spawnSync(this.opts.orca, args, {
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT,
      timeout: ORCA_TIMEOUT_MS,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  private orcaJson(args: string[]): Record<string, unknown> | null {
    const r = this.orca(args);
    if (r.status !== 0) return null;
    try {
      const parsed: unknown = JSON.parse(r.stdout);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  plan(repo: string, live: Set<string> | null): RepoPlan | null {
    const tmp = path.join(repo, ".tmp");
    const st = this.inspect(tmp, () => lstatOrNull(tmp));
    if (!st?.isDirectory()) return null;
    const names = this.inspect(tmp, () => fs.readdirSync(tmp));
    if (!names) return null;
    const pinned = pinReason(names);
    if (pinned) {
      this.log(`keep ${tmp}: ${pinned}`);
      return null;
    }
    const tracked = this.trackedUnderTmp(repo);
    if (tracked === null) {
      this.fail(`${repo}: git ls-files failed`);
      return null;
    }
    const plan: RepoPlan = { repo, tmp, tmpId: idOf(st), caches: [], units: [] };
    const archiving = this.archiveBlocker(repo, live);
    for (const name of names.sort()) this.planEntry(plan, name, tracked, archiving);
    return plan;
  }

  private planEntry(plan: RepoPlan, name: string, tracked: string[], archiving: string | null): void {
    const { repo, tmp } = plan;
    const junkCutoff = this.opts.now - this.opts.junkDays * DAY_MS;
    const archiveCutoff = this.opts.now - this.opts.archiveDays * DAY_MS;
    // Publish no candidates, even descendant caches, until the whole scan completes.
    const unit = this.inspect(path.join(tmp, name), () => scanEntry(tmp, name));
    if (!unit) return;
    const caches = unit.caches.filter((c) => c.newest <= junkCutoff && !isTracked(tracked, c.rel));
    if (caches.length === 0 && unit.newest > archiveCutoff) return;
    if (this.referenced(repo, name)) {
      this.log(`keep ${path.join(tmp, name)}: named in a tracked file`);
      return;
    }
    plan.caches.push(...caches);
    if (unit.newest > archiveCutoff) return;
    if (unit.caches.some((c) => c.rel === name)) return;
    const blocker = unit.pinned ?? (isTracked(tracked, name) ? "holds files tracked by git" : archiving);
    if (blocker) this.log(`keep ${path.join(tmp, name)}: ${blocker}`);
    else plan.units.push({ rel: name, id: unit.id, bytes: unit.bytes, newest: unit.newest });
  }

  private archiveBlocker(repo: string, live: Set<string> | null): string | null {
    if (live === null) return "Orca unreadable";
    return live.has(repo) ? "live Orca terminal or agent" : null;
  }

  execute(plan: RepoPlan, repoName: string): void {
    for (const c of plan.caches) this.removeCache(plan, c);
    if (plan.units.length > 0) this.archive(plan, repoName);
  }

  private removeCache(plan: RepoPlan, cache: Planned): void {
    const abs = path.join(plan.tmp, cache.rel);
    this.log(`delete cache ${abs} (${formatBytes(cache.bytes)})`);
    if (this.opts.dryRun) return;
    const tracked = this.trackedUnderTmp(plan.repo);
    if (tracked === null || isTracked(tracked, cache.rel)) {
      this.log(`kept ${abs}: tracked by git or index unreadable`);
      return;
    }
    const r = helper(["rm", plan.tmp, plan.tmpId, cache.rel, cache.id]);
    if (r.status !== 0) this.fail(`${abs}: ${r.stderr.trim()}`);
  }

  private archive(plan: RepoPlan, repoName: string): void {
    const relDest = path.join(repoName, "tmp-sweep", path.basename(plan.repo));
    const destDir = path.join(this.opts.archiveRoot, relDest);
    const bytes = plan.units.reduce((n, u) => n + u.bytes, 0);
    for (const u of plan.units) this.log(`archive ${path.join(plan.tmp, u.rel)}`);
    const target = this.archiveTarget();
    const eligibility = target.ok ? "eligible" : `not eligible (${target.reason})`;
    this.log(`archive ${plan.units.length} entr(ies), ${formatBytes(bytes)}, to ${destDir}/: ${eligibility}`);
    if (this.opts.dryRun || !target.ok) return;

    fs.mkdirSync(this.opts.stagingDir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(this.opts.stagingDir, `${repoName}-`));
    try {
      this.transfer(plan, staging, relDest, target.dev);
    } catch (error) {
      if (error instanceof GitTimeout) throw error;
      this.fail(`archiving ${plan.tmp}, originals kept: ${(error as Error).message}`);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  private transfer(plan: RepoPlan, staging: string, relDest: string, dev: number): void {
    const base = new Date(this.opts.now).toISOString().replaceAll(/[-:]/g, "").replace(/\..*/, "");
    const archive = path.join(staging, `${base}.tar.zst`);
    const manifest = path.join(staging, `${base}.manifest.tsv`);
    const members = plan.units.map((u) => path.join(".tmp", u.rel));
    run("tar", ["-I", "zstd -3 -T4", "-cf", archive, "-C", plan.repo, "--", ...members]);
    const listing = helper(["hash-archive", archive]);
    if (listing.status !== 0) throw new Error(`hashing the archive: ${listing.stderr.trim()}`);
    fs.writeFileSync(manifest, manifestText(plan.repo, archive, listing.stdout));

    this.requireSameTarget(dev);
    const put = helper(["put", this.opts.archiveRoot, String(dev), relDest, archive, manifest]);
    if (put.status !== 0) throw new Error(`transfer: ${put.stderr.trim()}`);
    const written = path.join(this.opts.archiveRoot, relDest, path.basename(archive));
    this.log(`archived to ${written}`);

    this.requireSameTarget(dev);
    let tracked: string[] | null;
    try {
      tracked = this.trackedUnderTmp(plan.repo);
    } catch (error) {
      if (error instanceof GitTimeout) this.fail(`archiving ${plan.tmp}, originals kept beside ${written}: ${error.message}`);
      throw error;
    }
    if (tracked === null) throw new Error("git ls-files failed before removal");
    const trackedFile = path.join(staging, "tracked");
    fs.writeFileSync(trackedFile, tracked.map((t) => `.tmp/${t}\n`).join(""));
    const units = plan.units.map((u) => `${u.rel}:${u.id}`);
    const removal = helper(["verify-rm", plan.tmp, plan.tmpId, manifest, trackedFile, ...units]);
    for (const line of removal.stdout.split("\n").filter((l) => l.startsWith("kept "))) {
      this.log(`${line} (in ${plan.tmp})`);
    }
    if (removal.status !== 0) throw new Error(`removing originals: ${removal.stderr.trim()}`);
    this.log(`removed archived originals from ${plan.tmp}`);
  }

  private safeGit(repo: string, args: string[]): SpawnSyncReturns<string> {
    const r = spawnSync("safe-git", ["--timeout", String(this.opts.gitTimeout), "-C", repo, ...args], {
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.status === 128 && r.stderr.includes("timed out")) throw new GitTimeout(r.stderr.trim());
    return r;
  }

  private trackedUnderTmp(repo: string): string[] | null {
    const r = this.safeGit(repo, ["ls-files", "-z", "--", ".tmp"]);
    if (r.status !== 0) return null;
    return r.stdout
      .split("\0")
      .filter(Boolean)
      .map((p) => p.replace(/^\.tmp\//, ""));
  }

  private referenced(repo: string, name: string): boolean {
    return this.safeGit(repo, ["grep", "-q", "-I", "-F", "-e", `.tmp/${name}`, "--"]).status !== 1;
  }

  private requireSameTarget(dev: number): void {
    const now = this.archiveTarget();
    if (!now.ok) throw new Error(now.reason);
    if (now.dev !== dev) throw new Error("archive root changed device");
  }

  archiveTarget(): Target {
    const root = this.opts.archiveRoot;
    let st: fs.Stats;
    try {
      st = fs.statSync(root);
    } catch (error) {
      return { ok: false, reason: `${root}: ${(error as Error).message}` };
    }
    if (!st.isDirectory() || fs.realpathSync(root) !== root) {
      return { ok: false, reason: `${root} is not a plain directory path` };
    }
    if (this.opts.requireNfs && !(mountFsType(root) ?? "").startsWith("nfs")) {
      return { ok: false, reason: `${root} is not a mounted NFS share` };
    }
    return { ok: true, dev: st.dev };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOrcaWorktree(value: unknown): value is OrcaWorktree {
  if (!isRecord(value) || typeof value.path !== "string") return false;
  if (value.liveTerminalCount !== undefined && typeof value.liveTerminalCount !== "number") return false;
  const { agents } = value;
  return agents === undefined || (Array.isArray(agents) && agents.every((a) => isRecord(a) && typeof a.state === "string"));
}

// The worktree list, or null unless Orca returned a complete, well-formed one.
function orcaWorktrees(parsed: unknown): OrcaWorktree[] | null {
  if (!isRecord(parsed) || !isRecord(parsed.result) || parsed.result.truncated === true) return null;
  const list = parsed.result.worktrees;
  return Array.isArray(list) && list.every(isOrcaWorktree) ? list : null;
}

function lstatOrNull(p: string): fs.Stats | null {
  return fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;
}

function idOf(st: fs.Stats): string {
  return `${st.dev}:${st.ino}`;
}

function isTracked(tracked: string[], rel: string): boolean {
  return tracked.some((t) => t === rel || t.startsWith(`${rel}/`));
}

function pinReason(names: string[]): string | null {
  if (names.includes(".git")) return "holds a Git checkout";
  return names.includes(KEEP_MARKER) ? `pinned by ${KEEP_MARKER}` : null;
}

// Reading a file updates its access time, which would make its directory look used at the next scan.
// Only a file's owner may avoid that.
function openUntouched(file: string): number {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_NOATIME } = fs.constants;
  // A FIFO swapped in after the caller's check would block a plain open.
  const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  try {
    return fs.openSync(file, flags | O_NOATIME);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return fs.openSync(file, flags);
  }
}

function isValidCacheTag(dir: string): boolean {
  const tag = path.join(dir, "CACHEDIR.TAG");
  if (!lstatOrNull(tag)?.isFile()) return false;
  const fd = openUntouched(tag);
  try {
    if (!fs.fstatSync(fd).isFile()) return false;
    const buf = Buffer.alloc(CACHEDIR_SIGNATURE.length);
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString("latin1") === CACHEDIR_SIGNATURE;
  } finally {
    fs.closeSync(fd);
  }
}

// Newest modification or access time of the files below an entry; directory times are left
// out once a directory has entries, since removing a cache inside one changes them.
function scanEntry(base: string, rel: string): Scan {
  const abs = path.join(base, rel);
  const st = fs.lstatSync(abs);
  if (!st.isDirectory()) {
    return { id: idOf(st), newest: Math.max(st.mtimeMs, st.atimeMs), bytes: st.size, pinned: null, caches: [] };
  }
  const names = fs.readdirSync(abs);
  const scan: Scan = { id: idOf(st), newest: st.mtimeMs, bytes: 0, pinned: pinReason(names), caches: [] };
  if (scan.pinned) return scan;
  if (names.length > 0) scan.newest = 0;
  for (const name of names) {
    const child = scanEntry(base, path.join(rel, name));
    scan.newest = Math.max(scan.newest, child.newest);
    scan.bytes += child.bytes;
    scan.pinned ??= child.pinned;
    scan.caches.push(...child.caches);
  }
  if (!scan.pinned && (CACHE_NAMES.has(path.basename(rel)) || isValidCacheTag(abs))) {
    scan.caches = [{ rel, id: scan.id, bytes: scan.bytes, newest: scan.newest }];
  }
  return scan;
}

function manifestText(repo: string, archive: string, listing: string): string {
  const rows = [
    `# archive\t${path.basename(archive)}\tsha256=${sha256(archive)}`,
    `# extraction root\t${repo}`,
    "# original path\tarchive member\ttype\tsize\tsha256\tlink target",
  ];
  for (const line of listing.split("\n").filter(Boolean)) {
    rows.push(`${path.join(repo, line.split("\t")[0])}\t${line}`);
  }
  return `${rows.join("\n")}\n`;
}

function helper(args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync("python3", ["-I", HELPER, ...args], { encoding: "utf8" });
}

function sha256(file: string): string {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(1 << 20);
  const fd = fs.openSync(file, "r");
  try {
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function run(cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} exited ${r.status}: ${r.stderr.trim().slice(-500)}`);
}

function mountFsType(target: string): string | null {
  let best: { point: string; type: string } | null = null;
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const fields = line.split(" ");
    const sep = fields.indexOf("-");
    if (sep < 0) continue;
    const point = fields[4].replaceAll(String.raw`\040`, " ");
    const inside = target === point || target.startsWith(point === "/" ? "/" : `${point}/`);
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
    orca: env.ORCA_CLI_COMMAND || "orca-ide",
    gitTimeout: env.TMP_SWEEP_GIT_TIMEOUT && /^[1-9]\d{0,5}$/.test(env.TMP_SWEEP_GIT_TIMEOUT) ? Number(env.TMP_SWEEP_GIT_TIMEOUT) : 300,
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
    process.stdout.write(`${USAGE}\n`);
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
