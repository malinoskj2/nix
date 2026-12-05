import { join } from "node:path";
import { parseArgs } from "node:util";
import { role } from "./apps.ts";
import { readConfig } from "./config.ts";
import { GitHub } from "./github.ts";
import { Inbox } from "./inbox.ts";
import { Operations } from "./ops.ts";
import type { Log } from "./protocol.ts";
import { servePush } from "./push-server.ts";
import { serve } from "./socket-server.ts";
import { State } from "./state.ts";

const USAGE = "usage: agent-github-broker [-h] [--config CONFIG] [--root ROOT] [--state STATE]\n";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      config: { type: "string", default: "/etc/agent-broker/github.json" },
      root: { type: "string", default: process.env["AGENT_BROKER_SOCKET_DIR"] ?? "." },
      state: { type: "string", default: join(process.env["STATE_DIRECTORY"] ?? ".", "state.json") },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\nPer-bot GitHub App broker\n`);
    return;
  }
  const config = readConfig(values.config);
  const log: Log = (record) => { process.stdout.write(`${JSON.stringify({ ts: Date.now() / 1000, ...record })}\n`); };
  const state = new State(values.state);
  const github = new GitHub(config.api);
  const inbox = new Inbox(config, github, state, log);
  const ops = new Operations(config, github, inbox, state, log);
  const bots = Object.keys(config.bots).sort();
  await serve({ root: values.root, bots, handle: async (bot, request) => ops.handle(bot, request), log });
  for (const bot of Object.values(config.bots)) {
    if (role(bot.bot)?.ops.includes("push") ?? false) {
      await servePush({ root: values.root, config, bot, log, record: (repo, tip) => { ops.recordPush(repo, tip); } });
    }
  }
  if (config.pollInterval > 0) {
    const tick = () => { void inbox.pollAll(true).catch(() => undefined); };
    setTimeout(tick, 30_000).unref();
    setInterval(tick, config.pollInterval * 1000);
  }
  log({ event: "start", bots, pollInterval: config.pollInterval });
}

void main().catch((error: unknown) => {
  process.exitCode = 1;
  process.stderr.write(`agent-github-broker: ${error instanceof Error ? error.message : String(error)}\n`);
});
