import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryProviderConnection, type ProviderCapabilityOptions } from "@appport/core";
import type { StateVerification } from "@appport/protocol";
import { parseWebhook, stripe, stripeClient, normalizeStripeEvent } from "../src/index.js";
import { STRIPE_API_KEY_STRATEGY } from "../src/provider.js";
import { STRIPE_EVENTS } from "../src/webhooks.js";
import { stripe as clientStripe } from "../src/client.js";
import { completeCheckout, createStripeHarness, simulatorConnection, StripeCallError, StripeSimulator, TEST_CARDS, type StripeHarness } from "../src/testing/index.js";
import { toSchema } from "@appport/schema";
import { saaskitBodies, saaskitFormEncode } from "./saaskit-reference.js";

async function setup(options: { key?: (s: StripeSimulator) => string; config?: Record<string, unknown> } = {}) {
  const simulator = new StripeSimulator();
  const h = await createStripeHarness({ connection: simulatorConnection(simulator, options.key ? { key: options.key(simulator) } : {}), ...(options.config ? { config: options.config } : {}) });
  return { simulator, h };
}

async function rejects(promise: Promise<unknown>): Promise<StripeCallError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof StripeCallError, String(error));
    return error;
  }
  assert.fail("expected the call to be refused");
}

const customerInput = (account: string) => ({ name: "Ada", email: "ada@example.com", metadata: { accountId: account }, reference: { key: "accountId", value: account } });

async function customer(h: StripeHarness, account = "acct_1") {
  return h.invoke("customers.create", customerInput(account), { idempotencyKey: `customer:${account}` });
}

async function price(simulator: StripeSimulator, key = simulator.secretKey): Promise<string> {
  const response = await simulator.fetch({ url: "https://api.stripe.com/v1/prices", method: "POST", headers: { authorization: `Bearer ${key}` }, body: "currency=usd&unit_amount=900&recurring%5Binterval%5D=month&product_data%5Bname%5D=Pro" });
  return ((await response.json()) as { id: string }).id;
}

/** Runs a capability's declared state verification as a host would: resolve `$input`, invoke the probe, check. */
async function runStateVerification(h: StripeHarness, capability: string, input: Record<string, unknown>): Promise<"confirmed" | "contradicted"> {
  const options = stripe.capabilities.find((c) => c.options.name === capability)!.options as ProviderCapabilityOptions<unknown, unknown, unknown>;
  const method = options.integration!.verify![0] as StateVerification;
  const at = (value: unknown, pointer: string) => pointer.split("/").slice(1).reduce<any>((node, segment) => node?.[segment], value);
  const probeInput = Object.fromEntries(Object.entries(method.via.input).map(([k, v]) => [k, v && typeof v === "object" && "$input" in (v as object) ? at(input, (v as { $input: string }).$input) : v]));
  const output = await h.invoke(method.via.capability, probeInput);
  return method.expect.every((e) => (e.exists ? at(output, e.at) !== undefined : at(output, e.at) === e.equals)) ? "confirmed" : "contradicted";
}

// ── Wire behavior preserved from SaaSKit ─────────────────────────────────────────────────────────

