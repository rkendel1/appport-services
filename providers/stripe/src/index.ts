/**
 * `@appport/stripe`: Stripe as an `appport.provider/2` provider package (RFC 0001).
 *
 *   import stripe from "@appport/stripe";                 // the provider definition (also `{ stripe }`)
 *   import { parseWebhook, normalizeStripeEvent, detectStripeEnvironment, stripeClient } from "@appport/stripe";
 *
 * This is the whole public surface (README "Public API"; `test/surface.test.ts` keeps it so). Everything else is
 * internal and may change in any release. The simulator and test helpers are in `@appport/stripe/testing`, which this
 * entry never imports.
 */
import { stripe } from "./provider.js";

export { stripe, type StripeConfiguration } from "./provider.js";
export { detectStripeEnvironment, type StripeEnvironment } from "./environment.js";
export { normalizeStripeEvent, parseWebhook, type MetadataKeys, type NormalizeOptions, type ParsedWebhook, type ParseWebhookOptions, type StripeEventName, type StripeNormalizedData, type StripeNormalizedEvent, type VerifyOptions } from "./webhooks.js";
export { stripeClient, type StripeClient, type IntegrationInvoker, type EffectOptions, type ReadOptions } from "./facade.js";
export type {
  StripeCheckoutSession,
  StripeCustomer,
  StripeEvent,
  StripeList,
  StripePaymentIntent,
  StripePaymentMethod,
  StripeRefund,
  StripeSubscription,
  CustomersCreateInput,
  CustomersSearchInput,
  CheckoutSessionsCreateInput,
  CheckoutSessionsListInput,
  PaymentIntentsCreateInput,
  PaymentIntentsSearchInput,
  RefundsCreateInput,
  RefundsListInput,
  SubscriptionsCreateInput,
  SubscriptionsCancelInput,
  SubscriptionsSearchInput,
  EventsListInput
} from "./schemas.js";

export default stripe;
