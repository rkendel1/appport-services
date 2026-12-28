/**
 * The proof: a Cua application, using @trycua/cua's own MCP client (`connectMcp`), discovers, inspects and invokes the
 * capabilities of a real AppPort provider (@appport/physical over a real Mosquitto broker and simulated devices),
 * served by @appport/mcp. Nothing here is mocked between the Cua client and the device.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connectMcp } from "@trycua/cua";
import { startHost } from "../host/app.mjs";
import { startDevices } from "../host/device.mjs";
import { DEVICE_CREDENTIAL, PROVIDER_CREDENTIAL, startBroker } from "./broker.mjs";

const TOKENS = {
  "agent-7f3c1e": { principal: { id: "cua-agent", type: "service", attributes: { agent: true } }, permissions: ["physical.read", "physical.advise", "physical.actuate"] },
  "reader-2b9d4a": { principal: { id: "cua-reader", type: "service", attributes: { agent: true } }, permissions: ["physical.read"] },
  "operator-5e81c0": { principal: { id: "lab-operator", type: "user" }, permissions: ["physical.read", "physical.advise", "physical.actuate"] }
};
const SECRETS = [...Object.keys(TOKENS), PROVIDER_CREDENTIAL, DEVICE_CREDENTIAL, "provider-pw-4431", "device-pw-9902"];

let broker, devices, host;
const clients = [];
const said = [];

before(async () => {
  broker = await startBroker();
  devices = await startDevices({ brokerUrl: broker.url, credential: DEVICE_CREDENTIAL });
  host = await startHost({ brokerUrl: broker.url, brokerCredential: PROVIDER_CREDENTIAL, tokens: TOKENS, log: (level, message) => said.push(`${level} ${message}`) });
  // The provider holds the broker's connection; wait until the bench has reported.
  const end = Date.now() + 10_000;
  for (;;) {
    const s = await host.application.handleRequest({ protocol: "appport/1", type: "request", requestId: "warm", capability: { name: "physical.resources.state", version: 1 }, input: { resource: "bench-temp" } },
      { session: { id: "warm", applicationId: "x", createdAt: new Date().toISOString(), principal: { id: "warm", type: "service" }, permissions: ["physical.read"] } });
    if (s.ok && s.output.availability === "connected") break;
    if (Date.now() > end) throw new Error("the bench did not report");
    await new Promise((r) => setTimeout(r, 100));
  }
});
after(async () => {
  for (const c of clients) await c.close().catch(() => undefined);
  await host?.close();
  await devices?.close();
  await broker?.close();
});

/** A Cua application's connection, as `connectMcp` makes it, with the token in a header the model never sees. */
async function cua(token) {
  const client = await connectMcp({ url: host.url, headers: token ? { authorization: `Bearer ${token}` } : {} }, { name: "cua-proof", version: "0.1.0" });
  clients.push(client);
  return client;
}
const call = (client, name, args, meta) => client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });
const json = (result) => JSON.parse(result.content.find((c) => c.type === "text").text);
const failure = (result) => ({ isError: result.isError === true, ...(result._meta?.["dev.appport/error"] ?? {}) });
const key = (k) => ({ "dev.appport/idempotencyKey": k });

// ── 1–2. Discovery and inspection ─────────────────────────────────────────────────────────────────────────────────

