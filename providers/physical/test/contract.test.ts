/** What holds for any protocol: conformance, authority, tenants, agents, and configuration that is refused. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerConformance } from "@appport/testing/providers";
import { getIntegration, lintIntegration } from "@appport/protocol";
import { physical, type PhysicalConfiguration } from "../src/index.js";
import { ALL, host, httpPlant, mqttPlant, Refused, until } from "./support/harness.js";
import { HttpGateway } from "./support/device.js";

const forbidden = (e: Refused) => e.code === "FORBIDDEN";
const missing = (e: Refused) => e.code === "NOT_FOUND";

test("providerConformance, and a manifest that names no protocol", async () => {
  const report = await providerConformance(physical, { config: { connections: {}, resources: [] } });
  assert.deepEqual(report.failures, []);
  const h = await host({ connections: {}, resources: [] });
  const manifest = h.application.manifest() as any;
  // The one warning is true: what a device did is verified by its own answer, not by a second capability.
  assert.ok(getIntegration(manifest));
  assert.deepEqual(lintIntegration(manifest).filter((l: any) => !/declares no state verification/.test(l.message)), []);
  assert.ok(manifest.capabilities.every((c: any) => !/mqtt|http/i.test(c.name)));
  assert.deepEqual(manifest.capabilities.filter((c: any) => c.effect === "consequential").map((c: any) => c.name).sort(), ["physical.actuate", "physical.advise", "physical.events.submit"]);
  await h.close();
});

test("a resource described over MQTT and over HTTP is the same to an application", async () => {
  const [m, w] = await Promise.all([host(mqttPlant({ port: 9 }), { "connection-1": "a:b" }), host(httpPlant(9), { "connection-1": "x" })]);
  const [a, b] = await Promise.all([m, w].map((h) => h.call("physical.resources.get", { resource: "pump-1" })));
  assert.deepEqual(a, b);
  await Promise.all([m.close(), w.close()]);
});

test("authority: every capability needs its own permission, an actuation is not reached as anything less, and `requires` adds to it", async () => {
  const gateway = new HttpGateway();
  await gateway.up();
  const config = httpPlant(gateway.port) as any;
  config.resources[1].capabilities.setSpeed.requires = ["plant.pumps.operate"];
  const h = await host(config, { "connection-1": gateway.authorization });
  try {
    await until("the pump", async () => (await h.call("physical.resources.state", { resource: "pump-1" })).availability === "connected");
    const actuate = (permissions: string[], name = "physical.actuate", o = {}) => h.call(name, { resource: "pump-1", capability: "setSpeed", input: { rpm: 5 } }, { key: "k", permissions, ...o });
    for (const permission of ALL) {
      const without = ALL.filter((p) => p !== permission);
      const name = { "physical.read": "physical.resources.list", "physical.consume": "physical.events.read", "physical.submit": "physical.events.submit", "physical.monitor": "physical.health" }[permission] ?? permission;
      const input = name === "physical.events.submit" ? { resource: "pump-1", type: "alarm.raised", data: {} } : name.includes("ctuate") || name.includes("dvise") || name.includes("query") ? { resource: "pump-1", capability: "setSpeed", input: {} } : {};
      await assert.rejects(h.call(name, input, { ...(/actuate|advise|submit/.test(name) ? { key: "k" } : {}), permissions: without }), forbidden, permission);
    }
    await assert.rejects(actuate(["physical.actuate"]), forbidden);
    await assert.rejects(actuate(["physical.actuate", "plant.pumps.operate"], "physical.actuate", { attributes: { feltkitType: "agent" } }), forbidden);
    await assert.rejects(actuate([...ALL, "plant.pumps.operate"], "physical.advise"), (e: Refused) => e.code === "INVALID_REQUEST" && /physical.actuate/.test(e.message));
    await assert.rejects(actuate([...ALL, "plant.pumps.operate"], "physical.query"), (e: Refused) => e.code === "INVALID_REQUEST");
    for (const input of [{ rpm: 9000 }, { rpm: 5, force: true }, {}]) await assert.rejects(h.call("physical.actuate", { resource: "pump-1", capability: "setSpeed", input }, { key: "k", permissions: ["physical.actuate", "plant.pumps.operate"] }), (e: Refused) => e.code === "INVALID_INPUT");
    await assert.rejects(h.call("physical.actuate", { resource: "pump-1", capability: "setSpeed", input: { rpm: 5 } }, { permissions: [...ALL, "plant.pumps.operate"] }), "without a key");
    assert.equal(gateway.commands.length, 0, "none of it reached the gateway");
    assert.equal(h.records().length, 0);
    assert.ok(h.log.some((l) => /denied request=\S+ principal=ada/.test(l)));
    assert.equal((await actuate(["physical.actuate", "plant.pumps.operate"])).status, "completed");
  } finally { await h.close(); await gateway.down(); }
});

test("tenants: another tenant's resources do not exist, by any capability, and events go to their own", async () => {
  const gateway = new HttpGateway();
  await gateway.up();
  const config = httpPlant(gateway.port) as any;
  config.resources = [{ ...config.resources[1], tenant: "acme", location: undefined, identifiers: ["nfc:04a22b1c5d6e80"] }, { id: "van-1", type: "vehicle.van", name: "Van", tenant: "globex" }, { id: "gate", type: "access.gate", name: "Shared gate" }].map((r) => JSON.parse(JSON.stringify(r)));
  const h = await host(config, { "connection-1": gateway.authorization });
  try {
    const acme = { attributes: { tenantId: "acme" } };
    const globex = { attributes: { feltkitTenant: { id: "globex", role: "member" } } };
    const names = async (o: object) => (await h.call("physical.resources.list", {}, o)).items.map((r: any) => r.id);
    assert.deepEqual([await names(acme), await names(globex), await names({})], [["pump-1"], ["van-1"], ["gate"]]);
    for (const o of [globex, {}]) {
      await assert.rejects(h.call("physical.resources.get", { resource: "pump-1" }, o), missing);
      await assert.rejects(h.call("physical.resources.state", { resource: "pump-1" }, o), missing);
      await assert.rejects(h.call("physical.actuate", { resource: "pump-1", capability: "setSpeed", input: { rpm: 1 } }, { key: "t", ...o }), missing);
      assert.equal((await h.call("physical.resources.resolve", { scanned: "nfc:04:A2:2B:1C:5D:6E:80" }, o)).resource, null);
    }
    assert.equal((await h.call("physical.resources.resolve", { scanned: "nfc:04:A2:2B:1C:5D:6E:80" }, acme)).resource.id, "pump-1");
    await assert.rejects(h.call("physical.discovery.list", {}, acme), forbidden);
    const sending = h.call("physical.events.submit", { resource: "pump-1", type: "alarm.raised", data: { code: "HOT" } }, { key: "e", id: "gateway-1", ...acme });
    assert.deepEqual((await h.call("physical.events.read", { waitMs: 100 }, globex)).events, []);
    const mine = await h.call("physical.events.read", { waitMs: 2000 }, acme);
    assert.equal(mine.events[0].tenant, "acme");
    // Globex confirming acme's position releases nothing of acme's.
    await h.call("physical.events.read", { cursor: mine.cursor }, globex);
    assert.equal((await h.call("physical.events.read", {})).events.length, 1, "the application's own consumer sees every tenant's, marked");
    await h.call("physical.events.read", { cursor: mine.cursor }, acme);
    await sending;
  } finally { await h.close(); await gateway.down(); }
});

test("listing: filters and pages", async () => {
  const h = await host({ connections: {}, resources: [1, 2, 3, 4, 5].map((i) => ({ id: `room-${i}`, type: i % 2 ? "space.room.guest" : "space.room", name: `Room ${i}`, labels: { floor: String(i > 3) } })) });
  const one = await h.call("physical.resources.list", { limit: 2, type: "space.room" });
  assert.deepEqual([one.items.map((r: any) => r.id), one.next], [["room-1", "room-2"], "room-2"]);
  assert.deepEqual((await h.call("physical.resources.list", { cursor: "room-4" })).items.map((r: any) => r.id), ["room-5"]);
  assert.equal((await h.call("physical.resources.list", { type: "space.room.guest", label: "floor=true" })).items.length, 1);
  assert.deepEqual((await h.call("physical.resources.list", { type: "space.ro" })).items, []);
  await h.close();
});

test("configuration that is ambiguous, unsafe or unenforceable does not start", async () => {
  const mqtt = () => JSON.parse(JSON.stringify(mqttPlant({ port: 9 })));
  const http = () => JSON.parse(JSON.stringify(httpPlant(9)));
  const cases: Array<[RegExp, () => any, (c: any) => void]> = [
    [/unencrypted/, mqtt, (c) => { c.connections.plant.url = "mqtt://10.0.0.5"; }],
    [/unencrypted/, http, (c) => { c.connections.gateway.url = "http://gateway.example"; }],
    [/holds a credential/, mqtt, (c) => { c.connections.plant.url = "mqtts://u:secret@broker.example"; }],
    [/must be https/, http, (c) => { c.connections.gateway.url = "file:///etc/passwd"; }],
    [/without wildcards/, mqtt, (c) => { c.resources[1].capabilities.setSpeed.target = "plant/#"; }],
    [/already state of pump-1/, mqtt, (c) => { c.resources[2].state = "plant/pump-1/telemetry"; }],
    [/discovery overlaps/, mqtt, (c) => { c.connections.plant.discovery = "plant/#"; }],
    [/path beginning/, http, (c) => { c.resources[1].capabilities.setSpeed.target = "//evil.example/x/../y"; }],
    [/needs a replies topic/, mqtt, (c) => { delete c.resources[1].replies; }],
    [/additionalProperties: false/, mqtt, (c) => { delete c.resources[1].capabilities.setSpeed.input.additionalProperties; }],
    [/"minProperties" is not enforced/, mqtt, (c) => { c.resources[1].capabilities.setSpeed.input.minProperties = 1; }],
    [/registered twice/, mqtt, (c) => { c.resources.push(c.resources[0]); }],
    [/is on both/, mqtt, (c) => { c.resources[0].identifiers = ["nfc:04A22B1C5D6E80"]; }],
    [/not registered/, mqtt, (c) => { c.resources[1].location = "nowhere"; }],
    [/not configured/, mqtt, (c) => { c.resources[1].connection = "other"; }],
    [/arrive by webhook/, http, (c) => { c.resources[1].events["alarm.raised"].source = "/x"; }]
  ];
  for (const [message, base, change] of cases) {
    const config = base();
    change(config);
    await assert.rejects(host(config as PhysicalConfiguration, { "connection-1": "a:b" }), message, String(message));
  }
});
