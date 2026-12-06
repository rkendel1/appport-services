import { test } from "node:test";
import assert from "node:assert/strict";
import { toSchema } from "@appport/schema";
import { isProviderError } from "@appport/core";
import stripeDefault, { detectStripeEnvironment, normalizeStripeEvent, parseWebhook, stripe } from "../src/index.js";
import { STRIPE_API_KEY_STRATEGY } from "../src/provider.js";
import { formEncode, parseRetryAfter, stripeErrorFromResponse, stripeNetworkError } from "../src/http.js";
import { STRIPE_EVENTS, verifyStripeSignature, verifyStripeWebhook } from "../src/webhooks.js";
import { signStripePayload } from "../src/testing/index.js";
import { saaskitFormEncode, saaskitNormalize } from "./saaskit-reference.js";
import { event, fixtures } from "./fixtures.js";

const headers = (map: Record<string, string> = {}) => ({ get: (name: string) => map[name.toLowerCase()] ?? null });

// ── formEncode ───────────────────────────────────────────────────────────────────────────────────

test("formEncode: nested objects, arrays of objects and scalars, skipped null/undefined, encoding", () => {
  assert.deepEqual(formEncode({ a: 1, b: "x y", c: undefined, d: null }), ["a=1", "b=x%20y"]);
  assert.deepEqual(formEncode({ metadata: { accountId: "acct_1", "odd key": "a&b=c" } }), ["metadata%5BaccountId%5D=acct_1", "metadata%5Bodd%20key%5D=a%26b%3Dc"]);
  assert.deepEqual(formEncode({ line_items: [{ quantity: 1, price_data: { currency: "usd", product_data: { name: "Pro" } } }] }), [
    "line_items%5B0%5D%5Bquantity%5D=1",
    "line_items%5B0%5D%5Bprice_data%5D%5Bcurrency%5D=usd",
    "line_items%5B0%5D%5Bprice_data%5D%5Bproduct_data%5D%5Bname%5D=Pro"
  ]);
  assert.deepEqual(formEncode({ payment_method_types: ["card", "link"] }), ["payment_method_types%5B0%5D=card", "payment_method_types%5B1%5D=link"]);
  assert.deepEqual(formEncode({ off_session: true, confirm: false, amount: 0 }), ["off_session=true", "confirm=false", "amount=0"]);
  assert.deepEqual(formEncode({ created: { gte: 5 } }), ["created%5Bgte%5D=5"]);
  assert.deepEqual(formEncode({ note: "é✓" }), ["note=%C3%A9%E2%9C%93"]);
});

test("formEncode is byte-identical to SaaSKit's encoder", () => {
  const samples: Record<string, unknown>[] = [
    { name: "Ada Lovelace", email: "ada+test@example.com", metadata: { accountId: "acct_1" } },
    { mode: "payment", customer: "cus_1", line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 999, product_data: { name: "Plan & tax" } } }], payment_intent_data: { setup_future_usage: "off_session", metadata: { a: "1" } } },
    { mode: "setup", payment_method_types: ["card"], setup_intent_data: { metadata: { checkoutId: "chk/1?x" } } },
    { amount: 1, off_session: true, confirm: true, description: undefined, metadata: { invoiceId: "inv_1", accountId: null } }
  ];
  for (const sample of samples) assert.equal(formEncode(sample).join("&"), saaskitFormEncode(sample).join("&"));
});

// ── Environments ─────────────────────────────────────────────────────────────────────────────────

