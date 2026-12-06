/**
 * The typed shapes of the Stripe operations (RFC 0001 §6: real input and output schemas, never generic records).
 *
 * Inputs use Stripe's own parameter names, so what a caller writes is what Stripe receives. Outputs are projections of
 * Stripe's objects onto the fields declared here: a host validates them, and a caller depends on nothing undeclared.
 */
import { s, type Infer } from "@appport/schema";

const str = () => s.string({ minLength: 1 });
const id = (prefix: string) => s.string({ minLength: 1, description: `A Stripe ${prefix} id` });
const currency = () => s.string({ pattern: "^[a-z]{3}$", description: "Three-letter ISO currency code, lowercase" });
const amount = () => s.integer({ minimum: 0, description: "In the currency's smallest unit" });
/** Stripe metadata: up to 50 string keys. Keys are the caller's (SaaSKit: accountId, invoiceId, checkoutId, refundId). */
export const metadata = () => s.record(s.string({ maxLength: 500 }));
const nstr = () => s.nullable(s.string());
const nint = () => s.nullable(s.integer());

/**
 * The verification reference of a consequential call: a metadata key and value that identify this one effect, so
 * an unknown outcome can be settled by reading Stripe (search or list by metadata). It is written into `metadata`
 * (appended only when the caller's metadata does not already carry it; a different value there is refused).
 */
export const reference = () =>
  s.object(
    {
      key: s.string({ minLength: 1, maxLength: 40, pattern: "^[A-Za-z0-9_.-]+$" }),
      value: s.string({ minLength: 1, maxLength: 500 })
    },
    { description: "Metadata key and value identifying this effect, used to verify an unknown outcome" }
  );

// ── Objects ──────────────────────────────────────────────────────────────────────────────────────

export const customerObject = s.object({
  id: id("customer"),
  object: s.literal("customer"),
  name: nstr(),
  email: nstr(),
  description: nstr(),
  metadata: metadata(),
  livemode: s.boolean(),
  created: s.integer()
});
export type StripeCustomer = Infer<typeof customerObject>;

export const lastPaymentError = s.nullable(s.object({ type: nstr(), code: nstr(), decline_code: nstr(), message: nstr() }));

export const paymentIntentObject = s.object({
  id: id("payment intent"),
  object: s.literal("payment_intent"),
  amount: s.integer(),
  amount_received: s.integer(),
  currency: s.string(),
  status: s.string({ description: "requires_payment_method, requires_confirmation, requires_action, processing, requires_capture, canceled or succeeded" }),
  customer: nstr(),
  payment_method: nstr(),
  description: nstr(),
  latest_charge: nstr(),
  last_payment_error: lastPaymentError,
  metadata: metadata(),
  livemode: s.boolean(),
  created: s.integer()
});
export type StripePaymentIntent = Infer<typeof paymentIntentObject>;

export const paymentMethodObject = s.object({
  id: id("payment method"),
  object: s.literal("payment_method"),
  type: s.string(),
  customer: nstr(),
  card: s.nullable(s.object({ brand: s.string(), last4: s.string(), exp_month: s.integer(), exp_year: s.integer() })),
  livemode: s.boolean()
});
export type StripePaymentMethod = Infer<typeof paymentMethodObject>;

export const checkoutSessionObject = s.object({
  id: id("checkout session"),
  object: s.literal("checkout.session"),
  mode: s.enum(["payment", "setup", "subscription"] as const),
  status: nstr(),
  payment_status: s.string(),
  customer: nstr(),
  client_reference_id: nstr(),
  url: nstr(),
  payment_intent: nstr(),
  setup_intent: nstr(),
  subscription: nstr(),
  amount_total: nint(),
  currency: nstr(),
  success_url: nstr(),
  cancel_url: nstr(),
  metadata: metadata(),
  livemode: s.boolean(),
  created: s.integer()
});
export type StripeCheckoutSession = Infer<typeof checkoutSessionObject>;

export const refundObject = s.object({
  id: id("refund"),
  object: s.literal("refund"),
  amount: s.integer(),
  currency: s.string(),
  payment_intent: nstr(),
  charge: nstr(),
  status: nstr(),
  reason: nstr(),
  failure_reason: nstr(),
  metadata: metadata(),
  created: s.integer()
});
export type StripeRefund = Infer<typeof refundObject>;

