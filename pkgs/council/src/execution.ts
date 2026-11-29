import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { argv, env } from "node:process";
import { Readable } from "node:stream";

const helper = argv.at(2);

export function gitRoot(): string | undefined {
  if (helper === undefined) throw new Error("Missing council exec helper");
  const git = spawnSync(helper, ["git", "rev-parse", "--show-toplevel"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  return git.status === 0 ? git.stdout : undefined;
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
