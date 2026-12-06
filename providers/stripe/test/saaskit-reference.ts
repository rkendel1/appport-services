/**
 * Verbatim copies of SaaSKit's Stripe code at rkendel1/saaskit 8ead17d (`components/stripe/stripe.ts`), kept here
 * only as the reference the extraction is compared against: request bodies must be byte-identical, and normalization
 * must agree on every field SaaSKit produced. Not shipped.
 */
type StripeObject = Record<string, any>;

/** stripe.ts 9-19 */
export function saaskitFormEncode(value: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (item && typeof item === "object" ? out.push(...saaskitFormEncode(item as Record<string, unknown>, `${key}[${i}]`)) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`)));
    else if (typeof v === "object") out.push(...saaskitFormEncode(v as Record<string, unknown>, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

/** The request bodies SaaSKit's StripeProvider sends (stripe.ts 116-143), as objects before encoding. */
export const saaskitBodies = {
  ensureCustomer: (input: { accountId: string; name: string; email?: string }) => ({ name: input.name, email: input.email, metadata: { accountId: input.accountId } }),
  createCheckout(input: { checkoutId: string; accountId: string; invoiceId?: string; mode: "payment" | "setup"; amount: number; currency: string; description: string; customerRef: string; successUrl: string; cancelUrl: string }) {
    const metadata = { accountId: input.accountId, checkoutId: input.checkoutId, ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}) };
    return input.mode === "payment"
      ? {
          mode: "payment", customer: input.customerRef, client_reference_id: input.accountId, success_url: input.successUrl, cancel_url: input.cancelUrl, metadata,
          line_items: [{ quantity: 1, price_data: { currency: input.currency, unit_amount: input.amount, product_data: { name: input.description } } }],
          payment_intent_data: { setup_future_usage: "off_session", metadata },
        }
      : { mode: "setup", customer: input.customerRef, client_reference_id: input.accountId, success_url: input.successUrl, cancel_url: input.cancelUrl, metadata, payment_method_types: ["card"], setup_intent_data: { metadata } };
  },
  charge: (input: { invoiceId: string; accountId: string; amount: number; currency: string; customerRef: string; paymentMethodRef: string; description: string }) => ({
    amount: input.amount, currency: input.currency, customer: input.customerRef, payment_method: input.paymentMethodRef, off_session: true, confirm: true, description: input.description,
    metadata: { accountId: input.accountId, invoiceId: input.invoiceId },
  }),
  refund: (input: { refundId: string; paymentRef: string; amount: number }) => ({ payment_intent: input.paymentRef, amount: input.amount, metadata: { refundId: input.refundId } }),
};

/** stripe.ts 47-73 (NormalizedEvent from provider.ts) */
export function saaskitNormalize(event: StripeObject): StripeObject {
  const o: StripeObject = event?.data?.object ?? {};
  const meta: Record<string, string> = o.metadata ?? {};
  const base = { provider: "stripe", eventId: String(event.id), providerType: String(event.type), created: Number(event.created) * 1000, accountId: meta.accountId, invoiceId: meta.invoiceId, checkoutId: meta.checkoutId };
  switch (event.type) {
    case "checkout.session.completed":
      return { ...base, type: "checkout.completed", checkoutRef: o.id, customerRef: o.customer ?? undefined, mode: o.mode === "setup" ? "setup" : "payment", paymentRef: o.payment_intent ?? undefined, accountId: meta.accountId ?? o.client_reference_id };
    case "payment_intent.succeeded":
      return { ...base, type: "payment.succeeded", paymentRef: o.id, amount: Number(o.amount_received ?? o.amount), currency: String(o.currency), customerRef: o.customer ?? undefined, ...(typeof o.payment_method === "string" ? { paymentMethod: { ref: o.payment_method, brand: "", last4: "", expMonth: 0, expYear: 0 } } : {}) };
    case "payment_intent.payment_failed":
      return { ...base, type: "payment.failed", paymentRef: o.id, amount: Number(o.amount), currency: String(o.currency), customerRef: o.customer ?? undefined, failureReason: o.last_payment_error?.message ?? o.last_payment_error?.code ?? "payment failed" };
    case "refund.created":
    case "refund.updated":
      if (o.status === "succeeded") return { ...base, type: "refund.succeeded", refundRef: o.id, refundId: meta.refundId, paymentRef: o.payment_intent, amount: Number(o.amount), currency: String(o.currency) };
      if (o.status === "failed" || o.status === "canceled") return { ...base, type: "refund.failed", refundRef: o.id, refundId: meta.refundId, paymentRef: o.payment_intent, amount: Number(o.amount), failureReason: o.failure_reason ?? o.status };
      return { ...base, type: "ignored" };
    case "setup_intent.succeeded":
    case "payment_method.attached":
      return { ...base, type: "payment_method.updated", customerRef: o.customer ?? undefined, paymentMethod: o.object === "payment_method" ? { ref: String(o.id), brand: String(o.card?.brand ?? "card"), last4: String(o.card?.last4 ?? "????"), expMonth: Number(o.card?.exp_month ?? 0), expYear: Number(o.card?.exp_year ?? 0) } : { ref: String(o.payment_method), brand: "", last4: "", expMonth: 0, expYear: 0 } };
    default:
      return { ...base, type: "ignored" };
  }
}
