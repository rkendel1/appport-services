/** Stripe event payloads (shaped as Stripe sends them) for webhook and normalization tests. */
export function event(type: string, object: Record<string, unknown>, overrides: Record<string, unknown> = {}): Record<string, any> {
  return { id: `evt_${type.replace(/\W/g, "_")}`, object: "event", api_version: "2024-06-20", created: 1_790_000_000, livemode: false, type, data: { object }, ...overrides };
}

export const fixtures = {
  checkoutCompleted: () => event("checkout.session.completed", { id: "cs_test_1", object: "checkout.session", mode: "payment", customer: "cus_1", client_reference_id: "acct_1", payment_intent: "pi_1", subscription: null, metadata: { accountId: "acct_1", checkoutId: "chk_1", invoiceId: "inv_1" } }),
  checkoutSetupNoMeta: () => event("checkout.session.completed", { id: "cs_test_2", object: "checkout.session", mode: "setup", customer: "cus_1", client_reference_id: "acct_9", payment_intent: null, metadata: {} }),
  paymentSucceeded: () => event("payment_intent.succeeded", { id: "pi_1", object: "payment_intent", amount: 1000, amount_received: 1000, currency: "usd", customer: "cus_1", payment_method: "pm_1", metadata: { accountId: "acct_1", invoiceId: "inv_1" } }),
  paymentFailed: () => event("payment_intent.payment_failed", { id: "pi_2", object: "payment_intent", amount: 1000, amount_received: 0, currency: "usd", customer: "cus_1", payment_method: "pm_1", last_payment_error: { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." }, metadata: { accountId: "acct_1", invoiceId: "inv_2" } }),
  refundCreatedSucceeded: () => event("refund.created", { id: "re_1", object: "refund", amount: 400, currency: "usd", payment_intent: "pi_1", status: "succeeded", metadata: { refundId: "rf_1" } }),
  refundUpdatedFailed: () => event("refund.updated", { id: "re_2", object: "refund", amount: 400, currency: "usd", payment_intent: "pi_1", status: "failed", failure_reason: "expired_or_canceled_card", metadata: { refundId: "rf_2" } }),
  refundUpdatedCanceled: () => event("refund.updated", { id: "re_3", object: "refund", amount: 400, currency: "usd", payment_intent: "pi_1", status: "canceled", failure_reason: null, metadata: { refundId: "rf_3" } }),
  refundFailed: () => event("refund.failed", { id: "re_4", object: "refund", amount: 250, currency: "eur", payment_intent: "pi_7", status: "failed", failure_reason: "lost_or_stolen_card", metadata: { refundId: "rf_4", accountId: "acct_1" } }),
  refundPending: () => event("refund.created", { id: "re_5", object: "refund", amount: 400, currency: "usd", payment_intent: "pi_1", status: "pending", metadata: {} }),
  setupIntentSucceeded: () => event("setup_intent.succeeded", { id: "seti_1", object: "setup_intent", customer: "cus_1", payment_method: "pm_9", metadata: { accountId: "acct_1" } }),
  paymentMethodAttached: () => event("payment_method.attached", { id: "pm_9", object: "payment_method", type: "card", customer: "cus_1", card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } }),
  invoicePaid: () => event("invoice.paid", { id: "in_1", object: "invoice", metadata: { accountId: "acct_1" } })
};