test("SaaSKit's requests are byte-identical on the wire: bodies, Idempotency-Key formats, Stripe-Version", async () => {
  const { simulator, h } = await setup();
  const cus = await h.invoke("customers.create", { name: "Ada", email: "ada@example.com", metadata: { accountId: "acct_1" }, reference: { key: "accountId", value: "acct_1" } }, { idempotencyKey: "customer:acct_1" });
  const checkout = { checkoutId: "chk_1", accountId: "acct_1", invoiceId: "inv_1", mode: "payment" as const, amount: 1999, currency: "usd", description: "Pro plan", customerRef: cus.id, successUrl: "https://app.example/ok?x=1", cancelUrl: "https://app.example/cancel" };
  const metadata = { accountId: "acct_1", checkoutId: "chk_1", invoiceId: "inv_1" };
  await h.invoke("checkout.sessions.create", { mode: "payment", customer: cus.id, client_reference_id: "acct_1", success_url: checkout.successUrl, cancel_url: checkout.cancelUrl, metadata, line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 1999, product_data: { name: "Pro plan" } } }], payment_intent_data: { setup_future_usage: "off_session", metadata }, reference: { key: "checkoutId", value: "chk_1" } }, { idempotencyKey: "checkout:chk_1" });
  const setupMeta = { accountId: "acct_1", checkoutId: "chk_2" };
  await h.invoke("checkout.sessions.create", { mode: "setup", customer: cus.id, client_reference_id: "acct_1", success_url: checkout.successUrl, cancel_url: checkout.cancelUrl, metadata: setupMeta, payment_method_types: ["card"], setup_intent_data: { metadata: setupMeta }, reference: { key: "checkoutId", value: "chk_2" } }, { idempotencyKey: "checkout:chk_2" });
  const pi = await h.invoke("paymentintents.create", { amount: 1999, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", off_session: true, confirm: true, description: "Invoice inv_1", metadata: { accountId: "acct_1", invoiceId: "inv_1" }, reference: { key: "invoiceId", value: "inv_1" } }, { idempotencyKey: "charge:inv_1:1" });
  await h.invoke("refunds.create", { payment_intent: pi.id, amount: 500, metadata: { refundId: "rf_1" }, reference: { key: "refundId", value: "rf_1" } }, { idempotencyKey: "refund:rf_1" });

  const expected = [
    { path: "/v1/customers", key: "customer:acct_1", body: saaskitBodies.ensureCustomer({ accountId: "acct_1", name: "Ada", email: "ada@example.com" }) },
    { path: "/v1/checkout/sessions", key: "checkout:chk_1", body: saaskitBodies.createCheckout(checkout) },
    { path: "/v1/checkout/sessions", key: "checkout:chk_2", body: saaskitBodies.createCheckout({ ...checkout, checkoutId: "chk_2", invoiceId: undefined, mode: "setup" }) },
    { path: "/v1/payment_intents", key: "charge:inv_1:1", body: saaskitBodies.charge({ invoiceId: "inv_1", accountId: "acct_1", amount: 1999, currency: "usd", customerRef: cus.id, paymentMethodRef: "pm_card_visa", description: "Invoice inv_1" }) },
    { path: "/v1/refunds", key: "refund:rf_1", body: saaskitBodies.refund({ refundId: "rf_1", paymentRef: pi.id, amount: 500 }) }
  ];
  assert.equal(simulator.requests.length, expected.length);
  simulator.requests.forEach((request, i) => {
    assert.equal(request.method, "POST");
    assert.equal(request.path, expected[i]!.path);
    assert.equal(request.body, saaskitFormEncode(expected[i]!.body).join("&"), expected[i]!.path);
    assert.equal(request.headers["idempotency-key"], expected[i]!.key);
    assert.equal(request.headers["stripe-version"], "2024-06-20");
    assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(request.headers.authorization, `Bearer ${simulator.secretKey}`);
  });
});

test("configuration: Stripe-Version and the API origin come from the provider's configuration", async () => {
  const simulator = new StripeSimulator();
  const connection = simulatorConnection(simulator);
  const h = await createStripeHarness({ connection, config: { stripeVersion: "2025-01-27.acacia", apiBase: "http://127.0.0.1:12111" } });
  await h.invoke("customers.retrieve", { id: "cus_x" });
  assert.equal(connection.requests[0]!.url, "http://127.0.0.1:12111/v1/customers/cus_x");
  assert.equal(connection.requests[0]!.headers!["stripe-version"], "2025-01-27.acacia");
  await assert.rejects(createStripeHarness({ connection, config: { apiBase: "http://stripe.example" } }), /https/);
});

// ── Idempotency ──────────────────────────────────────────────────────────────────────────────────

