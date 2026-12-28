/**
 * Home Assistant through the provider, against a stand-in built from frames a real Home Assistant sent
 * (`test/fixtures/homeassistant`, both supported versions). Real Home Assistant runs in `homeassistant-live.test.ts`.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { providerConformance } from "@appport/testing/providers";
import { HomeAssistantAdapter } from "../src/adapters/homeassistant.js";
import { compile, type PhysicalConfiguration } from "../src/config.js";
import { physical } from "../src/index.js";
import { FakeHomeAssistant, fixture, HA_VERSIONS, type HaVersion } from "./support/homeassistant/server.js";
import { host, Refused, until, type Host } from "./support/harness.js";

const NONE = { type: "object", properties: {}, additionalProperties: false };
const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });
const act = (target: string, input: Record<string, unknown> = NONE, more: Record<string, unknown> = {}) => ({ description: `Does what ${(target.split(".")[1] ?? target).replaceAll("_", " ")} says`, effect: "actuation" as const, format: "input" as const, target, input, timeoutSeconds: 2, ...more });

/** A home on Home Assistant, as the snapshot (M2) will write one. */
function home(url: string, over: { connection?: Record<string, unknown>; resources?: Record<string, unknown>[]; light?: Record<string, unknown> } = {}): PhysicalConfiguration {
  const on = (id: string) => ({ connection: "home", state: id, timePath: "lu", reportEverySeconds: 0.1 });
  return {
    connections: { home: { protocol: "homeassistant", url, credential: "connection-1", ...over.connection } },
    resources: [
      { id: "bedroom", type: "space.area", name: "Bedroom" },
      {
        id: "light.bed_light", type: "device.light", name: "Bed light", location: "bedroom", ...on("light.bed_light"),
        properties: { state: { schema: { type: "string", enum: ["on", "off"] } }, brightness: { schema: nullable({ type: "integer", minimum: 0, maximum: 255 }), path: "attributes.brightness" } },
        capabilities: {
          turn_on: act("light.turn_on", { type: "object", properties: { brightness_pct: { type: "integer", minimum: 0, maximum: 100 } }, additionalProperties: false }, { agents: true }),
          turn_off: act("light.turn_off", NONE, { agents: true })
        },
        ...over.light
      },
      { id: "switch.decorative_lights", type: "device.switch", name: "Decorative lights", ...on("switch.decorative_lights"), properties: { state: { schema: { type: "string" } } }, capabilities: { turn_on: act("switch.turn_on") } },
      {
        id: "cover.hall_window", type: "device.cover", name: "Hall window", ...on("cover.hall_window"),
        properties: { state: { schema: { type: "string" } }, position: { schema: nullable({ type: "integer", minimum: 0, maximum: 100 }), path: "attributes.current_position" } },
        capabilities: { set_cover_position: act("cover.set_cover_position", { type: "object", properties: { position: { type: "integer", minimum: 0, maximum: 100 } }, required: ["position"], additionalProperties: false }) }
      },
      { id: "fan.living_room_fan", type: "device.fan", name: "Living room fan", ...on("fan.living_room_fan"), properties: { state: { schema: { type: "string" } }, percentage: { schema: nullable({ type: "integer" }), path: "attributes.percentage" } } },
      { id: "sensor.outside_temperature", type: "sensor.temperature", name: "Outside temperature", ...on("sensor.outside_temperature"), properties: { temperature: { schema: { type: "number" }, unit: "°C", path: "value" } } },
      { id: "light.not_in_home_assistant", type: "device.light", name: "A light HA does not have", ...on("light.not_in_home_assistant"), capabilities: { turn_on: act("light.turn_on", NONE, { agents: true }) } },
      ...(over.resources ?? [])
    ]
  } as unknown as PhysicalConfiguration;
}

const opened: Array<{ close(): Promise<void> }> = [];
after(async () => { for (const o of opened.reverse()) await o.close(); });

async function setup(version: HaVersion = "2026.12.4", over: Parameters<typeof home>[1] = {}, token?: string): Promise<{ ha: FakeHomeAssistant; h: Host }> {
  const ha = await FakeHomeAssistant.start(version);
  opened.push(ha);
  const h = await host(home(ha.url, over), { "connection-1": token ?? ha.token });
  opened.push(h);
  await until("the initial state", async () => (await h.call("physical.resources.state", { resource: "light.bed_light" })).availability === "connected");
  return { ha, h };
}

