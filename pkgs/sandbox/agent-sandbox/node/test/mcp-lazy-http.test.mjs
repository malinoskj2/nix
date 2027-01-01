import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const bridge = fileURLToPath(new URL("../dist/mcp-lazy-http.js", import.meta.url));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

function backend(port) {
  const server = createServer(async (request, response) => {
    const mcp = new McpServer({ name: "fixture", version: "0.1.0" });
    mcp.registerTool("list_toolsets", { description: "fixture" }, async () => ({
      content: [{ type: "text", text: "toolsets" }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  });
  server.listen(port, "127.0.0.1");
  return server;
}

test("the lazy bridge starts quietly without its backend and picks it up once it listens", async (t) => {
  const port = await freePort();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bridge, "--name", "fixture-mcp", "--url", `http://127.0.0.1:${port}/mcp`],
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "test", version: "0.1.0" });
  let changed;
  const announced = new Promise((resolve) => (changed = resolve));
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed());
  await client.connect(transport);
  t.after(() => client.close());

  assert.deepEqual((await client.listTools()).tools, []);
  const refused = await client.callTool({ name: "list_toolsets", arguments: {} });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /fixture-mcp isn't running/);

  const server = backend(port);
  t.after(() => server.close());
  await announced;
  assert.deepEqual(
    (await client.listTools()).tools.map((tool) => tool.name),
    ["list_toolsets"],
  );
  const result = await client.callTool({ name: "list_toolsets", arguments: {} });
  assert.deepEqual(result.content, [{ type: "text", text: "toolsets" }]);
  assert.equal(stderr, "");
});