test("idempotent replay: the same key and parameters answer the same object, and Stripe acts once", async () => {
  const { simulator } = await setup();
  // Two hosts (no shared idempotency store), as a retry after a host restart: Stripe itself deduplicates.
  const a = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const b = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const first = await customer(a);
  const second = await customer(b);
  assert.deepEqual(second, first);
  assert.equal(simulator.customers.size, 1);
  const pi1 = await a.invoke("paymentintents.create", { amount: 700, currency: "usd", customer: first.id, payment_method: "pm_card_visa", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_r" } }, { idempotencyKey: "charge:inv_r:1" });
  const pi2 = await b.invoke("paymentintents.create", { amount: 700, currency: "usd", customer: first.id, payment_method: "pm_card_visa", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_r" } }, { idempotencyKey: "charge:inv_r:1" });
  assert.equal(pi2.id, pi1.id);
  assert.equal(simulator.intents.size, 1);
  assert.equal(simulator.events.filter((e) => e.type === "payment_intent.succeeded").length, 1);
});

test("the same key with different parameters is refused by Stripe (idempotency_error), a known failure", async () => {
  const { simulator } = await setup();
  const a = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const b = await createStripeHarness({ connection: simulatorConnection(simulator) });
  await customer(a);
  const error = await rejects(b.invoke("customers.create", { ...customerInput("acct_1"), name: "Someone else" }, { idempotencyKey: "customer:acct_1" }));
  assert.equal(error.code, "stripe.IDEMPOTENCY_ERROR");
  assert.deepEqual(error.providerError, { outcome: "failed", retryable: false, status: 400, providerCode: "idempotency_error" });
  assert.equal(simulator.customers.size, 1);
  assert.equal([...b.recorder.calls.values()][0]!.outcome, "failed");
  // Another endpoint with the same key is a different request too.
  const other = await rejects(b.invoke("subscriptions.create", { customer: "cus_x", items: [{ price: "price_x" }], reference: { key: "k", value: "v" } }, { idempotencyKey: "customer:acct_1" }));
  assert.equal(other.code, "stripe.IDEMPOTENCY_ERROR");
});

test("a consequential call without an idempotency key, or with a reference that disagrees with metadata, sends nothing", async () => {
  const { simulator, h } = await setup();
  const missing = await rejects(h.invoke("customers.create", customerInput("acct_1")));
  assert.equal(missing.details.reason, "IDEMPOTENCY_KEY_REQUIRED");
  const mismatch = await rejects(h.invoke("customers.create", { ...customerInput("acct_1"), reference: { key: "accountId", value: "acct_2" } }, { idempotencyKey: "customer:acct_x" }));
  assert.equal(mismatch.code, "INVALID_INPUT");
  assert.equal(mismatch.details.reason, "REFERENCE_MISMATCH");
  assert.equal(simulator.requests.length, 0);
  assert.equal(h.recorder.calls.size, 0, "nothing started");
  // A reference absent from metadata is appended after the caller's keys.
  await h.invoke("customers.create", { name: "B", metadata: { tier: "pro" }, reference: { key: "accountId", value: "acct_b" } }, { idempotencyKey: "customer:acct_b" });
  assert.equal(simulator.requests[0]!.body, "name=B&metadata%5Btier%5D=pro&metadata%5BaccountId%5D=acct_b");
});

// ── Outcomes and errors ──────────────────────────────────────────────────────────────────────────

test("a decline (402) is a known failure: recorded failed, with Stripe's codes and the declined payment intent", async () => {
  const { simulator, h } = await setup();
  const cus = await customer(h);
  const error = await rejects(h.invoke("paymentintents.create", { amount: 500, currency: "usd", customer: cus.id, payment_method: "pm_card_chargeDeclined", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_d" } }, { idempotencyKey: "charge:inv_d:1" }));
  assert.equal(error.code, "stripe.CARD_DECLINED");
  assert.deepEqual(error.providerError, { outcome: "failed", retryable: false, status: 402, providerCode: "card_declined" });
  assert.equal(error.details.declineCode, "generic_decline");
  assert.ok(simulator.intents.has(error.details.paymentIntent));
  const calls = [...h.recorder.calls.values()];
  assert.equal(calls.at(-1)!.outcome, "failed");
  assert.equal(calls.at(-1)!.idempotencyKey, "charge:inv_d:1");
  // A customer whose card starts declining (SaaSKit's simulator behavior switch).
  simulator.behavior.set(cus.id, "decline");
  assert.equal((await rejects(h.invoke("paymentintents.create", { amount: 500, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_e" } }, { idempotencyKey: "charge:inv_e:1" }))).code, "stripe.CARD_DECLINED");
});

test("5xx, a lost answer, an unreachable Stripe, a timeout after begin(): outcome unknown; verification settles it", async () => {
  const { simulator, h } = await setup();
  const cus = await customer(h);
  const charge = (invoice: string) => ({ amount: 800, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", off_session: true, confirm: true, metadata: { accountId: "acct_1", invoiceId: invoice }, reference: { key: "invoiceId", value: invoice } });

  simulator.failNext({ kind: "status", status: 500, headers: { "stripe-should-retry": "true" } });
  const server = await rejects(h.invoke("paymentintents.create", charge("inv_500"), { idempotencyKey: "charge:inv_500:1" }));
  assert.equal(server.code, "CONFLICT");
  assert.equal(server.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.deepEqual(server.details.providerError, { outcome: "unknown", retryable: true, status: 500, providerCode: "api_error" });
  assert.equal(await runStateVerification(h, "stripe.paymentintents.create", charge("inv_500")), "contradicted", "Stripe never acted on the 500");

  simulator.failNext({ kind: "lost-after-effect" });
  const lost = await rejects(h.invoke("paymentintents.create", charge("inv_lost"), { idempotencyKey: "charge:inv_lost:1" }));
  assert.equal(lost.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.equal(lost.details.providerError.outcome, "unknown");
  assert.equal(await runStateVerification(h, "stripe.paymentintents.create", charge("inv_lost")), "confirmed", "the charge happened although its answer was lost");
  // Retry rule (c): retryable + an idempotency key Stripe honors: a second host's retry gets the first answer.
  const retry = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const replayed = await retry.invoke("paymentintents.create", charge("inv_lost"), { idempotencyKey: "charge:inv_lost:1" });
  assert.equal(replayed.status, "succeeded");
  assert.equal([...simulator.intents.values()].filter((pi) => pi.metadata.invoiceId === "inv_lost").length, 1);

  simulator.failNext({ kind: "unreachable" });
  assert.equal((await rejects(h.invoke("refunds.create", { payment_intent: replayed.id, reference: { key: "refundId", value: "rf_u" } }, { idempotencyKey: "refund:rf_u" }))).details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.equal(await runStateVerification(h, "stripe.refunds.create", { payment_intent: replayed.id, reference: { key: "refundId", value: "rf_u" } }), "contradicted");

  const unknownCalls = [...h.recorder.calls.values()].filter((call) => call.outcome === "unknown");
  assert.deepEqual(unknownCalls.map((call) => call.idempotencyKey), ["charge:inv_500:1", "charge:inv_lost:1", "refund:rf_u"]);

  // A timeout: the connection never answers.
  const hanging = new MemoryProviderConnection({ id: "hang", strategy: STRIPE_API_KEY_STRATEGY, credential: "sk_test_hang", respond: (request) =>
      new Promise((_, reject) => {
        // Hold the event loop as an open socket would (AbortSignal.timeout's timer does not).
        const socket = setTimeout(() => reject(new Error("never aborted")), 10_000);
        request.signal?.addEventListener("abort", () => (clearTimeout(socket), reject(request.signal!.reason)));
      }) });
  const slow = await createStripeHarness({ connection: hanging, config: { timeoutMs: 100 } });
  const timeout = await rejects(slow.invoke("customers.create", customerInput("acct_t"), { idempotencyKey: "customer:acct_t" }));
  assert.equal(timeout.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.deepEqual(timeout.details.providerError, { outcome: "unknown", retryable: true });
  assert.match(timeout.message, /did not answer in time/);
});

test("observations: failures are known (nothing was started); 429 carries Retry-After; 404 → null where declared", async () => {
  const { simulator, h } = await setup();
  simulator.failNext({ kind: "status", status: 429, headers: { "retry-after": "3" }, body: { error: { type: "invalid_request_error", code: "rate_limit", message: "Too many requests" } } });
  const limited = await rejects(h.invoke("customers.search", { metadataKey: "accountId", metadataValue: "acct_1" }));
  assert.equal(limited.code, "RATE_LIMITED");
  assert.deepEqual(limited.providerError, { outcome: "failed", retryable: true, status: 429, providerCode: "rate_limit", retryAfterMs: 3000 });
  simulator.failNext({ kind: "status", status: 502 });
  assert.deepEqual((await rejects(h.invoke("events.list", {}))).providerError, { outcome: "failed", retryable: true, status: 502, providerCode: "api_error" });
  assert.equal(h.recorder.calls.size, 0);
  assert.equal(await h.invoke("paymentmethods.retrieve", { id: "pm_missing" }), null);
  assert.equal(await h.invoke("customers.retrieve", { id: "cus_missing" }), null);
  assert.equal((await rejects(h.invoke("paymentintents.retrieve", { id: "pi_missing" }))).code, "NOT_FOUND");
});

test("an invalid key is refused (401 UNAUTHORIZED); a restricted key works", async () => {
  const simulator = new StripeSimulator();
  const bad = await createStripeHarness({ connection: simulatorConnection(simulator, { key: "sk_test_not_this_account" }) });
  const error = await rejects(bad.invoke("customers.retrieve", { id: "cus_x" }));
  assert.equal(error.code, "UNAUTHORIZED");
  assert.equal(error.providerError!.retryable, false);
  assert.ok(!error.message.includes("sk_test_not_this_account"));
  const restricted = await createStripeHarness({ connection: simulatorConnection(simulator, { key: simulator.restrictedKey }) });
  assert.equal((await customer(restricted)).livemode, false);
});

// ── Operations ───────────────────────────────────────────────────────────────────────────────────

test("customers: create, retrieve, search; a deleted customer retrieves as null", async () => {
  const { simulator, h } = await setup();
  const created = await customer(h);
  assert.deepEqual(await h.invoke("customers.retrieve", { id: created.id }), created);
  const found = await h.invoke("customers.search", { metadataKey: "accountId", metadataValue: "acct_1" });
  assert.deepEqual(found, { data: [created], has_more: false });
  assert.deepEqual(await h.invoke("customers.search", { metadataKey: "accountId", metadataValue: "acct_' OR '1" }), { data: [], has_more: false });
  assert.equal(await runStateVerification(h, "stripe.customers.create", customerInput("acct_1")), "confirmed");
  assert.equal(await runStateVerification(h, "stripe.customers.create", customerInput("acct_none")), "contradicted");
  await simulator.fetch({ url: `https://api.stripe.com/v1/customers/${created.id}`, method: "DELETE", headers: { authorization: `Bearer ${simulator.secretKey}` } });
  assert.equal(await h.invoke("customers.retrieve", { id: created.id }), null);
});

test("checkout: create, hosted completion with events, retrieve, list by metadata", async () => {
  const delivered: Array<{ raw: string; signature: string }> = [];
  const simulator = new StripeSimulator({ deliver: async (raw, signature) => (delivered.push({ raw, signature }), 200) });
  const h = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const cus = await customer(h);
  const input = { mode: "payment" as const, customer: cus.id, client_reference_id: "acct_1", success_url: "https://app.example/ok", cancel_url: "https://app.example/no", metadata: { accountId: "acct_1", checkoutId: "chk_9" }, line_items: [{ quantity: 2, price_data: { currency: "usd", unit_amount: 1500, product_data: { name: "Seat" } } }], payment_intent_data: { setup_future_usage: "off_session" as const, metadata: { accountId: "acct_1", checkoutId: "chk_9" } }, reference: { key: "checkoutId", value: "chk_9" } };
  const session = await h.invoke("checkout.sessions.create", input, { idempotencyKey: "checkout:chk_9" });
  assert.equal(session.status, "open");
  assert.equal(session.amount_total, 3000);
  assert.match(session.url, /\/checkout\/cs_test_/);
  assert.equal(await runStateVerification(h, "stripe.checkout.sessions.create", input), "confirmed");
  assert.equal((await completeCheckout(simulator, session.id, "pm_card_chargeDeclined")).status, "declined");
  assert.equal((await completeCheckout(simulator, session.id)).status, "complete");
  const done = await h.invoke("checkout.sessions.retrieve", { id: session.id });
  assert.deepEqual([done.status, done.payment_status, typeof done.payment_intent], ["complete", "paid", "string"]);
  const parsed = delivered.map(({ raw, signature }) => parseWebhook(raw, { "stripe-signature": signature }, [simulator.webhookSecret], { environment: "test" }));
  assert.deepEqual(parsed.map((p) => (p.accepted ? p.normalized.type : p.reason)).filter((t) => t !== "stripe.ignored"), ["stripe.payment_method.updated", "stripe.checkout.completed", "stripe.payment.succeeded"]);
  const completed = parsed.find((p) => p.accepted && p.normalized.type === "stripe.checkout.completed");
  assert.ok(completed?.accepted && (completed.normalized.data as any).checkoutId === "chk_9");
  const listed = await h.invoke("checkout.sessions.list", { customer: cus.id, metadataKey: "checkoutId", metadataValue: "chk_9" });
  assert.deepEqual(listed.data.map((s: { id: string }) => s.id), [session.id]);
  assert.deepEqual((await h.invoke("checkout.sessions.list", { customer: cus.id, metadataKey: "checkoutId", metadataValue: "chk_x" })).data, []);
});

test("payment intents and payment methods: charge a test card, retrieve, search by metadata and status", async () => {
  const { h } = await setup();
  const cus = await customer(h);
  const pi = await h.invoke("paymentintents.create", { amount: 1200, currency: "eur", customer: cus.id, payment_method: "pm_card_mastercard", off_session: true, confirm: true, metadata: { accountId: "acct_1", invoiceId: "inv_7" }, reference: { key: "invoiceId", value: "inv_7" } }, { idempotencyKey: "charge:inv_7:1" });
  assert.deepEqual([pi.status, pi.amount_received, pi.currency, pi.customer, pi.payment_method], ["succeeded", 1200, "eur", cus.id, "pm_card_mastercard"]);
  assert.deepEqual(await h.invoke("paymentintents.retrieve", { id: pi.id }), pi);
  assert.deepEqual((await h.invoke("paymentintents.search", { metadataKey: "invoiceId", metadataValue: "inv_7", status: "succeeded" })).data, [pi]);
  assert.deepEqual((await h.invoke("paymentintents.search", { metadataKey: "invoiceId", metadataValue: "inv_7", status: "canceled" })).data, []);
  const card = await h.invoke("paymentmethods.retrieve", { id: "pm_card_visa" });
  assert.deepEqual([card.type, card.card.brand, card.card.last4], ["card", TEST_CARDS.pm_card_visa!.brand, "4242"]);
  // An unconfirmed intent is created, not charged.
  const pending = await h.invoke("paymentintents.create", { amount: 50, currency: "usd", customer: cus.id, reference: { key: "invoiceId", value: "inv_8" } }, { idempotencyKey: "intent:inv_8" });
  assert.equal(pending.status, "requires_payment_method");
});

test("refunds: partial and full, list by metadata, over-refund refused as a known failure", async () => {
  const { h } = await setup();
  const cus = await customer(h);
  const pi = await h.invoke("paymentintents.create", { amount: 1000, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_r" } }, { idempotencyKey: "charge:inv_r:1" });
  const partial = await h.invoke("refunds.create", { payment_intent: pi.id, amount: 300, metadata: { refundId: "rf_1" }, reference: { key: "refundId", value: "rf_1" } }, { idempotencyKey: "refund:rf_1" });
  assert.deepEqual([partial.amount, partial.status, partial.payment_intent, partial.metadata], [300, "succeeded", pi.id, { refundId: "rf_1" }]);
  const over = await rejects(h.invoke("refunds.create", { payment_intent: pi.id, amount: 800, reference: { key: "refundId", value: "rf_2" } }, { idempotencyKey: "refund:rf_2" }));
  assert.deepEqual([over.code, over.providerError!.outcome, over.providerError!.providerCode], ["INVALID_REQUEST", "failed", "charge_already_refunded"]);
  const rest = await h.invoke("refunds.create", { payment_intent: pi.id, reference: { key: "refundId", value: "rf_3" } }, { idempotencyKey: "refund:rf_3" });
  assert.equal(rest.amount, 700);
  assert.deepEqual((await h.invoke("refunds.list", { payment_intent: pi.id })).data.map((r: { id: string }) => r.id), [rest.id, partial.id]);
  assert.deepEqual((await h.invoke("refunds.list", { payment_intent: pi.id, metadataKey: "refundId", metadataValue: "rf_1" })).data.map((r: { id: string }) => r.id), [partial.id]);
  assert.equal(await runStateVerification(h, "stripe.refunds.create", { payment_intent: pi.id, reference: { key: "refundId", value: "rf_1" } }), "confirmed");
});

test("subscriptions: create with a price, search, cancel, verify cancellation; cancel again is a known failure", async () => {
  const { simulator, h } = await setup();
  const cus = await customer(h);
  const priceId = await price(simulator);
  const input = { customer: cus.id, items: [{ price: priceId, quantity: 2 }], trial_period_days: 14, metadata: { accountId: "acct_1" }, reference: { key: "planRef", value: "plan_1" } };
  const sub = await h.invoke("subscriptions.create", input, { idempotencyKey: "subscription:plan_1" });
  assert.deepEqual([sub.status, sub.customer, sub.items[0].price, sub.items[0].quantity, sub.metadata], ["trialing", cus.id, priceId, 2, { accountId: "acct_1", planRef: "plan_1" }]);
  assert.equal(await runStateVerification(h, "stripe.subscriptions.create", input), "confirmed");
  assert.equal(await runStateVerification(h, "stripe.subscriptions.cancel", { id: sub.id }), "contradicted");
  const canceled = await h.invoke("subscriptions.cancel", { id: sub.id }, { idempotencyKey: "cancel:plan_1" });
  assert.equal(canceled.status, "canceled");
  assert.equal(typeof canceled.canceled_at, "number");
  const cancelRequest = simulator.requests.at(-1)!;
  assert.deepEqual([cancelRequest.method, cancelRequest.headers["idempotency-key"]], ["DELETE", undefined]);
  assert.equal(await runStateVerification(h, "stripe.subscriptions.cancel", { id: sub.id }), "confirmed");
  assert.deepEqual(await h.invoke("subscriptions.retrieve", { id: sub.id }), canceled);
  // The host's idempotency store answers a repeated key with the first answer; a new key reaches Stripe and fails.
  assert.deepEqual(await h.invoke("subscriptions.cancel", { id: sub.id }, { idempotencyKey: "cancel:plan_1" }), canceled);
  assert.equal((await rejects(h.invoke("subscriptions.cancel", { id: sub.id }, { idempotencyKey: "cancel:plan_1:again" }))).providerError!.outcome, "failed");
  assert.equal((await rejects(h.invoke("subscriptions.create", { customer: cus.id, items: [{ price: priceId }], reference: { key: "planRef", value: "plan_2" } }, { idempotencyKey: "subscription:plan_2" }))).code, "INVALID_REQUEST", "no payment method and no trial");
});

test("events: list (by type, since) and retrieve, each normalizable to a declared event", async () => {
  const { simulator, h } = await setup();
  const since = Math.floor(simulator.now() / 1000);
  const cus = await customer(h);
  const pi = await h.invoke("paymentintents.create", { amount: 1000, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", off_session: true, confirm: true, metadata: { invoiceId: "inv_ev" }, reference: { key: "invoiceId", value: "inv_ev" } }, { idempotencyKey: "charge:inv_ev:1" });
  await h.invoke("refunds.create", { payment_intent: pi.id, amount: 100, metadata: { refundId: "rf_ev" }, reference: { key: "refundId", value: "rf_ev" } }, { idempotencyKey: "refund:rf_ev" });
  const all = await h.invoke("events.list", { createdGte: since, limit: 100 });
  assert.deepEqual(all.data.map((e: { type: string }) => e.type), ["refund.created", "payment_intent.succeeded", "customer.created"]);
  const only = await h.invoke("events.list", { types: ["payment_intent.succeeded", "refund.created"] });
  assert.equal(only.data.length, 2);
  for (const e of all.data) {
    assert.deepEqual(await h.invoke("events.retrieve", { id: e.id }), e);
    const normalized = normalizeStripeEvent(e);
    const name = normalized.type.slice("stripe.".length) as keyof typeof STRIPE_EVENTS;
    assert.ok(toSchema(STRIPE_EVENTS[name]).validate(normalized.data).ok, normalized.type);
  }
  assert.deepEqual(all.data.map((e: object) => normalizeStripeEvent(e).type), ["stripe.refund.succeeded", "stripe.payment.succeeded", "stripe.ignored"]);
});

// ── Webhooks and livemode ────────────────────────────────────────────────────────────────────────

test("a duplicate webhook delivery is detected by event id and handled once", async () => {
  const handled: string[] = [];
  const seen = new Set<string>();
  let secrets: string[] = [];
  const simulator = new StripeSimulator({
    deliver: async (raw, signature) => {
      const parsed = parseWebhook(raw, { "stripe-signature": signature }, secrets, { environment: "test" });
      if (!parsed.accepted) return 400;
      if (seen.has(parsed.dedupeKey)) return 200; // acknowledged, not handled again
      seen.add(parsed.dedupeKey);
      handled.push(parsed.normalized.type);
      return 200;
    }
  });
  secrets = ["whsec_old_rotated", simulator.webhookSecret];
  const h = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const cus = await customer(h);
  await h.invoke("paymentintents.create", { amount: 1000, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", off_session: true, confirm: true, reference: { key: "invoiceId", value: "inv_w" } }, { idempotencyKey: "charge:inv_w:1" });
  await simulator.settled();
  const succeeded = simulator.events.find((e) => e.type === "payment_intent.succeeded")!;
  assert.equal(await simulator.redeliver(succeeded.id), 200);
  assert.equal(await simulator.redeliver(succeeded.id), 200);
  assert.deepEqual(handled, ["stripe.ignored", "stripe.payment.succeeded"]);
  assert.equal(simulator.deliveries.filter((d) => d.eventId === succeeded.id).length, 3);
});

test("livemode: a live key's objects and events are live; a test key cannot see them; a live event is refused on a test endpoint", async () => {
  const simulator = new StripeSimulator();
  const live = await createStripeHarness({ connection: simulatorConnection(simulator, { key: simulator.liveRestrictedKey }) });
  const testMode = await createStripeHarness({ connection: simulatorConnection(simulator) });
  assert.equal(stripe.environments!.detect(simulator.liveRestrictedKey), "live");
  const liveCustomer = await customer(live, "acct_live");
  assert.equal(liveCustomer.livemode, true);
  assert.equal(await testMode.invoke("customers.retrieve", { id: liveCustomer.id }), null);
  assert.deepEqual((await testMode.invoke("customers.search", { metadataKey: "accountId", metadataValue: "acct_live" })).data, []);
  assert.equal((await live.invoke("customers.search", { metadataKey: "accountId", metadataValue: "acct_live" })).data.length, 1);
  const liveEvent = simulator.events.find((e) => e.livemode)!;
  const { raw, headers } = simulator.signed(liveEvent);
  assert.equal((parseWebhook(raw, headers, [simulator.webhookSecret]) as any).reason, "bad_signature", "signed with the live endpoint's secret");
  const onTest = parseWebhook(raw, headers, [simulator.liveWebhookSecret, simulator.webhookSecret], { environment: "test" });
  assert.equal((onTest as any).reason, "environment_mismatch");
  const onLive = parseWebhook(raw, headers, [simulator.liveWebhookSecret], { environment: "live" });
  assert.ok(onLive.accepted && (onLive.normalized.data as any).livemode === true);
  assert.equal((await testMode.invoke("events.list", {})).data.length, 0);
  assert.equal((await live.invoke("events.list", {})).data[0].livemode, true);
});

// ── Facade and entry points ──────────────────────────────────────────────────────────────────────

test("the typed facade is sugar over ctx.integrations.invoke, and refuses a consequential call without a key", async () => {
  const { h } = await setup();
  const calls: Array<{ capability: string; input: unknown; options: unknown }> = [];
  const ctx = { integrations: { invoke: async (capability: string, input: Record<string, unknown>, options?: { idempotencyKey?: string }) => (calls.push({ capability, input, options }), h.invoke(capability, input, options ?? {})) } };
  const client = stripeClient(ctx);
  assert.equal(clientStripe, stripeClient);
  const cus = await client.customers.create(customerInput("acct_f"), { idempotencyKey: "customer:acct_f" });
  assert.equal((await client.customers.retrieve({ id: cus.id }))!.id, cus.id);
  assert.equal((await client.paymentMethods.retrieve({ id: "pm_card_visa" }))!.card!.last4, "4242");
  await assert.rejects(client.refunds.create({ payment_intent: "pi_x", reference: { key: "refundId", value: "rf" } }, {} as never), /idempotencyKey/);
  assert.deepEqual(calls.map((c) => [c.capability, c.options]), [
    ["stripe.customers.create", { idempotencyKey: "customer:acct_f" }],
    ["stripe.customers.retrieve", {}],
    ["stripe.paymentmethods.retrieve", {}]
  ]);
  // Every facade method names a capability the provider declares.
  const names = new Set(stripe.capabilities.map((c) => c.options.name));
  const seen: string[] = [];
  const probe = stripeClient({ integrations: { invoke: async (capability: string) => (seen.push(capability), null) } });
  for (const group of [probe.customers, probe.checkout.sessions, probe.paymentIntents, probe.paymentMethods, probe.refunds, probe.subscriptions, probe.events]) {
    for (const fn of Object.values(group)) await (fn as (i: object, o: object) => Promise<unknown>)({}, { idempotencyKey: "k" });
  }
  assert.deepEqual(seen.sort(), [...names].sort());
});

test("the main entry never imports the testing subpath (or node:http)", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const entry = resolve(here, "../src/index.js");
  const visited = new Set<string>();
  const external = new Set<string>();
  const visit = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const match of source.matchAll(/(?:import|export)\s[^;]*?from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g)) {
      const specifier = (match[1] ?? match[2])!;
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else external.add(specifier);
    }
  };
  visit(entry);
  visit(resolve(here, "../src/client.js"));
  assert.ok(visited.size > 5);
  for (const file of visited) assert.ok(!file.includes("/testing/"), file);
  assert.ok(!external.has("node:http"), "the simulator's server stays out of the production path");
  assert.deepEqual([...external].sort(), ["@appport/core", "@appport/protocol", "@appport/schema", "node:crypto"]);
});
