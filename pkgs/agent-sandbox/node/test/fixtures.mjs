import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const shell = "#!" + (process.env.UNREAL_BASH ?? "/bin/bash") + "\n";
export const shellSource =
  process.env.SANDBOX_SHELL_SOURCE ?? fileURLToPath(new URL("../../", import.meta.url));

export async function temporary(test) {
  const directory = await mkdtemp(join(tmpdir(), "as-test-"));
  test.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

export async function fixtureTree(test) {
  const directory = await temporary(test);
  const root = join(directory, "projects");
  const worktree = join(root, "app");
  await mkdir(join(worktree, ".git"), { recursive: true });
  await mkdir(join(worktree, "data"));
  await writeFile(join(worktree, "token"), "synthetic token");
  const outside = join(directory, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "fixture.txt"), "outside");
  await symlink(outside, join(worktree, "link"));
  return { directory, root, worktree, outside };
}

export function nodeProgram(filename) {
  return [process.execPath, "--", fileURLToPath(new URL(`../dist/${filename}.js`, import.meta.url))];
}

export function launch([program, ...args], extra, options = {}) {
  const { timeout = 60_000, ...spawnOptions } = options;
  const child = spawn(program, [...args, ...extra], {
    ...spawnOptions,
    stdio: ["ignore", "pipe", "pipe"],
    signal: AbortSignal.timeout(timeout),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  void done.catch(() => {});
  return { child, done };
}

export async function socket(path) {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    const connection = createConnection({ path, allowHalfOpen: true });
    try {
      await once(connection, "connect");
      connection.setTimeout(30_000, () => connection.destroy(new Error("fixture timeout")));
      return connection;
    } catch (error) {
      connection.destroy();
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
      await setTimeout(5);
    }
  }
  throw new Error(`No UNIX listener at ${path}`);
}

export async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
