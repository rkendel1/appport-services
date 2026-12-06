/**
 * The Stripe operations as `appport.provider/2` capabilities (RFC 0001 §6).
 *
 * Consequential operations require an idempotency key from the caller (the package never invents one) and send it
 * as `Idempotency-Key`; they call `effect.begin()` immediately before the request, so the host records the call
 * first; and each declares how an unknown outcome is verified: a state verification that reads the same object back
 * through an observation of this provider (search or list by the call's metadata `reference`, or retrieve by id).
 *
 * Capability names cannot contain `_` (AppPort names are lowercase letters and digits), so Stripe's
 * `payment_intents` and `payment_methods` are `paymentintents` and `paymentmethods` here.
 */
import { AppPortError, type StateVerification } from "@appport/protocol";
import { providerCapability, type ProviderCallContext, type ProviderCapability } from "@appport/core";
import type { Infer, Schema } from "@appport/schema";
import { findCredential, redactDeep } from "./credentials.js";
import { metadataClause, searchLiteral, stripeRequest, type StripeObject, type StripeRequest, type StripeRuntime } from "./http.js";
import * as S from "./schemas.js";

type Ctx = ProviderCallContext<StripeRuntime>;
type Meta = Record<string, string>;

// ── Projections: Stripe objects onto the declared output shapes ───────────────────────────────────

const idOf = (value: unknown): string | null => (typeof value === "string" ? value : value && typeof value === "object" && typeof (value as StripeObject).id === "string" ? (value as StripeObject).id : null);
const strOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const intOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null);
const int = (value: unknown): number => intOrNull(value) ?? 0;
const meta = (value: unknown): Meta => {
  const out: Meta = {};
  if (value && typeof value === "object") for (const [k, v] of Object.entries(value as StripeObject)) if (typeof v === "string") out[k] = v;
  return out;
};

export function toCustomer(o: StripeObject): S.StripeCustomer {
  return { id: String(o.id), object: "customer", name: strOrNull(o.name), email: strOrNull(o.email), description: strOrNull(o.description), metadata: meta(o.metadata), livemode: o.livemode === true, created: int(o.created) };
}

export function toPaymentIntent(o: StripeObject): S.StripePaymentIntent {
  const e = o.last_payment_error;
  return {
    id: String(o.id),
    object: "payment_intent",
    amount: int(o.amount),
    amount_received: int(o.amount_received),
    currency: String(o.currency ?? ""),
    status: String(o.status ?? ""),
    customer: idOf(o.customer),
    payment_method: idOf(o.payment_method),
    description: strOrNull(o.description),
    latest_charge: idOf(o.latest_charge),
    last_payment_error: e && typeof e === "object" ? { type: strOrNull(e.type), code: strOrNull(e.code), decline_code: strOrNull(e.decline_code), message: strOrNull(e.message) } : null,
    metadata: meta(o.metadata),
    livemode: o.livemode === true,
    created: int(o.created)
  };
}

export function toPaymentMethod(o: StripeObject): S.StripePaymentMethod {
  const c = o.card;
  return {
    id: String(o.id),
    object: "payment_method",
    type: String(o.type ?? ""),
    customer: idOf(o.customer),
    card: c && typeof c === "object" ? { brand: String(c.brand ?? ""), last4: String(c.last4 ?? ""), exp_month: int(c.exp_month), exp_year: int(c.exp_year) } : null,
    livemode: o.livemode === true
  };
}

export function toCheckoutSession(o: StripeObject): S.StripeCheckoutSession {
  const mode = o.mode === "setup" || o.mode === "subscription" ? o.mode : "payment";
  return {
    id: String(o.id),
    object: "checkout.session",
    mode,
    status: strOrNull(o.status),
    payment_status: String(o.payment_status ?? ""),
    customer: idOf(o.customer),
    client_reference_id: strOrNull(o.client_reference_id),
    url: strOrNull(o.url),
    payment_intent: idOf(o.payment_intent),
    setup_intent: idOf(o.setup_intent),
    subscription: idOf(o.subscription),
    amount_total: intOrNull(o.amount_total),
    currency: strOrNull(o.currency),
    success_url: strOrNull(o.success_url),
    cancel_url: strOrNull(o.cancel_url),
    metadata: meta(o.metadata),
    livemode: o.livemode === true,
    created: int(o.created)
  };
}