test("mode detection: sk_/rk_ test and live, including rk_live_ (SaaSKit's defect)", () => {
  assert.equal(detectStripeEnvironment("sk_test_abc"), "test");
  assert.equal(detectStripeEnvironment("rk_test_abc"), "test");
  assert.equal(detectStripeEnvironment("sk_live_abc"), "live");
  assert.equal(detectStripeEnvironment("rk_live_abc"), "live");
  for (const other of ["pk_test_abc", "pk_live_abc", "whsec_abc", "sk_abc", "", "SK_LIVE_x", " sk_live_x"]) assert.equal(detectStripeEnvironment(other), null, other);
  // SaaSKit: secretKey.startsWith("sk_live_") ? "live" : "test" — rk_live_ was test mode.
  const saaskitMode = (key: string) => (key.startsWith("sk_live_") ? "live" : "test");
  assert.equal(saaskitMode("rk_live_abc"), "test");
  assert.equal(stripe.environments!.detect("rk_live_abc"), "live");
  assert.deepEqual([...stripe.environments!.names], ["test", "live"]);
});

test("the definition: contract v2, application apiKey connection, display, default and named export", () => {
  assert.equal(stripeDefault, stripe);
  assert.equal(stripe.id, "stripe");
  assert.equal(stripe.contract, "appport.provider/2");
  assert.deepEqual([...stripe.connections!.owners], ["application"]);
  assert.equal(stripe.connections!.strategies.length, 1);
  const strategy = stripe.connections!.strategies[0]!;
  assert.equal(strategy.kind, "apiKey");
  assert.equal(strategy, stripe.connections!.strategies[0]);
  assert.deepEqual({ header: STRIPE_API_KEY_STRATEGY.header, scheme: STRIPE_API_KEY_STRATEGY.scheme }, { header: "Authorization", scheme: "Bearer" });
  for (const key of ["sk_test_1", "rk_test_1", "sk_live_1", "rk_live_1"]) assert.ok(STRIPE_API_KEY_STRATEGY.prefix!.test(key), key);
  for (const key of ["pk_test_1", "whsec_1"]) assert.ok(!STRIPE_API_KEY_STRATEGY.prefix!.test(key), key);
  assert.equal(stripe.display!.name, "Stripe");
  assert.deepEqual(stripe.configuration!.validate({}).ok, true);
  assert.equal(stripe.configuration!.validate({ stripeVersion: "latest" }).ok, false);
});

// ── Signatures ───────────────────────────────────────────────────────────────────────────────────

const SECRET = "whsec_current";
const OLD = "whsec_previous";
const NOW = new Date("2026-12-06T12:00:00Z");
const body = JSON.stringify(fixtures.paymentSucceeded());

test("signature: a good signature is accepted, with its timestamp", () => {
  const result = verifyStripeSignature(body, signStripePayload(body, SECRET, NOW), [SECRET], NOW);
  assert.deepEqual(result, { ok: true, timestamp: Math.floor(NOW.getTime() / 1000) });
});

test("signature: bad signature, tampered body, wrong secret", () => {
  const header = signStripePayload(body, SECRET, NOW);
  assert.equal((verifyStripeSignature(body, signStripePayload(body, "whsec_wrong", NOW), [SECRET], NOW) as any).reason, "bad_signature");
  assert.equal((verifyStripeSignature(body.replace("1000", "1001"), header, [SECRET], NOW) as any).reason, "bad_signature");
  assert.equal((verifyStripeSignature(body, header.replace(/v1=([0-9a-f])/, (_, c) => `v1=${c === "0" ? "1" : "0"}`), [SECRET], NOW) as any).reason, "bad_signature");
  assert.equal((verifyStripeSignature(body, header, [], NOW) as any).reason, "bad_signature");
});