const state = (h: Host, resource: string) => h.call("physical.resources.state", { resource });
const reading = async (h: Host, resource: string, property: string) => (await state(h, resource)).properties[property];
const events = async (h: Host) => (await h.call("physical.events.read", { limit: 500, waitMs: 0 })).events as any[];
const actuate = (h: Host, resource: string, capability: string, input: Record<string, unknown>, key: string, o: Record<string, unknown> = {}) =>
  h.call("physical.actuate", { resource, capability, input }, { key, ...o });

// ── Contract ──────────────────────────────────────────────────────────────────────────────────────────────────────

test("providerConformance on a Home Assistant connection; nothing an application sees names the protocol except provenance", async () => {
  const { ha, h } = await setup();
  const report = await providerConformance(physical, { config: home(ha.url), credentials: { "connection-1": ha.token } });
  assert.deepEqual(report.failures, []);
  const manifest = h.application.manifest() as any;
  assert.ok(manifest.capabilities.every((c: any) => !/homeassistant|home_assistant/i.test(JSON.stringify(c))));
  const described = await h.call("physical.resources.get", { resource: "light.bed_light" });
  assert.ok(!/homeassistant|light\.turn_on/.test(JSON.stringify(described)), "a resource is described without its protocol or Home Assistant's action names");
});

// ── Connection and credential ─────────────────────────────────────────────────────────────────────────────────────

test("the access token from custody is sent in the auth message and nowhere else", async () => {
  const { ha, h } = await setup();
  ha.answerAction = () => ({ success: false, error: { code: "home_assistant_error", message: "boom" } });
  await assert.rejects(actuate(h, "light.bed_light", "turn_on", {}, "k1"));
  const auth = ha.received.filter((f) => f.type === "auth");
  assert.equal(auth.length, 1);
  assert.equal(auth[0].access_token, ha.token);
  assert.ok(ha.received.filter((f) => f.type !== "auth").every((f) => !JSON.stringify(f).includes(ha.token)));
  const everywhere = JSON.stringify([h.log, await h.call("physical.health"), await state(h, "light.bed_light"), h.application.manifest(), h.records()]);
  assert.ok(!everywhere.includes(ha.token), "the token leaked into logs, health, state, manifest or call records");
});

test("a refused token is not tried again, because Home Assistant counts refusals toward a ban", async () => {
  const ha = await FakeHomeAssistant.start();
  opened.push(ha);
  const h = await host(home(ha.url), { "connection-1": "not-the-token" });
  opened.push(h);
  const health = await until("refusal", async () => { const r = await h.call("physical.health"); return r.connections[0].detail?.includes("refused this credential") ? r : null; });
  assert.equal(health.connections[0].up, false);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(ha.authAttempts, 1);
  assert.equal((await state(h, "light.bed_light")).availability, "unavailable");
});

test("a connection is refused at start without a credential, or with another protocol's settings", () => {
  const base = home("https://ha.example:8123");
  const without = (c: Record<string, unknown>) => ({ ...base, connections: { home: { ...base.connections.home, ...c } } }) as PhysicalConfiguration;
  assert.throws(() => compile(without({ credential: undefined })), /needs a credential/);
  for (const key of ["clientId", "pollSeconds", "submitters", "ca", "sessionExpirySeconds"]) {
    assert.throws(() => compile(without({ [key]: key === "submitters" ? ["x"] : key === "ca" || key === "clientId" ? "x" : 60 })), new RegExp(`${key} does not apply to Home Assistant`));
  }
  assert.throws(() => compile(without({ discovery: "label:appport" })), /discovery is not supported for Home Assistant yet/);
  assert.throws(() => compile(without({ url: "http://ha.example:8123" })), /unencrypted/);
  assert.doesNotThrow(() => compile(without({ url: "http://ha.example:8123", allowInsecure: true })));
});

// ── State and events ──────────────────────────────────────────────────────────────────────────────────────────────

