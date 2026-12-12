import { connect } from "node:net";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, ListToolsResult } from "@modelcontextprotocol/sdk/types.js";

// A stdio MCP server standing in for an HTTP one that is often not running, such as the Unreal
// editor's. It starts without the backend and logs nothing: until the backend listens it lists no
// tools, then announces them with a tools/list_changed notification and forwards every call.

const probeInterval = 5_000;
const requestTimeout = 120_000;

function listening(url: URL): Promise<boolean> {
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return new Promise((resolve) => {
    const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port });
    const done = (up: boolean) => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

class LazyBackend {
  private client: Client | undefined;
  private connecting: Promise<Client | undefined> | undefined;
  private readonly url: URL;
  private readonly onChange: () => void;

  constructor(url: URL, onChange: () => void) {
    this.url = url;
    this.onChange = onChange;
  }

  get connected(): boolean {
    return this.client !== undefined;
  }

  async get(): Promise<Client | undefined> {
    if (this.client !== undefined) return this.client;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<Client | undefined> {
    if (!(await listening(this.url))) return undefined;
    const client = new Client({ name: "mcp-lazy-http", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(this.url);
    try {
      await client.connect(transport, { timeout: 10_000 });
    } catch {
      await client.close().catch(() => undefined);
      return undefined;
    }
    client.onclose = () => {
      if (this.client === client) {
        this.client = undefined;
        this.onChange();
      }
    };
    client.onerror = () => undefined;
    this.client = client;
    this.onChange();
    return client;
  }

  drop(client: Client): void {
    if (this.client !== client) return;
    this.client = undefined;
    void client.close().catch(() => undefined);
    this.onChange();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { url: { type: "string" }, name: { type: "string", default: "mcp" } },
  });
  if (values.url === undefined) {
    process.stderr.write("usage: mcp-lazy-http --url URL [--name NAME]\n");
    process.exitCode = 2;
    return;
  }
  const url = new URL(values.url);
  const server = new Server(
    { name: values.name, version: "0.1.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  const backend = new LazyBackend(url, () => {
    void server.sendToolListChanged().catch(() => undefined);
  });
  server.setRequestHandler(ListToolsRequestSchema, async (request): Promise<ListToolsResult> => {
    const client = await backend.get();
    if (client === undefined) return { tools: [] };
    try {
      return await client.listTools(request.params, { timeout: requestTimeout });
    } catch {
      backend.drop(client);
      return { tools: [] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const down: CallToolResult = {
      isError: true,
      content: [{ type: "text", text: `${values.name} isn't running at ${url.href}; start it, then retry.` }],
    };
    const client = await backend.get();
    if (client === undefined) return down;
    try {
      return (await client.callTool(request.params, undefined, { timeout: requestTimeout })) as CallToolResult;
    } catch {
      backend.drop(client);
      return down;
    }
  });
  server.onerror = () => undefined;
  await server.connect(new StdioServerTransport());
  const timer = setInterval(() => {
    if (!backend.connected) void backend.get();
  }, probeInterval);
  timer.unref();
  process.stdin.once("end", () => process.exit(0));
}

await main();
