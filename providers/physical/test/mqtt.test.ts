/** The provider against a real Mosquitto broker and a device with its own MQTT client. */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { connectAsync } from "mqtt";
import { invocationId, type ResourceEvent } from "../src/index.js";
import { Broker, DEVICE_CREDENTIAL, PROVIDER_CREDENTIAL } from "./support/broker.js";
import { MqttPump } from "./support/device.js";
import { host, mqttPlant, Refused, until, type Host } from "./support/harness.js";

let broker: Broker;
let pump: MqttPump;
let n = 0;
let clientId = "";
before(async () => { broker = await Broker.start({ tls: true }); });
after(() => broker.stop());
beforeEach(() => { clientId = `physical-test-${++n}`; });

const plant = (over: Parameters<typeof mqttPlant>[1] = {}) => mqttPlant(broker, { ...over, connection: { clientId, ...over.connection } });
const state = (h: Host) => h.call("physical.resources.state", { resource: "pump-1" });
const connected = (h: Host) => until("the pump to be connected", async () => (await state(h)).availability === "connected");
const setSpeed = (h: Host, rpm: number, key: string, o = {}) => h.call("physical.actuate", { resource: "pump-1", capability: "setSpeed", input: { rpm } }, { key, ...o });
const read = (h: Host, cursor?: string, waitMs = 3000) => h.call<{ events: ResourceEvent[]; cursor: string; dropped: number }>("physical.events.read", { waitMs, ...(cursor ? { cursor } : {}) });

async function scene(run: (h: Host) => Promise<void>, config = plant()) {
  pump = await MqttPump.connect(broker.port);
  const h = await host(config, { "connection-1": PROVIDER_CREDENTIAL });
  try { await connected(h); await run(h); } finally { await h.close(); await pump.leave().catch(() => undefined); }
}

test("telemetry becomes typed readings with units, times and where they came from", () => scene(async (h) => {
  await pump.telemetry({ rpm: 1450, bearing: { c: 61.5 }, ts: "2026-05-01T10:00:00Z", firmware: "ignored" });
  const s = await until("a reading", async () => { const v = await state(h); return v.properties.rpm && v; });
  assert.deepEqual([s.properties.rpm.value, s.properties.rpm.unit, s.properties.rpm.at], [1450, "rpm", "2026-05-01T10:00:00.000Z"]);
  assert.equal(s.properties.bearingC.value, 61.5);
  assert.deepEqual(s.properties.rpm.provenance, { connection: "plant", protocol: "mqtt", source: "plant/pump-1/telemetry", time: "device" });
  assert.deepEqual(Object.keys(s.properties).sort(), ["bearingC", "rpm"]);
  // Older than what is known, outside its schema, and not JSON: none of them changes the state.
  await pump.telemetry({ rpm: 1, ts: "2026-05-01T09:00:00Z" });
  await pump.telemetry({ rpm: "fast", ts: "2026-05-01T11:00:00Z" });
  await pump.client.publishAsync("plant/pump-1/telemetry", "\u0000garbage");
  await until("the complaints", () => h.log.filter((l) => l.startsWith("warn resource=pump-1")).length >= 2);
  assert.equal((await state(h)).properties.rpm.value, 1450);
  assert.ok(!h.log.some((l) => l.includes("fast") || l.includes("garbage")), "messages are not repeated in the log");
}));

test("an authorized command reaches the device once and its answer comes back correlated", () => scene(async (h) => {
  const result = await setSpeed(h, 1200, "job-1");
  assert.deepEqual([result.status, result.output], ["completed", { rpm: 1200 }]);
  assert.equal(result.invocationId, invocationId({ principalId: "ada", idempotencyKey: "job-1", resource: "pump-1", capability: "setSpeed" }));
  assert.equal(pump.commands[0]!.id, result.invocationId);
  assert.deepEqual(await setSpeed(h, 1200, "job-1"), result);
  assert.equal(pump.commands.length, 1, "the same key does not turn it twice");
  const [record] = h.records();
  assert.deepEqual([record!.capability, record!.outcome, record!.principal!.id, (record!.detail as any).invocationId, record!.idempotencyKey], ["physical.actuate", "succeeded", "ada", result.invocationId, "job-1"]);
  assert.deepEqual((await h.call("physical.query", { resource: "pump-1", capability: "readSpeed", input: {} })).output, { rpm: 1450 });
}));

