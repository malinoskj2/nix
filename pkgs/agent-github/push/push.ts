import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHub } from "./github.ts";
import { pointersIn } from "./lfs.ts";
import type { LfsObject } from "./lfs.ts";
import { uploadObjects } from "./lfs-upload.ts";
import { Refused, SHA, TimedOut } from "./protocol.ts";

const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const BRANCH = /^[\w./-]{1,200}$/;
const COMMAND_TIMEOUT = 900_000;
const ASKPASS = '#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) printf %s "$AGENT_PUSH_TOKEN" ;; esac\n';

type Log = (record: Record<string, unknown>) => void;

interface Target {
  readonly repo: string;
  readonly branch: string;
}

interface PushTarget extends Target {
  readonly tip: string;
}

interface Prepared {
  readonly ok: true;
  readonly default: string;
  readonly heads: Record<string, string>;
}

interface Pushed {
  readonly ok: true;
  readonly pushed?: true;
  readonly message: string;
}

interface ProcessResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const OUTPUT_TAIL = 16 * 1024;
const MAX_LISTING = 256 * 1024 * 1024;

export interface Received {
  readonly directory: string;
  readonly objects: readonly LfsObject[];
}

async function command(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, env, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-OUTPUT_TAIL);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-OUTPUT_TAIL);
    });
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new TimedOut(`${executable} timed out`));
    }, COMMAND_TIMEOUT);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve({ ok: code === 0, stdout, stderr });
    });
  });
}

async function gitOutput(directory: string, args: readonly string[], input: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: directory, env: { ...gitEnvironment(directory), LANG: "C.UTF-8" }, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let length = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_LISTING) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-OUTPUT_TAIL); });
    const timeout = setTimeout(() => { child.kill("SIGKILL"); }, COMMAND_TIMEOUT);
    child.once("error", reject);
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0 && length <= MAX_LISTING) resolve(Buffer.concat(chunks, length));
      else reject(new Refused(`git ${args[0]} failed: ${stderr.trim().slice(-400)}`));
    });
  });
}

function gitEnvironment(directory: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"],
    HOME: directory,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

async function git(
  directory: string,
  args: readonly string[],
  options: { readonly auth?: NodeJS.ProcessEnv; readonly allowFailure?: true } = {},
): Promise<ProcessResult> {
  const result = await command("git", [
    "-c", "protocol.file.allow=user", "-c", "transfer.fsckObjects=true", ...args,
  ], directory, {
    ...gitEnvironment(directory),
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C.UTF-8",
    ...options.auth,
  });
  if (!result.ok && !options.allowFailure) {
    throw new Refused(`git ${args[0]} failed: ${result.stderr.trim().slice(-400)}`);
  }
  return result;
}

async function tempDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "agent-push-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function askpass(directory: string, token: string): Promise<NodeJS.ProcessEnv> {
  const path = join(directory, "askpass");
  await writeFile(path, ASKPASS, { mode: 0o700 });
  return { GIT_ASKPASS: path, AGENT_PUSH_TOKEN: token };
}

async function remoteHeads(
  directory: string,
  url: string,
  auth: NodeJS.ProcessEnv,
  branches: readonly string[],
): Promise<Map<string, string>> {
  const refs = branches.map((branch) => `refs/heads/${branch}`);
  const { stdout } = await git(directory, ["ls-remote", "--heads", url, ...refs], { auth });
  const heads = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (sha !== undefined && SHA.test(sha) && ref !== undefined && refs.includes(ref)) {
      heads.set(ref.slice("refs/heads/".length), sha);
    }
  }
  return heads;
}

function stringList(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry: unknown) => typeof entry === "string")) {
    throw new Refused("bad request: expected a list of strings in the broker configuration");
  }
  return value;
}

function optionalString(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new Refused("bad request: invalid broker configuration");
  return value;
}

// GitHub refuses an App's push that adds, changes or removes a workflow file unless its token holds workflows: write.
async function changesWorkflows(gitDir: string, range: string): Promise<boolean> {
  const { stdout } = await git(gitDir, [
    "log", "--format=", "--name-only", "--no-renames", "-m", "--root", ...range.split(" "),
    "--", ":(literal).github/workflows",
  ]);
  return stdout.trim() !== "";
}

export function validBranch(branch: string): boolean {
  return BRANCH.test(branch)
    && !branch.startsWith("refs/")
    && !branch.includes("..")
    && !branch.endsWith(".")
    && branch.split("/").every((part) => part !== "" && !part.startsWith("-")
      && !part.startsWith(".") && !part.endsWith(".lock"));
}

export class Push {
  private readonly repos: ReadonlyMap<string, string>;
  private readonly protectedBranches: ReadonlySet<string>;
  private readonly gitBase: string;
  private readonly lfsBase: string;
  private readonly github: GitHub;
  private readonly log: Log;

