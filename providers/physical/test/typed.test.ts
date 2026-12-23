/**
 * Typed operations, over a real broker and a device with a client of its own.
 *
 * The problem first: a client that knows only the manifest sees `physical.actuate` take an `input` of anything, so it
 * can neither show a form for a pump's speed nor tell an AI client what the speed may be.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore } from "@appport/core";
import { permissionAuthorizer } from "@appport/authorization";
import { createRequest, newRequestId } from "@appport/protocol";
import { typedPhysical, publishPhysicalEvents, type PublishedEvent, type TypedPhysicalOptions } from "../src/typed.js";
import type { PhysicalConfiguration, ResourceEvent } from "../src/index.js";
import { Broker, PROVIDER_CREDENTIAL } from "./support/broker.js";
import { MqttPump } from "./support/device.js";
import { ALL, mqttPlant, until } from "./support/harness.js";

interface CallOptions { key?: string; permissions?: readonly string[]; attributes?: Record<string, unknown> }

async function hosted(config: PhysicalConfiguration, options?: TypedPhysicalOptions) {
  const typed = typedPhysical(config, options);
  const quiet = { info() {}, warn() {}, error() {} };
  const instance = await typed.provider.start({ name: "physical", config, credential: async () => PROVIDER_CREDENTIAL, log: quiet, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "test.physical", name: "Test", version: "1.0.0" }, events: typed.events,
    capabilities: instantiateProvider(typed.provider, instance, { name: "physical", recorder }),
    authorizer: permissionAuthorizer(), idempotency: new MemoryIdempotencyStore()
  });
  const call = async (name: string, input: unknown, o: CallOptions = {}): Promise<any> => application.handleRequest(
    { ...createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as never }), ...(o.key ? { idempotencyKey: o.key } : {}) },
    { session: { id: "s", applicationId: "test.physical", createdAt: new Date().toISOString(), principal: { id: "ada", type: "user", attributes: (o.attributes ?? {}) as never }, permissions: o.permissions ?? ALL } } as never
  );
  return { typed, application, call, records: () => [...recorder.calls.values()], close: () => instance.close!() as Promise<void> };
}

async function plant(t: TestContext, over: Parameters<typeof mqttPlant>[1] = {}, options?: TypedPhysicalOptions) {
  const broker = await Broker.start();
  t.after(() => broker.stop());
  const pump = await MqttPump.connect(broker.port);
  t.after(() => pump.leave().catch(() => undefined));
  const host = await hosted(mqttPlant(broker, over), options);
  t.after(() => host.close());
  await until("the pump", async () => (await host.call("physical.resources.state", { resource: "pump-1" })).output.availability === "connected");
  return { broker, pump, ...host };
}

const RPM = { type: "object", properties: { rpm: { type: "integer", minimum: 0, maximum: 3000, description: "Shaft speed", "x-appport-unit": "rpm" } }, required: ["rpm"], additionalProperties: false };
const broker = { port: 1 };

test("a typed operation is in the manifest with the device's own schema, effect and permissions", async () => {
  const config = mqttPlant(broker, { pump: { capabilities: { setSpeed: { description: "Set the speed", effect: "actuation", input: RPM, output: RPM, target: "plant/pump-1/commands", requires: ["pumps.operate"] } } } });
  const { provider } = typedPhysical(config);
  const application = createApplication({ application: { id: "x", name: "X", version: "1.0.0" }, capabilities: instantiateProvider(provider, { runtime: {} as never }, { name: "physical", recorder: new MemoryExternalCallRecorder() }) });
  const manifest = application.manifest();
  const entry: any = manifest.capabilities.find((c) => c.name === "physical.pump1.setspeed");
  assert.deepEqual(entry.inputSchema, RPM);
  assert.deepEqual(entry.outputSchema.properties.output, RPM);
  assert.equal(entry.effect, "consequential");
  assert.equal(entry.idempotency, "supported");
  assert.deepEqual(entry.authorization, ["physical.actuate", "pumps.operate"]);
  assert.match(entry.description, /^Feed pump: Set the speed\. Not open to AI agents\./);
  const meaning = (manifest.attributes as any)["appport.integration/1"].capabilities["physical.pump1.setspeed@1"];
  assert.equal(meaning.effects[0].type, "physical.actuation");
  assert.deepEqual(meaning.failures.map((f: any) => [f.code, f.effect]), [["physical.UNAVAILABLE", "none"], ["physical.NOT_DELIVERED", "none"], ["physical.REJECTED", "none"]]);
  const opaque: any = manifest.capabilities.find((c) => c.name === "physical.actuate");
  assert.equal(opaque.inputSchema.properties.input.properties, undefined);
});

test("it does what physical.actuate does: the device gets one command, and the same key does not send another", async (t) => {
  const { pump, call, records } = await plant(t);
  const first = await call("physical.pump1.setspeed", { rpm: 900 }, { key: "k1" });
  assert.equal(first.output.status, "completed");
  assert.deepEqual(first.output.output, { rpm: 900 });
  assert.deepEqual((await call("physical.pump1.setspeed", { rpm: 900 }, { key: "k1" })).output, first.output);
  // The same act by its other name is still the same act.
  assert.equal((await call("physical.actuate", { resource: "pump-1", capability: "setSpeed", input: { rpm: 900 } }, { key: "k1" })).output.invocationId, first.output.invocationId);
  assert.equal(pump.commands.length, 1);
  assert.equal(records().filter((r) => r.outcome === "succeeded").length, 1);
  assert.deepEqual((await call("physical.pump1.readspeed", {})).output.output, { rpm: 1450 });
});

test("every refusal the untyped call makes, it makes", async (t) => {
  const { pump, call } = await plant(t, { pump: { capabilities: {
    setSpeed: { description: "Set the speed", effect: "actuation", input: RPM, target: "plant/pump-1/commands", timeoutSeconds: 0.3, requires: ["pumps.operate"] },
    blink: { description: "Blink", effect: "actuation", agents: true, input: { type: "object", properties: {}, additionalProperties: false }, target: "plant/pump-1/commands" }
  } } });
  const code = async (...args: Parameters<typeof call>) => { const r = await call(...args); return r.ok ? "ok" : r.error.details?.reason ?? r.error.code; };
  const operator = [...ALL, "pumps.operate"];
  assert.equal(await code("physical.pump1.setspeed", { rpm: 1 }, { key: "a" }), "FORBIDDEN");
  assert.equal(await code("physical.pump1.setspeed", { rpm: 1 }, { key: "a", permissions: ["pumps.operate"] }), "FORBIDDEN");
  assert.equal(await code("physical.pump1.setspeed", { rpm: 9999 }, { key: "a", permissions: operator }), "INVALID_INPUT");
  assert.equal(await code("physical.pump1.setspeed", { rpm: 1, valve: "open" }, { key: "a", permissions: operator }), "INVALID_INPUT");
  assert.equal(await code("physical.pump1.setspeed", { rpm: 1 }, { permissions: operator }), "IDEMPOTENCY_KEY_REQUIRED");
  assert.equal(await code("physical.pump1.setspeed", { rpm: 1 }, { key: "a", permissions: operator, attributes: { agent: true } }), "FORBIDDEN");
  assert.equal(pump.commands.length, 0);
  assert.equal(await code("physical.pump1.blink", {}, { key: "b", attributes: { agent: true } }), "ok");
  pump.behaviour = "silent";
  assert.equal(await code("physical.pump1.setspeed", { rpm: 1 }, { key: "c", permissions: operator }), "EFFECT_OUTCOME_UNKNOWN");
  assert.equal(pump.commands.length, 2);
});

test("what is projected is chosen, and a name that would be ambiguous stops the start", () => {
  const config = mqttPlant(broker);
  const names = (options?: TypedPhysicalOptions, c = config) => typedPhysical(c, options).provider.capabilities.map((x) => x.options.name).filter((n) => !/^physical\.(resources|query|advise|actuate|events|discovery|health)/.test(n));
  assert.deepEqual(names(), ["physical.pump1.setspeed", "physical.pump1.readspeed", "physical.sign1.show"]);
  assert.deepEqual(names({ select: (i) => i.effect === "read" }), ["physical.pump1.readspeed"]);
  assert.deepEqual(names({ select: (i) => i.capability === "show" && "andon.show" }), ["andon.show"]);
  assert.throws(() => names({ select: () => "same.name" }), /already/);
  assert.throws(() => names({ select: (i) => (i.capability ? "Not A Name" : false) }), /is not an AppPort name/);
  const events = { ...config, resources: [{ ...config.resources[1]!, id: "events", capabilities: { read: config.resources[1]!.capabilities!.readSpeed! } }, config.resources[0]!] } as PhysicalConfiguration;
  assert.throws(() => names({}, events), /"physical\.events\.read" is already a capability of the provider/);
});

test("a tenant's resources are not named in a manifest everyone reads", () => {
  const config = mqttPlant(broker, { pump: { tenant: "acme" } });
  const { provider, events } = typedPhysical(config);
  assert.equal(JSON.stringify([provider.capabilities.map((c) => c.options.name), events.map((e) => e.name)]).includes("pump1"), false);
  assert.throws(() => typedPhysical(config, { select: () => true }), /belongs to a tenant/);
});

test("a declared event is an AppPort event with its own schema and the device's id", async (t) => {
  const { pump, application, call, typed } = await plant(t);
  assert.deepEqual(typed.events.map((e) => e.name).sort(), ["physical.availability.changed", "physical.invocation.completed", "physical.invocation.failed", "physical.pump1.alarm.raised", "physical.state.reported"]);
  const entry: any = application.manifest().events.find((e) => e.name === "physical.pump1.alarm.raised");
  assert.deepEqual(entry.payloadSchema.properties.data.required, ["code"]);

  const kept: PublishedEvent[] = [];
  let broken = true;
  const stop = new AbortController();
  const errors: unknown[] = [];
  const running = publishPhysicalEvents({
    read: async (input) => { const r = await call("physical.events.read", input); if (!r.ok) throw new Error(r.error.message); return r.output; },
    emit: async (event) => { if (broken) { broken = false; throw new Error("log is full"); } kept.push(event); await application.emit(event); },
    toEvent: typed.toEvent, signal: stop.signal, retryMs: 20, onError: (e) => errors.push(e)
  });
  await pump.alarm({ alarmId: "A 7", code: "BEARING", ts: "2026-12-23T10:00:00Z" });
  await pump.alarm({ alarmId: "A8", code: "SEAL" });
  await until("both alarms", () => kept.length === 2);
  assert.equal(errors.length, 1, "the event that could not be kept was tried again, not lost");
  assert.deepEqual(kept.map((e) => [e.name, e.payload.data.code, e.payload.provenance.id]), [["physical.pump1.alarm.raised", "BEARING", "device"], ["physical.pump1.alarm.raised", "SEAL", "device"]]);
  assert.equal(kept[1]!.eventId, "pump-1:alarm.raised:A8");
  assert.match(kept[0]!.eventId, /^sha256:[0-9a-f]{64}$/);
  // A device that sends the same alarm again is not heard twice.
  await pump.alarm({ alarmId: "A8", code: "SEAL" });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(kept.length, 2);
  await until("everything to be confirmed", async () => (await call("physical.health", {})).output.events.waiting === 0);
  stop.abort();
  await running;
});

test("an event of a tenant, or of something not selected, is not published", () => {
  const { toEvent } = typedPhysical(mqttPlant(broker), { select: (i) => i.event === undefined });
  const event = { id: "1", resource: "pump-1", type: "alarm.raised", at: "", receivedAt: "", data: {}, provenance: { connection: "plant", protocol: "mqtt", source: "x", time: "device" } } as ResourceEvent;
  assert.equal(toEvent(event), null);
  assert.equal(toEvent({ ...event, type: "availability.changed" })?.name, "physical.availability.changed");
  assert.equal(toEvent({ ...event, type: "availability.changed", tenant: "acme" }), null);
});
