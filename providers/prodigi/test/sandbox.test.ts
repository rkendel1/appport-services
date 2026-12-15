/**
 * Against Prodigi's real sandbox (https://api.sandbox.prodigi.com). Opt-in: runs only with PRODIGI_SANDBOX=1 and a
 * sandbox key in PRODIGI_API_KEY (or a proxy that attaches it). The sandbox never prints or ships, and every order this
 * test creates is cancelled before it ends. Run: npm run test:sandbox
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryProviderConnection } from "@appport/core";
import { PRODIGI_API_KEY_STRATEGY } from "../src/index.js";
import { createProdigiHarness } from "../src/testing/index.js";
import { orderInput } from "./fixtures.js";

const enabled = process.env.PRODIGI_SANDBOX === "1";
const ASSET = "https://pwintyimages.blob.core.windows.net/samples/stars/test-sample-grey.png";

function realConnection() {
  return new MemoryProviderConnection({
    id: "prodigi-sandbox",
    strategy: PRODIGI_API_KEY_STRATEGY,
    credential: process.env.PRODIGI_API_KEY ?? "",
    respond: (request) => fetch(request.url, { method: request.method, headers: request.headers as Record<string, string>, ...(request.body !== undefined ? { body: request.body as string } : {}), ...(request.signal ? { signal: request.signal } : {}) }) as never
  });
}

test("Prodigi sandbox: product, quote, order (idempotent), find, get, cancel, cancel again", { skip: !enabled && "set PRODIGI_SANDBOX=1" }, async () => {
  const connection = realConnection();
  const h = await createProdigiHarness({ connection, config: { environment: "sandbox" } });
  const log: Record<string, unknown> = {};

  const mug = await h.invoke("products.get", { sku: "GLOBAL-MUG-W", attributes: { color: "white", size: "313ml / 11oz" } });
  log.mug = mug.match;
  assert.equal(mug.match.printAreas[0].width, 2670);
  assert.equal(await h.invoke("products.get", { sku: "GLOBAL-NOT-A-SKU" }), null);

  const quote = await h.invoke("quotes.create", { destinationCountryCode: "US", currencyCode: "USD", items: [{ sku: "GLOBAL-FAP-11X14", copies: 1 }] });
  log.quote = quote;
  assert.ok(quote.quotes.length >= 1);
  assert.ok(quote.quotes.every((q: any) => q.total.minor > 0 && q.total.currency === "USD"));

  const ref = `appport-prodigi-sandbox-${Date.now()}`;
  const input = orderInput(ref);
  input.items[0]!.assets = [{ printArea: "default", url: ASSET }] as never;
  const created = await h.invoke("orders.create", input, { idempotencyKey: ref });
  log.created = { outcome: created.outcome, id: created.order.id, stage: created.order.stage, progress: created.order.progress };
  assert.match(created.outcome, /^created/);
  try {
    // A second host (no shared store): Prodigi's own idempotency.
    const other = await createProdigiHarness({ connection, config: { environment: "sandbox" } });
    const again = await other.invoke("orders.create", input, { idempotencyKey: ref });
    log.again = { outcome: again.outcome, id: again.order.id };
    assert.equal(again.outcome, "alreadyexists");
    assert.equal(again.order.id, created.order.id);

    const found = await h.invoke("orders.find", { merchantReference: ref });
    assert.deepEqual(found.orders.map((o: any) => o.id), [created.order.id]);
    assert.deepEqual((await h.invoke("orders.find", { merchantReference: `${ref}-none` })).orders, []);
    const got = await h.invoke("orders.get", { id: created.order.id });
    log.got = { stage: got.stage, progress: got.progress, details: got.details };
    assert.equal(got.merchantReference, ref);
  } finally {
    const cancelled = await h.invoke("orders.cancel", { id: created.order.id }, { idempotencyKey: `cancel-${ref}` });
    log.cancel = cancelled.outcome;
    assert.equal(cancelled.outcome, "cancelled");
  }
  const after = await h.invoke("orders.get", { id: created.order.id });
  log.after = { stage: after.stage, progress: after.progress };
  // The declared state verification for cancel expects exactly this stage value.
  assert.equal(after.stage, "Cancelled");
  assert.equal((await h.invoke("orders.cancel", { id: created.order.id }, { idempotencyKey: `cancel2-${ref}` })).outcome, "notcancellable");
  assert.equal(await h.invoke("orders.get", { id: "ord_000000" }), null);
  console.log(JSON.stringify(log, null, 2));
});
