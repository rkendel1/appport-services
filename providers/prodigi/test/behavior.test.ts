import { test } from "node:test";
import assert from "node:assert/strict";
import { createProdigiHarness, ProdigiCallError, ProdigiSimulator, simulatorConnection } from "../src/testing/index.js";
import { orderInput } from "./fixtures.js";

async function setup() {
  const simulator = new ProdigiSimulator();
  const h = await createProdigiHarness({ connection: simulatorConnection(simulator) });
  return { simulator, h };
}

async function rejects(p: Promise<unknown>): Promise<ProdigiCallError> {
  try {
    await p;
  } catch (error) {
    assert.ok(error instanceof ProdigiCallError, String(error));
    return error;
  }
  assert.fail("expected the call to fail");
}

test("products.get: print areas of the matching variant, in pixels; dimensions in inches; null for an unknown SKU", async () => {
  const { h } = await setup();
  const mug = await h.invoke("products.get", { sku: "GLOBAL-MUG-W", attributes: { color: "white", size: "313ml / 11oz" } });
  assert.equal(mug.widthIn, 9);
  assert.deepEqual(mug.match.printAreas, [{ name: "default", width: 2670, height: 1110, required: true }]);
  assert.ok(mug.match.shipsTo.includes("US"));
  const canvas = await h.invoke("products.get", { sku: "GLOBAL-CAN-16X20", attributes: {} });
  assert.equal(canvas.match, null, "wrap has a choice and was not chosen");
  assert.equal(await h.invoke("products.get", { sku: "NOPE" }), null);
});

test("quotes.create: decimal strings kept and converted exactly to minor units; the US sales-tax warning surfaces", async () => {
  const { h } = await setup();
  const out = await h.invoke("quotes.create", { destinationCountryCode: "US", currencyCode: "USD", items: [{ sku: "GLOBAL-FAP-11X14", copies: 1 }] });
  assert.deepEqual(out.quotes.map((q: any) => q.shippingMethod), ["Budget", "Standard", "Express"]);
  assert.deepEqual(out.quotes[0].total, { amount: "19.00", currency: "USD", minor: 1900 });
  assert.deepEqual(out.issues, ["destinationCountryCode.UsSalesTaxWarning"]);
  const bad = await rejects(h.invoke("quotes.create", { destinationCountryCode: "US", currencyCode: "USD", items: [{ sku: "GLOBAL-CAN-16X20", copies: 1 }] }));
  assert.equal(bad.code, "INVALID_REQUEST");
  assert.equal(bad.providerError?.outcome, "failed");
});

test("orders.create: needs an idempotency key; a repeat with the same key answers alreadyexists with the same order", async () => {
  const { h, simulator } = await setup();
  const missing = await rejects(h.invoke("orders.create", orderInput("o-1")));
  assert.match(missing.code, /INVALID_REQUEST|IDEMPOTENCY/);
  assert.equal(simulator.requests.length, 0, "refused before anything was sent");
  const first = await h.invoke("orders.create", orderInput("o-1"), { idempotencyKey: "k-1" });
  assert.equal(first.outcome, "created");
  assert.equal(first.order.progress, "received");
  assert.equal(first.order.merchantReference, "o-1");
  // The same host replays its stored answer without sending again.
  const replay = await h.invoke("orders.create", orderInput("o-1"), { idempotencyKey: "k-1" });
  assert.equal(replay.order.id, first.order.id);
  // Another host (no shared idempotency store, e.g. after a restart) sends again: Prodigi itself recognizes the key.
  const other = await createProdigiHarness({ connection: simulatorConnection(simulator) });
  const again = await other.invoke("orders.create", orderInput("o-1"), { idempotencyKey: "k-1" });
  assert.equal(again.outcome, "alreadyexists");
  assert.equal(again.order.id, first.order.id);
  assert.equal(simulator.orders.size, 1);
});

