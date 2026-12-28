#!/usr/bin/env node
/**
 * Records what a real Home Assistant says over its WebSocket API to a non-admin user, so the adapter, the snapshot and
 * the fake server in this directory are written against observed frames instead of assumptions.
 *
 *   node test/support/homeassistant/capture.mjs 2026.12.4 test/fixtures/homeassistant/2026.12.4
 *
 * Needs Docker. Starts ghcr.io/home-assistant/home-assistant:<version> with the `demo` integration in a throwaway
 * configuration directory, onboards an owner, creates a non-admin user `appport` and a label, labels demo entities, then
 * connects as `appport` and records. Run by a developer; the output is committed. Not part of `npm test`.
 *
 * Nothing written contains a credential: frames that carry one are not recorded, the long-lived token in the one result
 * that holds it is replaced, and every file is checked for every token before it is written.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { redact, TOKEN_SHAPED } from "./redact.mjs";

const [version, out, portArg] = process.argv.slice(2);
if (!version || !out) {
  console.error("usage: capture.mjs <home-assistant version> <output directory> [port]");
  process.exit(2);
}
const PORT = Number(portArg ?? 18123);
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT_ID = `${BASE}/`;
const NAME = `appport-capture-${version.replaceAll(".", "-")}`;
const secrets = new Set();
const files = new Map();
const log = (...a) => console.error(`[${version}]`, ...a);

function record(name, value) { files.set(name, value); }

function writeAll() {
  mkdirSync(out, { recursive: true });
  for (const [name, value] of files) {
    const text = JSON.stringify(redact(value), null, 2) + "\n";
    for (const secret of secrets) if (secret && text.includes(secret)) throw new Error(`${name} would contain a credential; nothing written`);
    if (TOKEN_SHAPED.test(text)) throw new Error(`${name} still holds a token-shaped value; nothing written`);
    writeFileSync(join(out, `${name}.json`), text);
  }
  log(`wrote ${files.size} files to ${out}`);
}

// ── Home Assistant in a container ────────────────────────────────────────────────────────────────────────────────

const config = mkdtempSync(join(tmpdir(), "ha-capture-"));
writeFileSync(join(config, "configuration.yaml"), [
  "default_config:",
  "demo:",
  "input_number:",
  "  bounded:",
  "    name: Bounded",
  "    min: 0",
  "    max: 10",
  "    step: 1",
  "input_boolean:",
  "  bridge_online:",
  "    name: Bridge online",
  "    initial: true",
  "template:",
  "  - switch:",
  "      - name: Flaky outlet",
  "        unique_id: flaky_outlet",
  "        state: \"{{ is_state('input_boolean.bridge_online', 'on') }}\"",
  "        availability: \"{{ is_state('input_boolean.bridge_online', 'on') }}\"",
  "        turn_on:",
  "          - delay: 0",
  "        turn_off:",
  "          - delay: 0",
  "http:",
  `  server_port: ${PORT}`,
  "logger:",
  "  default: warning",
  ""
].join("\n"));

function stop() {
  try { execFileSync("docker", ["rm", "-f", NAME], { stdio: "ignore" }); } catch { /* not running */ }
  // The container wrote as root.
  try { execFileSync("docker", ["run", "--rm", "-v", `${config}:/c`, "--entrypoint", "sh", `ghcr.io/home-assistant/home-assistant:${version}`, "-c", "rm -rf /c/* /c/.[!.]*"], { stdio: "ignore" }); } catch { /* best effort */ }
  rmSync(config, { recursive: true, force: true });
}

