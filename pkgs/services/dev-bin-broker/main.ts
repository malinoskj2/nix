import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkDirPath, defaultShadowDirs, Refused } from "./install.ts";
import { fileLog, serve } from "./server.ts";

const USAGE = "usage: dev-bin-broker serve --socket S --sandbox NAME --worktree DIR [--dir D] [--visible D]... [--deny D]... [--shadow-path P]... [--log FILE]";

async function start(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      socket: { type: "string" },
      dir: { type: "string" },
      sandbox: { type: "string" },
      worktree: { type: "string" },
      visible: { type: "string", multiple: true },
      deny: { type: "string", multiple: true },
      "shadow-path": { type: "string", multiple: true },
      log: { type: "string" },
    },
  });
  const { socket, sandbox, worktree } = values;
  if (socket === undefined || sandbox === undefined || worktree === undefined) {
    throw new Refused(USAGE);
  }
  const user = userInfo().username;
  const extra = (values["shadow-path"] ?? []).join(":");
  await serve({
    socket,
    dir: checkDirPath(values.dir ?? (process.env["DEV_BIN"] || join(homedir(), ".local/dev-bin"))),
    sandbox,
    worktree,
    visible: values.visible ?? [worktree],
    deny: values.deny ?? [],
    shadowDirs: defaultShadowDirs(homedir(), user, `${process.env["PATH"] ?? ""}:${extra}`, process.env["DEV_BIN_SHADOW_PATH"]),
    flock: process.env["DEV_BIN_FLOCK"] || "flock",
    ...(values.log === undefined ? {} : { log: fileLog(values.log) }),
  });
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "serve") throw new Refused(USAGE);
  await start(args);
} catch (error) {
  process.stderr.write(`dev-bin-broker: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