test("the state at connection becomes readings, not events; Home Assistant's own time is the reading's time", async () => {
  const { ha, h } = await setup();
  const temperature = await reading(h, "sensor.outside_temperature", "temperature");
  assert.equal(temperature.value, 15.6, "a sensor's state arrives as a string and is read as a number");
  assert.equal(temperature.unit, "°C");
  assert.deepEqual(temperature.provenance, { connection: "home", protocol: "homeassistant", source: "sensor.outside_temperature", time: "device", retained: true });
  // `lu` is left out of the initial state when it equals `lc`: the time is `lc`.
  assert.equal(temperature.at, new Date(ha.states.get("sensor.outside_temperature").lc * 1000).toISOString());
  assert.equal((await reading(h, "light.bed_light", "brightness")).value, null, "an off light's brightness is null, and that is valid");
  assert.deepEqual(await events(h), []);
});

test("a change becomes a reading and a state.reported event, with the time Home Assistant gives", async () => {
  const { ha, h } = await setup();
  ha.change("light.bed_light", "on", { brightness: 102 });
  const [reported] = await until("state.reported", async () => { const found = (await events(h)).filter((e) => e.type === "state.reported"); return found.length ? found : null; });
  assert.equal(reported.resource, "light.bed_light");
  assert.deepEqual(reported.data, { properties: { state: "on", brightness: 102 } });
  assert.equal(reported.at, new Date(ha.states.get("light.bed_light").lc * 1000).toISOString());
  assert.equal(reported.provenance.protocol, "homeassistant");
  // Only `lu` moves when attributes change and the state does not.
  const lu = ha.states.get("light.bed_light").lc + 5;
  ha.push({ c: { "light.bed_light": { "+": { lu, a: { brightness: 50 } } } } });
  await until("the new brightness", async () => (await reading(h, "light.bed_light", "brightness")).value === 50);
  assert.equal((await reading(h, "light.bed_light", "brightness")).at, new Date(lu * 1000).toISOString());
});

test("unavailable and removed entities are not connected; an unknown value is no reading", async () => {
  const { ha, h } = await setup();
  ha.change("switch.decorative_lights", "unavailable");
  await until("disconnected", async () => (await state(h, "switch.decorative_lights")).availability === "disconnected");
  assert.match((await state(h, "switch.decorative_lights")).detail, /reports it unavailable/);
  ha.change("switch.decorative_lights", "on");
  await until("connected again", async () => (await state(h, "switch.decorative_lights")).availability === "connected");
  const changes = (await events(h)).filter((e) => e.type === "availability.changed" && e.resource === "switch.decorative_lights").map((e) => e.data);
  assert.deepEqual(changes, [{ from: "connected", to: "disconnected" }, { from: "disconnected", to: "connected" }]);

  ha.push({ r: ["fan.living_room_fan"] });
  await until("removed", async () => (await state(h, "fan.living_room_fan")).availability === "disconnected");
  assert.match((await state(h, "fan.living_room_fan")).detail, /removed from Home Assistant/);

  ha.change("sensor.outside_temperature", "unknown");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await reading(h, "sensor.outside_temperature", "temperature")).value, 15.6);
  assert.equal((await state(h, "sensor.outside_temperature")).availability, "connected");
});

test("what Home Assistant says of an entity that is not configured is ignored", async () => {
  const { ha, h } = await setup();
  const lc = Date.now() / 1000;
  ha.push({ a: { "light.ceiling_lights": { s: "on", a: {}, c: "x", lc } }, c: { "light.ceiling_lights": { "+": { s: "off", lc } }, "light.bed_light": { "+": { s: "on", lc } } } });
  await until("the configured one", async () => (await reading(h, "light.bed_light", "state")).value === "on");
  await assert.rejects(state(h, "light.ceiling_lights"), (e: Refused) => e.code === "NOT_FOUND");
  assert.ok((await events(h)).every((e) => e.resource !== "light.ceiling_lights"));
  assert.ok(!h.log.some((l) => /ceiling_lights/.test(l)));
});