export const subscriptionObject = s.object({
  id: id("subscription"),
  object: s.literal("subscription"),
  customer: s.string(),
  status: s.string({ description: "incomplete, incomplete_expired, trialing, active, past_due, canceled, unpaid or paused" }),
  cancel_at_period_end: s.boolean(),
  canceled_at: nint(),
  current_period_end: nint(),
  latest_invoice: nstr(),
  items: s.array(s.object({ id: s.string(), price: s.string(), quantity: nint() })),
  metadata: metadata(),
  livemode: s.boolean(),
  created: s.integer()
});
export type StripeSubscription = Infer<typeof subscriptionObject>;

export const eventObject = s.object({
  id: id("event"),
  object: s.literal("event"),
  type: s.string(),
  api_version: nstr(),
  created: s.integer(),
  livemode: s.boolean(),
  data: s.object({
    object: s.object({ id: s.string(), object: s.string() }, { additionalProperties: true, description: "The Stripe object the event is about, as Stripe sent it" }),
    previous_attributes: s.optional(s.object({}, { additionalProperties: true }))
  })
});
export type StripeEvent = Infer<typeof eventObject>;

const list = <S extends ReturnType<typeof s.object>>(item: S) => s.object({ data: s.array(item), has_more: s.boolean() });

// ── Inputs and outputs ───────────────────────────────────────────────────────────────────────────

export const customersCreateInput = s.object({
  name: s.optional(s.string({ maxLength: 256 })),
  email: s.optional(s.string({ maxLength: 512 })),
  description: s.optional(s.string()),
  phone: s.optional(s.string()),
  metadata: s.optional(metadata()),
  reference: reference()
});
export const customersRetrieveInput = s.object({ id: id("customer") });
export const customersSearchInput = s.object({ metadataKey: str(), metadataValue: str(), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })) });
export const customersSearchOutput = list(customerObject);

const lineItem = s.object({
  quantity: s.optional(s.integer({ minimum: 1 })),
  price: s.optional(s.string()),
  price_data: s.optional(
    s.object({
      currency: currency(),
      unit_amount: amount(),
      product: s.optional(s.string()),
      product_data: s.optional(s.object({ name: s.string({ minLength: 1 }), description: s.optional(s.string()) })),
      recurring: s.optional(s.object({ interval: s.enum(["day", "week", "month", "year"] as const), interval_count: s.optional(s.integer({ minimum: 1 })) }))
    })
  )
});
export const checkoutSessionsCreateInput = s.object({
  mode: s.enum(["payment", "setup", "subscription"] as const),
  customer: id("customer"),
  client_reference_id: s.optional(s.string({ maxLength: 200 })),
  success_url: s.string({ minLength: 1 }),
  cancel_url: s.optional(s.string({ minLength: 1 })),
  metadata: s.optional(metadata()),
  line_items: s.optional(s.array(lineItem, { minItems: 1 })),
  payment_intent_data: s.optional(s.object({ setup_future_usage: s.optional(s.enum(["on_session", "off_session"] as const)), description: s.optional(s.string()), metadata: s.optional(metadata()) })),
  payment_method_types: s.optional(s.array(s.string())),
  setup_intent_data: s.optional(s.object({ description: s.optional(s.string()), metadata: s.optional(metadata()) })),
  subscription_data: s.optional(s.object({ trial_period_days: s.optional(s.integer({ minimum: 1 })), metadata: s.optional(metadata()) })),
  expires_at: s.optional(s.integer()),
  reference: reference()
});
export const checkoutSessionsRetrieveInput = s.object({ id: id("checkout session") });
export const checkoutSessionsListInput = s.object({
  customer: id("customer"),
  metadataKey: s.optional(str()),
  metadataValue: s.optional(str()),
  limit: s.optional(s.integer({ minimum: 1, maximum: 100 }))
});
export const checkoutSessionsListOutput = list(checkoutSessionObject);