async function until(what, check, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

// ── HTTP: onboarding and login ───────────────────────────────────────────────────────────────────────────────────

async function json(path, init) {
  const response = await fetch(BASE + path, init);
  const text = await response.text();
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${path}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const post = (path, body) => json(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function token(code) {
  const body = new URLSearchParams({ grant_type: "authorization_code", code, client_id: CLIENT_ID });
  const answer = await json("/auth/token", { method: "POST", body });
  secrets.add(answer.access_token);
  secrets.add(answer.refresh_token);
  return answer.access_token;
}

async function login(username, password) {
  const flow = await post("/auth/login_flow", { client_id: CLIENT_ID, handler: ["homeassistant", null], redirect_uri: CLIENT_ID });
  const done = await post(`/auth/login_flow/${flow.flow_id}`, { client_id: CLIENT_ID, username, password });
  if (done.type !== "create_entry") throw new Error(`login as ${username}: ${JSON.stringify(done).slice(0, 300)}`);
  return token(done.result);
}

// ── WebSocket ────────────────────────────────────────────────────────────────────────────────────────────────────

class Socket {
  #ws; #next = 1; #pending = new Map(); #events = new Map();
  frames = [];       // every frame received, in order, for the connection log
  static async open(accessToken) {
    const s = new Socket();
    s.#ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/websocket`);
    const hello = [];
    await new Promise((resolve, reject) => {
      s.#ws.addEventListener("error", () => reject(new Error("websocket error")), { once: true });
      s.#ws.addEventListener("message", (m) => {
        const frame = JSON.parse(String(m.data));
        const list = Array.isArray(frame) ? frame : [frame];
        for (const f of list) {
          if (f.type === "auth_required") { hello.push(f); s.#ws.send(JSON.stringify({ type: "auth", access_token: accessToken })); }
          else if (f.type === "auth_ok" || f.type === "auth_invalid") { hello.push(f); resolve(); }
          else s.#receive(f);
        }
      });
    });
    s.hello = hello;
    s.ok = hello.at(-1)?.type === "auth_ok";
    return s;
  }
  #receive(f) {
    this.frames.push(f);
    if (f.type === "result" && this.#pending.has(f.id)) { this.#pending.get(f.id)(f); this.#pending.delete(f.id); }
    else if (f.type === "pong" && this.#pending.has(f.id)) { this.#pending.get(f.id)(f); this.#pending.delete(f.id); }
    else if (f.type === "event") this.#events.get(f.id)?.push(f);
  }
  /** Sends a command and resolves with its result frame. */
  call(message, timeoutMs = 30_000) {
    const id = this.#next++;
    const frame = { id, ...message };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`no answer to ${message.type}`)); }, timeoutMs);
      this.#pending.set(id, (f) => { clearTimeout(timer); resolve({ request: frame, result: f }); });
      this.#ws.send(JSON.stringify(frame));
    });
  }
  /** Sends a subscription; event frames for it collect in the returned array. */
  async subscribe(message) {
    const id = this.#next;
    const events = [];
    this.#events.set(id, events);
    const answer = await this.call(message);
    return { ...answer, events };
  }
  close() { this.#ws.close(); }
}

async function must(socket, message) {
  const answer = await socket.call(message);
  if (!answer.result.success) throw new Error(`${message.type}: ${JSON.stringify(answer.result.error)}`);
  return answer.result.result;
}

// ── The capture ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Entities labelled for AppPort: every demo entity of these domains except one light, which stays unlabelled. */
const LABELLED_DOMAINS = ["light", "switch", "fan", "cover", "sensor", "binary_sensor", "lock"];

