import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readConfig } from "./config.ts";
import { Fal } from "./fal.ts";
import { nodeHttp } from "./http.ts";
import { Ledger } from "./ledger.ts";
import type { Log } from "./protocol.ts";
import { createListener, listen } from "./socket-server.ts";

const require = createRequire(import.meta.url);

function peerPid(socket: Socket): number | null {
  const handle = (socket as unknown as { _handle?: { fd?: unknown } })._handle;
  const binding = require("./unix-socket.node") as { peerPid?: (fd: number) => unknown };
  if (typeof handle?.fd !== "number" || typeof binding.peerPid !== "function") return null;
  const pid = binding.peerPid(handle.fd);
  return typeof pid === "number" ? pid : null;
}

const { values } = parseArgs({
  options: {
    config: { type: "string", default: "/etc/agent-broker/fal.json" },
    socket: { type: "string", default: join(process.env["AGENT_BROKER_SOCKET_DIR"] ?? ".", "fal.sock") },
    state: { type: "string", default: join(process.env["STATE_DIRECTORY"] ?? ".", "ledger.json") },
    "allowance-dir": { type: "string" },
  },
});

const log: Log = (record) => {
  process.stdout.write(`${JSON.stringify({ ts: Date.now() / 1000, ...record })}\n`);
};
const config = readConfig(values.config);
const fal = new Fal(config, new Ledger(values.state), nodeHttp, log);
await listen(createListener(fal, log, peerPid), values.socket);
if (config.allowances.length > 0 && values["allowance-dir"] === undefined) throw new Error("fal allowances need --allowance-dir");
for (const allowance of config.allowances) {
  await listen(createListener(fal, log, peerPid, undefined, allowance.name), join(values["allowance-dir"]!, allowance.name, "fal.sock"));
}
log({
  event: "start", endpoints: Object.keys(config.endpoints).sort(), limits: config.limits,
  allowances: config.allowances.map(({ name, worktree, budgetUsd, since, expires }) => ({
    name, worktree, budgetUsd, since: new Date(since).toISOString(), expires: new Date(expires).toISOString(),
  })),
});
