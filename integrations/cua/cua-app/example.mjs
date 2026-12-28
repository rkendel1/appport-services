/**
 * A Cua application using an AppPort capability. The only Cua API it needs is `connectMcp` from @trycua/cua, Cua's own
 * MCP client helper; the provider is reached over MCP, as Cua reaches any MCP server.
 *
 *   APPPORT_MCP_URL=http://127.0.0.1:4700/mcp APPPORT_TOKEN=… node cua-app/example.mjs
 *
 * Without APPPORT_MCP_URL it starts the lab itself (a Mosquitto broker, the simulated devices and the AppPort host), so
 * one command shows everything: `npm run example`.
 */
import { connectMcp } from "@trycua/cua";

const step = (title, value) => console.log(`\n── ${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);
const json = (result) => JSON.parse(result.content.find((c) => c.type === "text").text);
const error = (result) => result._meta?.["dev.appport/error"];

let url = process.env.APPPORT_MCP_URL;
let token = process.env.APPPORT_TOKEN;
let lab;
if (!url) {
  const { startBroker, PROVIDER_CREDENTIAL, DEVICE_CREDENTIAL } = await import("../test/broker.mjs");
  const { startDevices } = await import("../host/device.mjs");
  const { startHost } = await import("../host/app.mjs");
  const broker = await startBroker();
  const devices = await startDevices({ brokerUrl: broker.url, credential: DEVICE_CREDENTIAL });
  token = "demo-agent-token";
  const host = await startHost({
    brokerUrl: broker.url, brokerCredential: PROVIDER_CREDENTIAL,
    tokens: { [token]: { principal: { id: "cua-agent", type: "service", attributes: { agent: true } }, permissions: ["physical.read", "physical.advise", "physical.actuate"] } }
  });
  await new Promise((r) => setTimeout(r, 1500));
  url = host.url;
  lab = { host, devices, broker };
  step("Started the lab", `AppPort host at ${url}, devices on ${broker.url}`);
}

// 1. Connect with Cua's MCP client. The token travels in a header; nothing the model reads contains it.
const client = await connectMcp({ url, headers: { authorization: `Bearer ${token}` } }, { name: "cua-appport-example", version: "0.1.0" });

// 2. Discover and inspect.
const { tools } = await client.listTools();
step("Discovered tools", tools.map((t) => `${t.name}: ${t.description.split(".")[0]}`).join("\n"));
step("Inspect physical_ventfan_setspeed", { inputSchema: tools.find((t) => t.name === "physical_ventfan_setspeed").inputSchema });

// 3. Invoke: read, then an advisory act (with an idempotency key, which a consequential capability requires).
step("physical_resources_state bench-temp", json(await client.callTool({ name: "physical_resources_state", arguments: { resource: "bench-temp" } })).properties);
step("physical_statussign_show", json(await client.callTool({ name: "physical_statussign_show", arguments: { text: "Cua was here" }, _meta: { "dev.appport/idempotencyKey": `sign-${Date.now()}` } })));

// 4. A predictable error.
step("An unknown resource", error(await client.callTool({ name: "physical_resources_state", arguments: { resource: "nope" } })));

// 5. An actuation without approval is refused by the provider; with the operator's approval it is done once.
const refused = await client.callTool({ name: "physical_ventfan_setspeed", arguments: { rpm: 900 }, _meta: { "dev.appport/idempotencyKey": "fan-a" } });
step("physical_ventfan_setspeed without approval", { ...error(refused), message: refused.content[0].text });
if (lab) {
  const approval = lab.host.authority.issueApproval({ capabilities: ["physical.ventfan.setspeed"], approvedBy: { id: "lab-operator", type: "user" }, expiresAt: new Date(Date.now() + 600_000).toISOString() });
  const done = await client.callTool({ name: "physical_ventfan_setspeed", arguments: { rpm: 900 }, _meta: { "dev.appport/idempotencyKey": "fan-b", "dev.appport/invocation": { approvalRef: approval.ref } } });
  step("physical_ventfan_setspeed with the operator's approval", json(done));
  step("The fan now", { rpm: lab.devices.state.rpm });
}

await client.close();
if (lab) { await lab.host.close(); await lab.devices.close(); await lab.broker.close(); }