test("each way a command can end is told apart", () => scene(async (h) => {
  pump.behaviour = "reject";
  await assert.rejects(setSpeed(h, 1, "r"), (e: Refused) => e.code === "physical.REJECTED" && e.details.deviceCode === "LOCKED_OUT");
  pump.behaviour = "fail";
  const failed = await setSpeed(h, 1, "f");
  assert.deepEqual([failed.status, failed.error.code], ["failed", "STALLED"]);
  pump.behaviour = "nonsense";
  const odd = await setSpeed(h, 1, "n");
  assert.deepEqual([odd.status, odd.output, odd.error.code], ["completed", undefined, "INVALID_OUTPUT"]);
  assert.deepEqual(h.records().map((r) => r.outcome), ["failed", "succeeded", "succeeded"]);
}));

test("no answer in time is unknown, is never resent, and the late answer arrives as an event", () => scene(async (h) => {
  pump.behaviour = "silent";
  const error = await setSpeed(h, 900, "slow").then(() => assert.fail(), (e: Refused) => e);
  assert.equal(error.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  const [record] = h.records();
  const id = invocationId({ principalId: "ada", idempotencyKey: "slow", resource: "pump-1", capability: "setSpeed" });
  assert.deepEqual([record!.outcome, (record!.detail as any).invocationId], ["unknown", id]);
  await assert.rejects(setSpeed(h, 900, "slow"), (e: Refused) => e.details.reason === "EFFECT_OUTCOME_UNKNOWN" || e.code === "CONFLICT");
  assert.equal(pump.commands.length, 1);
  await pump.reply({ id: "someone-elses", status: "accepted" });
  await pump.reply({ id: id, status: "completed", output: { rpm: 900 } });
  await pump.reply({ id: id, status: "completed", output: { rpm: 900 } });
  const { events } = await read(h);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]!.type, events[0]!.data.invocationId, events[0]!.data.capability], ["invocation.completed", id, "setSpeed"]);
}));

test("accepted now, completed later", () => scene(async (h) => {
  pump.behaviour = "accept";
  const first = await setSpeed(h, 700, "long");
  assert.equal(first.status, "accepted");
  await pump.reply({ id: first.invocationId, status: "failed", error: { code: "STALLED", message: "Motor stalled" } });
  const { events } = await read(h);
  assert.deepEqual([events[0]!.type, events[0]!.data.invocationId], ["invocation.failed", first.invocationId]);
}));

test("a device that is away gets no command, then or later", async () => {
  await scene(async (h) => {
    await pump.crash();
    await until("the last will", async () => (await state(h)).availability === "disconnected");
    await assert.rejects(setSpeed(h, 5, "away"), (e: Refused) => e.code === "physical.UNAVAILABLE");
    assert.equal(h.records().length, 0, "nothing was attempted");
    const { events } = await read(h);
    assert.deepEqual(events.map((e) => [e.type, e.data.to]), [["availability.changed", "disconnected"]]);
  });
  // Nobody subscribed and nothing said so: the broker reports it, and it is certain the command went nowhere.
  const quiet = await host(plant({ pump: { availability: undefined } }), { "connection-1": PROVIDER_CREDENTIAL });
  try {
    await until("the broker", async () => (await quiet.call("physical.health")).connections[0].up);
    await assert.rejects(setSpeed(quiet, 5, "k"), (e: Refused) => e.code === "physical.NOT_DELIVERED");
    assert.equal(quiet.records()[0]!.outcome, "failed");
    await assert.rejects(quiet.call("physical.advise", { resource: "sign-1", capability: "show", input: { text: "hi" } }, { key: "x" }), (e: Refused) => e.code === "physical.NOT_DELIVERED");
  } finally { await quiet.close(); }
});

test("a fire-and-forget resource answers `sent`, never `completed`", () => scene(async (h) => {
  const [username, password] = DEVICE_CREDENTIAL.split(":") as [string, string];
  const sign = await connectAsync({ host: "127.0.0.1", port: broker.port, protocolVersion: 5, username, password });
  try {
    await sign.subscribeAsync("plant/sign-1/text", { qos: 1 });
    const heard = new Promise<string>((resolve) => sign.on("message", (_t, p) => resolve(p.toString())));
    assert.equal((await h.call("physical.advise", { resource: "sign-1", capability: "show", input: { text: "Pump 1 hot" } }, { key: "s" })).status, "sent");
    assert.deepEqual(JSON.parse(await heard), { text: "Pump 1 hot" });
  } finally { await sign.endAsync(); }
}));

