/** The same resource, reached through an HTTP gateway. */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { HttpGateway } from "./support/device.js";
import { host, httpPlant, Refused, until, type Host } from "./support/harness.js";

const gateway = new HttpGateway();
let h: Host;
before(async () => { await gateway.up(); h = await host(httpPlant(gateway.port), { "connection-1": gateway.authorization }); });
after(async () => { await h.close(); await gateway.down(); });
beforeEach(async () => { gateway.behaviour = "complete"; gateway.commands.length = 0; await is("connected"); });

const state = () => h.call("physical.resources.state", { resource: "pump-1" });
const is = (availability: string) => until(availability, async () => (await state()).availability === availability);
const setSpeed = (rpm: number, key: string) => h.call("physical.actuate", { resource: "pump-1", capability: "setSpeed", input: { rpm } }, { key });
const submit = (id: string, data: unknown, o = {}) => h.call("physical.events.submit", { resource: "pump-1", type: "alarm.raised", data }, { id: "gateway-1", key: id, ...o });

test("state is polled with the credential from custody, which is nowhere to be seen", async () => {
  const s = await until("readings", async () => { const v = await state(); return v.properties.rpm && v; });
  assert.deepEqual([s.properties.rpm.value, s.properties.bearingC.value, s.properties.rpm.provenance.protocol], [1450, 61.5, "http"]);
  assert.equal(gateway.unauthorized, 0);
  assert.ok(!JSON.stringify([s, h.log, h.application.manifest(), await h.call("physical.health")]).includes("gw-secret"));
});

test("commands: completed, accepted, rejected, unknown after a drop, and a redirect is not followed", async () => {
  assert.deepEqual((await setSpeed(1200, "a")).output, { rpm: 1200 });
  assert.equal(gateway.keys.at(-1), gateway.commands[0]!.id);
  gateway.behaviour = "accept";
  assert.equal((await setSpeed(1, "b")).status, "accepted");
  gateway.behaviour = "reject";
  await assert.rejects(setSpeed(1, "c"), (e: Refused) => e.code === "physical.REJECTED");
  for (const behaviour of ["drop", "error", "silent"] as const) {
    gateway.behaviour = behaviour;
    await assert.rejects(setSpeed(1, `u-${behaviour}`), (e: Refused) => e.details.reason === "EFFECT_OUTCOME_UNKNOWN");
  }
  gateway.behaviour = "redirect";
  await assert.rejects(setSpeed(1, "d"), (e: Refused) => e.code === "physical.NOT_DELIVERED");
  assert.equal(gateway.commands.length, 7, "each was sent once");
  gateway.behaviour = "complete";
  assert.deepEqual((await h.call("physical.query", { resource: "pump-1", capability: "readSpeed", input: {} })).output, { rpm: 1450 });
});

test("the gateway says the device is gone, then the gateway itself is", async () => {
  gateway.state = { status: 404, body: {} };
  await is("disconnected");
  await assert.rejects(setSpeed(1, "gone"), (e: Refused) => e.code === "physical.UNAVAILABLE");
  gateway.state = { status: 200, body: { rpm: 1450 } };
  await is("connected");
  await gateway.down();
  await is("unavailable");
  await assert.rejects(setSpeed(1, "down"), (e: Refused) => e.code === "physical.UNAVAILABLE");
  await gateway.up();
  await is("connected");
});

test("a submitted event is confirmed to the gateway only once the application has taken it, and once only", async () => {
  let cursor = (await h.call("physical.events.read", {})).cursor;
  cursor = (await h.call("physical.events.read", { cursor })).cursor;
  let answered = false;
  const sending = submit("e1", { code: "HOT", ts: "2026-05-01T10:00:00Z" }).then((r) => { answered = true; return r; });
  const { events, cursor: next } = await h.call("physical.events.read", { cursor, waitMs: 2000 });
  assert.deepEqual([events[0].id, events[0].type, events[0].at, events[0].provenance.source], ["pump-1:alarm.raised:e1", "alarm.raised", "2026-05-01T10:00:00.000Z", "gateway-1"]);
  assert.equal(answered, false);
  await h.call("physical.events.read", { cursor: next });
  assert.deepEqual(await sending, { event: "pump-1:alarm.raised:e1", duplicate: false });
  await submit("e1", { code: "HOT", ts: "2026-05-01T10:00:00Z" });
  assert.deepEqual((await h.call("physical.events.read", { cursor: next, waitMs: 100 })).events, []);
});

test("only the connection's gateway submits, and only what is declared", async () => {
  await assert.rejects(submit("x", { code: "HOT" }, { id: "mallory" }), (e: Refused) => e.code === "FORBIDDEN");
  await assert.rejects(submit("x", { severity: 1 }), (e: Refused) => e.code === "INVALID_INPUT");
  await assert.rejects(submit("x", { code: "HOT" }, { permissions: ["physical.read"] }), (e: Refused) => e.code === "FORBIDDEN");
  assert.deepEqual((await h.call("physical.discovery.list")).items.map((i: any) => [i.id, i.registered]), [["pump-9", false]]);
});

test("a refused credential says nothing about the device: it is unavailable, not disconnected", async () => {
  const wrong = await host(httpPlant(gateway.port), { "connection-1": "Bearer nope" });
  try {
    const health = await until("the refusal", async () => { const v = await wrong.call("physical.health"); return /refused this credential/.test(v.connections[0].detail ?? "") && v; });
    assert.equal((await wrong.call("physical.resources.state", { resource: "pump-1" })).availability, "unavailable");
    assert.ok(!JSON.stringify([health, wrong.log]).includes("nope"));
  } finally { await wrong.close(); }
});