test("signature: stale (past tolerance) and future (beyond allowance) timestamps are refused, asymmetric options", () => {
  const stale = signStripePayload(body, SECRET, new Date(NOW.getTime() - 301_000));
  const r1 = verifyStripeSignature(body, stale, [SECRET], NOW) as any;
  assert.equal(r1.reason, "stale_timestamp");
  assert.match(r1.message, /ago/);
  assert.ok("ok" in verifyStripeSignature(body, signStripePayload(body, SECRET, new Date(NOW.getTime() - 299_000)), [SECRET], NOW));
  const future = signStripePayload(body, SECRET, new Date(NOW.getTime() + 301_000));
  const r2 = verifyStripeSignature(body, future, [SECRET], NOW) as any;
  assert.equal(r2.reason, "stale_timestamp");
  assert.match(r2.message, /future/);
  assert.ok("ok" in verifyStripeSignature(body, signStripePayload(body, SECRET, new Date(NOW.getTime() + 299_000)), [SECRET], NOW));
  // Tolerances are separate: a wide past tolerance does not widen the future allowance.
  assert.ok("ok" in verifyStripeSignature(body, stale, [SECRET], NOW, { toleranceSeconds: 600 }));
  assert.equal((verifyStripeSignature(body, future, [SECRET], NOW, { toleranceSeconds: 600 }) as any).reason, "stale_timestamp");
  assert.ok("ok" in verifyStripeSignature(body, future, [SECRET], NOW, { futureToleranceSeconds: 600 }));
});

test("signature: rotated secrets (either accepted) and several v1 entries", () => {
  assert.ok("ok" in verifyStripeSignature(body, signStripePayload(body, OLD, NOW), [SECRET, OLD], NOW));
  assert.ok("ok" in verifyStripeSignature(body, signStripePayload(body, SECRET, NOW), [SECRET, OLD], NOW));
  const t = Math.floor(NOW.getTime() / 1000);
  const v1 = (secret: string) => signStripePayload(body, secret, NOW).split("v1=")[1];
  // Stripe sends one v1 per active endpoint secret during rotation.
  assert.ok("ok" in verifyStripeSignature(body, `t=${t},v1=${v1("whsec_other")},v1=${v1(SECRET)},v0=abc`, [SECRET], NOW));
});

test("signature: missing and malformed headers", () => {
  assert.equal((verifyStripeSignature(body, undefined, [SECRET], NOW) as any).reason, "missing_header");
  assert.equal((verifyStripeSignature(body, "", [SECRET], NOW) as any).reason, "missing_header");
  for (const header of ["garbage", "t=123", "v1=abcd", "t=abc,v1=abcd", "t=123,v1=zz"]) assert.equal((verifyStripeSignature(body, header, [SECRET], NOW) as any).reason, "malformed", header);
});

test("signature: computed over the raw bytes, not a re-encoded string", () => {
  const raw = new Uint8Array([...new TextEncoder().encode('{"id":"evt_1","type":"x","created":1,"note":"'), 0xc3, 0xa9, ...new TextEncoder().encode('"}')]);
  const header = signStripePayload(raw, SECRET, NOW);
  assert.ok("ok" in verifyStripeSignature(raw, header, [SECRET], NOW));
  const event = verifyStripeWebhook(raw, { "stripe-signature": header }, [SECRET], NOW) as any;
  assert.equal(event.payload.note, "é");
  const invalid = new Uint8Array([...raw.slice(0, -2), 0xff, 0x22, 0x7d]);
  assert.equal((verifyStripeWebhook(invalid, { "stripe-signature": signStripePayload(invalid, SECRET, NOW) }, [SECRET], NOW) as any).reason, "malformed");
});

test("verifyStripeWebhook: the event, header lookup in any case, malformed bodies; never throws", () => {
  const ok = verifyStripeWebhook(body, { "Stripe-Signature": signStripePayload(body, SECRET, NOW) }, [SECRET], NOW) as any;
  assert.equal(ok.id, "evt_payment_intent_succeeded");
  assert.equal(ok.type, "payment_intent.succeeded");
  assert.equal(ok.occurredAt, new Date(1_790_000_000_000).toISOString());
  assert.equal(ok.payload.data.object.id, "pi_1");
  for (const bad of ["not json", "[]", '{"id":"evt_1"}', '{"id":"evt_1","type":"x","created":"1"}']) {
    assert.equal((verifyStripeWebhook(bad, { "stripe-signature": signStripePayload(bad, SECRET, NOW) }, [SECRET], NOW) as any).reason, "malformed", bad);
  }
  assert.doesNotThrow(() => verifyStripeWebhook(null as never, null as never, null as never, NOW));
  assert.equal((stripe.webhooks!.verify(new TextEncoder().encode(body), {}, [SECRET], NOW) as any).reason, "missing_header");
});

