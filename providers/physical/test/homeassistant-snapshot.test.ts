/**
 * The snapshot: from what Home Assistant says (the recorded answers of 2025.1.4 and 2026.12.4) to configuration that an
 * operator reviews and commits, and that the adapter then runs.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSnapshot, readHomeAssistant, selectorSchema, type HomeAssistantData, type SnapshotOptions } from "../src/homeassistant/index.js";
import type { PhysicalConfiguration } from "../src/config.js";
import { FakeHomeAssistant, fixture, HA_VERSIONS, type HaVersion } from "./support/homeassistant/server.js";
import { host, until } from "./support/harness.js";

const opened: Array<{ close(): Promise<void> }> = [];
after(async () => { for (const o of opened.reverse()) await o.close(); });

/** What Home Assistant said, as `readHomeAssistant` returns it. A fresh copy each time, to change freely. */
function data(version: HaVersion): HomeAssistantData {
  const r = (name: string) => structuredClone(fixture(version, name).result.result);
  return {
    haVersion: version, labels: r("label-registry"), entities: r("entity-registry"), devices: r("device-registry"), areas: r("area-registry"),
    floors: r("floor-registry"), services: r("services"), states: r("states"), translations: r("translations-services").resources
  };
}
const OPTIONS: SnapshotOptions = { url: "https://ha.example:8123", label: "AppPort", connection: "home", credential: "connection-1" };
const snapshot = (d: HomeAssistantData, o: Partial<SnapshotOptions> = {}) => buildSnapshot(d, { ...OPTIONS, ...o });
const resource = (config: PhysicalConfiguration, id: string) => config.resources.find((r) => r.id === id);

/** Labels an entity (and gives it a state when it has none), as an administrator would in Home Assistant. */
function label(d: HomeAssistantData, entity_id: string, state?: { state: string; attributes: Record<string, unknown> }) {
  const entities = d.entities as HomeAssistantData["entities"][number][];
  let entry = entities.find((e) => e.entity_id === entity_id);
  if (!entry) { entry = { id: `reg-${entity_id}`, entity_id, labels: [] }; entities.push(entry); }
  entry.labels = [...(entry.labels ?? []), "appport"];
  if (state) (d.states as HomeAssistantData["states"][number][]).push({ entity_id, ...state });
}

// ── What is selected ──────────────────────────────────────────────────────────────────────────────────────────────

test("exactly the labelled entities, placed in their areas and floors", () => {
  for (const version of HA_VERSIONS) {
    const setup = fixture(version, "setup");
    const { config, report } = snapshot(data(version));
    const entities = config.resources.filter((r) => r.connection === "home").map((r) => r.id);
    assert.deepEqual(entities, [...setup.labelled].sort(), `${version}: every labelled entity, and only those`);
    assert.ok(!entities.includes(setup.unlabelledLight));
    assert.deepEqual(config.resources.filter((r) => r.type.startsWith("space.")).map((r) => r.id).sort(), ["area.bedroom", "area.kitchen", "area.living_room", "floor.ground_floor"]);
    assert.equal(resource(config, "area.bedroom")!.location, "floor.ground_floor");
    // An entity's own area wins over its device's.
    assert.equal(resource(config, setup.entityAreaOverride)!.location, "area.bedroom");
    for (const r of config.resources) if (r.location) assert.ok(resource(config, r.location), `${r.id} is in ${r.location}, which is configured`);
    assert.deepEqual(config.connections, { home: { protocol: "homeassistant", url: "https://ha.example:8123", credential: "connection-1" } });
    assert.equal(report.resources, setup.labelled.length);
    assert.ok(report.withoutRegistry > 0, "entities that cannot carry a label are counted");
  }
});

test("a label is found by name or id, and an unknown one is refused with the labels there are", () => {
  const d = data("2026.12.4");
  assert.equal(snapshot(d, { label: "appport" }).report.resources, snapshot(d, { label: "AppPort" }).report.resources);
  assert.throws(() => snapshot(d, { label: "agents" }), /no label "agents". It has: AppPort \(appport\)/);
});

