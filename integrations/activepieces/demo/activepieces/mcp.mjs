/** An ordinary MCP client on Activepieces' own MCP server, with a token of the project's that lasts 15 minutes. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function mcpClient(activepieces, name) {
  const { mcpServerUrl, mcpToken } = await activepieces.mcpAccess();
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpServerUrl), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }));
  return client;
}

/** What an MCP tool of this server answered, out of the text around it. */
export function answerOf(result) {
  const text = result.content.map((part) => part.text ?? "").join("\n");
  const json = /```json\n([\s\S]*?)\n```/.exec(text)?.[1];
  return { text, value: json === undefined ? undefined : JSON.parse(json).body?.response };
}
