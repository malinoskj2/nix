import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArguments } from "./cli.ts";
import { MAX_HEADER, jsonObject, Refused, SocketReader } from "./protocol.ts";
import { socketWriter } from "./unix-socket.ts";

const SOCKET = process.env["AGENT_PUSH_SOCKET"] ?? "/run/agent-push/push.sock";
const GITHUB = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/;
const HELP = `usage: sandbox-push [-h] [--remote REMOTE] [--repo REPO] [branch]

Push the current branch to GitHub through the host's push gateway

positional arguments:
  branch           local branch to push (default: the current one)

options:
  -h, --help       show this help message and exit
  --remote REMOTE  remote whose GitHub repository to push to
  --repo REPO      owner/name, instead of reading it from the remote
`;

// Host bots push from checkouts sandboxes write, so git reads only objects and refs there and
// runs nothing the checkout configures.
function git(args: readonly string[], options: { readonly allowFailure?: true } = {}) {
  const result = spawnSync("safe-git", ["--bare", "-C", process.cwd(), ...args], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;

  if (!options.allowFailure && result.status !== 0) {
    throw new Refused(`git ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return { output: result.stdout.trim(), ok: result.status === 0 };
}

async function send(socket: Socket, chunk: Uint8Array | string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(chunk, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function readReply(socket: Socket): Promise<Record<string, unknown>> {
  const reply = jsonObject(await new SocketReader(socket).header(MAX_HEADER) || "{}");
  if (reply["ok"] !== true) {
    throw new Refused(typeof reply["error"] === "string" ? reply["error"] : "the gateway closed the connection");
  }
  return reply;
}

async function writeRequest(
  writer: Socket,
  request: Record<string, unknown>,
  bundle: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  await send(writer, `${JSON.stringify(request)}\n`);
  if (bundle !== undefined) {
    for await (const chunk of createReadStream(bundle, { signal }) as AsyncIterable<Buffer>) {
      await send(writer, chunk);
    }
  }
}

async function waitForRefusal(error: unknown, response: Promise<Record<string, unknown>>): Promise<never> {
  if (!(error instanceof Error)) throw new Error("could not send the gateway request", { cause: error });
  if (!("code" in error) || (error.code !== "EPIPE" && error.code !== "ECONNRESET")) throw error;

  const timer = new AbortController();
  try {
    await Promise.race([response, delay(1000, undefined, { signal: timer.signal, ref: false })]);
    throw error;
  } finally {
    timer.abort();
  }
}

async function call(request: Record<string, unknown>, bundle?: string): Promise<Record<string, unknown>> {
  try {
    await access(SOCKET);
  } catch (error) {
    throw new Refused(`no push gateway at ${SOCKET}; this sandbox started without agentBroker.push`, { cause: error });
  }

  const socket = createConnection({ path: SOCKET, allowHalfOpen: true });
  try {
    await once(socket, "connect");
    const writer = socketWriter(socket);
    const transfer = new AbortController();
    try {
      const response = readReply(socket);
      const upload = writeRequest(writer, request, bundle, transfer.signal)
        .catch(async (error: unknown) => waitForRefusal(error, response));
      const [reply] = await Promise.all([response, upload]);
      return reply;
    } finally {
      transfer.abort();
      writer.destroy();
    }
  } finally {
    socket.destroy();
  }
}

function resolveRepo(repo: string | undefined, remote: string): string {
  if (repo !== undefined && repo.length > 0) return repo;

  const read = spawnSync("safe-git", ["--get-config", `remote.${remote}.url`, "-C", process.cwd()], { encoding: "utf8" });
  if (read.error) throw read.error;
  const url = read.status === 0 ? read.stdout.split("\n")[0] ?? "" : "";
  if (url === "") throw new Refused(`no URL for remote ${remote}; pass --repo owner/name`);
  const match = GITHUB.exec(url)?.[1];
  if (match === undefined) throw new Refused(`${remote} (${url}) isn't a GitHub repository; pass --repo owner/name`);
  return match;
}

async function push(repo: string, branch: string, tip: string): Promise<void> {
  const prepare = await call({ op: "prepare", repo, branch });
  const heads = prepare["heads"];
  if (typeof heads !== "object" || heads === null || Array.isArray(heads)) {
    throw new Refused("the gateway returned invalid heads");
  }
  const entries = Object.entries<unknown>({ ...heads });
  if (entries.some(([name, sha]) => name === branch && sha === tip)) {
    process.stdout.write(`sandbox-push: ${branch} is already at ${tip.slice(0, 12)} on ${repo}\n`);
    return;
  }

  const excludes = entries
    .map(([, sha]) => sha)
    .filter((sha): sha is string => typeof sha === "string" && git(["cat-file", "-e", `${sha}^{commit}`], { allowFailure: true }).ok)
    .map((sha) => `^${sha}`);

  const directory = await mkdtemp(join(tmpdir(), "agent-push-"));
  try {
    const bundle = join(directory, "push.bundle");
    git(["bundle", "create", "--quiet", bundle, `refs/heads/${branch}`, ...excludes]);
    const { size } = await stat(bundle);
    const reply = await call({ op: "push", repo, branch, tip, size }, bundle);
    process.stdout.write(`sandbox-push: ${String(reply["message"])}\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const args = parseArguments({
    program: "sandbox-push",
    help: HELP,
    options: ["--help", "--remote", "--repo"],
    acceptsBranch: true,
  }, process.argv.slice(2));
  if (args === undefined) return;

  const branch = args.positional === undefined || args.positional === "" ? git(["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true }).output : args.positional;
  if (!branch) throw new Refused("HEAD is detached; name a branch");

  const repo = resolveRepo(args.values.get("--repo"), args.values.get("--remote") ?? "origin");
  const { output: tip } = git(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
  await push(repo, branch, tip);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`sandbox-push: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
