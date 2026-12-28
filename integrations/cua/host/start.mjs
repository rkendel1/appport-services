/**
 * The lab's AppPort host on its own: what a Cua agent run (or any MCP client) is pointed at.
 *
 *   LAB_BROKER_URL=mqtt://127.0.0.1:1883 LAB_BROKER_CREDENTIAL=appport:… APPPORT_TOKENS=./tokens.json PORT=4700 node host/start.mjs
 *
 * `tokens.json` maps each bearer token to who it is, e.g.
 *   { "<random token>": { "principal": { "id": "cua-agent", "type": "service", "attributes": { "agent": true } },
 *                         "permissions": ["physical.read", "physical.advise"] } }
 * Keep it and the broker credential out of anything a model sees. Approvals are issued in process (see app.mjs); this
 * entry point issues none, so actuations that need one are refused.
 */
import { readFileSync } from "node:fs";
import { startHost } from "./app.mjs";

const need = (name) => { const v = process.env[name]; if (!v) { console.error(`${name} is required`); process.exit(2); } return v; };
const host = await startHost({
  brokerUrl: need("LAB_BROKER_URL"),
  brokerCredential: need("LAB_BROKER_CREDENTIAL"),
  tokens: JSON.parse(readFileSync(need("APPPORT_TOKENS"), "utf8")),
  port: Number(process.env.PORT ?? 4700),
  log: (level, message) => console.error(`${level} ${message}`)
});
console.error(`AppPort lab over MCP at ${host.url}`);
process.on("SIGINT", async () => { await host.close(); process.exit(0); });