test("a Cua application discovers the provider's capabilities, each with its description and schemas", async () => {
  const { tools } = await (await cua("agent-7f3c1e")).listTools();
  const names = tools.map((t) => t.name);
  for (const name of ["physical_resources_list", "physical_resources_state", "physical_statussign_show", "physical_ventfan_setspeed", "physical_ventfan_stop"]) assert.ok(names.includes(name), name);
  const fan = tools.find((t) => t.name === "physical_ventfan_setspeed");
  assert.match(fan.description, /Set the vent fan's speed/);
  assert.deepEqual(fan.inputSchema.properties.rpm, { type: "integer", minimum: 0, maximum: 2400 });
  assert.deepEqual(fan.inputSchema.required, ["rpm"]);
  assert.ok(fan.outputSchema?.properties?.status, "the answer's shape is declared too");
  // Nothing Cua-specific is involved: the same tools are what any MCP client sees.
  assert.ok(names.every((n) => !/cua/i.test(n)));
});

test("the provider's resources and their state are read as structured results", async () => {
  const client = await cua("reader-2b9d4a");
  const listed = json(await call(client, "physical_resources_list", {}));
  assert.deepEqual(listed.items.map((r) => r.id).sort(), ["bench", "bench-temp", "status-sign", "vent-fan"]);
  const fan = listed.items.find((r) => r.id === "vent-fan");
  assert.deepEqual(fan.capabilities.map((c) => [c.name, c.effect, c.agents]).sort(), [["setSpeed", "actuation", true], ["stop", "actuation", false]]);
  const state = json(await call(client, "physical_resources_state", { resource: "bench-temp" }));
  assert.equal(state.availability, "connected");
  assert.equal(state.properties.celsius.unit, "Cel");
  assert.equal(typeof state.properties.celsius.value, "number");
  assert.equal(state.properties.celsius.provenance.protocol, "mqtt");
});

// ── 3–4. Invocation through the capability's own contract ─────────────────────────────────────────────────────────

test("an advisory capability is invoked with its contract and the device receives exactly that", async () => {
  const client = await cua("agent-7f3c1e");
  const result = json(await call(client, "physical_statussign_show", { text: "Run 42 started" }, key("sign-1")));
  assert.equal(result.status, "sent");
  assert.equal(result.resource, "status-sign");
  const end = Date.now() + 5000;
  while (devices.state.sign !== "Run 42 started" && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.equal(devices.state.sign, "Run 42 started");
});

// ── 5. Errors ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("errors come back as tool errors with AppPort's code, category and outcome, never as a thrown transport error", async () => {
  const client = await cua("agent-7f3c1e");
  const missing = failure(await call(client, "physical_resources_state", { resource: "no-such-thing" }));
  assert.deepEqual([missing.isError, missing.code], [true, "NOT_FOUND"]);
  const invalid = failure(await call(client, "physical_statussign_show", { text: "x".repeat(41) }, key("sign-long")));
  assert.deepEqual([invalid.isError, invalid.code], [true, "INVALID_INPUT"]);
  const undeclared = failure(await call(client, "physical_statussign_show", { text: "hi", target: "lab/vent-fan/commands" }, key("sign-target")));
  assert.deepEqual([undeclared.isError, undeclared.code], [true, "INVALID_INPUT"], "a caller cannot name a topic: the input admits nothing undeclared");
  // A consequential capability needs an idempotency key, which only the caller's MCP client can send (in _meta).
  const keyless = failure(await call(client, "physical_statussign_show", { text: "no key" }));
  assert.equal(keyless.isError, true);
  assert.equal(keyless.code, "INVALID_REQUEST");
});

// ── 6. Credentials ────────────────────────────────────────────────────────────────────────────────────────────────

test("no credential reaches anything the model could see", async () => {
  const client = await cua("agent-7f3c1e");
  const seen = JSON.stringify([
    await client.listTools(),
    await call(client, "physical_resources_list", {}),
    await call(client, "physical_health", {}),
    await call(client, "physical_resources_state", { resource: "nope" }),
    await call(client, "physical_ventfan_setspeed", { rpm: 600 }, key("leak-check"))
  ]);
  for (const secret of SECRETS) assert.ok(!seen.includes(secret), `${secret} appeared in what the client received`);
  assert.ok(!said.join("\n").includes("provider-pw-4431"), "the provider never logs the broker credential");
});

// ── 7. Authorization ──────────────────────────────────────────────────────────────────────────────────────────────