// ── Normalization ────────────────────────────────────────────────────────────────────────────────

function check(e: Record<string, any>, expected: string) {
  const normalized = normalizeStripeEvent(e);
  assert.equal(normalized.type, `stripe.${expected}`);
  const validation = toSchema((STRIPE_EVENTS as any)[expected]).validate(normalized.data);
  assert.ok(validation.ok, JSON.stringify((validation as any).issues));
  return normalized.data as Record<string, any>;
}

test("normalize: every event type, data matching its declared schema", () => {
  let d = check(fixtures.checkoutCompleted(), "checkout.completed");
  assert.deepEqual([d.checkoutRef, d.customerRef, d.mode, d.paymentRef, d.accountId, d.checkoutId, d.invoiceId], ["cs_test_1", "cus_1", "payment", "pi_1", "acct_1", "chk_1", "inv_1"]);
  d = check(fixtures.checkoutSetupNoMeta(), "checkout.completed");
  assert.deepEqual([d.mode, d.accountId, d.paymentRef], ["setup", "acct_9", undefined]);
  d = check(fixtures.paymentSucceeded(), "payment.succeeded");
  assert.deepEqual([d.paymentRef, d.amount, d.currency, d.customerRef, d.paymentMethodRef, d.invoiceId], ["pi_1", 1000, "usd", "cus_1", "pm_1", "inv_1"]);
  d = check(fixtures.paymentFailed(), "payment.failed");
  assert.deepEqual([d.failureReason, d.failureCode], ["Your card has insufficient funds.", "insufficient_funds"]);
  d = check(fixtures.refundCreatedSucceeded(), "refund.succeeded");
  assert.deepEqual([d.refundRef, d.refundId, d.paymentRef, d.amount], ["re_1", "rf_1", "pi_1", 400]);
  d = check(fixtures.refundUpdatedFailed(), "refund.failed");
  assert.deepEqual([d.refundRef, d.failureReason], ["re_2", "expired_or_canceled_card"]);
  d = check(fixtures.refundUpdatedCanceled(), "refund.failed");
  assert.equal(d.failureReason, "canceled");
  check(fixtures.refundPending(), "ignored");
  d = check(fixtures.setupIntentSucceeded(), "payment_method.updated");
  assert.deepEqual(d.paymentMethod, { ref: "pm_9", brand: "", last4: "", expMonth: 0, expYear: 0 });
  d = check(fixtures.paymentMethodAttached(), "payment_method.updated");
  assert.deepEqual(d.paymentMethod, { ref: "pm_9", brand: "visa", last4: "4242", expMonth: 12, expYear: 2030 });
  d = check(fixtures.invoicePaid(), "ignored");
  assert.equal(d.providerType, "invoice.paid");
});

test("normalize: Stripe's refund.failed event is normalized (SaaSKit dropped it as ignored)", () => {
  const e = fixtures.refundFailed();
  assert.equal(saaskitNormalize(e).type, "ignored");
  const d = check(e, "refund.failed");
  assert.deepEqual([d.refundRef, d.refundId, d.accountId, d.paymentRef, d.amount, d.currency, d.failureReason], ["re_4", "rf_4", "acct_1", "pi_7", 250, "eur", "lost_or_stolen_card"]);
});