test("orders.create: a validation failure is a known failure, with Prodigi's failures", async () => {
  const { h, simulator } = await setup();
  const error = await rejects(h.invoke("orders.create", orderInput("o-bad", "GLOBAL-NOPE"), { idempotencyKey: "k-bad" }));
  assert.equal(error.code, "INVALID_REQUEST");
  assert.equal(error.providerError?.outcome, "failed");
  assert.equal(simulator.orders.size, 0);
});

test("orders.create: an answer lost after Prodigi acted is unknown, never failed; orders.find then finds the order", async () => {
  const { h, simulator } = await setup();
  simulator.fail({ kind: "lost-after-effect", match: /^POST \/v4\.0\/orders$/ });
  const error = await rejects(h.invoke("orders.create", orderInput("o-lost"), { idempotencyKey: "k-lost" }));
  assert.equal(error.providerError?.outcome, "unknown");
  assert.equal(simulator.orders.size, 1, "the order exists");
  const found = await h.invoke("orders.find", { merchantReference: "o-lost" });
  assert.equal(found.orders.length, 1);
  assert.equal(found.orders[0].merchantReference, "o-lost");
});

test("orders.create: a 5xx is unknown (Prodigi may have acted); unreachable before sending is also reported unknown, never failed", async () => {
  const { h, simulator } = await setup();
  simulator.fail({ kind: "status", status: 503, match: /^POST \/v4\.0\/orders$/ });
  const e503 = await rejects(h.invoke("orders.create", orderInput("o-503"), { idempotencyKey: "k-503" }));
  assert.equal(e503.providerError?.outcome, "unknown");
  assert.equal(e503.providerError?.retryable, true);
  simulator.fail({ kind: "unreachable" });
  const eDown = await rejects(h.invoke("orders.create", orderInput("o-down"), { idempotencyKey: "k-down" }));
  assert.equal(eDown.providerError?.outcome, "unknown");
});

test("orders.find: exact merchant reference only; none for an unknown one", async () => {
  const { h } = await setup();
  await h.invoke("orders.create", orderInput("ref-1"), { idempotencyKey: "a" });
  await h.invoke("orders.create", orderInput("ref-10"), { idempotencyKey: "b" });
  assert.equal((await h.invoke("orders.find", { merchantReference: "ref-1" })).orders.length, 1);
  assert.deepEqual((await h.invoke("orders.find", { merchantReference: "ref-x" })).orders, []);
});

