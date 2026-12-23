/** Puts the demo into an Activepieces: three connections, the flows, the MCP tools, and where the floor delivers its events. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { flows } from "./flows.mjs";
import { publishCapability } from "./publish-tool.mjs";

/** What an AI client gets a tool for. Each uses the assistant's connection, so the floor decides what the assistant may do. */
export const PUBLISHED = ["station1.intake.look@1", "station1.light.signal@1", "station1.display.show@1", "physical.resources.state@1", "station1.gate.route@1"];

export async function setUp({ ap, floor, database, services, mcpTools, patienceSeconds }) {
  const APPPORT = "@activepieces/piece-appport";
  const connectFloor = (externalId, displayName, accessToken) => ap.connect({ externalId, displayName, pieceName: APPPORT, props: { baseUrl: floor.url, accessToken, webhookSecret: floor.webhookSecret } });
  const connections = {
    workflow: await connectFloor("floor-workflow", "Floor (workflow)", floor.tokens.workflow),
    assistant: await connectFloor("floor-assistant", "Floor (assistant: may not move the gate)", floor.tokens.assistant),
    database: await ap.connect({
      externalId: "floor-orders", displayName: "Orders and inventory", pieceName: "@activepieces/piece-postgres",
      props: { host: database.hostname, port: Number(database.port || 5432), user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), database: database.pathname.slice(1), enable_ssl: false },
    }),
  };

  const definitions = flows({ versionOf: ap.versionOf, connections, services, patienceSeconds });
  const route = await ap.publish(definitions.route);
  const endpoints = [];
  let proposals;
  for (const { webhook, proposals: takesProposals, ...flow } of definitions.others(route.externalId)) {
    const { id } = await ap.publish(flow);
    const url = `${services.activepieces}/api/v1/webhooks/${id}`;
    if (takesProposals) proposals = url;
    if (webhook) endpoints.push({ id, url, secret: floor.webhookSecret, events: webhook });
  }
  // Registering a webhook is the floor's own business: its operator says where events go.
  writeFileSync(join(floor.dir, "endpoints.json"), JSON.stringify(endpoints, null, 2), { mode: 0o600 });

  for (const capability of PUBLISHED) {
    const notice = capability.startsWith("station1.gate.route") ? "The assistant's own permissions do not include it: to have a package moved, use request_routing." : "";
    await publishCapability(ap, { capability, connection: "floor-assistant", notice });
  }
  if (mcpTools) await ap.setMcpTools(mcpTools);
  return { proposals };
}
