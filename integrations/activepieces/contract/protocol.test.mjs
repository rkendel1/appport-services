import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { classifyOutcome, ERROR_CODES } from "@appport/protocol";
import { MemoryEventLog } from "@appport/core";
import { act, appport, auth, orders, store } from "./support.mjs";

test("the connection is checked against the real discovery document and manifest", async (t) => {
  const app = await orders(); t.after(app.close);
  assert.deepEqual(await appport.auth.validate({ auth: auth(app.baseUrl, "clerk").props }), { valid: true });
});

test("capabilities, effects, permissions and approval come from the manifest", async (t) => {
  const app = await orders(); t.after(app.close);
  const found = await act("describe_application", auth(app.baseUrl, "viewer"), {});
  assert.deepEqual(found.capabilities.map((c) => [c.capability, c.effect, c.permissions, c.needsApproval, c.acceptsIdempotencyKey]), [
    ["gate.open@1", "consequential", ["gate.actuate"], true, false],
    ["label.print@1", "consequential", ["orders.write"], false, true],
    ["orders.get@1", "observation", ["orders.read"], false, false],
    ["orders.hold@1", "consequential", ["orders.write"], false, true],
  ]);
  assert.deepEqual(found.events.map((e) => e.event), ["orders.held"]);
});

test("fields generated from the published schema produce input the server accepts", async (t) => {
  const app = await orders(); t.after(app.close);
  const connection = auth(app.baseUrl, "clerk");
  const fields = await appport.actions().invoke_capability.props.input.props({ auth: connection, capability: "orders.hold@1" }, {});
  assert.deepEqual(Object.entries(fields).map(([k, f]) => [k, f.type, f.required]), [
    ["/about", "MARKDOWN", false], ["orderId", "SHORT_TEXT", true], ["reason", "STATIC_DROPDOWN", true], ["notify", "STATIC_DROPDOWN", false],
    ["review/by", "SHORT_TEXT", true], ["review/days", "NUMBER", false], ["lines", "ARRAY", false],
  ]);
  const result = await act("invoke_capability", connection, { capability: "orders.hold@1", input: { orderId: "ord_1", reason: "damaged", "review/by": "Kim", "review/days": 2, lines: [{ sku: "A", quantity: 3 }] } });
  assert.equal(result.outcome, "succeeded");
  assert.deepEqual(app.ran, [{ orderId: "ord_1", reason: "damaged", review: { by: "Kim", days: 2 }, lines: [{ sku: "A", quantity: 3 }] }]);
});

test("input the server refuses is reported with the field, and nothing runs", async (t) => {
  const app = await orders(); t.after(app.close);
  await assert.rejects(act("read_capability", auth(app.baseUrl, "clerk"), { capability: "orders.get@1", input: { orderId: "nope" } }), /refused orders\.get@1.*INVALID_INPUT.*orderId/);
});

test("being listed is not being allowed: a missing permission and a bad token are refused by the server", async (t) => {
  const app = await orders(); t.after(app.close);
  const input = { orderId: "ord_1", reason: "damaged", "review/by": "Kim" };
  await assert.rejects(act("invoke_capability", auth(app.baseUrl, "viewer"), { capability: "orders.hold@1", input }), /refused.*nothing was changed\. FORBIDDEN/);
  await assert.rejects(act("invoke_capability", auth(app.baseUrl, "stranger"), { capability: "orders.hold@1", input }), /UNAUTHORIZED/);
  await assert.rejects(act("read_capability", auth(app.baseUrl, "clerk"), { capability: "orders.hold@1", input }), /was not run/);
  assert.deepEqual(app.ran, []);
});

test("the same idempotency key has one effect and the same answer", async (t) => {
  const app = await orders(); t.after(app.close);
  const once = () => act("invoke_capability", auth(app.baseUrl, "clerk"), { capability: "orders.hold@1", idempotencyKey: "evt_1-hold", input: { orderId: "ord_1", reason: "damaged", "review/by": "Kim" } });
  const [first, second] = [await once(), await once()];
  assert.deepEqual(second.output, first.output);
  assert.equal(app.ran.length, 1);
  await assert.rejects(act("invoke_capability", auth(app.baseUrl, "clerk"), { capability: "orders.hold@1", idempotencyKey: "evt_1-hold", input: { orderId: "ord_2", reason: "damaged", "review/by": "Kim" } }), /IDEMPOTENCY_KEY_REUSED/);
});

test("without a key of its own, each run is a new intent, also where the application insists on a key", async (t) => {
  const app = await orders(); t.after(app.close);
  const once = () => act("invoke_capability", auth(app.baseUrl, "clerk"), { capability: "label.print@1", input: { orderId: "ord_1" } });
  assert.deepEqual([(await once()).output, (await once()).output], [{ printed: 1 }, { printed: 2 }]);
});