test("after a reconnection, what changed meanwhile is reported once with Home Assistant's time, and the gap is said", async () => {
  const { ha, h } = await setup();
  await events(h);
  ha.drop();
  await until("down", async () => !(await h.call("physical.health")).connections[0].up);
  const lc = Date.now() / 1000;
  ha.push({ c: { "cover.hall_window": { "+": { s: "closed", lc, a: { current_position: 0 } } } } });
  await until("up again", async () => (await h.call("physical.health")).connections[0].reconnects === 1, 8000);
  await until("the cover", async () => (await reading(h, "cover.hall_window", "position")).value === 0);
  const reported = (await events(h)).filter((e) => e.type === "state.reported");
  assert.deepEqual(reported.map((e) => e.resource), ["cover.hall_window"], "only what changed while disconnected is reported");
  assert.equal(reported[0].at, new Date(lc * 1000).toISOString());
  assert.ok(h.log.some((l) => /gap from .* to .*: changes in between are not known/.test(l)));
});

test("while Home Assistant starts up, its entities are not there until it reports them, and nothing is sent to them", async () => {
  const { ha, h } = await setup();
  await events(h);
  ha.loading = true;
  ha.drop();
  // Up again, with an empty initial state: what was known before the restart is not claimed now.
  await until("up, loading", async () => (await state(h, "light.bed_light")).availability === "disconnected", 8000);
  assert.equal((await state(h, "light.bed_light")).detail, "Home Assistant does not report it now");
  await assert.rejects(actuate(h, "light.bed_light", "turn_on", {}, "k-loading"), (e: Refused) => e.code === "physical.UNAVAILABLE");
  assert.deepEqual(ha.actions(), []);
  const seen = (await events(h)).length;
  ha.finishLoading();
  await until("connected", async () => (await state(h, "light.bed_light")).availability === "connected");
  assert.equal((await actuate(h, "light.bed_light", "turn_on", {}, "k-loaded")).status, "sent");
  // Entities that come back unchanged are state, not news: only availability changes are events.
  assert.ok((await events(h)).slice(seen).every((e) => e.type === "availability.changed"));
});

// ── Commands ──────────────────────────────────────────────────────────────────────────────────────────────────────

test("an action targets the configured entity with the caller's input, and success is reported as sent", async () => {
  const { ha, h } = await setup();
  const result = await actuate(h, "light.bed_light", "turn_on", { brightness_pct: 40 }, "k-on");
  assert.equal(result.status, "sent");
  const [frame] = ha.actions();
  assert.deepEqual({ domain: frame.domain, service: frame.service, target: frame.target, service_data: frame.service_data }, { domain: "light", service: "turn_on", target: { entity_id: "light.bed_light" }, service_data: { brightness_pct: 40 } });
  // A caller cannot name another entity: the input admits nothing undeclared.
  await assert.rejects(actuate(h, "light.bed_light", "turn_on", { entity_id: "light.kitchen_lights" }, "k-other"), (e: Refused) => e.code === "INVALID_INPUT");
  // The same key is the same act: answered from the record, not sent again.
  assert.deepEqual(await actuate(h, "light.bed_light", "turn_on", { brightness_pct: 40 }, "k-on"), result);
  assert.equal(ha.actions().length, 1);
});

test("refusals before anything ran are not delivered, and the same key may try again", async () => {
  const { ha, h } = await setup();
  for (const code of ["not_found", "invalid_format", "service_validation_error"]) {
    ha.answerAction = () => ({ success: false, error: { code, message: `${code} said by HA` } });
    const before = ha.actions().length;
    await assert.rejects(actuate(h, "light.bed_light", "turn_on", {}, `k-${code}`), (e: Refused) => e.code === "physical.NOT_DELIVERED" && e.message.includes(code));
    ha.answerAction = () => ({ success: true });
    assert.equal((await actuate(h, "light.bed_light", "turn_on", {}, `k-${code}`)).status, "sent");
    assert.equal(ha.actions().length, before + 2);
  }
});