test("orders.get: progress through production and shipping, with carrier and tracking; charges summed", async () => {
  const { h, simulator } = await setup();
  const { order } = await h.invoke("orders.create", orderInput("life"), { idempotencyKey: "life" });
  simulator.advance(order.id, "production");
  assert.equal((await h.invoke("orders.get", { id: order.id })).progress, "in_production");
  simulator.advance(order.id, "shipped");
  const shipped = await h.invoke("orders.get", { id: order.id });
  assert.equal(shipped.progress, "shipped");
  assert.equal(shipped.shipments[0].carrier, "USPS");
  assert.match(shipped.shipments[0].trackingUrl, /^https:\/\//);
  assert.deepEqual(shipped.charged, { amount: "21.45", currency: "USD", minor: 2145 });
  simulator.advance(order.id, "complete");
  assert.equal((await h.invoke("orders.get", { id: order.id })).progress, "complete");
  assert.equal(await h.invoke("orders.get", { id: "ord_0" }), null);
});

test("orders.get: an asset download error is a problem", async () => {
  const { h, simulator } = await setup();
  const { order } = await h.invoke("orders.create", orderInput("prob"), { idempotencyKey: "prob" });
  simulator.advance(order.id, "problem");
  assert.equal((await h.invoke("orders.get", { id: order.id })).progress, "problem");
});

test("orders.cancel: cancelled once, then notcancellable; an order in production is notcancellable; unknown id is NOT_FOUND", async () => {
  const { h, simulator } = await setup();
  const a = await h.invoke("orders.create", orderInput("c-1"), { idempotencyKey: "c-1" });
  const first = await h.invoke("orders.cancel", { id: a.order.id }, { idempotencyKey: "cancel-c-1" });
  assert.equal(first.outcome, "cancelled");
  assert.equal(first.order.progress, "cancelled");
  assert.equal((await h.invoke("orders.cancel", { id: a.order.id }, { idempotencyKey: "cancel-c-1b" })).outcome, "notcancellable");
  const b = await h.invoke("orders.create", orderInput("c-2"), { idempotencyKey: "c-2" });
  simulator.advance(b.order.id, "production");
  assert.equal((await h.invoke("orders.cancel", { id: b.order.id }, { idempotencyKey: "cancel-c-2" })).outcome, "notcancellable");
  const missing = await rejects(h.invoke("orders.cancel", { id: "ord_0" }, { idempotencyKey: "cancel-none" }));
  assert.equal(missing.providerError?.outcome, "failed");
});

test("a wrong API key is refused by Prodigi (UNAUTHORIZED), and the key never appears in the call record", async () => {
  const simulator = new ProdigiSimulator();
  const h = await createProdigiHarness({ connection: simulatorConnection(simulator, { key: "wrong-key" }) });
  const error = await rejects(h.invoke("quotes.create", { destinationCountryCode: "US", currencyCode: "USD", items: [{ sku: "GLOBAL-FAP-11X14", copies: 1 }] }));
  assert.match(error.code, /UNAUTHORIZED|PROVIDER/);
  const good = await createProdigiHarness({ connection: simulatorConnection(simulator) });
  await good.invoke("orders.create", orderInput("rec"), { idempotencyKey: "rec" });
  const records = JSON.stringify(good.recorder);
  assert.ok(!records.includes(simulator.apiKey), "no key in records");
  assert.ok(!records.includes("Test Recipient") && !records.includes("1 Example Street"), "no recipient details in records");
});

test("localInvoker: the in-process host attaches the bare key, runs as a service, and reports errors with their outcome", async () => {
  const { localInvoker } = await import("../src/index.js");
  const simulator = new ProdigiSimulator();
  const calls: string[] = [];
  const invoke = await localInvoker({ apiKey: simulator.apiKey, fetch: (r) => simulator.fetch(r), applicationId: "color-anything", onCall: (c) => calls.push(`${c.capability}:${c.outcome}`) });
  const created: any = await invoke("prodigi.orders.create", orderInput("local-1"), { idempotencyKey: "local-1" });
  assert.equal(created.outcome, "created");
  simulator.fail({ kind: "lost-after-effect", match: /^POST \/v4\.0\/orders$/ });
  await assert.rejects(invoke("prodigi.orders.create", orderInput("local-2"), { idempotencyKey: "local-2" }), (e: any) => e.details?.providerError?.outcome === "unknown");
  assert.ok(calls.some((c) => c.startsWith("prodigi.orders.create")), calls.join());
  const wrong = await localInvoker({ apiKey: "wrong", fetch: (r) => simulator.fetch(r) });
  await assert.rejects(wrong("prodigi.orders.get", { id: "ord_1" }), (e: any) => e.code === "UNAUTHORIZED");
});

test("localInvoker: after the caller settles an unknown outcome as absent, a resend with the same key is sent (Prodigi deduplicates)", async () => {
  const { localInvoker } = await import("../src/index.js");
  const simulator = new ProdigiSimulator();
  const invoke = await localInvoker({ apiKey: simulator.apiKey, fetch: (r) => simulator.fetch(r) });
  simulator.fail({ kind: "status", status: 500, match: /^POST \/v4\.0\/orders$/ });
  await assert.rejects(invoke("prodigi.orders.create", orderInput("resend"), { idempotencyKey: "resend" }), (e: any) => e.details?.providerError?.outcome === "unknown");
  assert.deepEqual(((await invoke("prodigi.orders.find", { merchantReference: "resend" })) as any).orders, []);
  const sent: any = await invoke("prodigi.orders.create", orderInput("resend"), { idempotencyKey: "resend" });
  assert.equal(sent.outcome, "created");
  const again: any = await invoke("prodigi.orders.create", orderInput("resend"), { idempotencyKey: "resend" });
  assert.equal(again.outcome, "alreadyexists");
  assert.equal(simulator.orders.size, 1);
});