  constructor(config: Record<string, unknown>, log: Log) {
    this.repos = new Map(stringList(config["repos"]).map((repo) => [repo.toLowerCase(), repo]));
    this.protectedBranches = new Set(stringList(config["protectedBranches"]));
    this.gitBase = optionalString(config["gitBase"], "https://github.com");
    this.lfsBase = optionalString(config["lfsBase"], this.gitBase);
    this.github = new GitHub({
      appId: config["appId"],
      installationId: config["installationId"],
      keyFile: config["keyFile"],
      api: optionalString(config["api"], "https://api.github.com"),
    });
    this.log = log;
  }

  private check(request: Record<string, unknown>): Target {
    const repo = request["repo"];
    const branch = request["branch"];
    if (typeof repo !== "string" || !REPO.test(repo)) throw new Refused("repo must be owner/name");
    if (typeof branch !== "string" || !validBranch(branch)) {
      throw new Refused("branch must be a plain branch name");
    }
    const canonical = this.repos.get(repo.toLowerCase());
    if (canonical === undefined) throw new Refused(`${repo} isn't in this bot's agentBroker.github.bots repos`);
    if ((canonical.toLowerCase() === "malinoskj2/nix" && branch === "main") || this.protectedBranches.has(branch)) {
      throw new Refused(`pushing to ${branch} of ${canonical} is refused; push a feature branch and open a pull request`);
    }
    return { repo: canonical, branch };
  }

  async admit(request: Record<string, unknown>): Promise<PushTarget> {
    const target = this.check(request);
    const tip = request["tip"];
    if (typeof tip !== "string" || !SHA.test(tip)) throw new Refused("tip must be a full commit id");
    await this.github.credentials();
    return { ...target, tip };
  }

  async prepare(request: Record<string, unknown>): Promise<Prepared> {
    const { repo, branch } = this.check(request);
    return this.withRemote({ repo, branch }, async (directory, auth, defaultBranch) => {
      const heads = await remoteHeads(directory, this.url(repo), auth, [branch, defaultBranch]);
      return { ok: true, default: defaultBranch, heads: Object.fromEntries(heads) };
    });
  }

  async push(target: PushTarget, bundle: string, lfs: Received = { directory: "", objects: [] }): Promise<Pushed> {
    const { repo, branch, tip } = target;
    return this.withRemote(target, async (directory, auth, defaultBranch, token) => {
      const gitDir = join(directory, "repo.git");
      await mkdir(gitDir);
      await git(gitDir, ["init", "--bare", "--quiet", "--template="]);
      await git(gitDir, ["remote", "add", "origin", this.url(repo)]);
      const heads = await remoteHeads(gitDir, this.url(repo), auth, [branch, defaultBranch]);
      const refspecs = Array.from(heads.keys(), (name) => `+refs/heads/${name}:refs/remotes/origin/${name}`);
      if (refspecs.length > 0) {
        await git(gitDir, ["fetch", "--quiet", "origin", ...refspecs], { auth });
      }
      await git(gitDir, ["bundle", "verify", "--quiet", bundle]);
      await git(gitDir, ["fetch", "--quiet", bundle, `+refs/heads/${branch}:refs/push/tip`]);
      const { stdout } = await git(gitDir, ["rev-parse", "refs/push/tip"]);
      const fetched = stdout.trim();
      if ((await git(gitDir, ["cat-file", "-t", fetched])).stdout.trim() !== "commit") {
        throw new Refused("the bundle's branch doesn't point at a commit");
      }
      if (fetched !== tip) throw new Refused("the bundle's branch doesn't point at the claimed tip");

      const current = heads.get(branch);
      const shortTip = tip.slice(0, 12);
      if (current === tip) return { ok: true, message: `${branch} is already at ${shortTip}` };
      const scan = await this.scanRange({ gitDir, branch, tip, current, hasRemoteHeads: heads.size > 0 });
      await this.scan(gitDir, scan);
      const uploaded = await this.lfs(gitDir, scan, lfs, { repo, branch, token });
      const workflows = await changesWorkflows(gitDir, scan);
      if (workflows) {
        const token = await this.github.token(repo, await this.github.credentials(), { workflows: true });
        try {
          await git(gitDir, ["push", "--quiet", "origin", `${tip}:refs/heads/${branch}`], { auth: await askpass(directory, token) });
        } finally {
          await this.github.revoke(token);
        }
      } else {
        await git(gitDir, ["push", "--quiet", "origin", `${tip}:refs/heads/${branch}`], { auth });
      }
      this.log({ event: "push", repo, branch, tip, scanned: scan, workflows, lfsUploaded: uploaded });
      return { ok: true, pushed: true, message: `pushed ${shortTip} to ${repo} ${branch}` };
    });
  }