test("an effect that started and vanished is unknown, is not repeated, and can be asked about", async (t) => {
  const app = await orders(); t.after(app.close);
  const connection = auth(app.baseUrl, "operator");
  const result = await act("invoke_capability", connection, { capability: "gate.open@1", input: { behave: "vanish" }, onFailure: "continue" });
  assert.equal(result.outcome, "unknown");
  assert.equal(result.error.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.deepEqual(app.ran, ["vanish"]);
  assert.equal((await act("check_outcome", connection, { requestId: result.requestId })).status, "unknown");
  assert.equal((await act("check_outcome", auth(app.baseUrl, "clerk"), { requestId: result.requestId })).status, "unrecorded", "another caller's call is not disclosed");
});

test("a deadline that passes while the gate is moving is unknown, not failed", async (t) => {
  const app = await orders(); t.after(app.close);
  await assert.rejects(act("invoke_capability", auth(app.baseUrl, "operator"), { capability: "gate.open@1", input: { behave: "stick" } }), /not known whether gate\.open@1 took effect/);
  assert.deepEqual(app.ran, ["stick"]);
});

test("the piece classifies every error code as the protocol does", async (t) => {
  const reasons = [undefined, "EFFECT_OUTCOME_UNKNOWN", "IDEMPOTENCY_OUTCOME_UNKNOWN", "IDEMPOTENCY_KEY_REUSED"];
  const codes = [...ERROR_CODES, "physical.UNAVAILABLE", "physical.NOT_FOUND", "vendor.CANCELLED", "WAT", "", "Vendor.X", "a.b.TIMEOUT"];
  assert.ok(codes.length > 15, "the protocol's own list was found");
  // The real application, except that each call is answered with the next error in turn.
  const app = await orders(); t.after(app.close);
  let error;
  const answering = http.createServer(async (request, reply) => {
    let body = ""; for await (const chunk of request) body += chunk;
    if (request.method === "POST") return void reply.setHeader("content-type", "application/json").end(JSON.stringify({ protocol: "appport/1", type: "response", requestId: JSON.parse(body).requestId, ok: false, error }));
    const real = await fetch(app.baseUrl + request.url, { headers: { authorization: request.headers.authorization ?? "" } });
    reply.writeHead(real.status, { "content-type": real.headers.get("content-type") }).end(await real.text());
  });
  await new Promise((ready) => answering.listen(0, "127.0.0.1", ready)); t.after(() => answering.close());
  const connection = auth(`http://127.0.0.1:${answering.address().port}`, "clerk");
  for (const code of codes) for (const reason of reasons) {
    error = { code, message: "m", ...(reason ? { details: { reason } } : {}) };
    const { outcome } = await act("invoke_capability", connection, { capability: "orders.get@1", input: { orderId: "ord_1" }, onFailure: "continue" });
    assert.equal(outcome, classifyOutcome({ protocol: "appport/1", type: "response", requestId: "req_1", ok: false, error }).kind, `${code} ${reason}`);
  }
});

test("the trigger reads the real event log: from now, in order, once, and across a restart of the application", async (t) => {
  const eventLog = new MemoryEventLog();
  let app = await orders({ eventLog });
  const connection = auth(app.baseUrl, "viewer"), place = store(), trigger = appport.triggers().new_event;
  const context = { auth: connection, propsValue: { events: ["orders.held"] }, store: place };
  const poll = async () => (await trigger.run(context)).map((e) => [e.payload.orderId, e.delivery.eventsMissedBefore]);
  await app.application.emit({ name: "orders.held", payload: { orderId: "ord_1" } });
  await trigger.onEnable(context);
  for (let n = 2; n <= 251; n += 1) await app.application.emit({ name: "orders.held", payload: { orderId: `ord_${n}` } });
  assert.deepEqual((await poll()).map(([id]) => id), Array.from({ length: 250 }, (_, i) => `ord_${i + 2}`));
  assert.deepEqual(await poll(), []);

  const { port } = app;
  await app.close();
  await assert.rejects(trigger.run(context), /ECONNREFUSED/);
  await eventLog.append({ eventId: "evt_while_down", type: "event", protocol: "appport/1", event: { name: "orders.held", version: 1 }, timestamp: new Date().toISOString(), payload: { orderId: "ord_900" } });
  app = await orders({ eventLog, port }); t.after(() => app.close());
  assert.deepEqual(await poll(), [["ord_900", false]]);
});

test("a log that forgot some events says so", async (t) => {
  const app = await orders({ eventLog: new MemoryEventLog({ maxEvents: 2 }) }); t.after(app.close);
  const context = { auth: auth(app.baseUrl, "viewer"), propsValue: { events: [] }, store: store() }, trigger = appport.triggers().new_event;
  await trigger.onEnable(context);
  for (const n of [1, 2, 3, 4]) await app.application.emit({ name: "orders.held", payload: { orderId: `ord_${n}` } });
  assert.deepEqual((await trigger.run(context)).map((e) => [e.payload.orderId, e.delivery.eventsMissedBefore]), [["ord_3", true], ["ord_4", false]]);
});

test("events are refused to a token that may not observe them", async (t) => {
  const app = await orders(); t.after(app.close);
  await assert.rejects(appport.triggers().new_event.onEnable({ auth: auth(app.baseUrl, "stranger"), propsValue: { events: ["orders.held"] }, store: store() }), /UNAUTHORIZED/);
});
