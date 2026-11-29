import { parseArgs } from "node:util";
import { join } from "node:path";
import { readConfig } from "./config.ts";
import { Jmap } from "./jmap.ts";
import { Mail } from "./mail.ts";
import type { Log } from "./protocol.ts";
import { serve } from "./socket-server.ts";
import { State } from "./state.ts";

const USAGE = "usage: agent-mail-broker [-h] [--config CONFIG] [--root ROOT] [--state STATE]\n";

async function main(): Promise<void> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        help: { type: "boolean", short: "h" },
        config: { type: "string", default: "/etc/agent-broker/mail.json" },
        root: { type: "string", default: process.env["AGENT_BROKER_SOCKET_DIR"] ?? "." },
        state: { type: "string", default: join(process.env["STATE_DIRECTORY"] ?? ".", "state.json") },
      },
    }));
  } catch (error) {
    process.stderr.write(`${USAGE}agent-mail-broker: error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    process.stdout.write(
      `${USAGE}\nPer-agent Fastmail JMAP broker\n\noptions:\n  -h, --help       show this help message and exit\n`
      + `  --config CONFIG\n  --root ROOT\n  --state STATE\n`,
    );
    return;
  }

  const config = readConfig(values.config);
  const log: Log = (record) => {
    process.stdout.write(`${JSON.stringify({ ts: Date.now() / 1000, ...record })  }\n`);
  };
  const state = new State(values.state);
  const mail = new Mail(config, new Jmap(config.session, config.tokenFile), state, log);
  await serve({ root: values.root, config, mail, log });
  log({ event: "start", agents: Object.keys(config.agents).sort() });
}

void main().catch((error: unknown) => {
  process.exitCode = 1;
  process.stderr.write(`agent-mail-broker: ${error instanceof Error ? error.message : String(error)}\n`);
});