test("labelled entities that cannot be offered are left out, and why is said", () => {
  const d = data("2026.12.4");
  const climate = d.entities.find((e) => e.entity_id.startsWith("climate."))!.entity_id;
  const weather = d.entities.find((e) => e.entity_id.startsWith("weather."))!.entity_id;
  label(d, climate);
  label(d, weather);
  label(d, "switch.no_state_yet");
  const disabled = d.entities.find((e) => e.entity_id === "switch.ac")!;
  (disabled as { disabled_by?: string }).disabled_by = "user";
  const { config, report } = snapshot(d);
  const why = Object.fromEntries(report.skipped.map((s) => [s.entity, s.reason]));
  assert.match(why[climate]!, /climate is excluded/);
  assert.match(why[weather]!, /the weather domain is not supported/);
  assert.match(why["switch.no_state_yet"]!, /no state/);
  assert.match(why["switch.ac"]!, /disabled \(by user\)/);
  for (const id of [climate, weather, "switch.no_state_yet", "switch.ac"]) assert.equal(resource(config, id), undefined);
});

// ── What each entity offers ───────────────────────────────────────────────────────────────────────────────────────

test("capabilities and properties follow what each entity supports", () => {
  for (const version of HA_VERSIONS) {
    const { config } = snapshot(data(version));
    const caps = (id: string) => Object.keys(resource(config, id)!.capabilities ?? {}).sort();
    const props = (id: string) => Object.keys(resource(config, id)!.properties ?? {}).sort();
    assert.deepEqual(caps("cover.garage_door"), ["close_cover", "open_cover"], "open and close only (features 3)");
    assert.deepEqual(caps("cover.hall_window"), ["close_cover", "open_cover", "set_cover_position", "stop_cover"]);
    assert.deepEqual(props("cover.garage_door"), ["state"]);
    assert.deepEqual(props("cover.hall_window"), ["position", "state"]);
    assert.deepEqual(caps("fan.preset_only_limited_fan"), ["turn_off", "turn_on"], "no speed (features 56)");
    assert.deepEqual(caps("fan.living_room_fan"), ["set_percentage", "turn_off", "turn_on"]);
    assert.deepEqual(props("light.living_room_rgbww_lights"), ["brightness", "state"], "no colour temperature without the color_temp mode");
    assert.equal(resource(config, "sensor.outside_temperature")!.properties!.value!.unit, "°C");
    assert.equal(resource(config, "sensor.outside_temperature")!.type, "sensor.temperature");
    assert.equal(resource(config, "sensor.carbon_dioxide")!.type, "sensor.carbon-dioxide");
    assert.deepEqual(resource(config, "binary_sensor.movement_backyard")!.properties, { state: { schema: { type: "string", enum: ["on", "off"] } } });
    assert.equal(resource(config, "binary_sensor.movement_backyard")!.capabilities, undefined);
    for (const r of config.resources) for (const k of Object.values(r.capabilities ?? {})) {
      assert.equal(k.effect, "actuation");
      assert.equal(k.format, "input");
      assert.equal(k.target.split(".")[0], r.id.split(".")[0]);
      assert.equal((k.input as { additionalProperties?: unknown }).additionalProperties, false);
    }
  }
});

test("fields keep the name the release gives them, with the entity's own bounds and Home Assistant's own words", () => {
  const fields = (version: HaVersion) => (resource(snapshot(data(version)).config, "light.bed_light")!.capabilities!.turn_on!.input as any).properties;
  const old = fields("2025.1.4");
  const now = fields("2026.12.4");
  assert.ok("kelvin" in old && !("color_temp_kelvin" in old), "2025.1 calls it kelvin");
  assert.ok("color_temp_kelvin" in now && !("kelvin" in now), "2026.12 calls it color_temp_kelvin");
  assert.deepEqual({ min: now.color_temp_kelvin.minimum, max: now.color_temp_kelvin.maximum }, { min: 2000, max: 6535 }, "the light's own range, not the action's 2000–6500");
  assert.deepEqual({ type: now.brightness_pct.type, minimum: now.brightness_pct.minimum, maximum: now.brightness_pct.maximum }, { type: "integer", minimum: 0, maximum: 100 });
  assert.equal(now.brightness_pct.title, "Brightness");
  assert.ok(!("transition" in now), "the bed light does not support transitions (features 4)");
  assert.ok(!("brightness_step_pct" in now), "only the fields allowed are offered");
  const describe = (version: HaVersion) => resource(snapshot(data(version)).config, "light.bed_light")!.capabilities!.turn_on!.description;
  assert.match(describe("2026.12.4"), /^Turn on light: /, "2026.12 names actions only through translations");
  assert.match(describe("2025.1.4"), /^Turn on: /);
});

test("a required field that cannot be expressed leaves its capability out, and says so", () => {
  const d = data("2026.12.4");
  (d.services.cover!.set_cover_position!.fields!.position as { selector: unknown }).selector = { text: {} };
  const { config, report } = snapshot(d);
  assert.ok(!("set_cover_position" in resource(config, "cover.hall_window")!.capabilities!));
  assert.ok(report.skipped.some((s) => s.entity === "cover.hall_window" && /set_cover_position position: the text selector is not supported/.test(s.reason)));
});