test("normalize agrees with SaaSKit on every field SaaSKit produced (apart from refund.failed)", () => {
  const rename: Record<string, string> = {};
  for (const [name, make] of Object.entries(fixtures)) {
    if (name === "refundFailed") continue; // covered above: SaaSKit ignored it
    const e = make();
    const theirs = saaskitNormalize(e);
    const ours = normalizeStripeEvent(e);
    assert.equal(ours.type, `stripe.${theirs.type}`, e.type);
    const data = ours.data as Record<string, any>;
    for (const [field, value] of Object.entries(theirs)) {
      if (["provider", "type"].includes(field) || value === undefined) continue;
      if (field === "paymentMethod" && theirs.type === "payment.succeeded") {
        assert.equal(data.paymentMethodRef, value.ref);
        continue;
      }
      assert.deepEqual(data[rename[field] ?? field], value, `${e.type}.${field}`);
    }
  }
});

test("normalize: metadata keys are configurable", () => {
  const e = event("payment_intent.succeeded", { id: "pi_9", amount: 5, amount_received: 5, currency: "usd", metadata: { tenant: "t_1", bill: "b_1" } });
  const d = normalizeStripeEvent(e, { metadataKeys: { accountId: "tenant", invoiceId: "bill" } }).data as Record<string, any>;
  assert.deepEqual([d.accountId, d.invoiceId, d.metadata], ["t_1", "b_1", { tenant: "t_1", bill: "b_1" }]);
  assert.equal((normalizeStripeEvent(e).data as Record<string, any>).accountId, undefined);
});

test("parseWebhook: verify + normalize, dedupe key, livemode against the connection's environment", () => {
  const live = JSON.stringify({ ...fixtures.paymentSucceeded(), livemode: true });
  const sign = (raw: string) => ({ "stripe-signature": signStripePayload(raw, SECRET, NOW) });
  const accepted = parseWebhook(body, sign(body), [SECRET], { now: NOW, environment: "test" });
  assert.ok(accepted.accepted);
  assert.equal(accepted.normalized.type, "stripe.payment.succeeded");
  assert.equal(accepted.dedupeKey, "stripe:evt_payment_intent_succeeded");
  assert.deepEqual(parseWebhook(live, sign(live), [SECRET], { now: NOW, environment: "test" }).accepted, false);
  assert.equal((parseWebhook(live, sign(live), [SECRET], { now: NOW, environment: "test" }) as any).reason, "environment_mismatch");
  assert.equal((parseWebhook(body, sign(body), [SECRET], { now: NOW, environment: "live" }) as any).reason, "environment_mismatch");
  assert.ok(parseWebhook(live, sign(live), [SECRET], { now: NOW, environment: "live" }).accepted);
  assert.ok(parseWebhook(live, sign(live), [SECRET], { now: NOW }).accepted, "without an environment the host checks data.livemode itself");
  assert.equal((parseWebhook(body, {}, [SECRET], { now: NOW }) as any).reason, "missing_header");
  const meta = parseWebhook(body, sign(body), [SECRET], { now: NOW, metadataKeys: { invoiceId: "accountId" } });
  assert.ok(meta.accepted && (meta.normalized.data as any).invoiceId === "acct_1");
});

// ── Errors ───────────────────────────────────────────────────────────────────────────────────────

