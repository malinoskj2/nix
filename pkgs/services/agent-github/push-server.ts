import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BUNDLE, MAX_HEADER, jsonObject, Refused as PushRefused, SocketReader, TimedOut } from "./push/protocol.ts";
import { lfsManifest, receiveObjects } from "./push/lfs.ts";
import { Push } from "./push/push.ts";
import type { BotConfig, Config } from "./config.ts";
import { flowStatus } from "./flow.ts";
import { REPO } from "./protocol.ts";
import type { Log } from "./protocol.ts";
import { listen } from "./socket-server.ts";

const MAX_REQUESTS = 2;
const MAX_CONNECTIONS = 8;
const REPLY_TIMEOUT = 60_000;

function pushConfig(config: Config, bot: BotConfig): Record<string, unknown> {
  return {
    appId: bot.appId ?? null,
    installationId: bot.installationId ?? null,
    keyFile: bot.keyFile ?? null,
    repos: bot.repos,
    protectedBranches: config.protectedBranches,
    api: config.api,
    gitBase: config.gitBase,
    lfsBase: config.lfsBase,
  };
}

export type Pusher = Pick<Push, "prepare" | "admit" | "push">;

// Only a push this broker scanned and made marks the tip as broker-pushed; a branch already at the
// tip may hold commits that came from anywhere.
export interface Dispatch {
  readonly push: Pusher;
  readonly reader: Pick<SocketReader, "bundle">;
  readonly record: (repo: string, tip: string) => void;
  readonly clones: Readonly<Record<string, string>>;
}

export async function dispatch(request: Record<string, unknown>, { push, reader, record, clones }: Dispatch): Promise<object> {
  const op = request["op"];
  const repo = request["repo"];
  if (typeof repo !== "string" || !REPO.test(repo)) throw new PushRefused("repo must be owner/name");
  const status = await flowStatus(clones, repo);
  if (!status.enabled) throw new PushRefused(`GitHub flow not enabled for ${repo}: git config --local agent.github true (${status.reason})`);
  if (op === "prepare") return push.prepare(request);
  if (op !== "push") throw new PushRefused("unknown op");
  const size = request["size"];
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_BUNDLE) {
    throw new PushRefused(`the bundle must be between 1 byte and ${MAX_BUNDLE >> 20} MiB`);
  }
  const objects = lfsManifest(request["lfs"]);
  const target = await push.admit(request);
  const directory = await mkdtemp(join(tmpdir(), "agent-github-push-"));
  try {
    const bundle = join(directory, "push.bundle");
    const file = await open(bundle, "wx", 0o600);
    try {
      await reader.bundle(size, file);
    } finally {
      await file.close();
    }
    const lfs = join(directory, "lfs");
    await mkdir(lfs, { mode: 0o700 });
    await receiveObjects(reader, objects, lfs);
    const result = await push.push(target, bundle, { directory: lfs, objects });
    if (result.pushed === true) record(target.repo, target.tip);
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Speaks ghbot-push's protocol, pushing as this bot's App; heads it pushes become trusted PR heads.
export async function servePush({ root, config, bot, log, record }: {
  root: string;
  config: Config;
  bot: BotConfig;
  log: Log;
  record: (repo: string, tip: string) => void;
}): Promise<Server> {
  let active = 0;
  const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
    socket.on("error", () => { socket.destroy(); });
    const reply = (value: object) => {
      socket.setTimeout(REPLY_TIMEOUT, () => { socket.destroy(); });
      socket.end(`${JSON.stringify(value)}\n`, () => { socket.destroy(); });
    };
    if (active >= MAX_REQUESTS) {
      reply({ ok: false, error: "the GitHub broker's push is busy; try again shortly" });
      return;
    }
    active++;
    void (async () => {
      let request: Record<string, unknown> = {};
      try {
        const reader = new SocketReader(socket, { idleTimeout: 60_000 });
        request = jsonObject(await reader.header(MAX_HEADER) || "{}", { integerBundleSize: true });
        const result = await dispatch(request, { push: new Push(pushConfig(config, bot), log), reader, record, clones: config.clones });
        log({ event: "served", bot: bot.bot, op: String(request["op"]).slice(0, 16), repo: String(request["repo"]).slice(0, 200) });
        reply(result);
      } catch (error) {
        const message = error instanceof PushRefused ? error.message
          : error instanceof TimedOut ? "timed out" : "the push could not be completed";
        log({ event: "refused", bot: bot.bot, op: String(request["op"]).slice(0, 16), error: message.slice(0, 300) });
        reply({ ok: false, error: message });
      }
    })().finally(() => { active--; });
  });
  server.maxConnections = MAX_CONNECTIONS;
  await mkdir(join(root, "agent", bot.bot), { recursive: true });
  await listen(server, join(root, "agent", bot.bot, "push.sock"));
  return server;
}