test("any other failure, a lost connection or no answer is unknown, and is never sent again", async () => {
  const { ha, h } = await setup("2026.12.4", { light: { capabilities: { turn_on: act("light.turn_on", NONE, { agents: true, timeoutSeconds: 0.3 }) } } });
  const unknown = (e: Refused) => e.details.reason === "EFFECT_OUTCOME_UNKNOWN";
  for (const [answer, key] of [[{ success: false, error: { code: "home_assistant_error", message: "Zigbee timeout" } }, "k-error"], ["silent", "k-silent"], ["close", "k-close"]] as const) {
    ha.answerAction = () => answer;
    const before = ha.actions().length;
    await assert.rejects(actuate(h, "light.bed_light", "turn_on", {}, key), unknown);
    ha.answerAction = () => ({ success: true });
    await until("connected", async () => (await state(h, "light.bed_light")).availability === "connected", 8000);
    await assert.rejects(actuate(h, "light.bed_light", "turn_on", {}, key), unknown);
    assert.equal(ha.actions().length, before + 1, `${key} was sent again`);
  }
});

test("nothing is sent while Home Assistant is unreachable, or for an entity it does not report", async () => {
  const { ha, h } = await setup();
  const ghost = await state(h, "light.not_in_home_assistant");
  assert.deepEqual([ghost.availability, ghost.detail], ["disconnected", "Home Assistant does not report it now"]);
  await assert.rejects(actuate(h, "light.not_in_home_assistant", "turn_on", {}, "k-ghost"), (e: Refused) => e.code === "physical.UNAVAILABLE");
  await ha.close();
  await until("unavailable", async () => (await state(h, "light.bed_light")).availability === "unavailable");
  await assert.rejects(actuate(h, "light.bed_light", "turn_on", {}, "k-down"), (e: Refused) => e.code === "physical.UNAVAILABLE");
  assert.deepEqual(ha.actions(), []);
});

test("an actuation is open to an agent only where the configuration says so", async () => {
  const { ha, h } = await setup();
  const agent = { attributes: { agent: true } };
  await assert.rejects(actuate(h, "switch.decorative_lights", "turn_on", {}, "k-a1", agent), (e: Refused) => e.code === "FORBIDDEN");
  assert.equal((await actuate(h, "light.bed_light", "turn_on", {}, "k-a2", agent)).status, "sent");
  assert.ok(await state(h, "switch.decorative_lights"), "reading stays open to an agent");
  await assert.rejects(actuate(h, "light.bed_light", "turn_on", {}, "k-a3", { permissions: ["physical.read"] }), (e: Refused) => e.code === "FORBIDDEN");
  assert.equal(ha.actions().length, 1);
});

// ── Configuration ─────────────────────────────────────────────────────────────────────────────────────────────────

test("a Home Assistant resource that is ambiguous or unsafe does not start", () => {
  const resource = (r: Record<string, unknown>) => compile({ connections: { home: { protocol: "homeassistant", url: "https://ha.example", credential: "connection-1" } }, resources: [{ id: "x", type: "device.light", name: "X", connection: "home", ...r }] } as PhysicalConfiguration);
  const light = { state: "light.x" };
  assert.throws(() => resource({}), /state names its entity/);
  assert.throws(() => resource({ state: "Light.X" }), /entity id/);
  assert.throws(() => resource({ state: "plant/x/telemetry" }), /entity id/);
  assert.throws(() => resource({ ...light, capabilities: { open: act("lock.unlock") } }), /lock.unlock is not an action of light entities/);
  assert.throws(() => resource({ ...light, capabilities: { on: act("light-turn_on") } }), /Home Assistant action/);
  assert.throws(() => resource({ ...light, capabilities: { on: { ...act("light.turn_on"), format: undefined } } }), /format "input"/);
  assert.throws(() => resource({ ...light, capabilities: { on: { ...act("light.turn_on"), effect: "read" } } }), /read capabilities are not supported/);
  for (const key of ["entity_id", "device_id", "area_id", "floor_id", "label_id"]) {
    assert.throws(() => resource({ ...light, capabilities: { on: act("light.turn_on", { type: "object", properties: { [key]: { type: "string" } }, additionalProperties: false }) } }), new RegExp(`may not carry ${key}`));
  }
  assert.throws(() => resource({ ...light, availability: { source: "x", online: "1", offline: "0" } }), /Home Assistant says whether an entity is available/);
  assert.throws(() => resource({ ...light, events: { "button.pressed": { data: { type: "object" } } } }), /events of Home Assistant entities are not supported yet/);
  assert.throws(() => compile({ connections: { home: { protocol: "homeassistant", url: "https://ha.example", credential: "connection-1" } }, resources: [
    { id: "a", type: "device.light", name: "A", connection: "home", state: "light.x" }, { id: "b", type: "device.light", name: "B", connection: "home", state: "light.x" }
  ] } as PhysicalConfiguration), /already state of a/);
  assert.doesNotThrow(() => resource({ ...light, capabilities: { on: act("light.turn_on") } }));
});

