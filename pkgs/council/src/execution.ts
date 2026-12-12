import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { argv, cwd, env } from "node:process";
import { Readable } from "node:stream";

const helper = argv.at(2);

// Found without git, which would read a checkout's config, which can move the top elsewhere,
// and block on a FIFO planted where it expects a file.
export function gitRoot(): string | undefined {
  for (let dir = realpathSync(cwd()); ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

export function spawnBackend(command: [string, ...string[]], stdio: [number, number, number]): ChildProcess {
  if (helper === undefined) throw new Error("Missing council exec helper");
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key !== "CLAUDECODE"));
  // libuv's execvp can interpret a shebangless executable as a shell script.
  return spawn(helper, command, { detached: true, env: childEnv, stdio: [...stdio, "pipe"] });
}

export async function waitForExec(child: ChildProcess): Promise<number> {
  const pipe = child.stdio[3];
  if (!(pipe instanceof Readable)) throw new TypeError("Missing exec status pipe");
  return new Promise((resolve, reject) => {
    let data = "";
    pipe.setEncoding("ascii");
    pipe.on("data", (chunk: string) => { data += chunk; });
    pipe.once("end", () => { resolve(Number(data)); });
    pipe.once("error", reject);
    child.once("error", reject);
  });
}
