import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, execPath } from "node:process";
import type { TestContext } from "node:test";

function testExecutable(name: string): string {
  const path = env[name];
  if (path === undefined) throw new Error(`Missing ${name}`);
  return path;
}

const command = testExecutable("COUNCIL_COMMAND");
const bash = testExecutable("COUNCIL_TEST_BASH");

export const agentName = "council-member-7c41e9.md";
export const promptText = 'Review $(touch SHOULD_NOT_EXIST) "this" λ\n';
export const contextText = "--- a\n+++ b\n";

interface RunOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly limitFiles?: number;
  readonly output?: string | null;
  readonly context?: string;
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stdoutBytes: Buffer;
  readonly stderr: string;
}

interface Fixture {
  readonly root: string;
  readonly bin: string;
  readonly agentDir: string;
  readonly backend: (name: string, code: string, directory?: string) => Promise<void>;
  readonly run: (args?: readonly string[], options?: RunOptions) => Promise<RunResult>;
}

export async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "council-fixture-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(root, "prompt.txt"), promptText);
  await writeFile(join(root, "context.txt"), contextText);

  return {
    root,
    bin,
    agentDir: join(root, "home/.gemini/config/agents"),
    async backend(name: string, code: string, directory = bin) {
      await writeFile(join(directory, name), `#!${execPath}\n${code}`, { mode: 0o700 });
    },
    async run(args: readonly string[] = [], { env: overrides, limitFiles, output = "out", context = "context.txt" }: RunOptions = {}) {
      const argv: [string, ...string[]] = [command, "--prompt-file", "prompt.txt", "--context-file", context];
      if (output !== null) argv.push("--out-dir", output);
      argv.push(...args);
      const launch: [string, ...string[]] = limitFiles === undefined
        ? argv
        : [bash, "-c", 'ulimit -n "$1" && shift && exec "$@"', "fixture", String(limitFiles), ...argv];
      const [program, ...arguments_] = launch;
      const child = spawn(program, arguments_, {
        cwd: root,
        env: { HOME: join(root, "home"), PATH: bin, CLAUDECODE: "1", ...overrides },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 20_000,
      });
      const chunks: Buffer[] = [];
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      return new Promise<RunResult>((resolve, reject) => {
        child.once("close", (code) => {
          const stdoutBytes = Buffer.concat(chunks);
          resolve({ code, stdout: stdoutBytes.toString("utf8"), stdoutBytes, stderr });
        });
        child.once("error", reject);
      });
    },
  };
}