test("events are normalized, deduplicated by the device's id, and released only when taken", () => scene(async (h) => {
  await pump.alarm({ alarmId: "a1", code: "HOT", ts: "2026-05-01T10:00:00Z" });
  await pump.alarm({ alarmId: "a1", code: "HOT", ts: "2026-05-01T10:00:00Z" });
  await pump.alarm({ alarmId: "a2", severity: 3 });
  await pump.alarm({ alarmId: "a3", code: "DRY" });
  const first = await until("two events", async () => { const r = await read(h); return r.events.length === 2 && r; });
  assert.deepEqual(first.events.map((e) => [e.id, e.type, e.resource, e.data.code]), [["pump-1:alarm.raised:a1", "alarm.raised", "pump-1", "HOT"], ["pump-1:alarm.raised:a3", "alarm.raised", "pump-1", "DRY"]]);
  assert.deepEqual([first.events[0]!.at, first.events[0]!.provenance.time, first.events[1]!.provenance.time], ["2026-05-01T10:00:00.000Z", "device", "received"]);
  assert.equal((await read(h, undefined, 0)).events.length, 2, "read again without confirming: the same events");
  const after = await read(h, first.cursor, 0);
  assert.deepEqual(after.events, []);
  await pump.alarm({ alarmId: "a1", code: "HOT" });
  assert.deepEqual((await read(h, after.cursor, 200)).events, [], "a repeat of one already taken");
}));

test("a waiting read wakes for an event, ends on cancellation, and cancelling confirms nothing", () => scene(async (h) => {
  const waiting = read(h, undefined, 5000);
  await pump.alarm({ alarmId: "w1", code: "HOT" });
  assert.equal((await waiting).events.length, 1);
  const { cursor } = await read(h);
  await read(h, cursor, 0);
  const stop = new AbortController();
  const cancelled = h.call("physical.events.read", { cursor, waitMs: 20_000 }, { signal: stop.signal });
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(cancelled);
  await pump.alarm({ alarmId: "w2", code: "HOT" });
  assert.equal((await read(h, cursor)).events[0]!.id, "pump-1:alarm.raised:w2");
}));

test("restart: what was not confirmed comes again, what was does not, and an alarm raised meanwhile is kept", async () => {
  pump = await MqttPump.connect(broker.port);
  try {
    let h = await host(plant(), { "connection-1": PROVIDER_CREDENTIAL });
    await connected(h);
    await pump.alarm({ alarmId: "taken", code: "HOT" });
    const { cursor } = await read(h);
    await read(h, cursor, 0);
    await pump.alarm({ alarmId: "not-taken", code: "HOT" });
    const before = await read(h, cursor);
    await h.close();
    await pump.alarm({ alarmId: "meanwhile", code: "HOT" });
    h = await host(plant(), { "connection-1": PROVIDER_CREDENTIAL });
    try {
      const again = await until("both", async () => { const r = await read(h, before.cursor); return r.events.length === 2 && r; });
      assert.deepEqual(again.events.map((e) => e.id.split(":").at(-1)), ["not-taken", "meanwhile"]);
    } finally { await h.close(); }
  } finally { await pump.leave(); }
});

test("broker outage: unavailable, commands refused, then reconnected with the same subscriptions and no duplicate", () => scene(async (h) => {
  await pump.alarm({ alarmId: "o1", code: "HOT" });
  const held = await read(h);
  await broker.down();
  await until("unavailable", async () => (await state(h)).availability === "unavailable");
  await assert.rejects(setSpeed(h, 5, "down"), (e: Refused) => e.code === "physical.UNAVAILABLE");
  assert.equal((await h.instance.health!()).state, "degraded");
  await broker.up();
  await connected(h);
  await until("the device to return", () => pump.client.connected);
  await until("the device's subscription", async () => (await setSpeed(h, 5, `back-${Date.now()}`).catch(() => null))?.status === "completed");
  await pump.alarm({ alarmId: "o2", code: "HOT" });
  const next = await until("the new alarm", async () => { const r = await read(h, held.cursor); return r.events.some((e) => e.id.endsWith("o2")) && r; });
  assert.ok(!next.events.some((e) => e.id.endsWith("o1")), "the confirmed event is not handed over again after redelivery");
  const { connections } = await h.call("physical.health");
  assert.equal(connections[0].reconnects, 1);
}));

