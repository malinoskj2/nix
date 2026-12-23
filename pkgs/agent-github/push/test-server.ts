import { readFileSync } from "node:fs";
import { parseConfig } from "../config.ts";
import type { BotConfig, Config } from "../config.ts";
import { servePush } from "../push-server.ts";

const [root = "", file = ""] = process.argv.slice(2);

function current(): Config {
  return parseConfig(JSON.parse(readFileSync(file, "utf8")));
}

function tohru(config: Config): BotConfig {
  const bot = config.bots["tohru"];
  if (bot === undefined) throw new Error("the fixture config needs tohru");
  return bot;
}

// The tests rewrite the config while the server runs, so every read goes back to the file.
function live<T extends object>(read: () => T): T {
  return new Proxy(read(), { get: (_, key) => Reflect.get(read(), key) as unknown });
}

function log(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

await servePush({
  root,
  config: live(current),
  bot: live(() => tohru(current())),
  log,
  record: (repo, tip) => { log({ event: "recorded", repo, tip }); },
});
log({ event: "start" });
