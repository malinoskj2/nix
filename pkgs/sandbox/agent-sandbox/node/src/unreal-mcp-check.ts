import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function checkMcp(url: string): Promise<void> {
  const signal = AbortSignal.timeout(30_000);
  const client = new Client({ name: "mcp", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: async (input, init) =>
      fetch(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      }),
  });
  const options = { signal, timeout: 30_000 };
  try {
    await client.connect(transport, options);
    const { tools } = await client.listTools(undefined, options);
    const names = [...new Set(tools.map((tool) => tool.name))].sort();
    if (!names.includes("list_toolsets")) {
      throw new Error(`No list_toolsets tool: ${JSON.stringify(names)}. Enable AllToolsets.`);
    }
    const result = await client.callTool({ name: "list_toolsets", arguments: {} }, undefined, options);
    if (result.isError === true)
      throw new Error(`Unreal read-only MCP call failed: ${JSON.stringify(result)}`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.stdout.write(`Unreal MCP verified at ${url}\n`);
  } finally {
    try {
      await transport.terminateSession();
    } finally {
      await client.close();
    }
  }
}
