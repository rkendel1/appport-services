/**
 * `@appport/stripe/client`: the typed facade under the RFC's name, `stripe(ctx)`.
 *
 *   import { stripe } from "@appport/stripe/client";
 *   await stripe(ctx).refunds.create({ payment_intent, amount, reference: { key: "refundId", value: refundId } }, { idempotencyKey: `refund:${refundId}` });
 *
 * (The main entry's `stripe` is the provider definition, so the facade is `stripeClient` there.)
 *
 * @experimental until RFC 0001 phase 3 (FeltKit host) lands.
 */
export { stripeClient as stripe, type StripeClient, type IntegrationInvoker, type EffectOptions, type ReadOptions } from "./facade.js";