test("error mapping: 402 decline is a known failure with the payment intent", () => {
  const e = stripeErrorFromResponse(402, { error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds.", payment_intent: { id: "pi_x" } } }, headers({ "request-id": "req_1" }), { consequential: true });
  assert.ok(isProviderError(e));
  assert.deepEqual([e.code, e.status, e.providerCode, e.retryable, e.outcome], ["stripe.CARD_DECLINED", 402, "card_declined", false, "failed"]);
  assert.deepEqual(e.details, { type: "card_error", declineCode: "insufficient_funds", requestId: "req_1", paymentIntent: "pi_x", providerError: { outcome: "failed", retryable: false, status: 402, providerCode: "card_declined" } });
  assert.equal(stripeErrorFromResponse(402, {}, headers(), { consequential: true }).code, "stripe.CARD_ERROR");
});

test("error mapping: 429, 409 and 5xx are retryable; Retry-After and Stripe-Should-Retry are honored", () => {
  const rate = stripeErrorFromResponse(429, { error: { type: "invalid_request_error", code: "rate_limit", message: "Too many" } }, headers({ "retry-after": "2" }), { consequential: true });
  assert.deepEqual([rate.code, rate.retryable, rate.outcome, rate.retryAfterMs], ["RATE_LIMITED", true, "failed", 2000]);
  const conflict = stripeErrorFromResponse(409, { error: { type: "idempotency_error", message: "in progress" } }, headers(), { consequential: true });
  assert.deepEqual([conflict.code, conflict.retryable, conflict.outcome], ["CONFLICT", true, "unknown"]);
  assert.equal(stripeErrorFromResponse(409, {}, headers(), { consequential: false }).outcome, "failed");
  const server = stripeErrorFromResponse(503, { error: { type: "api_error", message: "down" } }, headers(), { consequential: true });
  assert.deepEqual([server.code, server.retryable, server.outcome], ["INTERNAL_ERROR", true, "unknown"]);
  assert.equal(stripeErrorFromResponse(500, {}, headers(), { consequential: false }).outcome, "failed");
  assert.equal(stripeErrorFromResponse(500, {}, headers({ "stripe-should-retry": "false" }), { consequential: true }).retryable, false);
  assert.equal(stripeErrorFromResponse(400, { error: { type: "invalid_request_error", code: "lock_timeout" } }, headers({ "stripe-should-retry": "true" }), { consequential: true }).retryable, true);
  assert.equal(stripeErrorFromResponse(429, {}, headers({ "stripe-should-retry": "false" }), { consequential: true }).retryable, false);
});

test("error mapping: other 4xx fail without retry; idempotency_error; non-JSON bodies", () => {
  const cases: Array<[number, unknown, string]> = [
    [400, { error: { type: "invalid_request_error", param: "amount", message: "Invalid integer" } }, "INVALID_REQUEST"],
    [401, { error: { type: "invalid_request_error", message: "Invalid API Key provided: sk_test_****" } }, "UNAUTHORIZED"],
    [403, { error: { type: "invalid_request_error", message: "restricted key" } }, "FORBIDDEN"],
    [404, { error: { type: "invalid_request_error", code: "resource_missing" } }, "NOT_FOUND"],
    [400, { error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters" } }, "stripe.IDEMPOTENCY_ERROR"],
    [418, "<html>", "INVALID_REQUEST"]
  ];
  for (const [status, b, code] of cases) {
    const e = stripeErrorFromResponse(status, b, headers(), { consequential: true });
    assert.deepEqual([e.code, e.retryable, e.outcome], [code, false, "failed"], `${status} ${code}`);
  }
  assert.equal((stripeErrorFromResponse(400, { error: { param: "amount" } }, headers(), { consequential: true }).details as any)?.param, "amount");
});

test("error mapping: a network error or timeout is unknown for a consequential call, failed for an observation", () => {
  const net = stripeNetworkError(new TypeError("fetch failed"), { consequential: true, timedOut: false });
  assert.deepEqual([net.code, net.retryable, net.outcome], ["INTERNAL_ERROR", true, "unknown"]);
  const timeout = stripeNetworkError(new Error("aborted"), { consequential: true, timedOut: true });
  assert.deepEqual([timeout.code, timeout.outcome], ["TIMEOUT", "unknown"]);
  assert.equal(stripeNetworkError(new Error("x"), { consequential: false, timedOut: false }).outcome, "failed");
});

test("parseRetryAfter: seconds, HTTP dates, junk", () => {
  assert.equal(parseRetryAfter("1.5"), 1500);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6_000);
  assert.equal(parseRetryAfter("soon"), undefined);
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter("-3"), undefined);
});
