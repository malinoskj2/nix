import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isObject, Refused } from "./protocol.ts";

export interface FlowStatus {
  readonly repo: string;
  readonly enabled: boolean;
  readonly clone: string | null;
  readonly reason: string;
}

const OPT_IN = "git config --local agent.github true";

async function kind(path: string): Promise<"dir" | "file" | "other" | "missing"> {
  try {
    const info = await lstat(path);
    return info.isDirectory() ? "dir" : info.isFile() ? "file" : "other";
  } catch (error) {
    if (isObject(error) && (error["code"] === "ENOENT" || error["code"] === "ENOTDIR")) return "missing";
    throw error;
  }
}

// The file is parsed by git with includes off and no repository, global or system config, so a
// clone's config can only answer this one key.
async function readBool(file: string): Promise<{ value?: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile("git", ["config", "--file", file, "--no-includes", "--type=bool", "--get", "agent.github"], {
      cwd: "/", timeout: 10_000, maxBuffer: 4096,
      env: { PATH: process.env["PATH"] ?? "", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    }, (error, stdout) => {
      if (error === null) {
        resolve({ value: stdout.trim() === "true" });
        return;
      }
      const code = (error as { code?: unknown }).code;
      if (code === 1) resolve({ value: false });
      else resolve({ error: typeof code === "number" ? `git config exited ${code}` : "git config couldn't run" });
    });
  });
}

// `clones` comes from the host's broker config, keyed by lower-case owner/name; nothing in a
// request chooses which clone is read.
export async function flowStatus(clones: Readonly<Record<string, string>>, repo: string): Promise<FlowStatus> {
  const clone = clones[repo.toLowerCase()];
  if (clone === undefined) {
    return { repo, enabled: false, clone: null, reason: `no local clone is declared for ${repo} (agentBroker.github.clones)` };
  }
  const off = (reason: string): FlowStatus => ({ repo, enabled: false, clone, reason });
  const git = join(clone, ".git");
  const gitKind = await kind(git).catch(() => "other" as const);
  if (gitKind === "missing") return off(`${clone} has no .git directory`);
  if (gitKind !== "dir") return off(`${git} isn't a plain directory; the main clone, not a linked worktree, must be declared`);
  const config = join(git, "config");
  const configKind = await kind(config).catch(() => "other" as const);
  if (configKind !== "file") return off(`${config} isn't a readable regular file`);
  const { value, error } = await readBool(config);
  if (error !== undefined) return off(`agent.github in ${config} isn't a boolean (${error})`);
  return value === true ? { repo, enabled: true, clone, reason: "agent.github is true" } : off(`agent.github isn't true in ${clone}`);
}

export async function requireFlow(clones: Readonly<Record<string, string>>, repo: string): Promise<void> {
  const status = await flowStatus(clones, repo);
  if (!status.enabled) throw new Refused(`GitHub flow not enabled for ${repo}: ${OPT_IN} (${status.reason})`);
}