test("when nobody takes events the broker keeps them, and no command is sent whose answer could not arrive", () => scene(async (h) => {
  for (let i = 0; i < 8; i++) await pump.alarm({ alarmId: `b${i}`, code: "HOT" });
  await until("the bound", async () => (await h.call("physical.health")).events.waiting === 3);
  await assert.rejects(setSpeed(h, 5, "full"), (e: Refused) => e.code === "physical.UNAVAILABLE" && /not taking events/.test(e.message));
  assert.equal(pump.commands.length, 0);
  const got: string[] = [];
  let cursor: string | undefined;
  while (got.length < 8) { const r = await read(h, cursor); cursor = r.cursor; got.push(...r.events.map((e) => e.id.split(":").at(-1)!)); assert.equal(r.dropped, 0); }
  assert.deepEqual(got, ["b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7"]);
}, plant({ root: { maxUnacknowledged: 3 } })));

test("silence longer than the declared interval is degraded; readings can also be handed over as events", async () => {
  pump = await MqttPump.connect(broker.port);
  const h = await host(plant({ pump: { staleAfterSeconds: 0.5, reportEverySeconds: 60 } }), { "connection-1": PROVIDER_CREDENTIAL });
  try {
    await until("online but not reporting", async () => (await state(h)).availability === "degraded");
    await pump.telemetry({ rpm: 10 });
    await pump.telemetry({ rpm: 11 });
    await connected(h);
    await until("degraded", async () => (await state(h)).availability === "degraded");
    const { events } = await read(h);
    assert.deepEqual(events.map((e) => [e.type, e.type === "state.reported" ? e.data.properties : e.data.to]), [["state.reported", { rpm: 10 }], ["availability.changed", "connected"], ["availability.changed", "degraded"]]);
    assert.equal((await state(h)).properties.rpm.value, 11);
  } finally { await h.close(); await pump.leave(); }
});

test("a device that publishes its live readings retained is live; what was stored before we came is not", async () => {
  pump = await MqttPump.connect(broker.port);
  await pump.telemetry({ rpm: 7 }, true);
  const h = await host(plant({ pump: { staleAfterSeconds: 30 } }), { "connection-1": PROVIDER_CREDENTIAL });
  try {
    const stored = await until("the stored reading", async () => { const s = await state(h); return s.properties.rpm && s; });
    assert.deepEqual([stored.availability, stored.properties.rpm.provenance.retained], ["degraded", true]);
    await pump.telemetry({ rpm: 8 }, true);
    await connected(h);
    assert.deepEqual([(await state(h)).properties.rpm.value, (await state(h)).properties.rpm.provenance.retained], [8, undefined]);
  } finally { await pump.client.publishAsync("plant/pump-1/telemetry", "", { retain: true }); await h.close(); await pump.leave(); }
});

test("discovery lists what announced itself and permits nothing", () => scene(async (h) => {
  await pump.client.publishAsync("announce/x", JSON.stringify({ id: "pump-77", type: "equipment.pump", name: "New", capabilities: ["explode"] }), { retain: true });
  const [found] = await until("the announcement", async () => { const { items } = await h.call("physical.discovery.list"); return items.length && items; });
  assert.deepEqual([found.id, found.registered, found.capabilities], ["pump-77", false, undefined]);
  await assert.rejects(h.call("physical.actuate", { resource: "pump-77", capability: "explode", input: {} }, { key: "d" }), (e: Refused) => e.code === "NOT_FOUND");
  await pump.client.publishAsync("announce/x", "", { retain: true });
}));

test("a wrong credential and a refused subscription are said, not hidden; TLS is verified", async () => {
  const wrong = await host(plant(), { "connection-1": "appport:nope" });
  try {
    await until("the refusal", async () => /refused this credential/.test((await wrong.call("physical.health")).connections[0].detail ?? ""));
    assert.ok(!JSON.stringify([wrong.log, await wrong.call("physical.health")]).includes("nope"));
  } finally { await wrong.close(); }
  await assert.rejects(host(plant(), {}), /no value for/);
  const tls = (ca?: string) => plant({ connection: { url: `mqtts://localhost:${broker.tlsPort}`, ...(ca ? { ca } : {}) } });
  const untrusted = await host(tls(), { "connection-1": PROVIDER_CREDENTIAL });
  const trusted = await host(tls(broker.ca), { "connection-1": PROVIDER_CREDENTIAL });
  try {
    await until("TLS", async () => (await trusted.call("physical.health")).connections[0].up);
    assert.match((await untrusted.call("physical.health")).connections[0].detail, /CERT/);
  } finally { await untrusted.close(); await trusted.close(); }
});
