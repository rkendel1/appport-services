/**
 * Against a real Home Assistant, in Docker:
 *
 *   PHYSICAL_LIVE_HA=2026.12.4 node --test dist/test/homeassistant-live.test.js
 *
 * Without PHYSICAL_LIVE_HA these tests are reported as skipped, with the reason. With it and without Docker they fail,
 * saying so. CI runs them per supported release (job `physical-homeassistant`).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { providerConformance } from "@appport/testing/providers";
import type { PhysicalConfiguration } from "../src/config.js";
import { buildSnapshot, readHomeAssistant, type SnapshotReport } from "../src/homeassistant/index.js";
import { physical } from "../src/index.js";
import { startHomeAssistant, type LiveHomeAssistant } from "./support/homeassistant/container.js";
import { host, Refused, until, type Host } from "./support/harness.js";

const VERSION = process.env.PHYSICAL_LIVE_HA;
const skip = VERSION ? false : "set PHYSICAL_LIVE_HA to a Home Assistant release (e.g. 2026.12.4) to run against a real one; needs Docker";

let ha: LiveHomeAssistant;
let config: PhysicalConfiguration;
let report: SnapshotReport;
let h: Host;
const opened: Array<{ close(): Promise<void> }> = [];

before(async () => {
  if (!VERSION) return;
  ha = await startHomeAssistant(VERSION);
  ({ config, report } = buildSnapshot(await readHomeAssistant({ url: ha.url, token: ha.token, allowInsecure: true }), { url: ha.url, label: "AppPort", connection: "home", credential: "connection-1" }));
  h = await host(config, { "connection-1": ha.token });
  opened.push(h);
}, { timeout: 600_000 });

after(async () => {
  for (const o of opened.reverse()) await o.close();
  await ha?.stop();
}, { timeout: 120_000 });

const state = (resource: string) => h.call("physical.resources.state", { resource });
const LONG = 60_000;

test("a non-admin snapshot of a real Home Assistant has exactly the labelled entities, in their areas", { skip }, () => {
  const entities = config.resources.filter((r) => r.connection === "home").map((r) => r.id);
  assert.deepEqual(entities, [...ha.labelled]);
  assert.ok(!entities.includes(ha.unlabelledLight));
  const entityLevel = report.skipped.filter((s) => !/^[a-z_]+\.[a-z_]+[ :]/.test(s.reason));
  assert.deepEqual(entityLevel, [], "no labelled entity was left out");
  assert.ok(config.resources.some((r) => r.id === "floor.ground_floor"));
  assert.ok(config.resources.filter((r) => r.connection === "home").some((r) => r.location?.startsWith("area.")));
  // A tag such as `beta` names no version; a release does.
  if (/^\d/.test(VERSION!)) assert.equal(report.haVersion, VERSION);
});

test("the provider runs the snapshot: every capability is offered, state arrives, actions are sent and their effect observed", { skip, timeout: 120_000 }, async () => {
  for (const id of ha.labelled) await until(`${id} reported`, async () => ["connected", "disconnected"].includes((await state(id)).availability), LONG);
  assert.ok(!h.log.some((l) => /does not offer/.test(l)), `the start check found the snapshot out of date: ${h.log.find((l) => /does not offer/.test(l))}`);

  const light = config.resources.find((r) => r.id.startsWith("light.") && r.capabilities?.turn_on && "brightness_pct" in ((r.capabilities.turn_on.input as any).properties ?? {}))!;
  await h.call("physical.actuate", { resource: light.id, capability: "turn_off", input: {} }, { key: "off-1" });
  await until("off", async () => (await state(light.id)).properties.state?.value === "off", LONG);
  const { cursor } = await h.call("physical.events.read", { limit: 500 });
  const result = await h.call("physical.actuate", { resource: light.id, capability: "turn_on", input: { brightness_pct: 40 } }, { key: "on-1" });
  assert.equal(result.status, "sent");
  const reported = await until("the light's state.reported", async () => {
    const page = await h.call("physical.events.read", { cursor, limit: 500, waitMs: 1000 });
    return page.events.find((e: any) => e.type === "state.reported" && e.resource === light.id && e.data.properties.state === "on");
  }, LONG);
  assert.equal(reported.data.properties.brightness, 102, "40% of 255, as Home Assistant reports it");
  assert.equal(reported.provenance.protocol, "homeassistant");

  const cover = config.resources.find((r) => r.capabilities?.set_cover_position)!;
  await h.call("physical.actuate", { resource: cover.id, capability: "set_cover_position", input: { position: 30 } }, { key: "cover-1" });
  await until("the cover at 30", async () => (await state(cover.id)).properties.position?.value === 30, LONG);
});

test("availability follows Home Assistant's own", { skip, timeout: 120_000 }, async () => {
  await until("connected", async () => (await state(ha.flakyOutlet)).availability === "connected", LONG);
  assert.equal((await ha.asAppport({ type: "call_service", domain: "input_boolean", service: "turn_off", target: { entity_id: "input_boolean.bridge_online" } })).success, true);
  await until("disconnected", async () => (await state(ha.flakyOutlet)).availability === "disconnected", LONG);
  assert.match((await state(ha.flakyOutlet)).detail, /reports it unavailable/);
  await assert.rejects(h.call("physical.actuate", { resource: ha.flakyOutlet, capability: "turn_on", input: {} }, { key: "flaky-1" }), (e: Refused) => e.code === "physical.UNAVAILABLE");
  await ha.asAppport({ type: "call_service", domain: "input_boolean", service: "turn_on", target: { entity_id: "input_boolean.bridge_online" } });
  await until("connected again", async () => (await state(ha.flakyOutlet)).availability === "connected", LONG);
});

test("what Home Assistant refuses is not delivered, and the same key may try again", { skip, timeout: 120_000 }, async () => {
  // An operator who widened a bound beyond what Home Assistant accepts.
  const widened = structuredClone(config);
  const light = widened.resources.find((r) => r.id.startsWith("light.") && r.capabilities?.turn_on && "brightness_pct" in ((r.capabilities.turn_on.input as any).properties ?? {}))!;
  (light.capabilities!.turn_on!.input as any).properties.brightness_pct.maximum = 500;
  const other = await host(widened, { "connection-1": ha.token });
  opened.push(other);
  await until("connected", async () => (await other.call("physical.resources.state", { resource: light.id })).availability === "connected", LONG);
  await assert.rejects(other.call("physical.actuate", { resource: light.id, capability: "turn_on", input: { brightness_pct: 300 } }, { key: "wide-1" }), (e: Refused) => e.code === "physical.NOT_DELIVERED" && /invalid_format/.test(e.message));
  assert.equal((await other.call("physical.actuate", { resource: light.id, capability: "turn_on", input: { brightness_pct: 30 } }, { key: "wide-1" })).status, "sent");
});

test("the provider's token cannot do what an administrator can", { skip }, async () => {
  const update = await ha.asAppport({ type: "config/entity_registry/update", entity_id: ha.labelled[0], labels: [] });
  assert.deepEqual([update.success, update.error?.code], [false, "unauthorized"]);
  const admin = await ha.asAppport({ type: "call_service", domain: "homeassistant", service: "reload_core_config" });
  assert.equal(admin.success, false);
});

test("a refused token is tried once, and Home Assistant logs one refusal", { skip, timeout: 120_000 }, async () => {
  const before = (ha.logs().match(/invalid authentication/gi) ?? []).length;
  const refused = await host(config, { "connection-1": "not-the-token" });
  opened.push(refused);
  await until("refused", async () => (await refused.call("physical.health")).connections[0].detail?.includes("refused this credential"), LONG);
  await new Promise((r) => setTimeout(r, 5000));
  const after = (ha.logs().match(/invalid authentication/gi) ?? []).length;
  assert.equal(after - before, 1, "one attempt, so the address is not banned");
});

test("providerConformance on the real configuration (declarations and schemas; the behaviour is the other tests')", { skip, timeout: 120_000 }, async () => {
  const conformance = await providerConformance(physical, { config, credentials: { "connection-1": ha.token } });
  assert.deepEqual(conformance.failures, []);
  assert.ok(["schemas", "declarations"].every((check) => conformance.ran.includes(check as never)), `ran: ${conformance.ran.join(", ")}`);
});

test("after Home Assistant restarts, the provider reconnects, says the gap, and acts again", { skip, timeout: 400_000 }, async () => {
  const light = config.resources.find((r) => r.id.startsWith("light.") && r.capabilities?.turn_off)!;
  await ha.restart();
  await until("reconnected", async () => {
    const health = await h.call("physical.health");
    return health.connections[0].up && health.connections[0].reconnects >= 1;
  }, 180_000);
  await until("the light reported", async () => (await state(light.id)).availability === "connected", LONG);
  assert.ok(h.log.some((l) => /gap from .* to .*: changes in between are not known/.test(l)));
  assert.equal((await h.call("physical.actuate", { resource: light.id, capability: "turn_off", input: {} }, { key: "after-restart" })).status, "sent");
});