test("selectors become schemas only where nothing is guessed", () => {
  assert.deepEqual(selectorSchema({ number: { min: 0, max: 100 } }), { schema: { type: "integer", minimum: 0, maximum: 100 } });
  assert.deepEqual(selectorSchema({ number: { min: 0, max: 1, step: 0.1 } }), { schema: { type: "number", minimum: 0, maximum: 1 } });
  assert.deepEqual(selectorSchema({ boolean: null }), { schema: { type: "boolean" } });
  assert.deepEqual(selectorSchema({ select: { options: ["a", { value: "b", label: "B" }] } }), { schema: { type: "string", enum: ["a", "b"] } });
  assert.deepEqual(selectorSchema({ color_rgb: null }), selectorSchema({ color_rgb: {} }));
  assert.deepEqual(selectorSchema({ color_temp: { unit: "kelvin", min: 2000, max: 6500 } }, { min_color_temp_kelvin: 2200, max_color_temp_kelvin: 4000 }), { schema: { type: "integer", minimum: 2200, maximum: 4000 } });
  for (const unsupported of [{ color_temp: { unit: "mired" } }, { select: { options: ["a"], multiple: true } }, { text: {} }, { object: {} }, { constant: { value: 1 } }, { state: { attribute: "effect" } }, null]) {
    assert.ok("skip" in selectorSchema(unsupported), JSON.stringify(unsupported));
  }
});

// ── What the operator committed ───────────────────────────────────────────────────────────────────────────────────

test("a new snapshot keeps the operator's decisions and reports renames, removals, additions and changes", () => {
  const first = snapshot(data("2026.12.4")).config;
  const committed = structuredClone(first);
  resource(committed, "light.bed_light")!.capabilities!.turn_on!.agents = true;
  resource(committed, "light.bed_light")!.capabilities!.turn_on!.requires = ["home.lights.operate"];
  resource(committed, "sensor.outside_temperature")!.reportEverySeconds = 300;
  resource(committed, "light.kitchen_lights")!.capabilities!.turn_on!.agents = true;

  const d = data("2026.12.4");
  const kitchen = d.entities.find((e) => e.entity_id === "light.kitchen_lights")! as { entity_id: string };
  kitchen.entity_id = "light.kitchen_main";
  (d.states.find((s) => s.entity_id === "light.kitchen_lights")! as { entity_id: string }).entity_id = "light.kitchen_main";
  const ac = d.entities.find((e) => e.entity_id === "switch.ac")! as { labels: string[] };
  ac.labels = [];
  (d.states.find((s) => s.entity_id === "cover.hall_window")!.attributes as { supported_features: number }).supported_features = 3;
  label(d, "switch.new_outlet", { state: "off", attributes: { friendly_name: "New outlet" } });

  const { config, report } = snapshot(d, { previous: committed });
  assert.deepEqual(report.renamed, [{ from: "light.kitchen_lights", to: "light.kitchen_main" }]);
  assert.deepEqual(report.removed, ["switch.ac"]);
  assert.deepEqual(report.added, ["switch.new_outlet"]);
  assert.deepEqual(report.changed, ["cover.hall_window"], "only what Home Assistant changed; the operator's own decisions are not changes");
  assert.equal(resource(config, "light.bed_light")!.capabilities!.turn_on!.agents, true);
  assert.deepEqual(resource(config, "light.bed_light")!.capabilities!.turn_on!.requires, ["home.lights.operate"]);
  assert.equal(resource(config, "sensor.outside_temperature")!.reportEverySeconds, 300);
  assert.equal(resource(config, "light.kitchen_main")!.capabilities!.turn_on!.agents, true, "a decision follows the entity through a rename");
  assert.equal(resource(config, "switch.new_outlet")!.capabilities!.turn_on!.agents, undefined);
  // Nothing differs from itself.
  const again = snapshot(d, { previous: config }).report;
  assert.deepEqual([again.added, again.removed, again.renamed, again.changed], [[], [], [], []]);
});

test("the same answers give the same bytes, with nothing credential-shaped and nothing opened to agents", () => {
  for (const version of HA_VERSIONS) {
    const a = JSON.stringify(snapshot(data(version)).config);
    assert.equal(JSON.stringify(snapshot(data(version)).config), a);
    assert.ok(!/"agents"/.test(a), "the snapshot never opens an actuation to agents");
    assert.ok(!/access_token|entity_picture|token=/.test(a));
  }
});