  private url(repo: string): string {
    return `${this.gitBase}/${repo}.git`;
  }

  private async withRemote<T>(
    target: Target,
    use: (directory: string, auth: NodeJS.ProcessEnv, defaultBranch: string, token: string) => Promise<T>,
  ): Promise<T> {
    const { repo, branch } = target;
    const token = await this.github.token(repo, await this.github.credentials());
    try {
      const defaultBranch = await this.github.defaultBranch(repo, token);
      if (branch === defaultBranch) {
        throw new Refused(`${branch} is ${repo}'s default branch; push a feature branch and open a pull request`);
      }
      return await tempDirectory(async (directory) => use(directory, await askpass(directory, token), defaultBranch, token));
    } finally {
      await this.github.revoke(token);
    }
  }

  private async scanRange(options: {
    readonly gitDir: string;
    readonly branch: string;
    readonly tip: string;
    readonly current: string | undefined;
    readonly hasRemoteHeads: boolean;
  }): Promise<string> {
    const { gitDir, branch, tip, current, hasRemoteHeads } = options;
    if (current === undefined) return hasRemoteHeads ? `${tip} --not --remotes=origin` : tip;
    const ancestry = await git(gitDir, ["merge-base", "--is-ancestor", current, tip], { allowFailure: true });
    if (!ancestry.ok) {
      throw new Refused(`${branch} on GitHub isn't an ancestor of ${tip.slice(0, 12)}; the broker never force-pushes`);
    }
    return `${current}..${tip}`;
  }

  // GitHub refuses a push whose LFS pointers name objects it lacks, so the objects go up first,
  // and only those the pushed commits point at, after their content passes the same scan.
  private async lfs(gitDir: string, range: string, received: Received, target: { repo: string; branch: string; token: string }): Promise<number> {
    const pointers = await pointersIn(
      async () => (await gitOutput(gitDir, ["rev-list", "--objects", "--no-object-names", ...range.split(" ")], "")).toString("utf8"),
      async (args, input) => gitOutput(gitDir, ["cat-file", ...args], input),
    );
    // A client that lacks GitHub's newest commits sends objects older commits point at too.
    const wanted = new Map(pointers.map((pointer) => [pointer.oid, pointer.size]));
    const usable = new Set<string>();
    for (const object of received.objects) {
      const size = wanted.get(object.oid);
      if (size === object.size) usable.add(object.oid);
      else if (size !== undefined) throw new Refused(`LFS object ${object.oid} doesn't match its pointer's size`);
      else await rm(join(received.directory, object.oid));
    }
    if (pointers.length === 0) return 0;
    if (usable.size > 0) await this.scanObjects(received.directory, range);
    const uploaded = await uploadObjects({
      endpoint: `${this.lfsBase}/${target.repo}.git/info/lfs`,
      token: target.token,
      ref: `refs/heads/${target.branch}`,
      objects: pointers,
      directory: received.directory,
      available: usable,
    });
    this.log({ event: "lfs", repo: target.repo, branch: target.branch, pointers: pointers.length, uploaded });
    return uploaded;
  }

  private async scanObjects(directory: string, range: string): Promise<void> {
    const config = process.env["AGENT_GITHUB_BETTERLEAKS_CONFIG"];
    const result = await command("betterleaks", [
      "dir", "--no-banner", ...(config === undefined ? [] : ["--config", config]), "--redact", "--verbose", "--ignore-gitleaks-allow",
      "--log-level", "warn", ".",
    ], directory, gitEnvironment(directory));
    if (!result.ok) {
      const findings = (result.stdout + result.stderr).trim().slice(-4000);
      this.log({ event: "lfs-scan-refused", scanned: range });
      throw new Refused(`Betterleaks found possible secrets in Git LFS objects; remove them from these commits and push again:\n${findings}`);
    }
  }

  private async scan(gitDir: string, range: string): Promise<void> {
    // Compare each merge to its parents and ignore contributor-controlled allow comments.
    const config = process.env["AGENT_GITHUB_BETTERLEAKS_CONFIG"];
    const result = await command("betterleaks", [
      "git", "--no-banner", ...(config === undefined ? [] : ["--config", config]), "--redact", "--verbose", "--ignore-gitleaks-allow",
      "--log-level", "warn", `--log-opts=-m ${range}`, ".",
    ], gitDir, gitEnvironment(gitDir));
    if (!result.ok) {
      const findings = (result.stdout + result.stderr).trim().slice(-4000);
      this.log({ event: "scan-refused", scanned: range });
      throw new Refused(`Betterleaks found possible secrets; remove them from these commits and push again:\n${findings}`);
    }
  }
}