test("at start, capabilities Home Assistant does not offer as configured are said", async () => {
  // `kelvin` is 2025.1's name for what 2026.12 calls `color_temp_kelvin`.
  const kelvin = { capabilities: { turn_on: act("light.turn_on", { type: "object", properties: { kelvin: { type: "integer" } }, additionalProperties: false }), nope: act("light.no_such_action") } };
  for (const version of HA_VERSIONS) {
    const { h } = await setup(version, { light: kelvin });
    const warning = await until("the check", () => h.log.find((l) => /does not offer/.test(l)));
    assert.match(warning, /light.bed_light nope: Home Assistant has no action light.no_such_action/);
    if (version === "2026.12.4") assert.match(warning, /light.bed_light turn_on: light.turn_on has no field kelvin/);
    else assert.doesNotMatch(warning, /no field kelvin/);
  }
});

// ── Recorded sessions ─────────────────────────────────────────────────────────────────────────────────────────────

test("each version's recorded session gives the readings Home Assistant ended with", async () => {
  for (const version of HA_VERSIONS) {
    const recorded = fixture(version, "subscribe-entities");
    const removed: string = recorded.removedEntity;
    const { ha, h } = await setup(version, { resources: [{ id: removed, type: "sensor.gas", name: "Gas", connection: "home", state: removed }] });
    for (const e of recorded.changeEvents) ha.push(e.event);
    // What each entity's state and position were last said to be, folded from the same frames.
    const last = new Map<string, Record<string, unknown>>();
    for (const e of recorded.changeEvents) for (const [id, d] of Object.entries(e.event.c ?? {}) as [string, any][]) last.set(id, { ...last.get(id), ...(d["+"].s !== undefined ? { s: d["+"].s } : {}), ...d["+"].a });
    await until(`${version} removal`, async () => (await state(h, removed)).availability === "disconnected");
    for (const id of ["light.bed_light", "switch.decorative_lights", "cover.hall_window", "fan.living_room_fan"]) {
      const said = last.get(id);
      if (!said) continue;
      const s = await state(h, id);
      if (said.s !== undefined) assert.equal(s.properties.state.value, said.s, `${version} ${id} state`);
      if ("current_position" in said) assert.equal(s.properties.position.value, said.current_position, `${version} ${id} position`);
      if ("percentage" in said) assert.equal(s.properties.percentage.value, said.percentage, `${version} ${id} percentage`);
    }
  }
});

// ── The adapter alone ─────────────────────────────────────────────────────────────────────────────────────────────

test("an unanswered ping drops the connection, which is opened again", async () => {
  const ha = await FakeHomeAssistant.start();
  opened.push(ha);
  const said: string[] = [];
  const config = physical.configuration!.validate(home(ha.url));
  assert.ok(config.ok);
  const compiled = compile(config.value);
  const adapter = new HomeAssistantAdapter({
    name: "home", config: compiled.connections.get("home")!, credential: ha.token, resources: [...compiled.resources.values()].filter((r) => r.config.connection === "home"),
    timing: { pingEveryMs: 100, pongWithinMs: 100, firstBackoffMs: 50 },
    sink: { connected: () => said.push("connected"), disconnected: (reason) => said.push(`down: ${reason}`), message: () => undefined, answered: () => undefined, candidates: () => undefined, log: { info: () => undefined, warn: () => undefined } }
  });
  opened.push(adapter);
  adapter.start();
  await until("connected", () => said.includes("connected"));
  ha.answerPings = false;
  await until("dropped", () => said.some((s) => /did not answer a ping/.test(s)));
  ha.answerPings = true;
  await until("again", () => said.filter((s) => s === "connected").length >= 2);
  assert.ok(ha.connections >= 2);
});