export function toRefund(o: StripeObject): S.StripeRefund {
  return { id: String(o.id), object: "refund", amount: int(o.amount), currency: String(o.currency ?? ""), payment_intent: idOf(o.payment_intent), charge: idOf(o.charge), status: strOrNull(o.status), reason: strOrNull(o.reason), failure_reason: strOrNull(o.failure_reason), metadata: meta(o.metadata), created: int(o.created) };
}

export function toSubscription(o: StripeObject): S.StripeSubscription {
  const items: StripeObject[] = Array.isArray(o.items?.data) ? o.items.data : [];
  const periodEnd = intOrNull(o.current_period_end) ?? intOrNull(items[0]?.current_period_end);
  return {
    id: String(o.id),
    object: "subscription",
    customer: idOf(o.customer) ?? "",
    status: String(o.status ?? ""),
    cancel_at_period_end: o.cancel_at_period_end === true,
    canceled_at: intOrNull(o.canceled_at),
    current_period_end: periodEnd,
    latest_invoice: idOf(o.latest_invoice),
    items: items.map((item) => ({ id: String(item.id), price: idOf(item.price) ?? "", quantity: intOrNull(item.quantity) })),
    metadata: meta(o.metadata),
    livemode: o.livemode === true,
    created: int(o.created)
  };
}