test("authority is the provider's: a token's permissions, and the provider's own rule for agents", async () => {
  const reader = await cua("reader-2b9d4a");
  assert.equal(failure(await call(reader, "physical_statussign_show", { text: "hi" }, key("r-1"))).code, "FORBIDDEN");
  const anonymous = await cua(undefined);
  assert.equal(failure(await call(anonymous, "physical_resources_list", {})).code, "UNAUTHORIZED");
  // The tool list is the manifest, which AppPort keeps public (spec §16.1); every call on an unknown token is refused.
  const stranger = await cua("not-a-token");
  assert.ok((await stranger.listTools()).tools.length > 0);
  assert.deepEqual(Object.values((({ code, outcome }) => ({ code, outcome }))(failure(await call(stranger, "physical_resources_list", {})))), ["UNAUTHORIZED", "rejected"]);
  // Stopping the fan is an actuation the configuration does not open to agents: refused, whatever the agent holds.
  const agent = await cua("agent-7f3c1e");
  const stop = failure(await call(agent, "physical_ventfan_stop", {}, key("stop-agent")));
  assert.deepEqual([stop.code, devices.state.commands.length], ["FORBIDDEN", 0]);
});

// ── 8. Approval ───────────────────────────────────────────────────────────────────────────────────────────────────

test("an actuation needs an approval the provider's authority issued, and then acts once", async () => {
  const agent = await cua("agent-7f3c1e");
  const refused = await call(agent, "physical_ventfan_setspeed", { rpm: 1200 }, key("fan-1"));
  assert.deepEqual([failure(refused).code, failure(refused).details?.reason], ["FORBIDDEN", "APPROVAL_REQUIRED"]);
  assert.match(refused.content[0].text, /requires an approval the authorizer has verified/);
  assert.equal(devices.state.commands.length, 0, "nothing reached the fan");

  // The lab's operator approves setting the fan's speed, out of band, for ten minutes.
  const approval = host.authority.issueApproval({ capabilities: ["physical.ventfan.setspeed"], approvedBy: { id: "lab-operator", type: "user" }, expiresAt: new Date(Date.now() + 600_000).toISOString() });
  const approved = { ...key("fan-2"), "dev.appport/invocation": { approvalRef: approval.ref } };
  const done = json(await call(agent, "physical_ventfan_setspeed", { rpm: 1200 }, approved));
  assert.deepEqual([done.status, done.output], ["completed", { rpm: 1200 }], "the fan answered: it did it");
  assert.equal(devices.state.rpm, 1200);
  // The same key is the same act: answered from the record, not sent again.
  assert.deepEqual(json(await call(agent, "physical_ventfan_setspeed", { rpm: 1200 }, approved)), done);
  assert.equal(devices.state.commands.length, 1);
  // The approval covers what it names and nothing else.
  const other = failure(await call(agent, "physical_actuate", { resource: "vent-fan", capability: "setSpeed", input: { rpm: 300 } }, { ...key("fan-3"), "dev.appport/invocation": { approvalRef: approval.ref } }));
  assert.equal(other.code, "FORBIDDEN");
  const revoked = host.authority.issueApproval({ capabilities: ["physical.ventfan.setspeed"], approvedBy: { id: "lab-operator", type: "user" } });
  host.authority.revokeApproval(revoked.ref);
  assert.equal(failure(await call(agent, "physical_ventfan_setspeed", { rpm: 50 }, { ...key("fan-4"), "dev.appport/invocation": { approvalRef: revoked.ref } })).code, "FORBIDDEN");
  assert.equal(devices.state.commands.length, 1);
});

// ── Independence ──────────────────────────────────────────────────────────────────────────────────────────────────

test("nothing from the Boundry stack, FeltKit, FeltDB or Org EVE is installed", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const installed = Object.keys(lock.packages).map((p) => p.replace(/^.*node_modules\//, ""));
  for (const forbidden of [/boundry/i, /^@?feltkit/i, /feltdb/i, /org-?eve/i, /authboundry/i, /appboundry/i]) {
    assert.deepEqual(installed.filter((p) => forbidden.test(p)), [], String(forbidden));
  }
});
