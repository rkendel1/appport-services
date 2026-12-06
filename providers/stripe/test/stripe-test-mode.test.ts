/**
 * The real-provider suite (RFC 0001 §14): the operations against Stripe's own test mode.
 *
 * Opt-in, and designed for the dedicated environment "AppPort provider sandbox" (DEC-5), whose proxy injects the
 * Stripe test key for api.stripe.com: the process holds no key and sends `sk_test_placeholder`.
 *
 *   APPPORT_STRIPE_TEST_MODE=1 npm run test:stripe                       # in the sandbox (key injected by the proxy)
 *   APPPORT_STRIPE_TEST_MODE=1 STRIPE_TEST_SECRET_KEY=sk_test_… npm run test:stripe   # elsewhere, with a test key
 *
 * Every refusal (live keys, other hosts, a live-mode answer) is in `real-mode-guard.ts` and applies on import and
 * per request, so importing this file directly or setting variables without the flag cannot reach a live key.
 *
 * It creates customers, a product and a price, payment intents, a refund and a subscription in the test account and
 * cleans up where Stripe allows: customers are deleted (which cancels their subscriptions), the price and product are
 * archived. Payment intents, refunds and events stay (Stripe does not delete them). Every object carries metadata
 * `appportRun=<run id>`.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { toSchema } from "@appport/schema";
import { normalizeStripeEvent } from "../src/index.js";
import { DEFAULT_API_BASE, formEncode } from "../src/http.js";
import { STRIPE_EVENTS } from "../src/webhooks.js";
import { createStripeHarness, StripeCallError, type StripeHarness } from "../src/testing/index.js";
import { createGuardedFetch, guardedConnection, resolveRealMode } from "./real-mode-guard.js";

// Evaluated on import, before any test is selected: a live key in STRIPE_TEST_SECRET_KEY throws here.
const mode = resolveRealMode(process.env);
const KEY = mode.enabled ? mode.key : "";
const skip = mode.enabled ? false : mode.reason;
const guardedFetch = createGuardedFetch();
const realConnection = (key: string) => guardedConnection(key, guardedFetch);

/** Setup and cleanup requests outside the provider's operations (prices, products, deleting customers), guarded too. */
async function admin(method: "POST" | "DELETE", path: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const body = formEncode(params).join("&");
  const response = await guardedFetch(`${DEFAULT_API_BASE}${path}`, { method, headers: { authorization: `Bearer ${KEY}`, "stripe-version": "2024-06-20", ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(body ? { body } : {}) });
  const parsed = (await response.json()) as Record<string, any>;
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${parsed?.error?.message ?? "error"}`);
  return parsed;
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

/** Stripe Search and event creation are eventually consistent: poll until `check` holds, up to `ms`. */
async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (check(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

describe("Stripe test mode (real API)", { skip, concurrency: false, timeout: 300_000 }, () => {
  const run = `appport-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const tag = { appportRun: run };
  const customers: string[] = [];
  let product: string | undefined;
  let price: string | undefined;
  let h: StripeHarness;
  let startedAt = 0;

  before(async () => {
    assert.ok(!process.argv.some((arg) => arg.includes(KEY)), "the key is never a process argument");
    startedAt = Math.floor(Date.now() / 1000) - 5;
    h = await createStripeHarness({ connection: realConnection(KEY) });
  });

  after(async () => {
    if (!mode.enabled || guardedFetch.state.liveSeen) return;
    const problems: string[] = [];
    for (const id of customers) await admin("DELETE", `/v1/customers/${id}`).catch((e: Error) => problems.push(e.message));
    if (price) await admin("POST", `/v1/prices/${price}`, { active: false }).catch((e: Error) => problems.push(e.message));
    if (product) await admin("POST", `/v1/products/${product}`, { active: false }).catch((e: Error) => problems.push(e.message));
    if (problems.length) console.warn(`cleanup left objects behind (run ${run}): ${problems.join("; ")}`);
  });

  let customerId = "";
  let paymentId = "";

  test("customers: create, retrieve, idempotent replay, the same key with different parameters", async () => {
    const input = { name: "AppPort test", email: `${run}@example.com`, metadata: { ...tag, accountId: `acct_${run}` }, reference: { key: "accountId", value: `acct_${run}` } };
    const created = await h.invoke("customers.create", input, { idempotencyKey: `${run}:customer` });
    customers.push(created.id);
    customerId = created.id;
    assert.match(created.id, /^cus_/);
    assert.equal(created.livemode, false);
    assert.deepEqual(created.metadata, input.metadata);
    assert.deepEqual(await h.invoke("customers.retrieve", { id: created.id }), created);
    // Replay through a second host (fresh idempotency store): Stripe answers the first result.
    const other = await createStripeHarness({ connection: realConnection(KEY) });
    assert.equal((await other.invoke("customers.create", input, { idempotencyKey: `${run}:customer` })).id, created.id);
    const reused = await rejects(other.invoke("customers.create", { ...input, name: "Different" }, { idempotencyKey: `${run}:customer` }));
    assert.equal(reused.code, "stripe.IDEMPOTENCY_ERROR");
    assert.equal(reused.providerError!.outcome, "failed");
  });

  test("customers: the state verification finds the customer by its reference (Stripe Search, eventually consistent)", async () => {
    const found = await eventually(() => h.invoke("customers.search", { metadataKey: "accountId", metadataValue: `acct_${run}` }), (r: any) => r.data.length > 0);
    assert.equal(found.data[0].id, customerId);
  });

  test("payment intents: a test card succeeds; a declining card is a known failure", async () => {
    const charge = (card: string, invoice: string) => ({ amount: 1234, currency: "usd", customer: customerId, payment_method: card, confirm: true, payment_method_types: ["card"], description: `AppPort ${run}`, metadata: { ...tag, invoiceId: invoice }, reference: { key: "invoiceId", value: invoice } });
    const pi = await h.invoke("paymentintents.create", charge("pm_card_visa", `inv_${run}_1`), { idempotencyKey: `${run}:charge:1` });
    paymentId = pi.id;
    assert.deepEqual([pi.status, pi.amount_received, pi.livemode], ["succeeded", 1234, false]);
    assert.deepEqual(await h.invoke("paymentintents.retrieve", { id: pi.id }), pi);
    const declined = await rejects(h.invoke("paymentintents.create", charge("pm_card_chargeDeclined", `inv_${run}_2`), { idempotencyKey: `${run}:charge:2` }));
    assert.equal(declined.code, "stripe.CARD_DECLINED");
    assert.deepEqual([declined.providerError!.outcome, declined.providerError!.retryable, declined.providerError!.status], ["failed", false, 402]);
    assert.match(declined.details.paymentIntent, /^pi_/);
    const calls = [...h.recorder.calls.values()].filter((c) => c.capability === "stripe.paymentintents.create");
    assert.deepEqual(calls.map((c) => c.outcome), ["succeeded", "failed"]);
  });

  test("refunds: a partial refund of the payment, listed by its reference", async () => {
    const refund = await h.invoke("refunds.create", { payment_intent: paymentId, amount: 234, metadata: { ...tag, refundId: `rf_${run}` }, reference: { key: "refundId", value: `rf_${run}` } }, { idempotencyKey: `${run}:refund` });
    assert.equal(refund.amount, 234);
    assert.ok(["succeeded", "pending"].includes(refund.status), refund.status);
    const listed = await h.invoke("refunds.list", { payment_intent: paymentId, metadataKey: "refundId", metadataValue: `rf_${run}` });
    assert.deepEqual(listed.data.map((r: { id: string }) => r.id), [refund.id]);
  });

  test("subscriptions: create with a price made in this run, cancel, verify by retrieve", async () => {
    const created = await admin("POST", "/v1/prices", { currency: "usd", unit_amount: 500, recurring: { interval: "month" }, product_data: { name: `AppPort test ${run}` }, metadata: tag });
    price = created.id;
    product = created.product;
    const sub = await h.invoke("subscriptions.create", { customer: customerId, items: [{ price: price! }], trial_period_days: 7, metadata: tag, reference: { key: "subscriptionRef", value: `sub_${run}` } }, { idempotencyKey: `${run}:subscription` });
    assert.equal(sub.status, "trialing");
    assert.equal(sub.items[0].price, price);
    const canceled = await h.invoke("subscriptions.cancel", { id: sub.id }, { idempotencyKey: `${run}:cancel` });
    assert.equal(canceled.status, "canceled");
    assert.equal((await h.invoke("subscriptions.retrieve", { id: sub.id })).status, "canceled");
  });

  test("events: list this run's events and normalize each real payload to a declared, schema-valid event", async () => {
    const events = await eventually(() => h.invoke("events.list", { createdGte: startedAt, limit: 100 }), (r: any) => r.data.some((e: any) => e.type === "payment_intent.succeeded" && e.data.object.id === paymentId), 30_000);
    const mine = events.data.filter((e: any) => JSON.stringify(e.data.object).includes(run));
    assert.ok(mine.length > 0);
    const types = new Set<string>();
    for (const e of mine) {
      assert.deepEqual(await h.invoke("events.retrieve", { id: e.id }), e);
      const normalized = normalizeStripeEvent(e);
      types.add(normalized.type);
      const name = normalized.type.slice("stripe.".length) as keyof typeof STRIPE_EVENTS;
      assert.ok(name in STRIPE_EVENTS, normalized.type);
      const validation = toSchema(STRIPE_EVENTS[name]).validate(normalized.data);
      assert.ok(validation.ok, `${e.type}: ${JSON.stringify((validation as { issues?: unknown }).issues)}`);
      assert.equal((normalized.data as { livemode: boolean }).livemode, false);
    }
    assert.ok(types.has("stripe.payment.succeeded"), [...types].join(", "));
    assert.ok(types.has("stripe.payment.failed"), [...types].join(", "));
  });

  test("an invalid key is refused: UNAUTHORIZED, not retryable", async (t) => {
    const bad = await createStripeHarness({ connection: realConnection(`sk_test_${"0".repeat(24)}`) });
    let error: StripeCallError;
    try {
      await bad.invoke("customers.retrieve", { id: "cus_doesnotexist" });
      // In the sandbox the proxy replaces any key sent to api.stripe.com, so a bad key cannot reach Stripe from here.
      return t.skip("the environment's proxy replaced the credential, so Stripe never saw the invalid key");
    } catch (caught) {
      assert.ok(caught instanceof StripeCallError, String(caught));
      error = caught;
    }
    if (error.code === "NOT_FOUND") return t.skip("the environment's proxy replaced the credential, so Stripe never saw the invalid key");
    assert.equal(error.code, "UNAUTHORIZED");
    assert.deepEqual([error.providerError!.status, error.providerError!.retryable], [401, false]);
  });
});