export const paymentIntentsCreateInput = s.object({
  amount: s.integer({ minimum: 1 }),
  currency: currency(),
  customer: s.optional(id("customer")),
  payment_method: s.optional(s.string({ minLength: 1 })),
  off_session: s.optional(s.boolean()),
  confirm: s.optional(s.boolean()),
  description: s.optional(s.string()),
  metadata: s.optional(metadata()),
  payment_method_types: s.optional(s.array(s.string())),
  capture_method: s.optional(s.enum(["automatic", "automatic_async", "manual"] as const)),
  setup_future_usage: s.optional(s.enum(["on_session", "off_session"] as const)),
  receipt_email: s.optional(s.string()),
  statement_descriptor_suffix: s.optional(s.string({ maxLength: 22 })),
  reference: reference()
});
export const paymentIntentsRetrieveInput = s.object({ id: id("payment intent") });
export const paymentIntentsSearchInput = s.object({
  metadataKey: str(),
  metadataValue: str(),
  status: s.optional(s.string({ minLength: 1 })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 100 }))
});
export const paymentIntentsSearchOutput = list(paymentIntentObject);

export const paymentMethodsRetrieveInput = s.object({ id: id("payment method") });

export const refundsCreateInput = s.object({
  payment_intent: id("payment intent"),
  amount: s.optional(s.integer({ minimum: 1 })),
  reason: s.optional(s.enum(["duplicate", "fraudulent", "requested_by_customer"] as const)),
  metadata: s.optional(metadata()),
  reference: reference()
});
export const refundsListInput = s.object({
  payment_intent: id("payment intent"),
  metadataKey: s.optional(str()),
  metadataValue: s.optional(str()),
  limit: s.optional(s.integer({ minimum: 1, maximum: 100 }))
});
export const refundsListOutput = list(refundObject);

export const subscriptionsCreateInput = s.object({
  customer: id("customer"),
  items: s.array(s.object({ price: s.string({ minLength: 1 }), quantity: s.optional(s.integer({ minimum: 1 })) }), { minItems: 1 }),
  default_payment_method: s.optional(s.string()),
  payment_behavior: s.optional(s.enum(["allow_incomplete", "default_incomplete", "error_if_incomplete", "pending_if_incomplete"] as const)),
  collection_method: s.optional(s.enum(["charge_automatically", "send_invoice"] as const)),
  days_until_due: s.optional(s.integer({ minimum: 0 })),
  trial_period_days: s.optional(s.integer({ minimum: 1 })),
  cancel_at_period_end: s.optional(s.boolean()),
  description: s.optional(s.string()),
  metadata: s.optional(metadata()),
  reference: reference()
});
export const subscriptionsCancelInput = s.object({ id: id("subscription"), invoice_now: s.optional(s.boolean()), prorate: s.optional(s.boolean()) });
export const subscriptionsRetrieveInput = s.object({ id: id("subscription") });
export const subscriptionsSearchInput = s.object({
  metadataKey: str(),
  metadataValue: str(),
  status: s.optional(s.string({ minLength: 1 })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 100 }))
});
export const subscriptionsSearchOutput = list(subscriptionObject);

export const eventsListInput = s.object({
  type: s.optional(s.string({ minLength: 1 })),
  types: s.optional(s.array(s.string({ minLength: 1 }), { maxItems: 20 })),
  createdGte: s.optional(s.integer({ minimum: 0, description: "Unix seconds" })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
  starting_after: s.optional(s.string()),
  delivery_success: s.optional(s.boolean())
});
export const eventsListOutput = list(eventObject);
export const eventsRetrieveInput = s.object({ id: id("event") });

export type CustomersCreateInput = Infer<typeof customersCreateInput>;
export type CustomersSearchInput = Infer<typeof customersSearchInput>;
export type CheckoutSessionsCreateInput = Infer<typeof checkoutSessionsCreateInput>;
export type CheckoutSessionsListInput = Infer<typeof checkoutSessionsListInput>;
export type PaymentIntentsCreateInput = Infer<typeof paymentIntentsCreateInput>;
export type PaymentIntentsSearchInput = Infer<typeof paymentIntentsSearchInput>;
export type RefundsCreateInput = Infer<typeof refundsCreateInput>;
export type RefundsListInput = Infer<typeof refundsListInput>;
export type SubscriptionsCreateInput = Infer<typeof subscriptionsCreateInput>;
export type SubscriptionsCancelInput = Infer<typeof subscriptionsCancelInput>;
export type SubscriptionsSearchInput = Infer<typeof subscriptionsSearchInput>;
export type EventsListInput = Infer<typeof eventsListInput>;
export type StripeList<T> = { data: T[]; has_more: boolean };

export const nullableCustomer = s.nullable(customerObject);
export const nullablePaymentMethod = s.nullable(paymentMethodObject);