export function toEvent(o: StripeObject): S.StripeEvent {
  const object = o.data?.object && typeof o.data.object === "object" ? (o.data.object as StripeObject) : {};
  return {
    id: String(o.id),
    object: "event",
    type: String(o.type ?? ""),
    api_version: strOrNull(o.api_version),
    created: int(o.created),
    livemode: o.livemode === true,
    data: {
      object: { ...object, id: String(object.id ?? ""), object: String(object.object ?? "") },
      ...(o.data?.previous_attributes && typeof o.data.previous_attributes === "object" ? { previous_attributes: o.data.previous_attributes } : {})
    }
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────

/** The caller's metadata with the verification reference in it: kept in the caller's key order; appended if absent. */
export function withReference(metadata: Meta | undefined, reference: { key: string; value: string }): Meta {
  const out: Meta = { ...(metadata ?? {}) };
  if (Object.prototype.hasOwnProperty.call(out, reference.key)) {
    if (out[reference.key] !== reference.value) {
      throw new AppPortError("INVALID_INPUT", `reference.key ${reference.key} is in metadata with a different value: the reference must identify what is sent.`, { details: { reason: "REFERENCE_MISMATCH", key: reference.key } });
    }
    return out;
  }
  out[reference.key] = reference.value;
  return out;
}

const runtimeOf = (context: Ctx): StripeRuntime => context.provider.runtime;
const call = (context: Ctx, request: StripeRequest) => stripeRequest({ connection: context.connection, signal: context.signal, runtime: runtimeOf(context) }, request);

/** Runs a consequential request: records the start (`effect.begin()`), then sends it with the caller's key. */
async function effectful(context: Ctx, request: Omit<StripeRequest, "consequential" | "idempotencyKey">, detail: Record<string, string>, idempotent = true): Promise<StripeObject> {
  const key = context.idempotencyKey;
  await context.effect.begin({ stripe: `${request.method} ${request.path.replace(/\/(cus|sub|pi|cs|re|pm)_[A-Za-z0-9_]+/g, "/{id}")}`, ...detail });
  return call(context, { ...request, consequential: true, ...(idempotent && key ? { idempotencyKey: key } : {}) });
}

/** Retrieve that answers null for a missing object (404) or a deleted one. */
async function retrieveOrNull(context: Ctx, path: string): Promise<StripeObject | null> {
  try {
    const o = await call(context, { method: "GET", path, consequential: false });
    return o.deleted === true ? null : o;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return null;
    throw error;
  }
}

const enc = encodeURIComponent;
const IDEMPOTENT = { required: true, header: "Idempotency-Key" } as const;

function stateVerification(id: string, capability: string, input: StateVerification["via"]["input"], expect: StateVerification["expect"]): { verify: StateVerification[] } {
  return { verify: [{ id, kind: "state", via: { capability, version: 1, input }, expect }] };
}
const byReference = { metadataKey: { $input: "/reference/key" }, metadataValue: { $input: "/reference/value" } } as const;

function op<I extends Schema, O extends Schema>(options: {
  name: string;
  description: string;
  input: I;
  output: O;
  effect: "consequential" | "observation";
  permission: string;
  integration?: { verify: StateVerification[] };
  idempotency?: { required: boolean; header?: string };
  handler: (input: Infer<I>, context: Ctx) => Promise<Infer<O>>;
}): ProviderCapability<StripeRuntime> {
  return providerCapability<StripeRuntime, Infer<I>, Infer<O>>({
    name: options.name,
    version: 1,
    description: options.description,
    input: options.input as never,
    output: options.output as never,
    effect: options.effect,
    authorization: [options.permission],
    authority: options.permission,
    ...(options.idempotency ? { idempotency: options.idempotency } : {}),
    ...(options.integration ? { integration: { ...options.integration, authority: options.permission } } : {}),
    async handler(input, context) {
      const at = findCredential(input);
      if (at) {
        // Refused before begin(): nothing is recorded or sent, and the value is not repeated in the error.
        throw new AppPortError("INVALID_INPUT", `${options.name}: the input at ${at} looks like a Stripe key or webhook secret; credentials are never operation input (the host attaches the key).`, { details: { reason: "CREDENTIAL_IN_INPUT", at } });
      }
      return redactDeep(await options.handler(input, context));
    }
  });
}

// ── Capabilities ─────────────────────────────────────────────────────────────────────────────────

export const customersCreate = op({
  name: "stripe.customers.create",
  description: "Create a customer. Verified by searching customers for the reference's metadata.",
  input: S.customersCreateInput,
  output: S.customerObject,
  effect: "consequential",
  permission: "stripe.customers.write",
  idempotency: IDEMPOTENT,
  integration: stateVerification("customer-by-reference", "stripe.customers.search", byReference, [{ at: "/data/0/id", exists: true }]),
  async handler(input, context) {
    const params = { name: input.name, email: input.email, description: input.description, phone: input.phone, metadata: withReference(input.metadata, input.reference) };
    return toCustomer(await effectful(context, { method: "POST", path: "/v1/customers", params }, { reference: input.reference.key }));
  }
});

export const customersRetrieve = op({
  name: "stripe.customers.retrieve",
  description: "Retrieve a customer by id; null when it does not exist or was deleted.",
  input: S.customersRetrieveInput,
  output: S.nullableCustomer,
  effect: "observation",
  permission: "stripe.customers.read",
  async handler(input, context) {
    const o = await retrieveOrNull(context, `/v1/customers/${enc(input.id)}`);
    return o ? toCustomer(o) : null;
  }
});

export const customersSearch = op({
  name: "stripe.customers.search",
  description: "Search customers by one metadata key and value (Stripe Search; new objects can take up to a minute to appear).",
  input: S.customersSearchInput,
  output: S.customersSearchOutput,
  effect: "observation",
  permission: "stripe.customers.read",
  async handler(input, context) {
    const o = await call(context, { method: "GET", path: "/v1/customers/search", params: { query: metadataClause(input.metadataKey, input.metadataValue), limit: input.limit }, consequential: false });
    return { data: (Array.isArray(o.data) ? o.data : []).map(toCustomer), has_more: o.has_more === true };
  }
});

export const checkoutSessionsCreate = op({
  name: "stripe.checkout.sessions.create",
  description: "Create a hosted Checkout session for a customer. Verified by listing the customer's sessions for the reference's metadata.",
  input: S.checkoutSessionsCreateInput,
  output: S.checkoutSessionObject,
  effect: "consequential",
  permission: "stripe.checkout.write",
  idempotency: IDEMPOTENT,
  integration: stateVerification("session-by-reference", "stripe.checkout.sessions.list", { customer: { $input: "/customer" }, ...byReference }, [{ at: "/data/0/id", exists: true }]),
  async handler(input, context) {
    const params = {
      mode: input.mode,
      customer: input.customer,
      client_reference_id: input.client_reference_id,
      success_url: input.success_url,
      cancel_url: input.cancel_url,
      metadata: withReference(input.metadata, input.reference),
      line_items: input.line_items?.map((item) => ({ quantity: item.quantity, price: item.price, price_data: item.price_data })),
      payment_intent_data: input.payment_intent_data,
      payment_method_types: input.payment_method_types,
      setup_intent_data: input.setup_intent_data,
      subscription_data: input.subscription_data,
      expires_at: input.expires_at
    };
    return toCheckoutSession(await effectful(context, { method: "POST", path: "/v1/checkout/sessions", params }, { reference: input.reference.key }));
  }
});

export const checkoutSessionsRetrieve = op({
  name: "stripe.checkout.sessions.retrieve",
  description: "Retrieve a Checkout session by id.",
  input: S.checkoutSessionsRetrieveInput,
  output: S.checkoutSessionObject,
  effect: "observation",
  permission: "stripe.checkout.read",
  async handler(input, context) {
    return toCheckoutSession(await call(context, { method: "GET", path: `/v1/checkout/sessions/${enc(input.id)}`, consequential: false }));
  }
});

export const checkoutSessionsList = op({
  name: "stripe.checkout.sessions.list",
  description: "List a customer's Checkout sessions (the most recent 100), optionally only those carrying one metadata key and value.",
  input: S.checkoutSessionsListInput,
  output: S.checkoutSessionsListOutput,
  effect: "observation",
  permission: "stripe.checkout.read",
  async handler(input, context) {
    const filtered = input.metadataKey !== undefined && input.metadataValue !== undefined;
    const o = await call(context, { method: "GET", path: "/v1/checkout/sessions", params: { customer: input.customer, limit: filtered ? 100 : input.limit }, consequential: false });
    let data = (Array.isArray(o.data) ? o.data : []).map(toCheckoutSession);
    if (filtered) data = data.filter((session: S.StripeCheckoutSession) => session.metadata[input.metadataKey!] === input.metadataValue);
    return { data: data.slice(0, input.limit ?? 100), has_more: o.has_more === true };
  }
});

export const paymentIntentsCreate = op({
  name: "stripe.paymentintents.create",
  description: "Create a payment intent; with confirm and off_session, charge a saved payment method. A decline is a known failure (stripe.CARD_DECLINED). Verified by searching for a succeeded payment intent carrying the reference's metadata.",
  input: S.paymentIntentsCreateInput,
  output: S.paymentIntentObject,
  effect: "consequential",
  permission: "stripe.payments.write",
  idempotency: IDEMPOTENT,
  integration: stateVerification("succeeded-payment-by-reference", "stripe.paymentintents.search", { ...byReference, status: "succeeded" }, [{ at: "/data/0/id", exists: true }]),
  async handler(input, context) {
    const params = {
      amount: input.amount,
      currency: input.currency,
      customer: input.customer,
      payment_method: input.payment_method,
      off_session: input.off_session,
      confirm: input.confirm,
      description: input.description,
      metadata: withReference(input.metadata, input.reference),
      payment_method_types: input.payment_method_types,
      capture_method: input.capture_method,
      setup_future_usage: input.setup_future_usage,
      receipt_email: input.receipt_email,
      statement_descriptor_suffix: input.statement_descriptor_suffix
    };
    return toPaymentIntent(await effectful(context, { method: "POST", path: "/v1/payment_intents", params }, { reference: input.reference.key }));
  }
});

export const paymentIntentsRetrieve = op({
  name: "stripe.paymentintents.retrieve",
  description: "Retrieve a payment intent by id (reconciliation: what Stripe says its state is now).",
  input: S.paymentIntentsRetrieveInput,
  output: S.paymentIntentObject,
  effect: "observation",
  permission: "stripe.payments.read",
  async handler(input, context) {
    return toPaymentIntent(await call(context, { method: "GET", path: `/v1/payment_intents/${enc(input.id)}`, consequential: false }));
  }
});

export const paymentIntentsSearch = op({
  name: "stripe.paymentintents.search",
  description: "Search payment intents by one metadata key and value, optionally with a status (Stripe Search; new objects can take up to a minute to appear).",
  input: S.paymentIntentsSearchInput,
  output: S.paymentIntentsSearchOutput,
  effect: "observation",
  permission: "stripe.payments.read",
  async handler(input, context) {
    const query = [metadataClause(input.metadataKey, input.metadataValue), ...(input.status ? [`status:${searchLiteral(input.status)}`] : [])].join(" AND ");
    const o = await call(context, { method: "GET", path: "/v1/payment_intents/search", params: { query, limit: input.limit }, consequential: false });
    return { data: (Array.isArray(o.data) ? o.data : []).map(toPaymentIntent), has_more: o.has_more === true };
  }
});

export const paymentMethodsRetrieve = op({
  name: "stripe.paymentmethods.retrieve",
  description: "Retrieve a payment method by id; null when it does not exist.",
  input: S.paymentMethodsRetrieveInput,
  output: S.nullablePaymentMethod,
  effect: "observation",
  permission: "stripe.paymentmethods.read",
  async handler(input, context) {
    const o = await retrieveOrNull(context, `/v1/payment_methods/${enc(input.id)}`);
    return o ? toPaymentMethod(o) : null;
  }
});

export const refundsCreate = op({
  name: "stripe.refunds.create",
  description: "Refund a payment intent, in full or in part. Verified by listing the payment intent's refunds for the reference's metadata.",
  input: S.refundsCreateInput,
  output: S.refundObject,
  effect: "consequential",
  permission: "stripe.refunds.write",
  idempotency: IDEMPOTENT,
  integration: stateVerification("refund-by-reference", "stripe.refunds.list", { payment_intent: { $input: "/payment_intent" }, ...byReference }, [{ at: "/data/0/id", exists: true }]),
  async handler(input, context) {
    const params = { payment_intent: input.payment_intent, amount: input.amount, reason: input.reason, metadata: withReference(input.metadata, input.reference) };
    return toRefund(await effectful(context, { method: "POST", path: "/v1/refunds", params }, { reference: input.reference.key }));
  }
});

export const refundsList = op({
  name: "stripe.refunds.list",
  description: "List a payment intent's refunds (the most recent 100), optionally only those carrying one metadata key and value.",
  input: S.refundsListInput,
  output: S.refundsListOutput,
  effect: "observation",
  permission: "stripe.refunds.read",
  async handler(input, context) {
    const filtered = input.metadataKey !== undefined && input.metadataValue !== undefined;
    const o = await call(context, { method: "GET", path: "/v1/refunds", params: { payment_intent: input.payment_intent, limit: filtered ? 100 : input.limit }, consequential: false });
    let data = (Array.isArray(o.data) ? o.data : []).map(toRefund);
    if (filtered) data = data.filter((refund: S.StripeRefund) => refund.metadata[input.metadataKey!] === input.metadataValue);
    return { data: data.slice(0, input.limit ?? 100), has_more: o.has_more === true };
  }
});

export const subscriptionsCreate = op({
  name: "stripe.subscriptions.create",
  description: "Create a subscription for a customer. Verified by searching subscriptions for the reference's metadata.",
  input: S.subscriptionsCreateInput,
  output: S.subscriptionObject,
  effect: "consequential",
  permission: "stripe.subscriptions.write",
  idempotency: IDEMPOTENT,
  integration: stateVerification("subscription-by-reference", "stripe.subscriptions.search", byReference, [{ at: "/data/0/id", exists: true }]),
  async handler(input, context) {
    const params = {
      customer: input.customer,
      items: input.items.map((item) => ({ price: item.price, quantity: item.quantity })),
      default_payment_method: input.default_payment_method,
      payment_behavior: input.payment_behavior,
      collection_method: input.collection_method,
      days_until_due: input.days_until_due,
      trial_period_days: input.trial_period_days,
      cancel_at_period_end: input.cancel_at_period_end,
      description: input.description,
      metadata: withReference(input.metadata, input.reference)
    };
    return toSubscription(await effectful(context, { method: "POST", path: "/v1/subscriptions", params }, { reference: input.reference.key }));
  }
});

export const subscriptionsCancel = op({
  name: "stripe.subscriptions.cancel",
  description: "Cancel a subscription now (DELETE). Verified by retrieving it: its status is canceled. Stripe ignores Idempotency-Key on DELETE, so the key is required for the host's own deduplication and not sent.",
  input: S.subscriptionsCancelInput,
  output: S.subscriptionObject,
  effect: "consequential",
  permission: "stripe.subscriptions.write",
  idempotency: { required: true },
  integration: stateVerification("subscription-canceled", "stripe.subscriptions.retrieve", { id: { $input: "/id" } }, [{ at: "/status", equals: "canceled" }]),
  async handler(input, context) {
    const params = { invoice_now: input.invoice_now, prorate: input.prorate };
    return toSubscription(await effectful(context, { method: "DELETE", path: `/v1/subscriptions/${enc(input.id)}`, params }, {}, false));
  }
});

export const subscriptionsRetrieve = op({
  name: "stripe.subscriptions.retrieve",
  description: "Retrieve a subscription by id.",
  input: S.subscriptionsRetrieveInput,
  output: S.subscriptionObject,
  effect: "observation",
  permission: "stripe.subscriptions.read",
  async handler(input, context) {
    return toSubscription(await call(context, { method: "GET", path: `/v1/subscriptions/${enc(input.id)}`, consequential: false }));
  }
});

export const subscriptionsSearch = op({
  name: "stripe.subscriptions.search",
  description: "Search subscriptions by one metadata key and value, optionally with a status (Stripe Search; new objects can take up to a minute to appear).",
  input: S.subscriptionsSearchInput,
  output: S.subscriptionsSearchOutput,
  effect: "observation",
  permission: "stripe.subscriptions.read",
  async handler(input, context) {
    const query = [metadataClause(input.metadataKey, input.metadataValue), ...(input.status ? [`status:${searchLiteral(input.status)}`] : [])].join(" AND ");
    const o = await call(context, { method: "GET", path: "/v1/subscriptions/search", params: { query, limit: input.limit }, consequential: false });
    return { data: (Array.isArray(o.data) ? o.data : []).map(toSubscription), has_more: o.has_more === true };
  }
});

export const eventsList = op({
  name: "stripe.events.list",
  description: "List events (the last 30 days), newest first; for reconciliation of missed webhooks.",
  input: S.eventsListInput,
  output: S.eventsListOutput,
  effect: "observation",
  permission: "stripe.events.read",
  async handler(input, context) {
    const params = { type: input.type, types: input.types, created: input.createdGte !== undefined ? { gte: input.createdGte } : undefined, limit: input.limit, starting_after: input.starting_after, delivery_success: input.delivery_success };
    const o = await call(context, { method: "GET", path: "/v1/events", params, consequential: false });
    return { data: (Array.isArray(o.data) ? o.data : []).map(toEvent), has_more: o.has_more === true };
  }
});

export const eventsRetrieve = op({
  name: "stripe.events.retrieve",
  description: "Retrieve an event by id.",
  input: S.eventsRetrieveInput,
  output: S.eventObject,
  effect: "observation",
  permission: "stripe.events.read",
  async handler(input, context) {
    return toEvent(await call(context, { method: "GET", path: `/v1/events/${enc(input.id)}`, consequential: false }));
  }
});

/** Every Stripe capability, in a stable order. */
export const STRIPE_CAPABILITIES = [
  customersCreate,
  customersRetrieve,
  customersSearch,
  checkoutSessionsCreate,
  checkoutSessionsRetrieve,
  checkoutSessionsList,
  paymentIntentsCreate,
  paymentIntentsRetrieve,
  paymentIntentsSearch,
  paymentMethodsRetrieve,
  refundsCreate,
  refundsList,
  subscriptionsCreate,
  subscriptionsCancel,
  subscriptionsRetrieve,
  subscriptionsSearch,
  eventsList,
  eventsRetrieve
] as const;
