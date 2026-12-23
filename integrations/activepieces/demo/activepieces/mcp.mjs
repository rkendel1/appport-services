/** An ordinary MCP client on Activepieces' own MCP server, with a token of the project's that lasts 15 minutes. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function mcpClient(activepieces, name) {
  const { mcpServerUrl, mcpToken } = await activepieces.mcpAccess();
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpServerUrl), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }));
  return client;
}