async function main() {
  log("starting container");
  execFileSync("docker", ["run", "-d", "--name", NAME, "--network", "host", "-e", "TZ=UTC", "-v", `${config}:/config`, `ghcr.io/home-assistant/home-assistant:${version}`], { stdio: "ignore" });
  await until("onboarding", async () => (await fetch(`${BASE}/api/onboarding`)).ok);

  log("onboarding the owner");
  const ownerPassword = `owner-${crypto.randomUUID()}`;
  const { auth_code } = await post("/api/onboarding/users", { client_id: CLIENT_ID, name: "Owner", username: "owner", password: ownerPassword, language: "en" });
  const adminToken = await token(auth_code);
  const admin = await Socket.open(adminToken);
  if (!admin.ok) throw new Error("owner could not authenticate");

  const lights = await until("demo entities", async () => {
    const states = await must(admin, { type: "get_states" });
    const found = states.filter((s) => s.entity_id.startsWith("light."));
    return found.length >= 3 ? found : null;
  });
  // Let the demo integration finish adding its other platforms.
  await sleep(5000);

  log("creating the non-admin user and the label");
  const appportPassword = `appport-${crypto.randomUUID()}`;
  const user = (await must(admin, { type: "config/auth/create", name: "appport", group_ids: ["system-users"], local_only: false })).user;
  await must(admin, { type: "config/auth_provider/homeassistant/create", user_id: user.id, username: "appport", password: appportPassword });
  const label = (await must(admin, { type: "config/label_registry/create", name: "AppPort" }));
  const registry = await must(admin, { type: "config/entity_registry/list" });
  const unlabelled = lights.map((s) => s.entity_id).sort().at(-1);
  const flaky = registry.find((e) => e.platform === "template" && e.unique_id === "flaky_outlet")?.entity_id;
  const toLabel = [...registry.filter((e) => e.platform === "demo" && LABELLED_DOMAINS.includes(e.entity_id.split(".")[0]) && e.entity_id !== unlabelled).map((e) => e.entity_id), ...(flaky ? [flaky] : [])].sort();
  for (const entity_id of toLabel) await must(admin, { type: "config/entity_registry/update", entity_id, labels: [label.label_id] });
  // Locations: a floor, its areas, devices in areas, and one entity whose own area differs from its device's.
  const floor = await must(admin, { type: "config/floor_registry/create", name: "Ground floor", level: 0 });
  const areas = await must(admin, { type: "config/area_registry/list" });
  for (const a of areas) await must(admin, { type: "config/area_registry/update", area_id: a.area_id, floor_id: floor.floor_id });
  const devices = await must(admin, { type: "config/device_registry/list" });
  const byId = new Map(registry.map((e) => [e.entity_id, e]));
  const placed = [];
  for (const [i, entity_id] of toLabel.entries()) {
    const device_id = byId.get(entity_id)?.device_id;
    if (!device_id || placed.some((p) => p.device_id === device_id) || !devices.some((d) => d.id === device_id)) continue;
    const area_id = areas[i % areas.length].area_id;
    await must(admin, { type: "config/device_registry/update", device_id, area_id });
    placed.push({ device_id, area_id });
  }
  const override = toLabel.find((id) => id.startsWith("light.") && byId.get(id)?.device_id);
  // 2026.x refuses an area of its own to an entity without a name of its own; record that, then give it a name.
  let overrideRefusal = null;
  if (override) {
    const first = await admin.call({ type: "config/entity_registry/update", entity_id: override, area_id: areas.at(-1).area_id });
    if (!first.result.success) {
      overrideRefusal = first.result.error;
      await must(admin, { type: "config/entity_registry/update", entity_id: override, area_id: areas.at(-1).area_id, name: "Reading light" });
    }
  }
  record("setup", { haVersion: admin.hello.at(-1).ha_version, label, floor, labelled: toLabel, unlabelledLight: unlabelled, availabilityEntity: flaky ?? null, devicesPlaced: placed, entityAreaOverride: override ?? null, entityAreaOverrideRefusal: overrideRefusal, user: { id: user.id, name: user.name, is_admin: user.is_admin, group_ids: user.group_ids } });

  log("signing in as appport");
  const sessionToken = await login("appport", appportPassword);
  const first = await Socket.open(sessionToken);
  if (!first.ok) throw new Error("appport could not authenticate");
  const llat = await first.call({ type: "auth/long_lived_access_token", client_name: "AppPort capture", lifespan: 1 });
  if (!llat.result.success) throw new Error(`long-lived token: ${JSON.stringify(llat.result.error)}`);
  const longLived = llat.result.result;
  secrets.add(longLived);
  record("long-lived-token", { request: llat.request, result: { ...llat.result, result: "<redacted: the token>" } });
  first.close();

  // Everything from here is what the adapter will see (the owner's socket stays open to change things meanwhile): a non-admin connection on a long-lived token.
  const ha = await Socket.open(longLived);
  if (!ha.ok) throw new Error("appport's long-lived token was refused");
  record("auth", { frames: ha.hello, note: "the client's auth frame carries the token and is not recorded" });

  log("registries, services and states");
  record("translations-services", await ha.call({ type: "frontend/get_translations", language: "en", category: "services" }));
  for (const [name, type] of [["entity-registry", "config/entity_registry/list"], ["device-registry", "config/device_registry/list"], ["area-registry", "config/area_registry/list"], ["floor-registry", "config/floor_registry/list"], ["label-registry", "config/label_registry/list"], ["services", "get_services"], ["states", "get_states"]]) {
    record(name, await ha.call({ type }));
  }
  record("ping", await ha.call({ type: "ping" }));

  log("subscribe_entities, then actions");
  const sub = await ha.subscribe({ type: "subscribe_entities", entity_ids: toLabel });
  await sleep(2000);
  const initialCount = sub.events.length;
  const states = (await ha.call({ type: "get_states" })).result.result;
  const of = (domain, ok = () => true) => states.find((s) => s.entity_id.startsWith(`${domain}.`) && toLabel.includes(s.entity_id) && ok(s))?.entity_id;
  const dimmable = of("light", (s) => (s.attributes.supported_color_modes ?? []).some((m) => m !== "onoff"));
  const positionable = of("cover", (s) => ((s.attributes.supported_features ?? 0) & 4) === 4);
  const fan = of("fan", (s) => ((s.attributes.supported_features ?? 0) & 1) === 1);
  const sw = of("switch", (s) => s.entity_id !== flaky);
  const actions = [];
  const act = async (domain, service, entity_id, service_data) => {
    if (!entity_id) return;
    actions.push(await ha.call({ type: "call_service", domain, service, target: { entity_id }, ...(service_data ? { service_data } : {}) }));
    await sleep(500);
  };
  await act("light", "turn_on", dimmable, { brightness_pct: 40 });
  await act("light", "turn_off", dimmable);
  await act("switch", "toggle", sw);
  await act("fan", "set_percentage", fan, { percentage: 50 });
  await act("cover", "set_cover_position", positionable, { position: 30 });
  await sleep(8000);
  // Availability: the template outlet follows input_boolean.bridge_online, which a non-admin may switch.
  if (flaky) {
    await act("input_boolean", "turn_off", "input_boolean.bridge_online");
    await sleep(1500);
    await act("input_boolean", "turn_on", "input_boolean.bridge_online");
    await sleep(1500);
  }
  // Removal: the owner removes a labelled entity from the registry while it is subscribed.
  const removed = toLabel.filter((id) => id.startsWith("sensor.")).at(-1);
  if (removed) { await must(admin, { type: "config/entity_registry/remove", entity_id: removed }); await sleep(1500); }
  record("call-service-success", actions);
  record("subscribe-entities", { removedEntity: removed ?? null, request: sub.request, result: sub.result, initialEvents: sub.events.slice(0, initialCount), changeEvents: sub.events.slice(initialCount) });

  log("errors");
  const lock = of("lock");
  const tiltless = of("cover", (s) => ((s.attributes.supported_features ?? 0) & 128) === 0);
  const errors = {
    notFound: await ha.call({ type: "call_service", domain: "light", service: "no_such_service", target: { entity_id: dimmable } }),
    invalidFormat: await ha.call({ type: "call_service", domain: "light", service: "turn_on", target: { entity_id: dimmable }, service_data: { brightness_pct: "bright" } }),
    outOfRange: await ha.call({ type: "call_service", domain: "light", service: "turn_on", target: { entity_id: dimmable }, service_data: { brightness_pct: 500 } }),
    serviceValidation: await ha.call({ type: "call_service", domain: "input_number", service: "set_value", target: { entity_id: "input_number.bounded" }, service_data: { value: 20 } }),
    unsupportedFeature: tiltless ? await ha.call({ type: "call_service", domain: "cover", service: "set_cover_tilt_position", target: { entity_id: tiltless }, service_data: { tilt_position: 10 } }) : null,
    unknownEntity: await ha.call({ type: "call_service", domain: "light", service: "turn_on", target: { entity_id: "light.does_not_exist" } }),
    adminService: await ha.call({ type: "call_service", domain: "homeassistant", service: "reload_core_config" }),
    crossDomainTarget: lock ? await ha.call({ type: "call_service", domain: "light", service: "turn_on", target: { entity_id: lock } }) : null,
    crossDomainSwitch: await ha.call({ type: "call_service", domain: "light", service: "turn_on", target: { entity_id: sw } }),
    missingRequiredField: positionable ? await ha.call({ type: "call_service", domain: "cover", service: "set_cover_position", target: { entity_id: positionable } }) : null,
    targetInServiceData: await ha.call({ type: "call_service", domain: "switch", service: "turn_on", target: { entity_id: sw }, service_data: { entity_id: "switch.does_not_exist" } }),
    registryUpdate: await ha.call({ type: "config/entity_registry/update", entity_id: dimmable, labels: [] }),
    exposeList: await ha.call({ type: "homeassistant/expose_entity/list" }),
    subscribeNotAllowlisted: await ha.call({ type: "subscribe_events", event_type: "call_service" }),
  };
  record("errors", errors);

  log("subscribe_events state_changed and entity_registry_updated");
  const changed = await ha.subscribe({ type: "subscribe_events", event_type: "state_changed" });
  const registryEvents = await ha.subscribe({ type: "subscribe_events", event_type: "entity_registry_updated" });
  await act("light", "turn_on", dimmable, { brightness_pct: 10 });
  await must(admin, { type: "config/entity_registry/update", entity_id: dimmable, labels: [label.label_id], name: "Renamed by the owner" });
  await sleep(1500);
  record("subscribe-events", { stateChanged: { request: changed.request, result: changed.result, events: changed.events.slice(0, 3) }, entityRegistryUpdated: { request: registryEvents.request, result: registryEvents.result, events: registryEvents.events.slice(0, 3) } });
  ha.close();
  admin.close();

  log("a refused token");
  const refused = await Socket.open("not-a-token");
  record("auth-invalid", { frames: refused.hello });
  refused.close();
}

try {
  await main();
  writeAll();
} finally {
  stop();
}
