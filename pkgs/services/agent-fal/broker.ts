import { join } from "node:path";
import { parseArgs } from "node:util";
import { readConfig } from "./config.ts";
import { Fal } from "./fal.ts";
import { nodeHttp } from "./http.ts";
import { Ledger } from "./ledger.ts";
import type { Log } from "./protocol.ts";
import { createListener } from "./socket-server.ts";
import { listen, peerPid } from "./unix-socket.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: "/etc/agent-broker/fal.json" },
    socket: { type: "string", default: join(process.env["AGENT_BROKER_SOCKET_DIR"] ?? ".", "fal.sock") },
    state: { type: "string", default: join(process.env["STATE_DIRECTORY"] ?? ".", "ledger.json") },
  },
});

const log: Log = (record) => {
  process.stdout.write(`${JSON.stringify({ ts: Date.now() / 1000, ...record })}\n`);
};
const config = readConfig(values.config);
const fal = new Fal(config, new Ledger(values.state), nodeHttp, log);
await listen(createListener(fal, log, peerPid), values.socket);
log({ event: "start", endpoints: Object.keys(config.endpoints).sort(), limits: config.limits });