test("typed names the host would have refused are reported", () => {
  const d = data("2026.12.4");
  const on = { state: "off", attributes: {} };
  label(d, "switch.1st_floor_outlet", on);
  label(d, "switch.ab", on);
  label(d, "switch.a_b", on);
  const { report } = snapshot(d);
  const problems = report.typedNames.map((t) => `${t.resource} ${t.capability}: ${t.problem}`);
  assert.ok(problems.some((p) => /^switch.1st_floor_outlet turn_on: not an AppPort name/.test(p)));
  assert.ok(problems.some((p) => /^switch.ab turn_on: the same name as switch.a_b turn_on/.test(p)));
});

// ── Against a running Home Assistant (the stand-in) ───────────────────────────────────────────────────────────────

test("the snapshot, read from Home Assistant, is what the adapter then runs", async () => {
  const ha = await FakeHomeAssistant.start("2026.12.4");
  opened.push(ha);
  const read = await readHomeAssistant({ url: ha.url, token: ha.token });
  assert.equal(read.haVersion, "2026.12.4");
  const { config } = buildSnapshot(read, { ...OPTIONS, url: ha.url });
  const turnOn = resource(config, "light.bed_light")!.capabilities!.turn_on!;
  turnOn.agents = true;
  const h = await host(config, { "connection-1": ha.token });
  opened.push(h);
  const listed = await h.call("physical.resources.list", { type: "device.light", limit: 200 });
  assert.deepEqual(listed.items.map((r: { id: string }) => r.id).sort(), fixture("2026.12.4", "setup").labelled.filter((id: string) => id.startsWith("light.")).sort());
  await until("connected", async () => (await h.call("physical.resources.state", { resource: "light.bed_light" })).availability === "connected");
  const result = await h.call("physical.actuate", { resource: "light.bed_light", capability: "turn_on", input: { brightness_pct: 30, color_temp_kelvin: 3000 } }, { key: "k1", attributes: { agent: true } });
  assert.equal(result.status, "sent");
  assert.deepEqual(ha.actions().at(-1).service_data, { brightness_pct: 30, color_temp_kelvin: 3000 });
  await assert.rejects(readHomeAssistant({ url: ha.url, token: "wrong" }), /refused this token. Do not retry/);
});

// ── The command ───────────────────────────────────────────────────────────────────────────────────────────────────

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

/** Runs the command without blocking the event loop, which serves the stand-in. */
function run(args: string[], env: Record<string, string> = {}, input?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

test("the command writes the configuration, reports to stderr, and takes the token only from HA_TOKEN or stdin", async () => {
  const ha = await FakeHomeAssistant.start("2025.1.4");
  opened.push(ha);
  const args = ["homeassistant", "snapshot", "--url", ha.url, "--label", "AppPort", "--connection", "home", "--credential", "connection-1"];
  const first = await run(args, { HA_TOKEN: ha.token });
  assert.equal(first.status, 0, first.stderr);
  const config = JSON.parse(first.stdout) as PhysicalConfiguration;
  assert.equal(config.resources.filter((r) => r.connection === "home").length, fixture("2025.1.4", "setup").labelled.length);
  assert.match(first.stderr, /Home Assistant 2025.1.4, label AppPort \(appport\)/);
  assert.match(first.stderr, /No actuation is open to AI agents until you set agents: true/);
  assert.ok(!first.stdout.includes(ha.token) && !first.stderr.includes(ha.token));

  const dir = mkdtempSync(join(tmpdir(), "ha-snapshot-"));
  const previous = join(dir, "physical.home.json");
  writeFileSync(previous, first.stdout);
  const same = await run([...args, "--previous", previous], {}, `${ha.token}\n`);
  assert.equal(same.status, 0, same.stderr);
  const changed = structuredClone(config);
  changed.resources = changed.resources.filter((r) => r.id !== "switch.ac");
  writeFileSync(previous, JSON.stringify(changed));
  const differs = await run([...args, "--previous", previous, "--out", join(dir, "out.json")], { HA_TOKEN: ha.token });
  assert.equal(differs.status, 3);
  assert.match(differs.stderr, /Added:\n  switch.ac/);

  assert.equal((await run([...args, "--token", ha.token])).status, 2);
  assert.equal((await run(args.map((a) => (a === "connection-1" ? "my-secret-token" : a)), { HA_TOKEN: ha.token })).status, 2, "--credential names a custody slot, not a token");
  const refused = await run(args, { HA_TOKEN: "wrong" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /refused this token/);
  assert.equal(spawnSync(process.execPath, [CLI, "nonsense"]).status, 2);
});
