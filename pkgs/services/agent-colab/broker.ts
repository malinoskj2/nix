import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { listen, peerPid } from "../agent-fal/unix-socket.ts";
import { readConfig } from "./config.ts";
import { Google } from "./google.ts";
import type { Log } from "./protocol.ts";
import { Runner } from "./runner.ts";
import { Service } from "./server.ts";
import { Store } from "./store.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: "/etc/agent-broker/colab.json" },
    socket: { type: "string", default: join(process.env["AGENT_BROKER_SOCKET_DIR"] ?? ".", "colab.sock") },
    state: { type: "string", default: process.env["STATE_DIRECTORY"] ?? "." },
  },
});

const log: Log = (record) => {
  process.stdout.write(`${JSON.stringify({ ts: Date.now() / 1000, ...record })}\n`);
};
const config = readConfig(values.config);
const store = new Store(values.state, config);
const google = new Google(config);
const runner = new Runner(config, store, google, log, readFileSync(join(import.meta.dirname, "machine.py"), "utf8"));
await listen(new Service({ config, store, runner, google, log, peerPid }).listener(), values.socket);
log({ event: "start", machine: store.machine?.id ?? null, waiting: store.active().length, unitsPerDay: config.unitsPerDay });
await runner.run();
