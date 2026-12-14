import { test } from "node:test";
import assert from "node:assert/strict";
import { providerConformance } from "@appport/testing/providers";
import { getIntegration, lintIntegration } from "@appport/protocol";
import { providerIdempotencyOf, type ProviderCapabilityOptions } from "@appport/core";
import { prodigi } from "../src/index.js";
import { createProdigiHarness, ProdigiSimulator, simulatorConnection } from "../src/testing/index.js";
import { orderInput } from "./fixtures.js";

async function seeded() {
  const simulator = new ProdigiSimulator();
  const h = await createProdigiHarness({ connection: simulatorConnection(simulator) });
  const created = await h.invoke("orders.create", orderInput("seed-1"), { idempotencyKey: "seed-1" });
  const toCancel = await h.invoke("orders.create", orderInput("seed-2"), { idempotencyKey: "seed-2" });
  const samples: Record<string, unknown> = {
    "prodigi.products.get": { sku: "GLOBAL-MUG-W", attributes: { color: "white", size: "313ml / 11oz" } },
    "prodigi.quotes.create": { destinationCountryCode: "US", currencyCode: "USD", items: [{ sku: "GLOBAL-FAP-11X14", copies: 1 }] },
    "prodigi.orders.create": orderInput("conformance"),
    "prodigi.orders.get": { id: created.order.id },
    "prodigi.orders.find": { merchantReference: "seed-1" },
    "prodigi.orders.cancel": { id: toCancel.order.id }
  };
  return { simulator, samples };
}

test("providerConformance: every RFC 0001 §14 check that applies (schemas, declarations, effect order, raw credential)", async () => {
  const { simulator, samples } = await seeded();
  const report = await providerConformance(prodigi, {
    config: {},
    samples,
    // The recording connection attaches no credential; this host attaches the simulator's key.
    respond: (request) => simulator.fetch({ ...request, headers: { ...(request.headers ?? {}), "x-api-key": simulator.apiKey } })
  });
  assert.deepEqual([...report.ran], ["schemas", "declarations", "effect-order", "raw-credential"]);
  assert.deepEqual(report.failures, []);
});

test("consequential capabilities: an idempotency key is required and each declares a state verification", () => {
  const consequential = prodigi.capabilities.filter((c) => c.options.effect === "consequential").map((c) => c.options.name);
  assert.deepEqual(consequential, ["prodigi.orders.create", "prodigi.orders.cancel"]);
  for (const capability of prodigi.capabilities) {
    const options = capability.options as ProviderCapabilityOptions<unknown, unknown, unknown>;
    if (options.effect !== "consequential") {
      assert.equal(options.effect, "observation", options.name);
      continue;
    }
    assert.equal(providerIdempotencyOf(capability)?.required, true, options.name);
    const verify = options.integration?.verify ?? [];
    assert.equal(verify.length, 1, options.name);
    assert.equal(verify[0]!.kind, "state", options.name);
    assert.ok(options.authority?.startsWith("prodigi."), options.name);
  }
});

test("the published manifest: state verifications lint clean against the probes they name", async () => {
  const h = await createProdigiHarness({ connection: simulatorConnection(new ProdigiSimulator()) });
  const descriptor = getIntegration(h.application.manifest() as never);
  assert.equal(descriptor?.capabilities["prodigi.orders.create@1"]?.verify?.[0]?.id, "order-by-merchant-reference");
  assert.equal(descriptor?.capabilities["prodigi.orders.cancel@1"]?.verify?.[0]?.id, "order-cancelled");
  assert.deepEqual(lintIntegration(h.application.manifest() as never), []);
});
