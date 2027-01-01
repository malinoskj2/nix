import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

const [php, ...args] = process.argv.slice(2);
appendFileSync("runs", JSON.stringify({ php, args }) + "\n");
if (existsSync("broken")) {
  console.error('There are no commands defined in the "boost" namespace.');
  process.exit(1);
}

const results = {
  "tools/list": () => ({ tools: [{ name: "database-schema" }, { name: "tinker" }] }),
  "resources/list": () => ({ resources: [{ uri: "file://instructions/application-info.md" }] }),
  "resources/templates/list": () => ({ resourceTemplates: [] }),
  "prompts/list": () => ({ prompts: [] }),
  "tools/call": () => ({ pid: process.pid }),
};

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...message }));
  if (method === "initialize") {
    if (params.protocolVersion === "2025-06-18") {
      send({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {}, prompts: {} } } });
    } else {
      send({ error: { code: -32602, message: "Unsupported protocol version" } });
    }
  } else {
    send({ result: results[method]() });
  }
});
