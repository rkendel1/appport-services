import { test } from "node:test";
import assert from "node:assert/strict";
import { providerConformance } from "@appport/testing/providers";
import { getIntegration, lintIntegration } from "@appport/protocol";
import { providerIdempotencyOf, type ProviderCapabilityOptions } from "@appport/core";
import { stripe } from "../src/index.js";
import { createStripeHarness, signStripePayload, simulatorConnection, StripeSimulator } from "../src/testing/index.js";
import { fixtures } from "./fixtures.js";

/** A simulator with one of everything, so every sample input names real objects. */
async function seeded() {
  const simulator = new StripeSimulator();
  const h = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const customer = await h.invoke("customers.create", { email: "c@example.com", reference: { key: "accountId", value: "acct_c" } }, { idempotencyKey: "seed:customer" });
  const payment = await h.invoke("paymentintents.create", { amount: 1000, currency: "usd", customer: customer.id, payment_method: "pm_card_visa", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_c" } }, { idempotencyKey: "seed:charge" });
  const session = await h.invoke("checkout.sessions.create", { mode: "setup", customer: customer.id, success_url: "https://app.example/ok", payment_method_types: ["card"], reference: { key: "checkoutId", value: "chk_c" } }, { idempotencyKey: "seed:checkout" });
  const price = await (await simulator.fetch({ url: "https://api.stripe.com/v1/prices", method: "POST", headers: { authorization: `Bearer ${simulator.secretKey}` }, body: "currency=usd&unit_amount=500&recurring%5Binterval%5D=month&product_data%5Bname%5D=Plan" })).json() as { id: string };
  const subscription = await h.invoke("subscriptions.create", { customer: customer.id, items: [{ price: price.id }], trial_period_days: 7, reference: { key: "subscriptionRef", value: "sub_c" } }, { idempotencyKey: "seed:sub" });
  const event = simulator.events[0]!;
  const samples: Record<string, unknown> = {
    "stripe.customers.create": { name: "Sample", reference: { key: "accountId", value: "acct_sample" } },
    "stripe.customers.retrieve": { id: customer.id },
    "stripe.customers.search": { metadataKey: "accountId", metadataValue: "acct_c" },
    "stripe.checkout.sessions.create": { mode: "payment", customer: customer.id, success_url: "https://app.example/ok", line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 100, product_data: { name: "x" } } }], reference: { key: "checkoutId", value: "chk_sample" } },
    "stripe.checkout.sessions.retrieve": { id: session.id },
    "stripe.checkout.sessions.list": { customer: customer.id, metadataKey: "checkoutId", metadataValue: "chk_c" },
    "stripe.paymentintents.create": { amount: 100, currency: "usd", customer: customer.id, payment_method: "pm_card_visa", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_sample" } },
    "stripe.paymentintents.retrieve": { id: payment.id },
    "stripe.paymentintents.search": { metadataKey: "invoiceId", metadataValue: "inv_c", status: "succeeded" },
    "stripe.paymentmethods.retrieve": { id: "pm_card_visa" },
    "stripe.refunds.create": { payment_intent: payment.id, amount: 100, reference: { key: "refundId", value: "rf_sample" } },
    "stripe.refunds.list": { payment_intent: payment.id },
    "stripe.subscriptions.create": { customer: customer.id, items: [{ price: price.id }], trial_period_days: 7, reference: { key: "subscriptionRef", value: "sub_sample" } },
    "stripe.subscriptions.cancel": { id: subscription.id },
    "stripe.subscriptions.retrieve": { id: subscription.id },
    "stripe.subscriptions.search": { metadataKey: "subscriptionRef", metadataValue: "sub_c" },
    "stripe.events.list": { limit: 5 },
    "stripe.events.retrieve": { id: event.id }
  };
  return { simulator, samples };
}

test("providerConformance: every RFC 0001 §14 check (schemas, declarations, effect order, raw credential, webhooks)", async () => {
  const { simulator, samples } = await seeded();
  const now = new Date();
  const report = await providerConformance(stripe, {
    config: {},
    samples,
    // The recording connection attaches no credential; this host attaches the simulator's key.
    respond: (request) => simulator.fetch({ ...request, headers: { ...(request.headers ?? {}), authorization: `Bearer ${simulator.secretKey}` } }),
    webhooks: {
      payload: JSON.stringify(fixtures.paymentSucceeded()),
      sign: (raw, secret, at) => ({ "stripe-signature": signStripePayload(raw, secret, at) }),
      secrets: { current: "whsec_conformance_current", previous: "whsec_conformance_previous" },
      signatureHeader: "Stripe-Signature",
      toleranceMs: 300_000,
      now
    }
  });
  assert.deepEqual([...report.ran], ["schemas", "declarations", "effect-order", "raw-credential", "webhooks"]);
  assert.deepEqual(report.failures, []);
});

test("every consequential capability: Idempotency-Key required (header sent where Stripe honors it) and a state verification", () => {
  const consequential = stripe.capabilities.filter((c) => c.options.effect === "consequential").map((c) => c.options.name);
  assert.deepEqual(consequential, ["stripe.customers.create", "stripe.checkout.sessions.create", "stripe.paymentintents.create", "stripe.refunds.create", "stripe.subscriptions.create", "stripe.subscriptions.cancel"]);
  for (const capability of stripe.capabilities) {
    const options = capability.options as ProviderCapabilityOptions<unknown, unknown, unknown>;
    if (options.effect !== "consequential") {
      assert.equal(options.effect, "observation", options.name);
      continue;
    }
    const idempotency = providerIdempotencyOf(capability);
    assert.equal(idempotency?.required, true, options.name);
    assert.equal(idempotency?.header, options.name === "stripe.subscriptions.cancel" ? undefined : "Idempotency-Key", options.name);
    const verify = options.integration?.verify ?? [];
    assert.equal(verify.length, 1, options.name);
    assert.equal(verify[0]!.kind, "state", options.name);
    assert.equal(options.unverifiable, undefined);
    assert.ok(options.authority?.startsWith("stripe."), options.name);
  }
});

test("the published manifest: state verifications lint clean against the probes they name", async () => {
  const simulator = new StripeSimulator();
  const h = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const descriptor = getIntegration(h.application.manifest() as never);
  assert.equal(descriptor?.capabilities["stripe.customers.create@1"]?.verify?.[0]?.id, "customer-by-reference");
  assert.equal(descriptor?.capabilities["stripe.subscriptions.cancel@1"]?.verify?.[0]?.kind, "state");
  const issues = lintIntegration(h.application.manifest() as never);
  assert.deepEqual(issues.filter((issue) => issue.level === "error"), []);
  assert.deepEqual(issues, []);
});
